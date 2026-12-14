// Wach standalone server — Node.js.
// Permanent data: set DATABASE_URL to an external Postgres (e.g. free Neon)
// and all accounts/messages live there forever, even on free Render whose
// disk is wiped on spin-down. Without DATABASE_URL it falls back to a local
// SQLite file (fine for local dev / a persistent disk).
// Run locally: node server.js (PORT env, default 8787). On Vercel this file
// is a serverless function (see vercel.json): it exports the server and
// only listens when run directly.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const USE_PG = !!process.env.DATABASE_URL;
let pool = null;
let sqlite = null;
if (USE_PG) {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Neon/Render Postgres require TLS; accept their managed certificates.
    ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
    max: process.env.VERCEL ? 1 : 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  });
  // Managed Postgres (Neon) drops idle connections; never let that crash us.
  pool.on('error', e => console.error('Postgres pool error (reconnecting):', e.message));
} else {
  const { DatabaseSync } = require('node:sqlite');
  const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp' : __dirname); // Vercel FS is read-only except /tmp; SQLite there is ephemeral — use DATABASE_URL (Neon) for permanent data
  fs.mkdirSync(DATA_DIR, { recursive: true });
  sqlite = new DatabaseSync(path.join(DATA_DIR, 'wach.db'));
}

const SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE, google_sub TEXT UNIQUE,
  username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
  photo TEXT DEFAULT '', lang TEXT DEFAULT 'ary',
  pass_hash TEXT DEFAULT '', is_admin INTEGER DEFAULT 0,
  ai_consent INTEGER DEFAULT 0, auto_translate INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL,
  text TEXT DEFAULT '', type TEXT DEFAULT 'text', audio TEXT DEFAULT '', transcript TEXT DEFAULT '',
  read_at INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS groups_tbl(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, owner_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS group_members(group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(group_id,user_id));
CREATE TABLE IF NOT EXISTS group_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL, from_id INTEGER NOT NULL,
  text TEXT DEFAULT '', type TEXT DEFAULT 'text', audio TEXT DEFAULT '', transcript TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS statuses(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, text TEXT DEFAULT '', image TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY AUTOINCREMENT, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, kind TEXT DEFAULT 'voice', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(from_id,to_id,id);
CREATE INDEX IF NOT EXISTS idx_gmsg ON group_messages(group_id,id);
`;
const SCHEMA_PG = `
CREATE TABLE IF NOT EXISTS users(
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE, google_sub TEXT UNIQUE,
  username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
  photo TEXT DEFAULT '', lang TEXT DEFAULT 'ary',
  pass_hash TEXT DEFAULT '', is_admin INTEGER DEFAULT 0,
  ai_consent INTEGER DEFAULT 0, auto_translate INTEGER DEFAULT 0,
  created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
  id SERIAL PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL,
  text TEXT DEFAULT '', type TEXT DEFAULT 'text', audio TEXT DEFAULT '', transcript TEXT DEFAULT '',
  read_at BIGINT DEFAULT 0, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS groups_tbl(id SERIAL PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL, created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS group_members(group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(group_id,user_id));
CREATE TABLE IF NOT EXISTS group_messages(
  id SERIAL PRIMARY KEY, group_id INTEGER NOT NULL, from_id INTEGER NOT NULL,
  text TEXT DEFAULT '', type TEXT DEFAULT 'text', audio TEXT DEFAULT '', transcript TEXT DEFAULT '', created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS statuses(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, text TEXT DEFAULT '', image TEXT DEFAULT '', created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS calls(id SERIAL PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, kind TEXT DEFAULT 'voice', created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(from_id,to_id,id);
CREATE INDEX IF NOT EXISTS idx_gmsg ON group_messages(group_id,id);
`;

// Translate the SQLite-flavoured SQL used below into Postgres dialect.
function toPg(sql) {
  let s = sql;
  s = s.replace(/([A-Za-z_][\w.]*)=\? COLLATE NOCASE/g, 'LOWER($1)=LOWER(?)');
  s = s.replace(/ LIKE /g, ' ILIKE ');
  if (/^\s*INSERT OR IGNORE INTO/i.test(s)) {
    s = s.replace(/INSERT OR IGNORE INTO/i, 'INSERT INTO') + ' ON CONFLICT DO NOTHING';
  }
  let i = 0;
  s = s.replace(/\?/g, () => '$' + (++i));
  return s;
}
const NUM_KEYS = new Set(['id','from_id','to_id','user_id','owner_id','group_id','created_at','read_at',
  'last_at','unread','members','c','is_admin','ai_consent','auto_translate']);
function fixRow(r) {
  if (!r) return r;
  for (const k of Object.keys(r)) {
    if (NUM_KEYS.has(k) && typeof r[k] === 'string' && /^-?\d+$/.test(r[k])) r[k] = Number(r[k]);
  }
  return r;
}
async function all(sql, ...params) {
  if (pool) { const r = await pool.query(toPg(sql), params); return r.rows.map(fixRow); }
  return sqlite.prepare(sql).all(...params);
}
async function get(sql, ...params) {
  const rows = await all(sql, ...params);
  return rows[0];
}
const ID_TABLES = /^\s*INSERT(?: OR IGNORE)? INTO (users|messages|groups_tbl|group_messages|statuses|calls)\b/i;
async function run(sql, ...params) {
  if (pool) {
    let s = toPg(sql);
    const wantId = ID_TABLES.test(sql);
    if (wantId) s += ' RETURNING id';
    const r = await pool.query(s, params);
    return { lastInsertRowid: wantId && r.rows[0] ? Number(r.rows[0].id) : 0 };
  }
  const info = sqlite.prepare(sql).run(...params);
  return { lastInsertRowid: Number(info.lastInsertRowid) };
}
async function initDb() {
  if (pool) await pool.query(SCHEMA_PG); else sqlite.exec(SCHEMA_SQLITE);
  if (process.env.GOOGLE_CLIENT_ID) {
    await run("INSERT INTO config(key,value) VALUES('google_client_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      process.env.GOOGLE_CLIENT_ID);
  }
  console.log('Wach database: ' + (USE_PG ? 'Postgres (DATABASE_URL, permanent)' : 'local SQLite file'));
}
const now = () => Date.now();
const uid = () => crypto.randomBytes(32).toString('hex');
function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + h;
}
function checkPass(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, h] = stored.split(':');
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex'));
}
const pub = u => u && ({ id: u.id, email: u.email, username: u.username, displayName: u.display_name,
  photo: u.photo, lang: u.lang, isAdmin: !!u.is_admin, aiConsent: !!u.ai_consent, autoTranslate: !!u.auto_translate });
async function makeSession(userId) {
  const t = uid();
  await run('INSERT INTO sessions(token,user_id,created_at) VALUES(?,?,?)', t, userId, now());
  return t;
}
async function authUser(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!t) return null;
  return await get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?', t) || null;
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 12 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
const validUsername = u => /^[a-zA-Z0-9_]{3,24}$/.test(u || '');
async function verifyGoogle(credential) {
  const row = await get("SELECT value FROM config WHERE key='google_client_id'");
  if (!row || !row.value) throw new Error('Google sign-in is not configured yet. The owner must add the Client ID in Developer settings.');
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
  const j = await r.json();
  if (!r.ok || j.aud !== row.value || !j.sub) throw new Error('Invalid Google token');
  return j; // sub, email, name, picture, email_verified
}
// ---- Translation (MyMemory free API) ----
const LANG_MAP = { ary: 'ar', darija: 'ar', ar: 'ar', en: 'en', fr: 'fr', es: 'es', pt: 'pt', de: 'de', it: 'it',
  tr: 'tr', zh: 'zh-CN', ja: 'ja', ko: 'ko', hi: 'hi', ur: 'ur', ru: 'ru', id: 'id', sw: 'sw', nl: 'nl',
  arz: 'ar', 'ar-EG': 'ar', 'ar-SA': 'ar', 'ar-LB': 'ar', tzm: 'ar' };
async function translateText(text, from, to) {
  const src = from && from !== 'auto' ? (LANG_MAP[from] || from) : 'autodetect';
  const dst = LANG_MAP[to] || to || 'en';
  if (src === dst) return { translated: text, from: src, to: dst };
  const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text.slice(0, 480)) +
    '&langpair=' + encodeURIComponent(src + '|' + dst) +
    (process.env.MYMEMORY_EMAIL ? '&de=' + encodeURIComponent(process.env.MYMEMORY_EMAIL) : '');
  const r = await fetch(url, { headers: { 'User-Agent': 'Wach/1.0' } });
  const j = await r.json().catch(() => null);
  const t = j && j.responseData && j.responseData.translatedText;
  if (!t || /MYMEMORY WARNING/i.test(t) || Number(j.responseStatus) === 429) {
    // Optional self-hosted LibreTranslate fallback: LIBRETRANSLATE_URL=https://...
    if (process.env.LIBRETRANSLATE_URL) {
      const lr = await fetch(process.env.LIBRETRANSLATE_URL.replace(/\/$/, '') + '/translate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: text, source: src === 'autodetect' ? 'auto' : src, target: dst }) });
      const lj = await lr.json().catch(() => null);
      if (lj && lj.translatedText) return { translated: lj.translatedText, from: src, to: dst };
    }
    throw new Error('Free translation quota reached for today on this server. It resets within 24 hours; set MYMEMORY_EMAIL or an AI key for higher limits.');
  }
  return { translated: t, from: src, to: dst };
}
// ---- WACH AI: optional external key, otherwise honest rule-based helpers ----
async function aiAssist(action, text, lang) {
  const key = process.env.AI_API_KEY;
  if (key) {
    const base = process.env.AI_BASE_URL || 'https://api.openai.com/v1';
    const model = process.env.AI_MODEL || 'gpt-4o-mini';
    const prompts = {
      explain: 'Explain this message simply, including slang, tone and meaning. Reply in ' + (lang || 'the same language') + ':\n',
      improve: 'Improve this message, keep its language and meaning, return only the improved text:\n',
      shorter: 'Make this message shorter, keep its language, return only the text:\n',
      formal: 'Rewrite formally, keep its language, return only the text:\n',
      friendly: 'Rewrite in a friendly tone, keep its language, return only the text:\n',
      summarize: 'Summarize this conversation briefly:\n',
      reply: 'Suggest 3 short replies to this message, one per line:\n',
      ask: ''
    };
    const r = await fetch(base + '/chat/completions', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: 'You are WACH AI, a communication assistant inside the Wach messenger.' },
        { role: 'user', content: (prompts[action] || '') + text }] }) });
    const j = await r.json();
    const out = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!out) throw new Error('AI service error');
    return { result: out.trim(), engine: 'external-ai' };
  }
  // Rule-based fallback — labelled honestly, no fake AI claims.
  const t = (text || '').trim();
  const words = t.split(/\s+/).filter(Boolean);
  let result;
  switch (action) {
    case 'improve': {
      result = t.replace(/\s+/g, ' ');
      if (result) result = result[0].toUpperCase() + result.slice(1);
      if (result && !/[.!?…]$/.test(result)) result += '.';
      break; }
    case 'shorter': result = words.slice(0, Math.max(3, Math.ceil(words.length / 2))).join(' '); break;
    case 'formal': result = 'Hello, ' + t.replace(/!+$/g, '.'); break;
    case 'friendly': result = t.replace(/\.?$/, ' 😊'); break;
    case 'summarize': {
      const lines = t.split('\n').filter(Boolean);
      result = 'Summary (' + lines.length + ' messages): ' + lines.slice(-3).join(' / ').slice(0, 300); break; }
    case 'reply': result = 'Okay 👍\nSounds good!\nLet me check and get back to you.'; break;
    case 'explain': result = 'Message: "' + t + '" — ' + words.length + ' words. ' +
      (/[?؟]$/.test(t) ? 'It is phrased as a question. ' : '') +
      (/!/.test(t) ? 'The exclamation suggests emphasis or excitement. ' : '') +
      'Use Translate for a full translation into your language.'; break;
    default: result = 'WACH AI (basic mode): I can translate, explain, improve, shorten and summarize messages. ' +
      'For full AI answers, the owner can add an AI API key on the server.';
  }
  return { result, engine: 'basic-rules' };
}

// ---- API ----
async function api(req, res, url) {
  const p = url.pathname;
  const body = req.method === 'POST' ? await readBody(req) : {};
  const me = await authUser(req);
  const needAuth = () => { if (!me) { send(res, 401, { error: 'Please log in' }); return true; } return false; };

  if (p === '/api/config') {
    const row = await get("SELECT value FROM config WHERE key='google_client_id'");
    return send(res, 200, { googleClientId: row ? row.value : '', aiEngine: process.env.AI_API_KEY ? 'external-ai' : 'basic-rules' });
  }
  if (p === '/api/username-available') {
    const u = (url.searchParams.get('u') || '').trim();
    if (!validUsername(u)) return send(res, 200, { available: false, reason: '3-24 letters, numbers or _' });
    const taken = await get('SELECT id FROM users WHERE username=? COLLATE NOCASE', u);
    return send(res, 200, { available: !taken });
  }
  if (p === '/api/signup' && req.method === 'POST') {
    const { email, password, username, displayName, lang, photo } = body;
    if (!email || !/.+@.+\..+/.test(email)) return send(res, 400, { error: 'Valid email required' });
    if (!password || password.length < 6) return send(res, 400, { error: 'Password must be at least 6 characters' });
    if (!validUsername(username)) return send(res, 400, { error: 'Username: 3-24 letters, numbers or _' });
    if (!displayName) return send(res, 400, { error: 'Display name required' });
    if (await get('SELECT id FROM users WHERE email=? COLLATE NOCASE', email)) return send(res, 409, { error: 'Email already registered. Log in instead.' });
    if (await get('SELECT id FROM users WHERE username=? COLLATE NOCASE', username)) return send(res, 409, { error: 'Username taken' });
    const count = Number((await get('SELECT COUNT(*) c FROM users')).c);
    const info = await run('INSERT INTO users(email,username,display_name,photo,lang,pass_hash,is_admin,created_at) VALUES(?,?,?,?,?,?,?,?)', email.toLowerCase(), username, displayName, (photo || '').slice(0, 2000000), lang || 'ary', hashPass(password), count === 0 ? 1 : 0, now());
    const user = await get('SELECT * FROM users WHERE id=?', info.lastInsertRowid);
    return send(res, 200, { token: await makeSession(user.id), user: pub(user) });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const { identifier, password } = body;
    const user = await get('SELECT * FROM users WHERE email=? COLLATE NOCASE OR username=? COLLATE NOCASE', identifier || '', identifier || '');
    if (!user || !checkPass(password || '', user.pass_hash)) return send(res, 401, { error: 'Wrong email/username or password' });
    return send(res, 200, { token: await makeSession(user.id), user: pub(user) });
  }
  if (p === '/api/google' && req.method === 'POST') {
    try {
      const g = await verifyGoogle(body.credential || '');
      let user = await get('SELECT * FROM users WHERE google_sub=?', g.sub) ||
                 (g.email && await get('SELECT * FROM users WHERE email=? COLLATE NOCASE', g.email));
      if (user) {
        if (!user.google_sub) await run('UPDATE users SET google_sub=? WHERE id=?', g.sub, user.id);
        return send(res, 200, { token: await makeSession(user.id), user: pub(user) });
      }
      return send(res, 200, { needsProfile: true, google: { email: g.email || '', name: g.name || '', picture: g.picture || '' } });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (p === '/api/google/complete' && req.method === 'POST') {
    try {
      const g = await verifyGoogle(body.credential || '');
      const { username, displayName, lang, photo } = body;
      if (!validUsername(username)) return send(res, 400, { error: 'Username: 3-24 letters, numbers or _' });
      if (await get('SELECT id FROM users WHERE username=? COLLATE NOCASE', username)) return send(res, 409, { error: 'Username taken' });
      const count = Number((await get('SELECT COUNT(*) c FROM users')).c);
      const info = await run('INSERT INTO users(email,google_sub,username,display_name,photo,lang,is_admin,created_at) VALUES(?,?,?,?,?,?,?,?)', (g.email || '').toLowerCase() || null, g.sub, username, displayName || g.name || username,
             (photo || g.picture || '').slice(0, 2000000), lang || 'ary', count === 0 ? 1 : 0, now());
      const user = await get('SELECT * FROM users WHERE id=?', info.lastInsertRowid);
      return send(res, 200, { token: await makeSession(user.id), user: pub(user) });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }
  if (needAuth()) return;
  if (p === '/api/me') return send(res, 200, { user: pub(me) });
  if (p === '/api/logout' && req.method === 'POST') {
    await run('DELETE FROM sessions WHERE token=?', (req.headers.authorization || '').slice(7));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/profile' && req.method === 'POST') {
    await run('UPDATE users SET display_name=?, photo=?, lang=?, ai_consent=?, auto_translate=? WHERE id=?', body.displayName || me.display_name, body.photo !== undefined ? String(body.photo).slice(0, 2000000) : me.photo,
           body.lang || me.lang, body.aiConsent ? 1 : 0, body.autoTranslate ? 1 : 0, me.id);
    return send(res, 200, { user: pub(await get('SELECT * FROM users WHERE id=?', me.id)) });
  }
  if (p === '/api/config/google' && req.method === 'POST') {
    if (!me.is_admin) return send(res, 403, { error: 'Only the app owner (first account) can change developer settings' });
    const cid = String(body.clientId || '').trim();
    if (cid && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(cid)) return send(res, 400, { error: 'That does not look like a Google OAuth Client ID' });
    await run("INSERT INTO config(key,value) VALUES('google_client_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", cid);
    return send(res, 200, { ok: true, googleClientId: cid });
  }
  if (p === '/api/users/search') {
    const q = '%' + (url.searchParams.get('q') || '').trim() + '%';
    const rows = await all('SELECT * FROM users WHERE id<>? AND (username LIKE ? OR display_name LIKE ?) ORDER BY username LIMIT 30', me.id, q, q);
    return send(res, 200, { users: rows.map(pub) });
  }
  if (p === '/api/chats') {
    const rows = await all(`
      SELECT u.*, (SELECT text FROM messages m WHERE (m.from_id=u.id AND m.to_id=?) OR (m.from_id=? AND m.to_id=u.id) ORDER BY m.id DESC LIMIT 1) last_text,
      (SELECT type FROM messages m WHERE (m.from_id=u.id AND m.to_id=?) OR (m.from_id=? AND m.to_id=u.id) ORDER BY m.id DESC LIMIT 1) last_type,
      (SELECT MAX(created_at) FROM messages m WHERE (m.from_id=u.id AND m.to_id=?) OR (m.from_id=? AND m.to_id=u.id)) last_at,
      (SELECT COUNT(*) FROM messages m WHERE m.from_id=u.id AND m.to_id=? AND m.read_at=0) unread
      FROM users u WHERE u.id<>? AND EXISTS(SELECT 1 FROM messages m WHERE (m.from_id=u.id AND m.to_id=?) OR (m.from_id=? AND m.to_id=u.id))
      ORDER BY last_at DESC`, me.id, me.id, me.id, me.id, me.id, me.id, me.id, me.id, me.id, me.id);
    return send(res, 200, { chats: rows.map(r => ({ user: pub(r), lastText: r.last_type === 'voice' ? '🎤 Voice message' : (r.last_text || ''),
      lastAt: r.last_at, unread: r.unread })) });
  }
  if (p === '/api/messages' && req.method === 'GET') {
    const other = await get('SELECT * FROM users WHERE username=? COLLATE NOCASE', url.searchParams.get('with') || '');
    if (!other) return send(res, 404, { error: 'User not found' });
    const rows = await all('SELECT * FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id ASC LIMIT 500', me.id, other.id, other.id, me.id);
    await run('UPDATE messages SET read_at=? WHERE from_id=? AND to_id=? AND read_at=0', now(), other.id, me.id);
    return send(res, 200, { with: pub(other), messages: rows.map(m => ({ id: m.id, mine: m.from_id === me.id, text: m.text,
      type: m.type, audio: m.audio, transcript: m.transcript, read: !!m.read_at, at: m.created_at })) });
  }
  if (p === '/api/messages' && req.method === 'POST') {
    const other = await get('SELECT * FROM users WHERE username=? COLLATE NOCASE', body.to || '');
    if (!other) return send(res, 404, { error: 'User not found' });
    const type = body.type === 'voice' ? 'voice' : 'text';
    if (type === 'text' && !String(body.text || '').trim()) return send(res, 400, { error: 'Empty message' });
    if (type === 'voice' && !body.audio) return send(res, 400, { error: 'No audio' });
    const info = await run('INSERT INTO messages(from_id,to_id,text,type,audio,transcript,created_at) VALUES(?,?,?,?,?,?,?)', me.id, other.id, String(body.text || '').slice(0, 4000), type,
           type === 'voice' ? String(body.audio).slice(0, 8000000) : '', String(body.transcript || '').slice(0, 2000), now());
    return send(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
  }
  if (p === '/api/groups' && req.method === 'GET') {
    const rows = await all(`SELECT g.*, (SELECT COUNT(*) FROM group_members WHERE group_id=g.id) members,
      (SELECT text FROM group_messages WHERE group_id=g.id ORDER BY id DESC LIMIT 1) last_text,
      (SELECT MAX(created_at) FROM group_messages WHERE group_id=g.id) last_at
      FROM groups_tbl g JOIN group_members gm ON gm.group_id=g.id WHERE gm.user_id=?
      ORDER BY COALESCE((SELECT MAX(created_at) FROM group_messages WHERE group_id=g.id), g.created_at) DESC`, me.id);
    return send(res, 200, { groups: rows.map(g => ({ id: g.id, name: g.name, members: g.members, lastText: g.last_text || '', lastAt: g.last_at || g.created_at })) });
  }
  if (p === '/api/groups' && req.method === 'POST') {
    if (!String(body.name || '').trim()) return send(res, 400, { error: 'Group name required' });
    const info = await run('INSERT INTO groups_tbl(name,owner_id,created_at) VALUES(?,?,?)', body.name.trim(), me.id, now());
    const gid = Number(info.lastInsertRowid);
    const addMember = (gid, uid2) => run('INSERT OR IGNORE INTO group_members(group_id,user_id) VALUES(?,?)', gid, uid2);
    await addMember(gid, me.id);
    for (const uname of (body.members || [])) {
      const u = await get('SELECT id FROM users WHERE username=? COLLATE NOCASE', uname);
      if (u) await addMember(gid, u.id);
    }
    return send(res, 200, { ok: true, id: gid });
  }
  const gm = p.match(/^\/api\/groups\/(\d+)\/messages$/);
  if (gm) {
    const gid = Number(gm[1]);
    const member = await get('SELECT 1 FROM group_members WHERE group_id=? AND user_id=?', gid, me.id);
    if (!member) return send(res, 403, { error: 'Not a member of this group' });
    if (req.method === 'GET') {
      const rows = await all(`SELECT m.*, u.username, u.display_name FROM group_messages m JOIN users u ON u.id=m.from_id
        WHERE m.group_id=? ORDER BY m.id ASC LIMIT 500`, gid);
      const g = await get('SELECT * FROM groups_tbl WHERE id=?', gid);
      const members = await all('SELECT u.* FROM group_members gm JOIN users u ON u.id=gm.user_id WHERE gm.group_id=?', gid);
      return send(res, 200, { group: { id: g.id, name: g.name }, members: members.map(pub),
        messages: rows.map(m => ({ id: m.id, mine: m.from_id === me.id, from: m.display_name, username: m.username,
          text: m.text, type: m.type, audio: m.audio, transcript: m.transcript, at: m.created_at })) });
    }
    if (req.method === 'POST') {
      const type = body.type === 'voice' ? 'voice' : 'text';
      if (type === 'text' && !String(body.text || '').trim()) return send(res, 400, { error: 'Empty message' });
      const info = await run('INSERT INTO group_messages(group_id,from_id,text,type,audio,transcript,created_at) VALUES(?,?,?,?,?,?,?)', gid, me.id, String(body.text || '').slice(0, 4000), type,
             type === 'voice' ? String(body.audio || '').slice(0, 8000000) : '', String(body.transcript || '').slice(0, 2000), now());
      return send(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
    }
  }
  if (p === '/api/status' && req.method === 'GET') {
    const rows = await all(`SELECT s.*, u.username, u.display_name, u.photo FROM statuses s JOIN users u ON u.id=s.user_id
      WHERE s.created_at > ? ORDER BY s.created_at DESC LIMIT 100`, now() - 24 * 3600 * 1000);
    return send(res, 200, { statuses: rows.map(s => ({ id: s.id, text: s.text, image: s.image, at: s.created_at,
      user: { username: s.username, displayName: s.display_name, photo: s.photo } })) });
  }
  if (p === '/api/status' && req.method === 'POST') {
    if (!String(body.text || '').trim() && !body.image) return send(res, 400, { error: 'Empty status' });
    await run('INSERT INTO statuses(user_id,text,image,created_at) VALUES(?,?,?,?)', me.id, String(body.text || '').slice(0, 500), String(body.image || '').slice(0, 2000000), now());
    return send(res, 200, { ok: true });
  }
  if (p === '/api/calls' && req.method === 'GET') {
    const rows = await all(`SELECT c.*, fu.username from_user, fu.display_name from_name, tu.username to_user, tu.display_name to_name
      FROM calls c JOIN users fu ON fu.id=c.from_id JOIN users tu ON tu.id=c.to_id
      WHERE c.from_id=? OR c.to_id=? ORDER BY c.id DESC LIMIT 50`, me.id, me.id);
    return send(res, 200, { calls: rows.map(c => ({ id: c.id, kind: c.kind, at: c.created_at, outgoing: c.from_id === me.id,
      other: c.from_id === me.id ? { username: c.to_user, displayName: c.to_name } : { username: c.from_user, displayName: c.from_name } })) });
  }
  if (p === '/api/calls' && req.method === 'POST') {
    const other = await get('SELECT * FROM users WHERE username=? COLLATE NOCASE', body.to || '');
    if (!other) return send(res, 404, { error: 'User not found' });
    await run('INSERT INTO calls(from_id,to_id,kind,created_at) VALUES(?,?,?,?)', me.id, other.id, body.kind === 'video' ? 'video' : 'voice', now());
    return send(res, 200, { ok: true, note: 'Call logged. Live voice/video connects in a later stage (WebRTC).' });
  }
  if (p === '/api/translate' && req.method === 'POST') {
    if (!me.ai_consent && body.consent !== true) return send(res, 403, { error: 'WACH AI is off. Turn it on to use translation.', code: 'AI_CONSENT' });
    try { return send(res, 200, await translateText(String(body.text || ''), body.from || 'auto', body.to || me.lang)); }
    catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (p === '/api/ai' && req.method === 'POST') {
    if (!me.ai_consent && body.consent !== true) return send(res, 403, { error: 'WACH AI is off. Turn it on first.', code: 'AI_CONSENT' });
    try { return send(res, 200, await aiAssist(body.action || 'ask', String(body.text || ''), body.lang || me.lang)); }
    catch (e) { return send(res, 502, { error: e.message }); }
  }
  return send(res, 404, { error: 'Not found' });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
let dbReady = null;
function ensureDb() {
  if (!dbReady) dbReady = initDb().catch(e => { dbReady = null; throw e; });
  return dbReady;
}
async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') return send(res, 200, { ok: true });
    if (url.pathname.startsWith('/api/')) { await ensureDb(); return await api(req, res, url); }
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    // Flat-upload friendly: files may sit in public/ OR at the repo root
    // (uploading a folder from a phone often flattens it). Try both.
    const roots = [path.join(__dirname, 'public'), __dirname];
    let full = null;
    for (const root of roots) {
      const cand = path.join(root, path.normalize(file));
      if (cand.startsWith(root) && fs.existsSync(cand) && !fs.statSync(cand).isDirectory()) { full = cand; break; }
    }
    if (!full) {
      // SPA fallback
      const idx = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
        ? path.join(__dirname, 'public', 'index.html') : path.join(__dirname, 'index.html');
      res.writeHead(200, { 'Content-Type': MIME['.html'] }); return res.end(fs.readFileSync(idx));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': file === '/index.html' ? 'no-cache' : 'public, max-age=86400' });
    res.end(fs.readFileSync(full));
  } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
}
const server = http.createServer(handler);
// Vercel serverless: export the server/handler; never listen there.
// Local direct run (node server.js) still listens as before.
if (require.main === module) {
  ensureDb().then(() => {
    server.listen(PORT, () => console.log('Wach server listening on http://0.0.0.0:' + PORT));
  }).catch(e => { console.error('Database init failed:', e.message); process.exit(1); });
}
module.exports = server;
module.exports.handler = handler;
module.exports.default = server;
