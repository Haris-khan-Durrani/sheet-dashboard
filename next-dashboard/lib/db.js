/**
 * MySQL / MariaDB Persistence Layer for Sales Executive Dashboard
 * - Stores dynamic spreadsheet & sheet tab configs (replaces .env ONLY_TABS)
 * - Stores users, salted scrypt password hashes, per-sheet access permissions, and sessions
 * - Auto-creates tables & seeds initial Admin + existing .env config on first boot
 */
const crypto = require('crypto');
const mysql = require('mysql2/promise');

if (!globalThis.__DOCMAN_DB__) {
  globalThis.__DOCMAN_DB__ = {
    pool: null,
    initialized: false,
    initPromise: null,
    lastError: null
  };
}
const dbState = globalThis.__DOCMAN_DB__;

function getDbConfig() {
  if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim()) {
    return {
      uri: process.env.DATABASE_URL.trim(),
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      charset: 'utf8mb4'
    };
  }
  return {
    host: (process.env.DB_HOST || '127.0.0.1').trim(),
    port: Number(process.env.DB_PORT) || 3306,
    user: (process.env.DB_USER || 'root').trim(),
    password: process.env.DB_PASSWORD != null ? String(process.env.DB_PASSWORD) : '',
    database: (process.env.DB_NAME || 'sales_dashboard').trim(),
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    charset: 'utf8mb4'
  };
}

