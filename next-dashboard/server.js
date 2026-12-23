/**
 * Standalone Node.js + Express.js Server for Sales Executive Dashboard
 * - MySQL/MariaDB persistence for Sheet Configurations, Users, Sessions & Per-Sheet RBAC
 * - Auto-discovers newly added Google Sheet tabs for Admins while keeping them restricted from regular users
 * - Built-in 1-click OAuth2 Google Login (/auth/google) + Service Account support
 * - Serves pre-filtered dashboard HTML from RAM in <15ms with strict server-side RBAC
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');
const db = require('./lib/db');
const auth = require('./lib/auth');
const {
  getCachedData,
  syncNow,
  getGoogleAuth,
  getOAuthConsentUrl,
  handleOAuthCallback,
  getHealthStatus,
  getSettings,
  updateSettings,
  addSheetToDb,
  removeSheetFromDb,
  fetchSpreadsheetTabs
} = require('./lib/sheets-engine');

const PORT = Number(process.env.PORT) || 3000;
const app = express();

app.use(compression());
app.use(express.json({ limit: '2mb' }));

/* ==================== GOOGLE OAUTH ROUTES ==================== */

app.get('/auth/google', (req, res) => {
  const url = getOAuthConsentUrl();
  if (!url) {
    return res.status(400).send('Please add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to next-dashboard/.env first, then restart the server.');
  }
  res.redirect(url);
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    if (!req.query.code) throw new Error('No OAuth code received from Google');
    await handleOAuthCallback(String(req.query.code));
    res.redirect('/');
  } catch (err) {
    res.status(500).send('Google OAuth Error: ' + err.message);
  }
});

/* ==================== USER AUTH ROUTES ==================== */

app.post('/api/auth/login', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Please enter both email and password.' });
    }
    const user = await db.getUserByEmail(email);
    if (!user || !db.verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (!user.isActive) {
      return res.status(403).json({ error: 'Your account has been disabled. Please contact your administrator.' });
    }
    const sess = await db.createSession(user.id, auth.SESSION_DAYS);
    auth.setSessionCookie(res, sess.token);
    res.json({
      ok: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        allowedSheets: user.allowedSheets
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Login failed: ' + err.message });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const token = auth.getSessionToken(req);
    if (token) await db.deleteSession(token);
  } catch (e) {}
  auth.clearSessionCookie(res);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true });
});

app.get('/api/auth/me', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = await auth.resolveRequestUser(req);
  if (!user) return res.json({ authenticated: false, user: null });
  res.json({ authenticated: true, user });
});

/* ==================== PROTECTED LEADS DATA API ==================== */

