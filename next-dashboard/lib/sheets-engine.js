/**
 * Standalone Node.js Google Sheets + Drive API v3 Cell Comments Engine
 * - Uses globalThis.__DOCMAN_STATE__ so Next.js App Router routes share a single RAM cache (<5ms)
 * - Uses per-tab &gid= .xlsx export instead of drive.files.export (fixes "This file is too large to be exported")
 * - Non-blocking background comment coordinate resolution so initial load is <2s and subsequent loads are <5ms
 */
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const AdmZip = require('adm-zip');
const db = require('./db');

function getEnvFilePath() {
  const candidates = [
    path.join(__dirname, '..', '.env'),
    path.join(process.cwd(), '.env'),
    path.join(process.cwd(), 'next-dashboard', '.env')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(__dirname, '..', '.env');
}

const TOKEN_PATH = path.join(process.cwd(), '.tokens.json');
const ENV_PATH = getEnvFilePath();
const MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets.readonly',
  'https://www.googleapis.com/auth/drive.readonly'
];

// Shared singleton state across Next.js hot-reloads and separate route bundles
if (!globalThis.__DOCMAN_STATE__) {
  globalThis.__DOCMAN_STATE__ = {
    memoryCache: {
      book: process.env.SPREADSHEET_ID || '1CKMXX2oa7RNiN8c_1u3uGbXjHcxdba1SGu5Is_9iejw',
      stamp: '',
      sheets: [],
      cerr: '',
      updatedAt: 0
    },
    xlsxCommentCache: { key: '', cellMap: {} },
    syncing: false,
    xlsxSyncing: false,
    timerStarted: false
  };
}
const state = globalThis.__DOCMAN_STATE__;

function getEnvFallbackConfig() {
  return {
    spreadsheetId: (process.env.SPREADSHEET_ID || '1CKMXX2oa7RNiN8c_1u3uGbXjHcxdba1SGu5Is_9iejw').trim(),
    onlyTabs: (process.env.ONLY_TABS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    ignoreTabs: (process.env.IGNORE_TABS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    syncIntervalMs: Number(process.env.SYNC_INTERVAL_MS) || 10000,
    autoDiscoverTabs: true,
    configVersion: 1,
    sheetConfigs: [],
    usingDb: false
  };
}

async function getConfig() {
  try {
    const dbSet = await db.getDbSettings();
    const sheetConfigs = await db.getSheetConfigs(dbSet.spreadsheetId);
    return {
      spreadsheetId: dbSet.spreadsheetId,
      syncIntervalMs: dbSet.syncIntervalMs,
      autoDiscoverTabs: dbSet.autoDiscoverTabs,
      configVersion: dbSet.configVersion,
      sheetConfigs,
      onlyTabs: sheetConfigs.filter(s => s.enabled).map(s => s.sheetName.trim().toLowerCase()),
      ignoreTabs: (process.env.IGNORE_TABS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
      usingDb: true
    };
  } catch (e) {
    return getEnvFallbackConfig();
  }
}

function getGoogleAuth() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const redirectUri = (process.env.GOOGLE_REDIRECT_URI || `http://localhost:${process.env.PORT || 3000}/auth/google/callback`).trim();

  if (clientId && clientSecret) {
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
    let refreshToken = (process.env.GOOGLE_REFRESH_TOKEN || '').trim();
    let savedTokens = null;
    if (fs.existsSync(TOKEN_PATH)) {
      try { savedTokens = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')); } catch (e) {}
    }
    if (savedTokens && (savedTokens.refresh_token || savedTokens.access_token)) {
      oauth2Client.setCredentials(savedTokens);
      return { auth: oauth2Client, mode: 'oauth2', ready: true };
    }
    if (refreshToken) {
      oauth2Client.setCredentials({ refresh_token: refreshToken });
      return { auth: oauth2Client, mode: 'oauth2', ready: true };
    }
    return { auth: oauth2Client, mode: 'oauth2_needs_consent', ready: false };
  }

  const clientEmail = (process.env.GOOGLE_CLIENT_EMAIL || '').trim();
  const privateKey = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (clientEmail && privateKey) {
    const jwt = new google.auth.JWT({ email: clientEmail, key: privateKey, scopes: SCOPES });
    return { auth: jwt, mode: 'service_account_env', ready: true };
  }

  const keyFile = path.resolve(process.cwd(), process.env.GOOGLE_APPLICATION_CREDENTIALS || './service-account.json');
  if (fs.existsSync(keyFile)) {
    const gAuth = new google.auth.GoogleAuth({ keyFile, scopes: SCOPES });
    return { auth: gAuth, mode: 'service_account_file', ready: true };
  }

  return { auth: null, mode: 'unconfigured', ready: false };
}

function getOAuthConsentUrl() {
  const { auth, mode } = getGoogleAuth();
  if (!auth || (mode !== 'oauth2' && mode !== 'oauth2_needs_consent')) return null;
  return auth.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES
  });
}

async function handleOAuthCallback(code) {
  const { auth } = getGoogleAuth();
  if (!auth) throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set in .env');
  const { tokens } = await auth.getToken(code);
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2), 'utf8');
  if (tokens.refresh_token) {
    process.env.GOOGLE_REFRESH_TOKEN = tokens.refresh_token;
    try {
      if (fs.existsSync(ENV_PATH)) {
        let envTxt = fs.readFileSync(ENV_PATH, 'utf8');
        if (/^GOOGLE_REFRESH_TOKEN=.*/m.test(envTxt)) {
          envTxt = envTxt.replace(/^GOOGLE_REFRESH_TOKEN=.*/m, 'GOOGLE_REFRESH_TOKEN=' + tokens.refresh_token);
        } else {
          envTxt += '\nGOOGLE_REFRESH_TOKEN=' + tokens.refresh_token + '\n';
        }
        fs.writeFileSync(ENV_PATH, envTxt, 'utf8');
      }
    } catch (e) {}
  }
  await syncNow();
  return tokens;
}