function getPool() {
  if (!dbState.pool) {
    const cfg = getDbConfig();
    dbState.pool = cfg.uri ? mysql.createPool(cfg.uri) : mysql.createPool(cfg);
  }
  return dbState.pool;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, keyHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

async function initDb() {
  if (dbState.initialized) return true;
  if (dbState.initPromise) return dbState.initPromise;

  dbState.initPromise = (async () => {
    try {
      const pool = getPool();
      await pool.query('SELECT 1');

      await pool.query(`
        CREATE TABLE IF NOT EXISTS dashboard_settings (
          setting_key VARCHAR(100) PRIMARY KEY,
          setting_value TEXT NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS sheet_configs (
          id INT AUTO_INCREMENT PRIMARY KEY,
          spreadsheet_id VARCHAR(128) NOT NULL,
          sheet_name VARCHAR(255) NOT NULL,
          gid BIGINT NULL,
          enabled TINYINT(1) NOT NULL DEFAULT 1,
          auto_discovered TINYINT(1) NOT NULL DEFAULT 1,
          last_row_count INT NOT NULL DEFAULT 0,
          last_status VARCHAR(255) NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uniq_book_sheet (spreadsheet_id, sheet_name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(150) NOT NULL,
          email VARCHAR(190) NOT NULL UNIQUE,
          password_hash VARCHAR(255) NOT NULL,
          role ENUM('admin', 'user') NOT NULL DEFAULT 'user',
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_sheet_access (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          sheet_name VARCHAR(255) NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uniq_user_sheet (user_id, sheet_name),
          CONSTRAINT fk_usa_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_sessions (
          token VARCHAR(128) PRIMARY KEY,
          user_id INT NOT NULL,
          expires_at DATETIME NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_sessions_user (user_id),
          INDEX idx_sessions_exp (expires_at),
          CONSTRAINT fk_sess_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Custom dashboard links shown inside the app (iframe)
      await pool.query(`
        CREATE TABLE IF NOT EXISTS custom_dashboards (
          id INT AUTO_INCREMENT PRIMARY KEY,
          owner_id INT NULL,
          name VARCHAR(80) NOT NULL,
          url TEXT NOT NULL,
          visibility ENUM('private', 'all', 'selected') NOT NULL DEFAULT 'private',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_cd_owner (owner_id),
          CONSTRAINT fk_cd_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS custom_dashboard_access (
          dashboard_id INT NOT NULL,
          user_id INT NOT NULL,
          PRIMARY KEY (dashboard_id, user_id),
          CONSTRAINT fk_cda_dash FOREIGN KEY (dashboard_id) REFERENCES custom_dashboards(id) ON DELETE CASCADE,
          CONSTRAINT fk_cda_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Seed default settings from .env on first run
      const defaultBook = (process.env.SPREADSHEET_ID || '1CKMXX2oa7RNiN8c_1u3uGbXjHcxdba1SGu5Is_9iejw').trim();
      const defaultInterval = String(Number(process.env.SYNC_INTERVAL_MS) || 10000);
      const seedSettings = [
        ['spreadsheet_id', defaultBook],
        ['sync_interval_ms', defaultInterval],
        ['auto_discover_tabs', '1'],
        ['config_version', '1']
      ];
      for (const [k, v] of seedSettings) {
        await pool.query(
          'INSERT IGNORE INTO dashboard_settings (setting_key, setting_value) VALUES (?, ?)',
          [k, v]
        );
      }

      // Seed initial sheet_configs from ONLY_TABS if table is empty for this spreadsheet
      const [existingSheets] = await pool.query(
        'SELECT COUNT(*) AS cnt FROM sheet_configs WHERE spreadsheet_id = ?',
        [defaultBook]
      );
      if (existingSheets[0].cnt === 0) {
        const envOnly = (process.env.ONLY_TABS || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        for (const tabName of envOnly) {
          await pool.query(
            'INSERT IGNORE INTO sheet_configs (spreadsheet_id, sheet_name, enabled, auto_discovered) VALUES (?, ?, 1, 0)',
            [defaultBook, tabName]
          );
        }
      }

      // Seed default Admin user if users table is empty
      const [userCnt] = await pool.query('SELECT COUNT(*) AS cnt FROM users');
      if (userCnt[0].cnt === 0) {
        const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
        const adminPass = process.env.ADMIN_PASSWORD || '';
        if (!adminEmail || adminPass.length < 6) {
          throw new Error('No users exist yet. Set ADMIN_EMAIL and ADMIN_PASSWORD (min 6 characters) in next-dashboard/.env, then restart.');
        }
        const adminName = (process.env.ADMIN_NAME || 'Admin').trim();
        await pool.query(
          'INSERT INTO users (name, email, password_hash, role, is_active) VALUES (?, ?, ?, ?, 1)',
          [adminName, adminEmail, hashPassword(adminPass), 'admin']
        );
        console.log(`[DB] Seeded default Admin account: ${adminEmail}`);
      }

      dbState.initialized = true;
      dbState.lastError = null;
      return true;
    } catch (err) {
      dbState.lastError = err.message;
      dbState.initPromise = null;
      throw err;
    }
  })();

  return dbState.initPromise;
}

function getDbStatus() {
  const cfg = getDbConfig();
  return {
    connected: dbState.initialized && !dbState.lastError,
    host: cfg.uri ? '(DATABASE_URL)' : `${cfg.host}:${cfg.port}`,
    database: cfg.uri ? '(from URL)' : cfg.database,
    error: dbState.lastError || null
  };
}

/* ==================== SETTINGS ==================== */

async function getDbSettings() {
  await initDb();
  const [rows] = await getPool().query('SELECT setting_key, setting_value FROM dashboard_settings');
  const map = {};
  rows.forEach(r => { map[r.setting_key] = r.setting_value; });
  return {
    spreadsheetId: (map.spreadsheet_id || process.env.SPREADSHEET_ID || '1CKMXX2oa7RNiN8c_1u3uGbXjHcxdba1SGu5Is_9iejw').trim(),
    syncIntervalMs: Math.max(3000, Number(map.sync_interval_ms) || 10000),
    autoDiscoverTabs: map.auto_discover_tabs !== '0',
    configVersion: Number(map.config_version) || 1
  };
}

async function bumpConfigVersion() {
  await initDb();
  const pool = getPool();
  const [rows] = await pool.query("SELECT setting_value FROM dashboard_settings WHERE setting_key = 'config_version'");
  const next = (rows.length ? Number(rows[0].setting_value) || 1 : 1) + 1;
  await pool.query(
    `INSERT INTO dashboard_settings (setting_key, setting_value) VALUES ('config_version', ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [String(next)]
  );
  return next;
}

async function saveDbSettings({ spreadsheetId, syncIntervalMs, autoDiscoverTabs }) {
  await initDb();
  const pool = getPool();
  const updates = [];
  if (typeof spreadsheetId === 'string' && spreadsheetId.trim()) {
    updates.push(['spreadsheet_id', spreadsheetId.trim()]);
  }
  if (syncIntervalMs !== undefined && syncIntervalMs !== null) {
    const n = Number(syncIntervalMs);
    if (!isNaN(n) && n >= 3000) {
      updates.push(['sync_interval_ms', String(Math.round(n))]);
    }
  }
  if (typeof autoDiscoverTabs === 'boolean') {
    updates.push(['auto_discover_tabs', autoDiscoverTabs ? '1' : '0']);
  }
  for (const [k, v] of updates) {
    await pool.query(
      `INSERT INTO dashboard_settings (setting_key, setting_value) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [k, v]
    );
  }
  await bumpConfigVersion();
  return getDbSettings();
}

/* ==================== SHEET CONFIGS ==================== */

async function getSheetConfigs(spreadsheetId) {
  await initDb();
  const [rows] = await getPool().query(
    `SELECT id, spreadsheet_id, sheet_name, gid, enabled, auto_discovered, last_row_count, last_status, updated_at
     FROM sheet_configs
     WHERE spreadsheet_id = ?
     ORDER BY enabled DESC, id ASC`,
    [spreadsheetId]
  );
  return rows.map(r => ({
    id: r.id,
    spreadsheetId: r.spreadsheet_id,
    sheetName: r.sheet_name,
    gid: r.gid != null ? Number(r.gid) : null,
    enabled: !!r.enabled,
    autoDiscovered: !!r.auto_discovered,
    lastRowCount: Number(r.last_row_count) || 0,
    lastStatus: r.last_status || '',
    updatedAt: r.updated_at
  }));
}

/**
 * Registers newly added Google Sheet tabs in DB automatically.
 * - If a tab already exists in DB (enabled OR disabled), its enabled flag is preserved!
 * - If a brand-new visible tab appears in Google Sheets, it is added with enabled = autoDiscoverTabs (default true)
 *   so Admins see it immediately while regular users still require explicit sheet access.
 */
async function syncSheetDiscovery(spreadsheetId, liveTabs, autoDiscoverTabs) {
  await initDb();
  const pool = getPool();
  const existing = await getSheetConfigs(spreadsheetId);
  const byNorm = {};
  existing.forEach(s => { byNorm[s.sheetName.trim().toLowerCase()] = s; });

  let changed = false;
  for (const tab of liveTabs || []) {
    const title = String(tab.title || '');
    const norm = title.trim().toLowerCase();
    if (!norm) continue;

    const found = byNorm[norm];
    if (!found) {
      if (tab.hidden) continue;
      const enableNew = autoDiscoverTabs ? 1 : 0;
      await pool.query(
        `INSERT IGNORE INTO sheet_configs (spreadsheet_id, sheet_name, gid, enabled, auto_discovered, last_status)
         VALUES (?, ?, ?, ?, 1, ?)`,
        [spreadsheetId, title, tab.gid != null ? tab.gid : null, enableNew, enableNew ? 'Auto-discovered' : 'Discovered (disabled)']
      );
      changed = true;
    } else if (tab.gid != null && found.gid !== Number(tab.gid)) {
      await pool.query('UPDATE sheet_configs SET gid = ? WHERE id = ?', [tab.gid, found.id]);
    }
  }

  const updated = await getSheetConfigs(spreadsheetId);
  return { configs: updated, changed };
}

async function saveSheetConfigsBulk(spreadsheetId, sheetsArray) {
  await initDb();
  const pool = getPool();
  for (const item of sheetsArray || []) {
    const name = String(item.sheetName || item.title || '').trim();
    if (!name) continue;
    const enabled = item.enabled ? 1 : 0;
    const gid = item.gid != null ? Number(item.gid) : null;
    await pool.query(
      `INSERT INTO sheet_configs (spreadsheet_id, sheet_name, gid, enabled, auto_discovered)
       VALUES (?, ?, ?, ?, 0)
       ON DUPLICATE KEY UPDATE
         enabled = VALUES(enabled),
         gid = COALESCE(VALUES(gid), gid),
         auto_discovered = 0`,
      [spreadsheetId, name, gid, enabled]
    );
  }
  await bumpConfigVersion();
  return getSheetConfigs(spreadsheetId);
}

async function addManualSheetConfig(spreadsheetId, sheetName, enabled = true) {
  await initDb();
  const name = String(sheetName || '').trim();
  if (!name) throw new Error('Sheet name is required.');
  await getPool().query(
    `INSERT INTO sheet_configs (spreadsheet_id, sheet_name, enabled, auto_discovered, last_status)
     VALUES (?, ?, ?, 0, 'Added manually')
     ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), auto_discovered = 0`,
    [spreadsheetId, name, enabled ? 1 : 0]
  );
  await bumpConfigVersion();
  return getSheetConfigs(spreadsheetId);
}

async function deleteSheetConfig(spreadsheetId, sheetName) {
  await initDb();
  await getPool().query(
    'DELETE FROM sheet_configs WHERE spreadsheet_id = ? AND sheet_name = ?',
    [spreadsheetId, String(sheetName || '')]
  );
  await bumpConfigVersion();
  return getSheetConfigs(spreadsheetId);
}

async function updateSheetSyncStats(spreadsheetId, statsList) {
  if (!statsList || !statsList.length) return;
  await initDb();
  const pool = getPool();
  for (const st of statsList) {
    await pool.query(
      `UPDATE sheet_configs
       SET last_row_count = ?, last_status = ?
       WHERE spreadsheet_id = ? AND LOWER(TRIM(sheet_name)) = LOWER(TRIM(?))`,
      [Number(st.rowCount) || 0, String(st.status || '').slice(0, 250), spreadsheetId, st.sheetName]
    );
  }
}

/* ==================== USERS & PERMISSIONS ==================== */

async function listUsers() {
  await initDb();
  const pool = getPool();
  const [users] = await pool.query(
    'SELECT id, name, email, role, is_active, created_at, updated_at FROM users ORDER BY role ASC, name ASC'
  );
  const [access] = await pool.query('SELECT user_id, sheet_name FROM user_sheet_access ORDER BY sheet_name ASC');
  const accessMap = {};
  access.forEach(a => {
    accessMap[a.user_id] = accessMap[a.user_id] || [];
    accessMap[a.user_id].push(a.sheet_name);
  });
  return users.map(u => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    isActive: !!u.is_active,
    allowedSheets: u.role === 'admin' ? [] : (accessMap[u.id] || []),
    createdAt: u.created_at,
    updatedAt: u.updated_at
  }));
}

async function getUserByEmail(email) {
  await initDb();
  const normEmail = String(email || '').trim().toLowerCase();
  if (!normEmail) return null;
  const [rows] = await getPool().query('SELECT * FROM users WHERE LOWER(email) = ? LIMIT 1', [normEmail]);
  if (!rows.length) return null;
  const u = rows[0];
  const [access] = await getPool().query('SELECT sheet_name FROM user_sheet_access WHERE user_id = ?', [u.id]);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    passwordHash: u.password_hash,
    role: u.role,
    isActive: !!u.is_active,
    allowedSheets: u.role === 'admin' ? [] : access.map(a => a.sheet_name)
  };
}

async function getUserById(id) {
  await initDb();
  const [rows] = await getPool().query(
    'SELECT id, name, email, role, is_active, created_at, updated_at FROM users WHERE id = ? LIMIT 1',
    [Number(id)]
  );
  if (!rows.length) return null;
  const u = rows[0];
  const [access] = await getPool().query('SELECT sheet_name FROM user_sheet_access WHERE user_id = ?', [u.id]);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    isActive: !!u.is_active,
    allowedSheets: u.role === 'admin' ? [] : access.map(a => a.sheet_name),
    createdAt: u.created_at,
    updatedAt: u.updated_at
  };
}

