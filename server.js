'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'server-data');
const DATA_FILE = path.join(DATA_DIR, 'devices.json');
const DATABASE_URL = process.env.DATABASE_URL || '';
const db = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL, max: 5 }) : null;
const PORT = Number(process.env.PORT || 8080);
const ADMIN_KEY = process.env.TFT_ADMIN_KEY || '';
const SESSION_SECRET = process.env.TFT_SESSION_SECRET || '';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6.3-astra';
const DEVICE_ID_PATTERN = /^[a-zA-Z0-9-]{20,80}$/;
const DEVICE_SECRET_PATTERN = /^[a-zA-Z0-9_-]{40,64}$/;
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000;
const DEVICE_SESSION_MS = 12 * 60 * 60 * 1000;
const attempts = new Map();
let state = { devices: {} };
let saveChain = Promise.resolve();

if (ADMIN_KEY.length < 12 || SESSION_SECRET.length < 32) {
  console.error('Set TFT_ADMIN_KEY (12+ characters) and TFT_SESSION_SECRET (32+ characters) before starting the server.');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && !db) {
  console.error('Production requires DATABASE_URL so device approvals persist across restarts.');
  process.exit(1);
}

async function loadState() {
  if (db) {
    await db.query(`CREATE TABLE IF NOT EXISTS tft_devices (
      device_id TEXT PRIMARY KEY,
      device_secret_hash TEXT NOT NULL,
      device_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
      requested_at TIMESTAMPTZ NOT NULL,
      reviewed_at TIMESTAMPTZ
    )`);
    return;
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const parsed = JSON.parse(await fs.readFile(DATA_FILE, 'utf8'));
    if (parsed && parsed.devices && typeof parsed.devices === 'object') state = parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  saveChain = saveChain.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temporary = `${DATA_FILE}.tmp`;
    await fs.writeFile(temporary, snapshot, { mode: 0o600 });
    await fs.rename(temporary, DATA_FILE);
  });
  return saveChain;
}

function deviceFromRow(row) {
  if (!row) return null;
  return {
    deviceId: row.device_id,
    deviceSecretHash: row.device_secret_hash,
    deviceName: row.device_name,
    status: row.status,
    requestedAt: row.requested_at instanceof Date ? row.requested_at.toISOString() : row.requested_at,
    reviewedAt: row.reviewed_at ? (row.reviewed_at instanceof Date ? row.reviewed_at.toISOString() : row.reviewed_at) : null
  };
}

async function getDevice(deviceId) {
  if (!db) return state.devices[deviceId] || null;
  const result = await db.query('SELECT * FROM tft_devices WHERE device_id = $1', [deviceId]);
  return deviceFromRow(result.rows[0]);
}

async function saveDevice(device) {
  if (!db) {
    state.devices[device.deviceId] = device;
    await saveState();
    return;
  }
  await db.query(`INSERT INTO tft_devices (device_id, device_secret_hash, device_name, status, requested_at, reviewed_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (device_id) DO UPDATE SET
      device_secret_hash = EXCLUDED.device_secret_hash,
      device_name = EXCLUDED.device_name,
      status = EXCLUDED.status,
      requested_at = EXCLUDED.requested_at,
      reviewed_at = EXCLUDED.reviewed_at`,
  [device.deviceId, device.deviceSecretHash, device.deviceName, device.status, device.requestedAt, device.reviewedAt]);
}

async function listDevices() {
  if (!db) return Object.values(state.devices).sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))).slice(0, 200);
  const result = await db.query('SELECT * FROM tft_devices ORDER BY requested_at DESC LIMIT 200');
  return result.rows.map(deviceFromRow);
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(body));
}

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://ddragon.leagueoflegends.com data:; connect-src 'self' https://ddragon.leagueoflegends.com; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
  };
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 32_768) throw Object.assign(new Error('Nội dung gửi lên quá lớn.'), { statusCode: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw Object.assign(new Error('Dữ liệu JSON không hợp lệ.'), { statusCode: 400 }); }
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function sessionSignature(payload) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
}

function cookies(req) {
  return String(req.headers.cookie || '').split(';').reduce((result, item) => {
    const index = item.indexOf('=');
    if (index > 0) result[item.slice(0, index).trim()] = decodeURIComponent(item.slice(index + 1).trim());
    return result;
  }, {});
}

async function authorizedDevice(req) {
  const value = cookies(req).tft_access || '';
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [deviceId, expiresText, signature] = parts;
  const expires = Number(expiresText);
  const payload = `${deviceId}.${expiresText}`;
  if (!DEVICE_ID_PATTERN.test(deviceId) || !Number.isFinite(expires) || expires < Date.now()) return null;
  if (!safeEqual(signature, sessionSignature(payload))) return null;
  const device = await getDevice(deviceId);
  return device?.status === 'approved' ? device : null;
}