/**
 * Serves dashboard data directly from shared RAM (<5ms).
 */
async function getCachedData(knownStamp = '') {
  const cfg = await getConfig();
  const authState = getGoogleAuth();
  if (!authState.ready) {
    return {
      sheets: [],
      cerr: authState.mode === 'oauth2_needs_consent' ? 'NEEDS_OAUTH_LOGIN' : 'NEEDS_ENV_CREDENTIALS',
      stamp: '',
      book: cfg.spreadsheetId
    };
  }
  if (!state.memoryCache.stamp) {
    await syncNow();
  } else if (Date.now() - state.memoryCache.updatedAt > cfg.syncIntervalMs && !state.syncing) {
    syncNow().catch(() => {});
  }
  if (knownStamp && knownStamp === state.memoryCache.stamp) {
    return { same: true, stamp: state.memoryCache.stamp, book: state.memoryCache.book };
  }
  return {
    sheets: state.memoryCache.sheets,
    cerr: state.memoryCache.cerr,
    stamp: state.memoryCache.stamp,
    book: state.memoryCache.book
  };
}

async function syncNow(force = false) {
  if (state.syncing) {
    // If another route already started syncing, wait briefly for it to populate RAM
    while (state.syncing && (!state.memoryCache.stamp || force)) {
      await new Promise(r => setTimeout(r, 150));
    }
    if (!force) return;
  }
  const authState = getGoogleAuth();
  if (!authState.ready) return;
  state.syncing = true;
  try {
    const cfg = await getConfig();
    const drive = google.drive({ version: 'v3', auth: authState.auth });
    const sheetsApi = google.sheets({ version: 'v4', auth: authState.auth });

    // 1. Fast change-stamp check (~150ms)
    const [fileMeta, latestCm] = await Promise.all([
      drive.files.get({ fileId: cfg.spreadsheetId, fields: 'modifiedTime' }),
      drive.comments.list({
        fileId: cfg.spreadsheetId,
        pageSize: 5,
        includeDeleted: false,
        fields: 'comments(modifiedTime)'
      }).catch(() => ({ data: { comments: [] } }))
    ]);

    const latestCommentTime = ((latestCm.data && latestCm.data.comments) || [])
      .map(c => c.modifiedTime || '')
      .sort()
      .pop() || '';
    const baseStamp = `${cfg.spreadsheetId}:v${cfg.configVersion}:${fileMeta.data.modifiedTime}:${latestCommentTime}`;
    const cacheFresh = state.xlsxCommentCache.key && state.xlsxCommentCache.key.startsWith(`${cfg.spreadsheetId}:${fileMeta.data.modifiedTime}:`);
    const hasCoords = cacheFresh && Object.keys(state.xlsxCommentCache.cellMap || {}).length > 0;
    const newStamp = baseStamp + (hasCoords ? ':cm' : '');

    if (!force && newStamp === state.memoryCache.stamp && state.memoryCache.sheets.length) {
      state.memoryCache.updatedAt = Date.now();
      return;
    }

    // 2. Read sheet tabs via Google Sheets API v4 + recent Drive API comments in parallel (~1.2s)
    const [rawSheets, commentsList] = await Promise.all([
      readSheetsViaApi(sheetsApi, cfg),
      fetchAllDriveComments(drive, cfg.spreadsheetId)
    ]);

    // 3. Attach threaded comment coordinates ONLY when the cache matches the current spreadsheet modifiedTime
    //    (prevents stale shifted coordinates from ever attaching to the wrong lead row after row inserts/deletes!).
    //    Cell Notes are ALREADY attached accurately on exact rows directly from Sheets API values(note).
    const totalMsgs = commentsList.reduce((s, x) => s + 1 + (x.rp ? x.rp.length : 0), 0);
    const xmKey = `${cfg.spreadsheetId}:${fileMeta.data.modifiedTime}:${commentsList.length}:${totalMsgs}`;
    if (state.xlsxCommentCache.key === xmKey && state.xlsxCommentCache.cellMap && Object.keys(state.xlsxCommentCache.cellMap).length) {
      attachCellComments(rawSheets, state.xlsxCommentCache.cellMap, commentsList);
    }

    const tabMeta = rawSheets.map(sh => ({ name: sh.name, gid: sh.gid }));
    const cleanSheets = finalizeSheets(rawSheets);

    state.memoryCache = {
      book: cfg.spreadsheetId,
      stamp: newStamp,
      sheets: cleanSheets,
      cerr: '',
      updatedAt: Date.now()
    };

    // 4. Refresh per-tab threaded comment coordinates in the background whenever the sheet or comments change
    if (commentsList.length > 0 && state.xlsxCommentCache.key !== xmKey && !state.xlsxSyncing) {
      refreshPerTabCommentCoordsInBackground(authState.auth, cfg, tabMeta, xmKey);
    }
  } catch (err) {
    console.error('[SheetsEngine] Sync error:', err.message);
    state.memoryCache.cerr = err.message;
  } finally {
    state.syncing = false;
  }
}