async function createUser({ name, email, password, role = 'user', isActive = true, allowedSheets = [] }) {
  await initDb();
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPass = String(password || '');
  const cleanRole = role === 'admin' ? 'admin' : 'user';
  if (!cleanName) throw new Error('Full name is required.');
  if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('A valid email address is required.');
  if (cleanPass.length < 6) throw new Error('Password must be at least 6 characters.');

  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [res] = await conn.query(
      'INSERT INTO users (name, email, password_hash, role, is_active) VALUES (?, ?, ?, ?, ?)',
      [cleanName, cleanEmail, hashPassword(cleanPass), cleanRole, isActive ? 1 : 0]
    );
    const userId = res.insertId;
    if (cleanRole !== 'admin' && Array.isArray(allowedSheets)) {
      const uniq = Array.from(new Set(allowedSheets.map(s => String(s).trim()).filter(Boolean)));
      for (const sh of uniq) {
        await conn.query('INSERT IGNORE INTO user_sheet_access (user_id, sheet_name) VALUES (?, ?)', [userId, sh]);
      }
    }
    await conn.commit();
    return getUserById(userId);
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') throw new Error('A user with this email already exists.');
    throw err;
  } finally {
    conn.release();
  }
}

async function updateUser(id, { name, email, password, role, isActive, allowedSheets }, actingUserId) {
  await initDb();
  const userId = Number(id);
  const existing = await getUserById(userId);
  if (!existing) throw new Error('User not found.');

  const cleanName = name !== undefined ? String(name).trim() : existing.name;
  const cleanEmail = email !== undefined ? String(email).trim().toLowerCase() : existing.email;
  const cleanRole = role !== undefined ? (role === 'admin' ? 'admin' : 'user') : existing.role;
  const cleanActive = isActive !== undefined ? !!isActive : existing.isActive;

  if (!cleanName) throw new Error('Full name cannot be empty.');
  if (!cleanEmail || !cleanEmail.includes('@')) throw new Error('Valid email is required.');

  // Safety guard: never allow removing/disabling the last active Admin
  if (existing.role === 'admin' && (cleanRole !== 'admin' || !cleanActive)) {
    const [admins] = await getPool().query("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?", [userId]);
    if (admins[0].cnt === 0) {
      throw new Error('Cannot demote or disable the only active Admin account.');
    }
    if (actingUserId && Number(actingUserId) === userId && !cleanActive) {
      throw new Error('You cannot disable your own active session account.');
    }
  }

  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    if (password && String(password).length > 0) {
      if (String(password).length < 6) throw new Error('New password must be at least 6 characters.');
      await conn.query(
        'UPDATE users SET name = ?, email = ?, password_hash = ?, role = ?, is_active = ? WHERE id = ?',
        [cleanName, cleanEmail, hashPassword(password), cleanRole, cleanActive ? 1 : 0, userId]
      );
    } else {
      await conn.query(
        'UPDATE users SET name = ?, email = ?, role = ?, is_active = ? WHERE id = ?',
        [cleanName, cleanEmail, cleanRole, cleanActive ? 1 : 0, userId]
      );
    }

    if (Array.isArray(allowedSheets)) {
      await conn.query('DELETE FROM user_sheet_access WHERE user_id = ?', [userId]);
      if (cleanRole !== 'admin') {
        const uniq = Array.from(new Set(allowedSheets.map(s => String(s).trim()).filter(Boolean)));
        for (const sh of uniq) {
          await conn.query('INSERT IGNORE INTO user_sheet_access (user_id, sheet_name) VALUES (?, ?)', [userId, sh]);
        }
      }
    }

    // If user was deactivated, revoke active sessions immediately
    if (!cleanActive) {
      await conn.query('DELETE FROM user_sessions WHERE user_id = ?', [userId]);
    }

    await conn.commit();
    return getUserById(userId);
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') throw new Error('Another user already uses this email.');
    throw err;
  } finally {
    conn.release();
  }
}