// Live Polling REST API (<5ms from RAM, strictly filtered per user's assigned sheets)
app.get('/api/leads', auth.requireAuth, async (req, res) => {
  try {
    const rawData = await getCachedData('');
    const filtered = auth.filterPayloadForUser(rawData, req.user, String(req.query.stamp || ''));
    res.setHeader('Cache-Control', 'no-store');
    res.json(filtered);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Real-Time Health & Diagnostic Check
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const health = getHealthStatus();
  res.status(health.status === 'healthy' ? 200 : 503).json(health);
});

/* ==================== ADMIN SETTINGS & SHEET CONFIG APIs ==================== */

app.get('/api/settings', auth.requireAdmin, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const settings = await getSettings();
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings/tabs', auth.requireAdmin, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const { spreadsheetId } = req.body || {};
    const result = await fetchSpreadsheetTabs(spreadsheetId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/settings', auth.requireAdmin, async (req, res) => {
  try {
    const updated = await updateSettings(req.body || {});
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, settings: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings/sheets', auth.requireAdmin, async (req, res) => {
  try {
    const { sheetName, enabled } = req.body || {};
    const updated = await addSheetToDb(sheetName, enabled !== false);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, settings: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/settings/sheets', auth.requireAdmin, async (req, res) => {
  try {
    const sheetName = (req.body && req.body.sheetName) || req.query.sheetName;
    const updated = await removeSheetFromDb(sheetName);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, settings: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ==================== ADMIN USER MANAGEMENT APIs ==================== */

app.get('/api/users', auth.requireAdmin, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const users = await db.listUsers();
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', auth.requireAdmin, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const user = await db.createUser(req.body || {});
    res.status(201).json({ ok: true, user });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/users/:id', auth.requireAdmin, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const user = await db.updateUser(req.params.id, req.body || {}, req.user.id);
    res.json({ ok: true, user });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/users/:id', auth.requireAdmin, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    await db.deleteUser(req.params.id, req.user.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ==================== CUSTOM DASHBOARD LINKS ==================== */

// Runs the change (if any), then returns the user's up-to-date list of links
function dashboardRoute(action) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const id = action ? await action(req) : undefined;
      res.json({ ok: true, id, dashboards: await db.listDashboards(req.user) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  };
}

app.get('/api/dashboards', auth.requireAuth, dashboardRoute());
app.post('/api/dashboards', auth.requireAuth, dashboardRoute(req => db.saveDashboard(null, req.body || {}, req.user)));
app.put('/api/dashboards/:id', auth.requireAuth, dashboardRoute(req => db.saveDashboard(req.params.id, req.body || {}, req.user)));
app.delete('/api/dashboards/:id', auth.requireAuth, dashboardRoute(req => db.deleteDashboard(req.params.id, req.user)));

/* ==================== INSTANT SYNC WEBHOOK ==================== */

app.all('/api/sync', async (req, res) => {
  try {
    await syncNow(true);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, health: getHealthStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ==================== MAIN DASHBOARD ROUTE ==================== */

function resolveHtmlPath() {
  const candidates = [
    path.join(__dirname, '..', 'Index.html'),
    path.join(__dirname, 'Index.html'),
    path.resolve(process.cwd(), 'Index.html'),
    path.resolve(process.cwd(), '..', 'Index.html')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(__dirname, '..', 'Index.html');
}

app.get('/', async (req, res) => {
  try {
    const authState = getGoogleAuth();
    if (!authState.ready && authState.mode === 'oauth2_needs_consent') {
      return res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Connect Google Sheet</title>
        <style>body{font:15px system-ui,sans-serif;background:#072a44;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
        .box{background:#fff;color:#0f172a;padding:32px;border-radius:20px;max-width:440px;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,.35)}
        a.btn{display:inline-block;margin-top:16px;padding:12px 24px;background:#0284c7;color:#fff;text-decoration:none;font-weight:700;border-radius:12px}</style></head>
        <body><div class="box"><h2>Connect Google Sheets &amp; Drive</h2>
        <p>Click below once to authorize your Google account. The server will save your refresh token automatically so the dashboard runs 24/7 on its own.</p>
        <a class="btn" href="/auth/google">Sign in with Google &rarr;</a></div></body></html>`);
    }

    const htmlPath = resolveHtmlPath();
    let html = fs.readFileSync(htmlPath, 'utf8');

    const user = await auth.resolveRequestUser(req);
    let initData = null;
    if (user) {
      const rawData = await getCachedData('');
      initData = auth.filterPayloadForUser(rawData, user, '');
    }

    const safeInit = JSON.stringify(initData).replace(/<\//g, '<\\/');
    const safeUser = JSON.stringify(user).replace(/<\//g, '<\\/');
    const bootScript = `window.__SERVER_AUTH__ = true; window.__USER__ = ${safeUser}; window.__INIT__ = ${safeInit};`;
    html = html.replace('/*__INIT_DATA__*/', bootScript);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(html);
  } catch (err) {
    res.status(500).send('Dashboard Error: ' + err.message);
  }
});

app.listen(PORT, async () => {
  console.log(`\n🚀 Sales Executive Dashboard running at: http://localhost:${PORT}`);
  try {
    await db.initDb();
    const st = db.getDbStatus();
    console.log(`🗄️  MySQL connected: ${st.database} @ ${st.host}`);
  } catch (err) {
    console.error(`❌ MySQL connection failed: ${err.message}`);
    console.error(`   Check DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME in next-dashboard/.env`);
  }

  const authState = getGoogleAuth();
  if (authState.mode === 'oauth2_needs_consent') {
    console.log(`🔑 First-time OAuth setup: Open http://localhost:${PORT}/auth/google in your browser to connect your Google account.\n`);
  } else if (!authState.ready) {
    console.log(`⚠️  Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to next-dashboard/.env and restart.\n`);
  } else {
    syncNow().catch(() => {});
  }
});