/**
 * Exports each tab individually via &gid=<sheetId> so we NEVER hit Google Drive's 10MB whole-file export limit!
 * Runs asynchronously in the background without blocking page loads.
 */
async function refreshPerTabCommentCoordsInBackground(authClient, cfg, tabMeta, xmKey) {
  if (state.xlsxSyncing) return;
  state.xlsxSyncing = true;
  try {
    const tokenRes = await authClient.getAccessToken();
    const token = typeof tokenRes === 'string' ? tokenRes : (tokenRes && tokenRes.token);
    if (!token) return;

    // Build a fresh map for this spreadsheet snapshot (never carry over stale row coordinates!)
    const freshMap = {};
    for (const tab of tabMeta.slice(0, 6)) {
      if (tab.gid == null) continue;
      const url = `https://docs.google.com/spreadsheets/d/${cfg.spreadsheetId}/export?format=xlsx&gid=${tab.gid}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: ctrl.signal
        });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const parsed = parseXlsxCommentsFromBuffer(buf, tab.name);
          if (parsed[tab.name]) freshMap[tab.name] = parsed[tab.name];
        }
      } catch (e) {
        // Skip tab if export timed out
      } finally {
        clearTimeout(timer);
      }
    }

    state.xlsxCommentCache = { key: xmKey, cellMap: freshMap };
    // Force a fast re-attach on the next sync tick
    state.memoryCache.stamp = '';
    await syncNow(true);
  } catch (e) {
    console.warn('[SheetsEngine] Background comment coordinate sync warning:', e.message);
  } finally {
    state.xlsxSyncing = false;
  }
}

function finalizeSheets(sheets) {
  return sheets.map(sh => {
    const copyRows = sh.rows.map(r => {
      const item = Object.assign({}, r);
      delete item.rn;
      delete item._notesByCol;
      Object.keys(item).forEach(k => { if (item[k] === '' || item[k] === null) delete item[k]; });
      return item;
    });
    return { name: sh.name, fh: sh.fh, rows: copyRows };
  });
}

async function readSheetsViaApi(sheetsApi, cfg) {
  const meta = await sheetsApi.spreadsheets.get({
    spreadsheetId: cfg.spreadsheetId,
    fields: 'sheets(properties(sheetId,title,hidden))'
  });

  const liveTabs = ((meta.data && meta.data.sheets) || []).map(s => {
    const p = s.properties || {};
    return {
      title: String(p.title || ''),
      gid: p.sheetId,
      hidden: !!p.hidden
    };
  });

  let sheetConfigs = cfg.sheetConfigs || [];
  if (cfg.usingDb) {
    try {
      const disc = await db.syncSheetDiscovery(cfg.spreadsheetId, liveTabs, cfg.autoDiscoverTabs);
      sheetConfigs = disc.configs;
    } catch (e) {
      console.warn('[SheetsEngine] DB sheet discovery warning:', e.message);
    }
  }

  const targetTabs = [];
  const liveByNorm = {};
  liveTabs.forEach(t => { liveByNorm[t.title.trim().toLowerCase()] = t; });

  if (cfg.usingDb && sheetConfigs.length) {
    const enabledConfigs = sheetConfigs.filter(sc => sc.enabled);
    enabledConfigs.forEach(sc => {
      const norm = sc.sheetName.trim().toLowerCase();
      const live = liveByNorm[norm];
      if (live) {
        targetTabs.push({ title: live.title, gid: live.gid, configName: sc.sheetName });
      }
    });
  } else {
    liveTabs.forEach(t => {
      const norm = t.title.trim().toLowerCase();
      if (cfg.onlyTabs.length) {
        if (cfg.onlyTabs.includes(norm)) targetTabs.push({ title: t.title, gid: t.gid });
      } else {
        if (!t.hidden && !cfg.ignoreTabs.includes(norm)) targetTabs.push({ title: t.title, gid: t.gid });
      }
    });
  }

  if (!targetTabs.length) {
    if (cfg.usingDb && sheetConfigs.length) {
      const stats = sheetConfigs.map(sc => ({
        sheetName: sc.sheetName,
        rowCount: 0,
        status: !sc.enabled ? 'Disabled' : (liveByNorm[sc.sheetName.trim().toLowerCase()] ? 'Pending' : 'Not found in spreadsheet')
      }));
      db.updateSheetSyncStats(cfg.spreadsheetId, stats).catch(() => {});
    }
    return [];
  }

  // Read values AND cell notes for all target tabs in ONE single API call (up to 60 columns A-BH and 2500 rows per tab)
  const ranges = targetTabs.map(t => `'${t.title.replace(/'/g, "''")}'!A1:BH2500`);
  let gridsByTab = [];
  let notesByTab = [];
  try {
    const sheetRes = await sheetsApi.spreadsheets.get({
      spreadsheetId: cfg.spreadsheetId,
      ranges,
      fields: 'sheets(properties(sheetId,title),data(rowData(values(formattedValue,note))))'
    });
    const apiSheets = (sheetRes.data && sheetRes.data.sheets) || [];
    for (let idx = 0; idx < targetTabs.length; idx++) {
      const shData = apiSheets[idx];
      const rowData = (shData && shData.data && shData.data[0] && shData.data[0].rowData) || [];
      const grid = [];
      const nGrid = [];
      for (let r = 0; r < rowData.length; r++) {
        const vals = (rowData[r] && rowData[r].values) || [];
        const vRow = [];
        const nRow = [];
        for (let cIdx = 0; cIdx < vals.length; cIdx++) {
          const cell = vals[cIdx];
          vRow.push(cell && cell.formattedValue != null ? String(cell.formattedValue) : '');
          nRow.push(cell && cell.note ? String(cell.note).trim() : '');
        }
        grid.push(vRow);
        nGrid.push(nRow);
      }
      gridsByTab.push(grid);
      notesByTab.push(nGrid);
    }
  } catch (e) {
    console.warn('[SheetsEngine] spreadsheets.get notes read failed, falling back to values.batchGet:', e.message);
    const batchRes = await sheetsApi.spreadsheets.values.batchGet({
      spreadsheetId: cfg.spreadsheetId,
      ranges,
      valueRenderOption: 'FORMATTED_VALUE'
    });
    ((batchRes.data && batchRes.data.valueRanges) || []).forEach(vr => {
      gridsByTab.push(vr.values || []);
      notesByTab.push([]);
    });
  }

  const out = [];
  const syncStats = [];
  targetTabs.forEach((tab, idx) => {
    const grid = gridsByTab[idx] || [];
    const nGrid = notesByTab[idx] || [];
    if (grid.length < 2) {
      syncStats.push({ sheetName: tab.configName || tab.title, rowCount: 0, status: 'Empty sheet' });
      return;
    }
    const hdr = findHeader(grid);
    if (!hdr) {
      syncStats.push({ sheetName: tab.configName || tab.title, rowCount: 0, status: 'Skipped: missing Date, Client Name & Status columns' });
      return;
    }

    const c = hdr.cols, rows = [], labels = hdr.labels;
    const fcols = [];
    if (c.remarks > -1) {
      for (let i = c.remarks + 1; i < labels.length; i++) if (String(labels[i]).trim()) fcols.push(i);
    } else {
      labels.forEach((x, i) => { if (/DAY\s*\d/i.test(x)) fcols.push(i); });
    }
    const fcolSet = new Set(fcols);
    const baseNoteCols = [
      [c.date, 'd'], [c.time, 't'], [c.source, 'src'], [c.name, 'name'],
      [c.nation, 'nat'], [c.mobile, 'mob'], [c.status, 'st'], [c.assigned, 'asg'],
      [c.activity, 'act'], [c.visa, 'visa'], [c.soon, 'soon'], [c.remarks, 'rem']
    ].filter(pair => pair[0] > -1);
    const baseColMap = {};
    baseNoteCols.forEach(pair => { baseColMap[pair[0]] = pair[1]; });

    for (let r = hdr.row + 1; r < grid.length; r++) {
      const row = grid[r];
      if (!row || !row.length) continue;
      const iso = parseDate(row[c.date]);
      if (!iso) continue;
      const name_ = getCell(row, c.name);
      const status = getCell(row, c.status);
      if (!name_ && !status) continue;
      const qd = c.qdate > -1 ? parseDate(row[c.qdate]) : '';
      const nRow = nGrid[r] || [];
      const f = []; let anyF = false;
      const fn = []; let anyFn = false;
      const notesByCol = {};
      for (let k = 0; k < fcols.length; k++) {
        const colIdx = fcols[k];
        const v = getCell(row, colIdx).slice(0, 300);
        f.push(v);
        if (v) anyF = true;
        const nt = (nRow[colIdx] || '').slice(0, 1500);
        fn.push(nt);
        if (nt) { anyFn = true; notesByCol[colIdx] = nt; }
      }
      const bn = {}; let anyBn = false;
      const no = [];
      for (let ci = 0; ci < nRow.length; ci++) {
        const nt = (nRow[ci] || '').slice(0, 1500);
        if (!nt || fcolSet.has(ci)) continue;
        notesByCol[ci] = nt;
        if (baseColMap[ci]) {
          bn[baseColMap[ci]] = nt;
          anyBn = true;
        } else {
          no.push({ h: String(labels[ci] || '').replace(/\s+/g, ' ').trim(), n: nt });
        }
      }
      const item = {
        rn: r + 1, d: iso, qd, t: getCell(row, c.time), src: getCell(row, c.source), c60: getCell(row, c.called),
        name: name_, nat: getCell(row, c.nation), mob: getCell(row, c.mobile), st: status,
        asg: getCell(row, c.assigned), fz: getCell(row, c.fz), act: getCell(row, c.activity),
        visa: getCell(row, c.visa), soon: getCell(row, c.soon), rem: getCell(row, c.remarks).slice(0, 300)
      };
      if (anyF) item.f = f;
      if (anyFn) item.fn = fn;
      if (anyBn) item.bn = bn;
      if (no.length) item.no = no;
      if (Object.keys(notesByCol).length) item._notesByCol = notesByCol;
      rows.push(item);
    }

    syncStats.push({ sheetName: tab.configName || tab.title, rowCount: rows.length, status: `Synced (${rows.length} leads)` });
    out.push({
      name: tab.title,
      gid: tab.gid,
      rows,
      fc: fcols,
      lb: labels.map(x => String(x).replace(/\s+/g, ' ').trim()),
      fh: fcols.map(i => String(labels[i]).replace(/\s+/g, ' ').trim())
    });
  });

  if (cfg.usingDb && sheetConfigs.length) {
    const trackedNorm = new Set(syncStats.map(s => s.sheetName.trim().toLowerCase()));
    sheetConfigs.forEach(sc => {
      const norm = sc.sheetName.trim().toLowerCase();
      if (trackedNorm.has(norm)) return;
      if (!sc.enabled) {
        syncStats.push({ sheetName: sc.sheetName, rowCount: sc.lastRowCount || 0, status: 'Disabled' });
      } else if (!liveByNorm[norm]) {
        syncStats.push({ sheetName: sc.sheetName, rowCount: 0, status: 'Not found in spreadsheet' });
      }
    });
    db.updateSheetSyncStats(cfg.spreadsheetId, syncStats).catch(() => {});
  }

  return out;
}