async function deleteUser(id, actingUserId) {
  await initDb();
  const userId = Number(id);
  if (actingUserId && Number(actingUserId) === userId) {
    throw new Error('You cannot delete your own account while logged in.');
  }
  const existing = await getUserById(userId);
  if (!existing) throw new Error('User not found.');
  if (existing.role === 'admin') {
    const [admins] = await getPool().query("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?", [userId]);
    if (admins[0].cnt === 0) throw new Error('Cannot delete the only active Admin account.');
  }
  // Personal links go with the user; links they shared stay available to everyone else
  await getPool().query("DELETE FROM custom_dashboards WHERE owner_id = ? AND visibility = 'private'", [userId]);
  await getPool().query('DELETE FROM users WHERE id = ?', [userId]);
  return { deleted: true };
}

/* ==================== CUSTOM DASHBOARD LINKS ==================== */

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function cleanDashboardInput({ name, url }) {
  const cleanName = String(name || '').replace(/\s+/g, ' ').trim();
  if (!cleanName) throw httpError(400, 'Dashboard name is required.');
  if (cleanName.length > 80) throw httpError(400, 'Dashboard name must be 80 characters or less.');
  let parsed;
  try { parsed = new URL(String(url || '').trim()); } catch (e) { parsed = null; }
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    throw httpError(400, 'Please enter a full link starting with https:// or http://');
  }
  if (parsed.href.length > 4000) throw httpError(400, 'This link is too long.');
  return { name: cleanName, url: parsed.href };
}

