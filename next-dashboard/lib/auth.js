/**
 * Server-Side Session & Role-Based Sheet Access Control (RBAC)
 * - Uses HttpOnly cookie (docman_sid) backed by MySQL user_sessions table
 * - Filters lead data on the server BEFORE sending to any user's browser
 */
const crypto = require('crypto');
const db = require('./db');

const COOKIE_NAME = 'docman_sid';
const SESSION_DAYS = 6;

function parseCookies(req) {
  const raw = (req.headers && req.headers.cookie) || '';
  const out = {};
  raw.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function getSessionToken(req) {
  const cookies = parseCookies(req);
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME];
  const authHdr = (req.headers && req.headers.authorization) || '';
  if (authHdr.toLowerCase().startsWith('bearer ')) return authHdr.slice(7).trim();
  return '';
}

function setSessionCookie(res, token) {
  const maxAge = SESSION_DAYS * 24 * 60 * 60;
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

async function resolveRequestUser(req) {
  const token = getSessionToken(req);
  if (!token) return null;
  try {
    return await db.getSessionUser(token);
  } catch (e) {
    return null;
  }
}

async function requireAuth(req, res, next) {
  const user = await resolveRequestUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  req.user = user;
  next();
}

async function requireAdmin(req, res, next) {
  const user = await resolveRequestUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  if (user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  req.user = user;
  next();
}

/**
 * Filters the cached spreadsheet payload according to the logged-in user's permissions.
 * - Admins receive all enabled sheets.
 * - Regular users receive ONLY the sheet tabs explicitly assigned to them in user_sheet_access.
 */
function filterPayloadForUser(rawData, user, clientStamp) {
  if (!rawData || !user) return null;

  let sheets = Array.isArray(rawData.sheets) ? rawData.sheets : [];
  let scopeTag = 'admin';

  if (user.role !== 'admin') {
    const allowedNorm = new Set(
      (user.allowedSheets || []).map(s => String(s || '').trim().toLowerCase()).filter(Boolean)
    );
    sheets = sheets.filter(sh => allowedNorm.has(String(sh.name || '').trim().toLowerCase()));
    const scopeHash = crypto
      .createHash('sha1')
      .update(Array.from(allowedNorm).sort().join('|'))
      .digest('hex')
      .slice(0, 10);
    scopeTag = `u:${user.id}:${scopeHash}`;
  }

  const effectiveStamp = `${rawData.stamp || ''}:${scopeTag}`;

  if (clientStamp && clientStamp === effectiveStamp) {
    return { book: rawData.book, stamp: effectiveStamp, same: true };
  }

  return {
    book: rawData.book,
    stamp: effectiveStamp,
    same: false,
    sheets,
    cerr: rawData.cerr || ''
  };
}

module.exports = {
  COOKIE_NAME,
  SESSION_DAYS,
  getSessionToken,
  setSessionCookie,
  clearSessionCookie,
  resolveRequestUser,
  requireAuth,
  requireAdmin,
  filterPayloadForUser
};