async function fetchAllDriveComments(drive, fileId) {
  const norm = x => String(x || '').replace(/\s+/g, ' ').trim();
  const out = [];
  let pageToken = undefined, guard = 0;
  try {
    do {
      const res = await drive.comments.list({
        fileId,
        pageSize: 100,
        pageToken,
        includeDeleted: false,
        fields: 'nextPageToken,comments(content,createdTime,resolved,deleted,author/displayName,quotedFileContent/value,replies(content,createdTime,deleted,author/displayName))'
      });
      ((res.data && res.data.comments) || []).forEach(c => {
        if (c.deleted || c.resolved) return;
        const cText = norm(c.content).slice(0, 500);
        const rps = (c.replies || []).filter(r => !r.deleted && norm(r.content)).map(r => ({
          a: r.author ? r.author.displayName : '',
          t: r.createdTime,
          c: norm(r.content).slice(0, 500)
        }));
        if (!cText && !rps.length) return;
        out.push({
          a: c.author ? c.author.displayName : '',
          t: c.createdTime,
          c: cText,
          q: norm(c.quotedFileContent && c.quotedFileContent.value).slice(0, 300),
          rp: rps
        });
      });
      pageToken = res.data.nextPageToken;
      guard++;
    } while (pageToken && guard < 5);
  } catch (e) {
    console.warn('[SheetsEngine] Drive comments warning:', e.message);
  }
  return out;
}