// Private links are visible only to their owner (not even to Admins).
// Shared links are visible to Admins, plus everyone ('all') or the chosen users ('selected').
async function listDashboards(user) {
  await initDb();
  const isAdmin = user.role === 'admin';
  const [rows] = await getPool().query(
    `SELECT d.id, d.owner_id, d.name, d.url, d.visibility
     FROM custom_dashboards d
     WHERE d.owner_id = ?
        OR d.visibility = 'all'
        OR (d.visibility = 'selected' AND (? = 1 OR EXISTS (
             SELECT 1 FROM custom_dashboard_access a WHERE a.dashboard_id = d.id AND a.user_id = ?)))
     ORDER BY (d.visibility = 'private') ASC, d.id ASC`,
    [user.id, isAdmin ? 1 : 0, user.id]
  );
  const usersByDash = {};
  if (isAdmin) {
    const [access] = await getPool().query('SELECT dashboard_id, user_id FROM custom_dashboard_access');
    access.forEach(a => { (usersByDash[a.dashboard_id] = usersByDash[a.dashboard_id] || []).push(a.user_id); });
  }
  return rows.map(r => {
    const item = {
      id: r.id,
      name: r.name,
      url: r.url,
      visibility: r.visibility,
      canEdit: r.visibility === 'private' ? r.owner_id === user.id : isAdmin
    };
    if (isAdmin && r.visibility === 'selected') item.userIds = usersByDash[r.id] || [];
    return item;
  });
}