function hasAdminAccess(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'admin') return false;
  const [, expiresText, signature] = parts;
  const expires = Number(expiresText);
  const payload = `admin.${expiresText}`;
  return Number.isFinite(expires) && expires >= Date.now() && safeEqual(signature, sessionSignature(payload));
}

function rateLimit(req, name, limit, windowMs) {
  const ip = req.socket.remoteAddress || 'unknown';
  const key = `${name}:${ip}`;
  const now = Date.now();
  const recent = (attempts.get(key) || []).filter(time => now - time < windowMs);
  if (recent.length >= limit) return false;
  recent.push(now);
  attempts.set(key, recent);
  return true;
}

function cleanDeviceName(value) {
  return String(value || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 32);
}

function hashDeviceSecret(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function textValue(value, limit = 180) {
  return String(value || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, limit);
}

function cleanCoachContext(value) {
  const context = value && typeof value === 'object' ? value : {};
  const board = Array.isArray(context.board) ? context.board.slice(0, 10).map(unit => ({
    name: textValue(unit?.name, 32),
    cost: Math.max(0, Math.min(10, Number(unit?.cost) || 0)),
    stars: Math.max(1, Math.min(3, Number(unit?.stars) || 1)),
    traits: Array.isArray(unit?.traits) ? unit.traits.slice(0, 8).map(trait => textValue(trait, 32)) : []
  })) : [];
  const candidates = Array.isArray(context.candidates) ? context.candidates.slice(0, 5).map(comp => ({
    name: textValue(comp?.name, 80), strategy: textValue(comp?.strategy, 40), tier: textValue(comp?.tier, 8),
    stats: textValue(comp?.stats, 180), units: Array.isArray(comp?.units) ? comp.units.slice(0, 10).map(name => textValue(name, 32)) : [],
    when: textValue(comp?.when, 400), early: textValue(comp?.early, 400), mid: textValue(comp?.mid, 400), late: textValue(comp?.late, 400),
    items: Array.isArray(comp?.items) ? comp.items.slice(0, 4).map(row => Array.isArray(row) ? [textValue(row[0], 32), textValue(row[1], 120)] : []) : []
  })) : [];
  return { patch: textValue(context.patch, 16), level: Math.max(1, Math.min(10, Number(context.level) || 8)), board, activeTraits: Array.isArray(context.activeTraits) ? context.activeTraits.slice(0, 20).map(name => textValue(name, 48)) : [], candidates };
}

function responseText(data) {
  return (data?.output || []).flatMap(item => item?.type === 'message' ? (item.content || []) : []).filter(item => item?.type === 'output_text' && typeof item.text === 'string').map(item => item.text).join('\n').trim();
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  if (route === '/api/coach/status' && req.method === 'GET') {
    if (!await authorizedDevice(req)) return json(res, 401, { error: 'Đăng nhập để dùng HLV.' });
    return json(res, 200, { enabled: Boolean(OPENAI_API_KEY), model: OPENAI_API_KEY ? OPENAI_MODEL : 'local-rules' });
  }
  if (route === '/api/coach' && req.method === 'POST') {
    const aiDevice = await authorizedDevice(req);
    if (!aiDevice) return json(res, 401, { error: 'Đăng nhập để dùng HLV.' });
    if (!OPENAI_API_KEY) return json(res, 503, { error: 'Admin chưa cấu hình OPENAI_API_KEY; HLV cục bộ vẫn dùng được.' });
    if (!rateLimit(req, `ai-coach-${aiDevice.deviceId}`, 30, 60 * 60 * 1000)) return json(res, 429, { error: 'Đã đạt giới hạn 30 lượt AI trên thiết bị này trong giờ.' });
    const body = await readBody(req);
    const question = textValue(body.text, 1200);
    if (!question) return json(res, 400, { error: 'Hãy nhập câu hỏi cho HLV.' });
    const context = cleanCoachContext(body.context);
    const history = Array.isArray(body.history) ? body.history.slice(-6).map(message => ({
      role: message?.role === 'assistant' ? 'assistant' : 'user', content: textValue(message?.content, 800)
    })).filter(message => message.content) : [];
    const input = `Ngữ cảnh app (dữ liệu snapshot có thể cũ):\n${JSON.stringify(context)}\n\nLịch sử hội thoại gần đây:\n${JSON.stringify(history)}\n\nCâu hỏi mới:\n${question}`;
    try {
      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        signal: AbortSignal.timeout(45_000),
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          store: false,
          reasoning: { effort: 'low' },
          instructions: 'Bạn là HLV TFT tiếng Việt, kiên nhẫn với người mới. Dựa trên set, bàn cờ, trait và đội hình snapshot được gửi; không tự bịa tên tướng, trait, tỷ lệ hay dữ liệu shop. Giải thích ngắn gọn theo các bước, nêu điều kiện thắng/thua của hướng chơi và ưu tiên lựa chọn linh hoạt. Đội hình Fast 9/10 chỉ khuyên khi kinh tế, máu và board strength cho phép; luôn nói rõ khi thiếu dữ liệu cá nhân như máu, đồ, augment, shop. Không hứa hẹn thắng. Không đưa chỉ dẫn động cho trận đang diễn ra; nếu người dùng hỏi nước đi ngay trong trận, hướng họ sang kế hoạch chuẩn bị trước trận hoặc review sau trận.',
          input
        })
      });
      if (!response.ok) {
        console.warn(`OpenAI Responses API returned HTTP ${response.status}`);
        return json(res, 502, { error: 'AI chưa phản hồi thành công. HLV cục bộ vẫn hoạt động.' });
      }
      const data = await response.json();
      const answer = responseText(data);
      if (!answer) return json(res, 502, { error: 'AI chưa tạo được câu trả lời. Hãy thử lại.' });
      return json(res, 200, { answer, model: OPENAI_MODEL });
    } catch (error) {
      console.warn(`OpenAI request failed: ${error.name}`);
      return json(res, 502, { error: 'Không kết nối được AI. HLV cục bộ vẫn hoạt động.' });
    }
  }
  if (req.method === 'POST' && route === '/api/access/status') {
    const body = await readBody(req);
    const deviceId = String(body.deviceId || '');
    const deviceSecret = String(body.deviceSecret || '');
    if (!DEVICE_ID_PATTERN.test(deviceId) || !DEVICE_SECRET_PATTERN.test(deviceSecret)) return json(res, 400, { error: 'Mã thiết bị không hợp lệ.' });
    const device = await getDevice(deviceId);
    if (device && !safeEqual(device.deviceSecretHash || '', hashDeviceSecret(deviceSecret))) return json(res, 403, { error: 'Mã bảo mật thiết bị không khớp.' });
    return json(res, 200, { status: device?.status || 'unregistered', requestedAt: device?.requestedAt || null });
  }
  if (req.method === 'POST' && route === '/api/access/request') {
    if (!rateLimit(req, 'device-request', 12, 60 * 60 * 1000)) return json(res, 429, { error: 'Thử lại sau một lúc nhé.' });
    const body = await readBody(req);
    const deviceId = String(body.deviceId || '');
    const deviceSecret = String(body.deviceSecret || '');
    if (!DEVICE_ID_PATTERN.test(deviceId) || !DEVICE_SECRET_PATTERN.test(deviceSecret)) return json(res, 400, { error: 'Mã thiết bị không hợp lệ.' });
    const existing = await getDevice(deviceId);
    if (existing && !safeEqual(existing.deviceSecretHash || '', hashDeviceSecret(deviceSecret))) return json(res, 409, { error: 'Mã này đã được gắn với một thiết bị khác.' });
    if (existing?.status === 'approved') return json(res, 200, { status: 'approved' });
    await saveDevice({
      deviceId,
      deviceSecretHash: hashDeviceSecret(deviceSecret),
      deviceName: cleanDeviceName(body.deviceName),
      status: 'pending',
      requestedAt: new Date().toISOString(),
      reviewedAt: existing?.reviewedAt || null
    });
    return json(res, 201, { status: 'pending' });
  }
  if (req.method === 'POST' && route === '/api/access/session') {
    const body = await readBody(req);
    const deviceId = String(body.deviceId || '');
    const deviceSecret = String(body.deviceSecret || '');
    const device = await getDevice(deviceId);
    if (!DEVICE_ID_PATTERN.test(deviceId) || !DEVICE_SECRET_PATTERN.test(deviceSecret) || device?.status !== 'approved' || !safeEqual(device?.deviceSecretHash || '', hashDeviceSecret(deviceSecret))) return json(res, 403, { error: 'Thiết bị chưa được admin duyệt.' });
    const expires = Date.now() + DEVICE_SESSION_MS;
    const payload = `${deviceId}.${expires}`;
    const value = `${payload}.${sessionSignature(payload)}`;
    const secure = process.env.NODE_ENV === 'production' || req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
    const cookie = `tft_access=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(DEVICE_SESSION_MS / 1000)}${secure ? '; Secure' : ''}`;
    return json(res, 200, { status: 'approved' }, { 'Set-Cookie': cookie });
  }
  if (req.method === 'POST' && route === '/api/access/logout') {
    return json(res, 200, { status: 'signed-out' }, { 'Set-Cookie': 'tft_access=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  }
  if (req.method === 'POST' && route === '/api/admin/login') {
    if (!rateLimit(req, 'admin-login', 8, 15 * 60 * 1000)) return json(res, 429, { error: 'Quá nhiều lần thử. Chờ 15 phút rồi thử lại.' });
    const body = await readBody(req);
    if (!safeEqual(body.key || '', ADMIN_KEY)) return json(res, 401, { error: 'Khoá quản trị không đúng.' });
    const expires = Date.now() + ADMIN_SESSION_MS;
    const payload = `admin.${expires}`;
    const token = `${payload}.${sessionSignature(payload)}`;
    return json(res, 200, { token, expiresIn: ADMIN_SESSION_MS });
  }
  if (route.startsWith('/api/admin/')) {
    if (!hasAdminAccess(req)) return json(res, 401, { error: 'Phiên quản trị đã hết hạn. Đăng nhập lại nhé.' });
    if (req.method === 'GET' && route === '/api/admin/devices') {
      const devices = (await listDevices()).map(({ deviceId, deviceName, status, requestedAt, reviewedAt }) => ({ deviceId, deviceName, status, requestedAt, reviewedAt }));
      return json(res, 200, { devices });
    }
    if (req.method === 'POST' && route === '/api/admin/decision') {
      const body = await readBody(req);
      const deviceId = String(body.deviceId || '');
      const status = String(body.status || '');
      if (!DEVICE_ID_PATTERN.test(deviceId)) return json(res, 404, { error: 'Không tìm thấy yêu cầu thiết bị.' });
      if (!['approved', 'denied'].includes(status)) return json(res, 400, { error: 'Trạng thái duyệt không hợp lệ.' });
      const device = await getDevice(deviceId);
      if (!device) return json(res, 404, { error: 'Không tìm thấy yêu cầu thiết bị.' });
      device.status = status;
      device.reviewedAt = new Date().toISOString();
      await saveDevice(device);
      return json(res, 200, { status });
    }
  }
  return json(res, 404, { error: 'Không tìm thấy API.' });
}

const publicFiles = new Map([
  ['/login.html', ['login.html', 'text/html; charset=utf-8']],
  ['/access.js', ['access.js', 'text/javascript; charset=utf-8']],
  ['/access.css', ['access.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/service-worker.js', ['service-worker.js', 'text/javascript; charset=utf-8']],
  ['/pwa.js', ['pwa.js', 'text/javascript; charset=utf-8']],
  ['/icons/icon.svg', ['icons/icon.svg', 'image/svg+xml']],
  ['/icons/apple-touch-icon.png', ['icons/apple-touch-icon.png', 'image/png']],
  ['/icons/icon-192.png', ['icons/icon-192.png', 'image/png']],
  ['/icons/icon-512.png', ['icons/icon-512.png', 'image/png']]
]);
const protectedFiles = new Map([
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/set19-data.js', ['set19-data.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/recommendations.css', ['recommendations.css', 'text/css; charset=utf-8']],
  ['/meta.css', ['meta.css', 'text/css; charset=utf-8']],
  ['/mobile.css', ['mobile.css', 'text/css; charset=utf-8']],
  ['/local-guard.js', ['local-guard.js', 'text/javascript; charset=utf-8']]
]);

async function serveFile(res, relativePath, contentType, privateFile = false) {
  try {
    const body = await fs.readFile(path.join(ROOT, relativePath));
    res.writeHead(200, {
      ...securityHeaders(),
      'Content-Type': contentType,
      'Cache-Control': privateFile ? 'private, no-store' : 'public, max-age=3600'
    });
    res.end(body);
  } catch {
    json(res, 404, { error: 'Không tìm thấy tệp.' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Phương thức không được hỗ trợ.' });

    if (url.pathname === '/' || url.pathname === '/login') {
      if (await authorizedDevice(req)) return await serveFile(res, 'index.html', 'text/html; charset=utf-8', true);
      return await serveFile(res, 'login.html', 'text/html; charset=utf-8');
    }
    if (url.pathname === '/app' || url.pathname === '/index.html') {
      if (!await authorizedDevice(req)) {
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        return res.end();
      }
      return await serveFile(res, 'index.html', 'text/html; charset=utf-8', true);
    }
    if (publicFiles.has(url.pathname)) {
      const [file, type] = publicFiles.get(url.pathname);
      return await serveFile(res, file, type);
    }
    if (protectedFiles.has(url.pathname)) {
      if (!await authorizedDevice(req)) return json(res, 401, { error: 'Đăng nhập để mở ứng dụng.' });
      const [file, type] = protectedFiles.get(url.pathname);
      return await serveFile(res, file, type, true);
    }
    return json(res, 404, { error: 'Không tìm thấy trang.' });
  } catch (error) {
    const status = error.statusCode || 500;
    json(res, status, { error: status === 500 ? 'Máy chủ gặp lỗi. Thử lại sau nhé.' : error.message });
  }
});

loadState().then(() => {
  server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
    console.log(`TFT Coach access server listening on port ${PORT}`);
  });
}).catch(error => {
  console.error('Could not load device access state:', error.message);
  process.exit(1);
});