function parseXlsxCommentsFromBuffer(buffer, fallbackTabName) {
  const zip = new AdmZip(buffer);
  const files = {};
  zip.getEntries().forEach(entry => {
    const n = entry.entryName;
    if (/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/_rels\/[^\/]+\.rels|comments[^\/]*\.xml|threadedComments\/[^\/]+\.xml|persons\/[^\/]+\.xml)$/.test(n)) {
      files[n] = entry.getData().toString('utf8');
    }
  });
  const attr = (tag, name) => { const m = tag.match(new RegExp('[ :]' + name + '="([^"]*)"')); return m ? m[1] : ''; };
  const dec = x => x.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
  const norm = x => String(x || '').replace(/\s+/g, ' ').trim();

  // Build personId -> displayName map from xl/persons/person.xml
  const persons = {};
  Object.keys(files).forEach(k => {
    if (!/^xl\/persons\//.test(k)) return;
    files[k].replace(/<(?:\w+:)?person\b([^>]*)>/g, (m, a) => {
      const id = attr(' ' + a, 'id');
      const name = dec(attr(' ' + a, 'displayName'));
      if (id) persons[id] = name;
      return m;
    });
  });

  const rels = {}, out = {};
  (files['xl/_rels/workbook.xml.rels'] || '').replace(/<Relationship\b[^>]*>/g, t => { rels[attr(t, 'Id')] = attr(t, 'Target'); return t; });
  (files['xl/workbook.xml'] || '').replace(/<sheet\b[^>]*>/g, t => {
    const name = dec(attr(t, 'name')) || fallbackTabName, file = (rels[attr(t, 'id')] || '').split('/').pop();
    const relXml = files['xl/worksheets/_rels/' + file + '.rels'];
    if (!file || !relXml) return t;

    // 1. Prefer modern xl/threadedComments/*.xml (contains ONLY real Google Comments, NEVER Cell Notes!)
    let foundThreaded = false;
    relXml.replace(/<Relationship\b[^>]*>/g, r => {
      if (!/\/threadedComments$/i.test(attr(r, 'Type'))) return r;
      const targetFile = attr(r, 'Target').split('/').pop();
      const xml = files['xl/threadedComments/' + targetFile];
      if (!xml) return r;
      foundThreaded = true;

      const roots = {};
      const rootOrder = [];
      const repliesByParent = {};

      xml.replace(/<(?:\w+:)?threadedComment\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?threadedComment>/g, (m, a, body) => {
        const aPad = ' ' + a;
        const ref = attr(aPad, 'ref');
        const id = attr(aPad, 'id');
        const parentId = attr(aPad, 'parentId');
        const personId = attr(aPad, 'personId');
        const dt = attr(aPad, 'dT');
        const done = attr(aPad, 'done');
        const tm = body.match(/<(?:\w+:)?text(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?text>/);
        const txt = norm(dec(tm ? tm[1] : '')).slice(0, 500);
        if (!txt) return m;
        const entry = {
          ref,
          id,
          parentId,
          done: done === '1' || done === 'true',
          a: persons[personId] || '',
          t: dt ? (dt.endsWith('Z') ? dt : dt + 'Z') : '',
          c: txt
        };
        if (parentId) {
          repliesByParent[parentId] = repliesByParent[parentId] || [];
          repliesByParent[parentId].push(entry);
        } else {
          roots[id] = entry;
          rootOrder.push(entry);
        }
        return m;
      });

      const byRef = {};
      rootOrder.forEach(rt => {
        if (rt.done) return; // skip resolved comments
        const rps = (repliesByParent[rt.id] || []).map(x => ({ a: x.a, t: x.t, c: x.c }));
        byRef[rt.ref] = byRef[rt.ref] || [];
        byRef[rt.ref].push({ a: rt.a, t: rt.t, c: rt.c, rp: rps });
      });

      const list = Object.keys(byRef).map(ref => ({ ref, threaded: byRef[ref] }));
      out[name] = list;
      if (fallbackTabName && !out[fallbackTabName]) out[fallbackTabName] = list;
      return r;
    });

    if (foundThreaded) return t;

    // 2. Fallback to legacy xl/comments*.xml ONLY when no threadedComments XML exists,
    //    and strictly skip plain Cell Notes (which have no -Author signature) & Excel placeholder stubs.
    relXml.replace(/<Relationship\b[^>]*>/g, r => {
      if (!/\/comments$/.test(attr(r, 'Type'))) return r;
      const xml = files['xl/' + attr(r, 'Target').split('/').pop()];
      if (!xml) return r;
      const list = [];
      xml.replace(/<comment\b([^>]*)>([\s\S]*?)<\/comment>/g, (m, a, body) => {
        const parts = [];
        body.replace(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g, (mm, x) => { parts.push(dec(x)); return mm; });
        const raw = parts.join('');
        if (/^\s*\[Threaded comment\]/i.test(raw)) return m;
        const msgs = parseXlsxThread(raw);
        if (!msgs.some(x => x.a)) return m; // Plain cell note (already loaded via Sheets API values(note))
        list.push({ ref: attr(' ' + a, 'ref'), text: raw, msgs });
        return m;
      });
      out[name] = list;
      if (fallbackTabName && !out[fallbackTabName]) out[fallbackTabName] = list;
      return r;
    });
    return t;
  });
  return out;
}

function parseXlsxThread(rawText) {
  const blocks = String(rawText || '').replace(/\r\n/g, '\n').split(/\n{2,}/);
  const msgs = [];
  blocks.forEach(b => {
    const trimmed = b.trim();
    if (!trimmed) return;
    const m = trimmed.match(/^([\s\S]*?)\n\s*-([^\n]+)$/);
    if (m) msgs.push({ a: m[2].trim(), t: '', c: m[1].replace(/\s+/g, ' ').trim() });
    else msgs.push({ a: '', t: '', c: trimmed.replace(/\s+/g, ' ').trim() });
  });
  return msgs;
}

function attachCellComments(sheets, cellMap, list) {
  const norm = x => String(x || '').replace(/\s+/g, ' ').trim();
  const cells = [];
  sheets.forEach(sh => {
    const byRn = {}; sh.rows.forEach(r => { byRn[r.rn] = r; });
    (cellMap[sh.name] || []).forEach(c => {
      const m = String(c.ref).match(/^([A-Z]+)(\d+)$/); if (!m) return;
      let col = 0; m[1].split('').forEach(ch => { col = col * 26 + ch.charCodeAt(0) - 64; });
      const row = byRn[+m[2]]; if (!row) return;

      // Direct modern threaded comments (exact ref, author, timestamp, replies — no fuzzy guessing!)
      if (c.threaded && c.threaded.length) {
        const colIdx = col - 1;
        const pos = sh.fc.indexOf(colIdx);
        if (pos > -1) {
          row.cm = row.cm || {};
          row.cm[pos] = (row.cm[pos] || []).concat(c.threaded);
        } else {
          row.co = row.co || [];
          row.co.push({ h: sh.lb[colIdx] || '', i: c.threaded });
        }
        return;
      }

      const msgs = c.msgs || [];
      const rowMs = row.d ? new Date(row.d + 'T00:00:00Z').getTime() : 0;
      cells.push({
        sh, row, col: col - 1, rowMs,
        text: norm(c.text),
        msgs,
        sig: msgs.map(x => x.c.toLowerCase()).join('\x1f'),
        items: [],
        matched: false
      });
    });
  });

  if (!cells.length) return;

  const threads = (list || []).map(th => {
    const parts = [th.c].concat((th.rp || []).map(x => x.c)).filter(Boolean);
    const thMs = th.t ? new Date(th.t).getTime() : 0;
    return { th, thMs, parts, sig: parts.map(p => p.toLowerCase()).join('\x1f'), used: false };
  }).filter(x => x.parts.length > 0);

  const pickBestThread = (c, pred) => {
    let best = null, bestScore = Infinity;
    for (let i = 0; i < threads.length; i++) {
      const t = threads[i];
      if (t.used || !pred(t)) continue;
      const diffDays = (c.rowMs && t.thMs) ? (t.thMs - c.rowMs) / 86400000 : 0;
      const score = diffDays < -1 ? Math.abs(diffDays) * 1000 : Math.abs(diffDays);
      if (score < bestScore) { bestScore = score; best = t; }
    }
    return best;
  };

  cells.slice().sort((a, b) => b.msgs.length - a.msgs.length).forEach(c => {
    if (!c.sig) return;
    const best = pickBestThread(c, t => t.sig === c.sig);
    if (best) {
      c.items.push({ a: best.th.a, t: best.th.t, c: best.th.c, rp: best.th.rp });
      c.matched = true; best.used = true;
    }
  });

  cells.forEach(c => {
    if (c.matched) return;
    const best = pickBestThread(c, t => t.parts.every(p => c.text.indexOf(p) > -1));
    if (best) {
      c.items.push({ a: best.th.a, t: best.th.t, c: best.th.c, rp: best.th.rp });
      c.matched = true; best.used = true;
    }
  });

  cells.forEach(c => {
    let items = c.items;
    if (!items.length) {
      const existingNote = c.row._notesByCol && c.row._notesByCol[c.col] ? norm(c.row._notesByCol[c.col]) : '';
      if (existingNote && c.text && (c.text === existingNote || c.text.indexOf(existingNote) > -1 || existingNote.indexOf(c.text) > -1)) {
        return;
      }
      // Only fall back to legacy XLSX text if it genuinely has an author signature (never emit plain Cell Notes!)
      if (c.msgs && c.msgs.some(x => x.a)) {
        items = [{ a: c.msgs[0].a, t: '', c: c.msgs[0].c, rp: c.msgs.slice(1) }];
      }
    }
    if (!items.length) return;
    const pos = c.sh.fc.indexOf(c.col);
    if (pos > -1) {
      c.row.cm = c.row.cm || {};
      c.row.cm[pos] = (c.row.cm[pos] || []).concat(items);
    } else {
      c.row.co = c.row.co || [];
      c.row.co.push({ h: c.sh.lb[c.col] || '', i: items });
    }
  });
}

function findHeader(grid) {
  const limit = Math.min(grid.length, 40);
  for (let r = 0; r < limit; r++) {
    const h = grid[r].map(x => String(x).toUpperCase().replace(/\s+/g, ' ').trim());
    const find = fn => { for (let i = 0; i < h.length; i++) if (h[i] && fn(h[i])) return i; return -1; };
    const date = find(x => x === 'DATE' || x === 'LEAD DATE' || x === 'INQUIRY DATE');
    const status = find(x => x.includes('LEAD STATUS') || x === 'STATUS');
    const name = find(x => x.includes('CLIENT NAME') || x.includes('CUSTOMER NAME') || x === 'NAME' || x === 'CLIENT');
    if (date > -1 && status > -1 && name > -1) {
      return {
        row: r,
        labels: grid[r],
        cols: {
          date, status, name,
          qdate: find(x => x.includes('QUALIFIED DATE') || x.includes('CLOSED DATE') || x.includes('QUOTED DATE')),
          time: find(x => x === 'TIME'),
          source: find(x => x.includes('LEAD SOURCE') || x.includes('LEAD FROM') || x === 'SOURCE'),
          called: find(x => x.includes('CALLED WITHIN') || x.includes('60  SEC') || x.includes('60 SEC') || x.includes('CALL ON SAME DAY')),
          nation: find(x => x.includes('NATION')),
          mobile: find(x => x.includes('MOBILE') || x.includes('CONTACT') || x.includes('PHONE')),
          assigned: find(x => x.includes('ASSIGNED TO') || x.includes('ATTENDED BY') || x.includes('ATTENDING BY') || x === 'ASSIGNED'),
          fz: find(x => x.includes('FREEZONE') || x.includes('FREE ZONE')),
          activity: find(x => x.includes('BUSINESS ACTIVITY') || x === 'ACTIVITY' || x.includes('INQUIRED VISA')),
          visa: find(x => x.includes('VISA REQ') || x === 'VISA' || x.includes('NO.OF VISA')),
          soon: find(x => x.includes('TIME FRAME') || x.includes('TIMEFRAME') || x.includes('HOW SOON') || x.includes('PRIORITY') || x.includes('URGENCY')),
          remarks: find(x => x.includes('REMARK'))
        }
      };
    }
  }
  return null;
}

function getCell(row, i) { return i > -1 && row[i] != null ? String(row[i]).replace(/\s+/g, ' ').trim() : ''; }

function parseDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3,})[-\/ ,]*(\d{2,4})/);
  if (m) {
    const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mo === undefined) return '';
    const yr = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return fmtDate(yr, mo + 1, +m[1]);
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return fmtDate(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const yr = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return fmtDate(yr, +m[2], +m[1]);
  }
  return '';
}