async function getEditableDashboard(id, user) {
  const found = (await listDashboards(user)).find(d => d.id === Number(id));
  if (!found) throw httpError(404, 'Dashboard link not found.');
  if (!found.canEdit) throw httpError(403, 'Only an Admin can change shared dashboards.');
  return found;
}

async function saveDashboard(id, input, user) {
  await initDb();
  const existing = id ? await getEditableDashboard(id, user) : null;
  const { name, url } = cleanDashboardInput(input);
  const visibility = ['all', 'selected'].includes(input.visibility) ? input.visibility : 'private';
  if (visibility !== 'private' && user.role !== 'admin') {
    throw httpError(403, 'Only an Admin can share dashboards with other users.');
  }
  const userIds = visibility === 'selected' && Array.isArray(input.userIds)
    ? Array.from(new Set(input.userIds.map(Number).filter(n => Number.isInteger(n) && n > 0)))
    : [];
  if (visibility === 'selected' && !userIds.length) throw httpError(400, 'Please choose at least one user.');

  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    let dashId;
    if (existing) {
      dashId = existing.id;
      await conn.query('UPDATE custom_dashboards SET name = ?, url = ?, visibility = ? WHERE id = ?', [name, url, visibility, dashId]);
      // "Only me" means the person who chose it
      if (visibility === 'private') await conn.query('UPDATE custom_dashboards SET owner_id = ? WHERE id = ?', [user.id, dashId]);
      await conn.query('DELETE FROM custom_dashboard_access WHERE dashboard_id = ?', [dashId]);
    } else {
      const [res] = await conn.query(
        'INSERT INTO custom_dashboards (owner_id, name, url, visibility) VALUES (?, ?, ?, ?)',
        [user.id, name, url, visibility]
      );
      dashId = res.insertId;
    }
    if (userIds.length) {
      await conn.query(
        'INSERT INTO custom_dashboard_access (dashboard_id, user_id) SELECT ?, id FROM users WHERE id IN (?)',
        [dashId, userIds]
      );
    }
    await conn.commit();
    return dashId;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function deleteDashboard(id, user) {
  const existing = await getEditableDashboard(id, user);
  await getPool().query('DELETE FROM custom_dashboards WHERE id = ?', [existing.id]);
}

/* ==================== SESSIONS ==================== */

async function createSession(userId, ttlDays = 6) {
  await initDb();
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  await getPool().query(
    'INSERT INTO user_sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
    [token, Number(userId), expiresAt]
  );
  return { token, expiresAt };
}

async function getSessionUser(token) {
  if (!token || typeof token !== 'string') return null;
  await initDb();
  const [rows] = await getPool().query(
    `SELECT u.id, u.name, u.email, u.role, u.is_active, s.expires_at
     FROM user_sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires_at > NOW() AND u.is_active = 1
     LIMIT 1`,
    [token]
  );
  if (!rows.length) return null;
  const u = rows[0];
  const [access] = await getPool().query('SELECT sheet_name FROM user_sheet_access WHERE user_id = ? ORDER BY sheet_name ASC', [u.id]);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    isActive: true,
    allowedSheets: u.role === 'admin' ? [] : access.map(a => a.sheet_name)
  };
}

async function deleteSession(token) {
  if (!token) return;
  await initDb();
  await getPool().query('DELETE FROM user_sessions WHERE token = ?', [token]);
}

async function cleanupExpiredSessions() {
  try {
    if (!dbState.initialized) return;
    await getPool().query('DELETE FROM user_sessions WHERE expires_at <= NOW()');
  } catch (e) {}
}

module.exports = {
  initDb,
  getDbStatus,
  hashPassword,
  verifyPassword,
  getDbSettings,
  saveDbSettings,
  bumpConfigVersion,
  getSheetConfigs,
  syncSheetDiscovery,
  saveSheetConfigsBulk,
  addManualSheetConfig,
  deleteSheetConfig,
  updateSheetSyncStats,
  listUsers,
  getUserByEmail,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  listDashboards,
  saveDashboard,
  deleteDashboard,
  createSession,
  getSessionUser,
  deleteSession,
  cleanupExpiredSessions
};