function fmtDate(y, m, d) {
  if (y < 2000 || m < 1 || m > 12 || d < 1 || d > 31) return '';
  return y + '-' + ('0' + m).slice(-2) + '-' + ('0' + d).slice(-2);
}

function getHealthStatus() {
  const authState = getGoogleAuth();
  const sheets = state.memoryCache.sheets || [];
  const totalRows = sheets.reduce((sum, s) => sum + (s.rows ? s.rows.length : 0), 0);
  const dbStatus = db.getDbStatus();
  return {
    status: authState.ready && dbStatus.connected ? (state.memoryCache.cerr ? 'degraded' : 'healthy') : 'degraded',
    connected: authState.ready && !state.memoryCache.cerr,
    db: dbStatus,
    spreadsheetId: state.memoryCache.book || process.env.SPREADSHEET_ID || '',
    authMode: authState.mode,
    tabsCount: sheets.length,
    tabs: sheets.map(s => ({ name: s.name, rows: (s.rows || []).length })),
    totalRows,
    lastSyncTime: state.memoryCache.updatedAt ? new Date(state.memoryCache.updatedAt).toISOString() : null,
    syncIntervalMs: Number(process.env.SYNC_INTERVAL_MS) || 10000,
    lastError: state.memoryCache.cerr || dbStatus.error || null,
    uptimeSeconds: Math.floor(process.uptime ? process.uptime() : 0)
  };
}

async function fetchSpreadsheetTabs(sheetId) {
  const authState = getGoogleAuth();
  if (!authState.ready) throw new Error('Google authentication is not ready. Please connect your Google account first.');
  const cfg = await getConfig();
  const id = (sheetId && String(sheetId).trim()) || cfg.spreadsheetId;
  const sheetsApi = google.sheets({ version: 'v4', auth: authState.auth });
  const meta = await sheetsApi.spreadsheets.get({
    spreadsheetId: id,
    fields: 'properties(title),sheets(properties(sheetId,title,hidden))'
  });
  const bookTitle = (meta.data && meta.data.properties && meta.data.properties.title) || '';
  const tabs = ((meta.data && meta.data.sheets) || []).map(s => {
    const p = s.properties || {};
    return {
      title: String(p.title || ''),
      gid: p.sheetId,
      hidden: !!p.hidden
    };
  });
  return { bookTitle, tabs };
}

async function getSettings() {
  const cfg = await getConfig();
  const authState = getGoogleAuth();
  let availableTabs = [];
  let bookTitle = '';
  let sheetConfigs = cfg.sheetConfigs || [];

  try {
    if (authState.ready) {
      const res = await fetchSpreadsheetTabs(cfg.spreadsheetId);
      availableTabs = res.tabs;
      bookTitle = res.bookTitle;
      if (cfg.usingDb) {
        const disc = await db.syncSheetDiscovery(cfg.spreadsheetId, availableTabs, cfg.autoDiscoverTabs);
        sheetConfigs = disc.configs;
      }
    }
  } catch (e) {
    availableTabs = (state.memoryCache.sheets || []).map(s => ({ title: s.name, gid: 0, hidden: false }));
  }

  return {
    spreadsheetId: cfg.spreadsheetId,
    bookTitle,
    syncIntervalMs: cfg.syncIntervalMs,
    autoDiscoverTabs: cfg.autoDiscoverTabs,
    configVersion: cfg.configVersion,
    sheetConfigs,
    onlyTabs: sheetConfigs.filter(s => s.enabled).map(s => s.sheetName),
    availableTabs,
    db: db.getDbStatus(),
    authMode: authState.mode,
    authReady: authState.ready,
    lastSyncTime: state.memoryCache.updatedAt ? new Date(state.memoryCache.updatedAt).toISOString() : null,
    totalRows: (state.memoryCache.sheets || []).reduce((acc, s) => acc + (s.rows ? s.rows.length : 0), 0)
  };
}

async function resetCacheAndSync() {
  const cfg = await getConfig();
  state.memoryCache = {
    book: cfg.spreadsheetId,
    stamp: '',
    sheets: [],
    cerr: '',
    updatedAt: 0
  };
  state.xlsxCommentCache = { key: '', cellMap: {} };
  await syncNow(true);
}

async function updateSettings(newSettings) {
  const current = await db.getDbSettings();
  const targetBook = (typeof newSettings.spreadsheetId === 'string' && newSettings.spreadsheetId.trim())
    ? newSettings.spreadsheetId.trim()
    : current.spreadsheetId;

  await db.saveDbSettings({
    spreadsheetId: targetBook,
    syncIntervalMs: newSettings.syncIntervalMs,
    autoDiscoverTabs: typeof newSettings.autoDiscoverTabs === 'boolean' ? newSettings.autoDiscoverTabs : undefined
  });

  if (Array.isArray(newSettings.sheets)) {
    await db.saveSheetConfigsBulk(targetBook, newSettings.sheets);
  } else if (Array.isArray(newSettings.onlyTabs)) {
    // Backward compatibility with legacy onlyTabs array
    const res = await fetchSpreadsheetTabs(targetBook).catch(() => ({ tabs: [] }));
    const selLower = new Set(newSettings.onlyTabs.map(t => String(t).trim().toLowerCase()).filter(Boolean));
    const bulk = (res.tabs || []).map(t => ({
      sheetName: t.title,
      gid: t.gid,
      enabled: selLower.size === 0 ? !t.hidden : selLower.has(t.title.trim().toLowerCase())
    }));
    if (bulk.length) await db.saveSheetConfigsBulk(targetBook, bulk);
  }

  await resetCacheAndSync();
  return getSettings();
}

async function addSheetToDb(sheetName, enabled = true) {
  const current = await db.getDbSettings();
  await db.addManualSheetConfig(current.spreadsheetId, sheetName, enabled);
  await resetCacheAndSync();
  return getSettings();
}

async function removeSheetFromDb(sheetName) {
  const current = await db.getDbSettings();
  await db.deleteSheetConfig(current.spreadsheetId, sheetName);
  await resetCacheAndSync();
  return getSettings();
}

if (!state.timerStarted) {
  state.timerStarted = true;
  setInterval(() => { syncNow().catch(() => {}); }, Number(process.env.SYNC_INTERVAL_MS) || 10000).unref();
  setInterval(() => { db.cleanupExpiredSessions().catch(() => {}); }, 6 * 60 * 60 * 1000).unref();
}

module.exports = {
  getCachedData,
  syncNow,
  resetCacheAndSync,
  getGoogleAuth,
  getOAuthConsentUrl,
  handleOAuthCallback,
  getHealthStatus,
  getSettings,
  updateSettings,
  addSheetToDb,
  removeSheetFromDb,
  fetchSpreadsheetTabs
};
