import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import mqtt from 'mqtt';

const config = JSON.parse(readFileSync(new URL('config.json', import.meta.url), 'utf8'));
const startedAt = Date.now();

function validateDeviceBaseUrl(rawUrl) {
  if (!rawUrl) return null;
  let normalized = String(rawUrl).trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) {
    normalized = 'http://' + normalized;
  }
  const parsed = new URL(normalized);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username ||
      parsed.password || parsed.search || parsed.hash) {
    throw new Error('Device URL must be an HTTP or HTTPS base URL without credentials, query, or fragment.');
  }
  return parsed;
}

const defaultDevice = validateDeviceBaseUrl(config.deviceUrl);
const tls = config.tls ? {
  key: readFileSync(new URL(config.tls.key, import.meta.url)),
  cert: readFileSync(new URL(config.tls.cert, import.meta.url))
} : null;
const protocol = tls ? 'https:' : 'http:';

function loadPublicSupabaseDefaults() {
  try {
    const raw = readFileSync(new URL('public/supabase-config.js', import.meta.url), 'utf8');
    const urlMatch = /url\s*:\s*["']([^"']+)["']/.exec(raw);
    const keyMatch = /publishableKey\s*:\s*["']([^"']+)["']/.exec(raw);
    return { url: urlMatch?.[1] || '', publishableKey: keyMatch?.[1] || '' };
  } catch {
    return { url: '', publishableKey: '' };
  }
}

const publicSupabase = loadPublicSupabaseDefaults();

// ============================================================================
// SERVER ENVIRONMENT CONFIGURATION
// Set these via Render / shell environment variables. NEVER expose secrets
// (SUPABASE_SERVICE_ROLE_KEY, MQTT_PASSWORD, MQTT_DEVICE_PASSWORD) to browser JS.
// ============================================================================
const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  config.supabaseUrl ||
  publicSupabase.url ||
  ''
).replace(/\/+$/, '');

const SUPABASE_PUBLISHABLE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  config.supabasePublishableKey ||
  publicSupabase.publishableKey ||
  '';

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  config.supabaseServiceRoleKey ||
  '';

const MQTT_BROKER_URL = (process.env.MQTT_BROKER_URL || '').trim();
const MQTT_USERNAME = (process.env.MQTT_USERNAME || '').trim();
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';
const MQTT_DEVICE_USERNAME = (process.env.MQTT_DEVICE_USERNAME || MQTT_USERNAME).trim();
const MQTT_DEVICE_PASSWORD = process.env.MQTT_DEVICE_PASSWORD || MQTT_PASSWORD;

const isConfigured = value => Boolean(value && !String(value).startsWith('PASTE_'));
const hasSupabasePublic = () => isConfigured(SUPABASE_URL) && isConfigured(SUPABASE_PUBLISHABLE_KEY);
const hasServiceRole = () => isConfigured(SUPABASE_URL) && isConfigured(SUPABASE_SERVICE_ROLE_KEY);
const hasMqttConfig = () => isConfigured(MQTT_BROKER_URL);

const verifiedSupabaseTokens = new Map();
const deviceAuthCache = new Map();
const lastAuthTouch = new Map();
const lastLowBatteryAlert = new Map();
const activeRelays = new Map();
const rateBuckets = new Map();
const sessions = new Map();
const attempts = new Map();
const sessionAge = 8 * 60 * 60 * 1000;

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/auth', ['auth.html', 'text/html; charset=utf-8']],
  ['/auth.html', ['auth.html', 'text/html; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/supabase-config.js', ['supabase-config.js', 'text/javascript; charset=utf-8']],
  ['/scene.js', ['scene.js', 'text/javascript; charset=utf-8']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']]
].map(([route, [name, type]]) => [route, [readFileSync(new URL('public/' + name, import.meta.url)), type]]));

const escape = value => String(value).replace(/[&<>"']/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
}[ch]));

function reply(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; connect-src 'self' https://*.supabase.co wss://*.supabase.co; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  });
  res.end(body);
}
function json(res, status, body) {
  reply(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
}
function redirect(res, path) {
  res.writeHead(303, { Location: path, 'Cache-Control': 'no-store' });
  res.end();
}
function cookieValue(token, seconds) {
  return 'solstice_session=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
    seconds + (tls ? '; Secure' : '');
}
function page(res, title, body, status = 200) {
  reply(res, status, `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Solstice</title>
<link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/style.css"></head>
<body><main class="account"><section class="card"><h1>${title}</h1>${body}</section></main></body></html>`,
    'text/html; charset=utf-8');
}
function loginPage(res, next, message = '', status = 200) {
  page(res, 'Sign in', `<p>Use the username and password configured on your ESP8266.</p>
${!defaultDevice ? '<p>The dashboard server needs an ESP8266 address in config.json.</p>' : ''}
${message ? '<p role="alert">' + escape(message) + '</p>' : ''}
<form action="/login" method="post">
<input type="hidden" name="next" value="${next}">
<label for="username">Username</label><input id="username" name="username" maxlength="128" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" maxlength="256" type="password" autocomplete="current-password" required>
<div class="actions"><button class="primary">Sign in</button><a class="toolbar-link" href="/">Dashboard</a></div>
</form>`, status);
}
function adminPage(res, session) {
  page(res, 'Device admin', `<p>Signed in as <strong>${escape(session.username)}</strong>.</p>
<p>ESP8266 endpoint <strong>${escape(defaultDevice ? defaultDevice.host : 'Cloud MQTT')}</strong></p>
<p>Open the dashboard to view live battery and tracker telemetry or change the tracking mode.</p>
<form method="post" action="/logout"><div class="actions">
<a class="toolbar-link" href="/">Open dashboard</a><button type="submit">Sign out</button></div></form>`);
}

async function readBody(req, maxBytes = 16384) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 });
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(bucket, key, limit, windowMs) {
  const now = Date.now();
  const composite = `${bucket}:${key}`;
  const current = rateBuckets.get(composite);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(composite, { count: 1, resetAt: now + windowMs });
    return true;
  }
  current.count += 1;
  return current.count <= limit;
}

function getEffectiveOrigin(req) {
  const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string'
    ? req.headers['x-forwarded-proto'].split(',')[0].trim()
    : '';
  const proto = forwardedProto || (tls ? 'https' : 'http');
  const host = typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host'].split(',')[0].trim()
    : req.headers.host;
  return host ? `${proto}://${host}` : '';
}

function isOriginAllowed(req) {
  if (!req.headers.origin) return true;
  const expected = getEffectiveOrigin(req);
  if (req.headers.origin === expected) return true;
  const host = req.headers.host;
  if (host && (req.headers.origin === `https://${host}` || req.headers.origin === `http://${host}`)) {
    return true;
  }
  return false;
}

function prune(now) {
  for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
  for (const [key, attempt] of attempts) if (attempt.until <= now) attempts.delete(key);
  for (const [key, cached] of verifiedSupabaseTokens) if (cached.expires <= now) verifiedSupabaseTokens.delete(key);
  for (const [key, cached] of deviceAuthCache) if (cached.expires <= now) deviceAuthCache.delete(key);
  for (const [key, bucket] of rateBuckets) if (bucket.resetAt <= now) rateBuckets.delete(key);
}
setInterval(() => prune(Date.now()), 60_000).unref();

async function verifySupabaseUser(req) {
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
  if (!token || !hasSupabasePublic()) return null;
  const cached = verifiedSupabaseTokens.get(token);
  if (cached && cached.expires > Date.now()) return cached.user;
  try {
    const response = await fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(4500),
      redirect: 'error'
    });
    if (!response.ok) return null;
    const user = await response.json();
    if (!user?.id) return null;
    if (verifiedSupabaseTokens.size > 256) verifiedSupabaseTokens.clear();
    const record = { id: user.id, email: user.email || '', token };
    verifiedSupabaseTokens.set(token, { user: record, expires: Date.now() + 30_000 });
    return record;
  } catch {
    return null;
  }
}

async function supabaseRest(restPath, { method = 'GET', body, userToken, prefer, requireServiceRole = false } = {}) {
  if (!isConfigured(SUPABASE_URL)) throw new Error('SUPABASE_URL is not configured');
  const useServiceRole = hasServiceRole();
  if (requireServiceRole && !useServiceRole) {
    throw Object.assign(new Error('SUPABASE_SERVICE_ROLE_KEY is required for this operation.'), { statusCode: 503 });
  }
  const apiKey = useServiceRole ? SUPABASE_SERVICE_ROLE_KEY : SUPABASE_PUBLISHABLE_KEY;
  const bearer = useServiceRole ? SUPABASE_SERVICE_ROLE_KEY : userToken;
  if (!isConfigured(apiKey) || !bearer) {
    throw Object.assign(new Error('Supabase credentials are missing. Set SUPABASE_SERVICE_ROLE_KEY.'), { statusCode: 503 });
  }
  const headers = { apikey: apiKey, Authorization: 'Bearer ' + bearer };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;

  const response = await fetch(SUPABASE_URL + '/rest/v1/' + restPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
    redirect: 'error'
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Supabase REST ${response.status}: ${detail || response.statusText}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function clampAngle(value, min = 20, max = 160) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return 45;
  return Math.min(max, Math.max(min, num));
}

function normalizeBoardType(val, fallback = 'esp8266') {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'esp32' || s === 'esp32-devkit' || s === 'esp32_devkit') return 'esp32';
  if (s === 'esp8266' || s === 'nodemcu' || s === 'esp8266-nodemcu') return 'esp8266';
  return fallback;
}

function normalizeSensorType(val, fallback = 'none') {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'ds18b20' || s === 'dht22' || s === 'none') return s;
  return fallback;
}

function normalizeSensorStatus(val, sensorType, tempC) {
  if (sensorType === 'none') return 'none';
  const s = String(val || '').trim().toLowerCase();
  if (tempC === null) return s === 'error' ? 'error' : 'offline';
  if (['online', 'offline', 'none', 'error'].includes(s)) return s;
  return 'online';
}

function sanitizeDevice(row) {
  if (!row) return null;
  return {
    id: row.id,
    device_id: row.device_id,
    device_name: row.device_name || 'Solar Tracker',
    board_type: normalizeBoardType(row.board_type, 'esp8266'),
    sensor_type: normalizeSensorType(row.sensor_type, 'none'),
    location: row.location || null,
    chip_id: row.chip_id || null,
    device_url: row.device_url || '',
    firmware_version: row.firmware_version || null,
    ip_address: row.ip_address || null,
    wifi_ssid: row.wifi_ssid || null,
    wifi_rssi_dbm: Number.isFinite(Number(row.wifi_rssi_dbm)) ? Number(row.wifi_rssi_dbm) : null,
    control_mode: row.control_mode || 'auto',
    target_angle: Number.isFinite(Number(row.target_angle)) ? Number(row.target_angle) : 45,
    is_connected: Boolean(row.is_connected),
    last_seen_at: row.last_seen_at || null,
    last_online_at: row.last_online_at || row.last_seen_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null
  };
}

function hashSecret(secret, saltHex = randomBytes(16).toString('hex')) {
  const derived = scryptSync(secret, saltHex, 32).toString('hex');
  return { saltHex, hashHex: derived };
}

function verifySecretHash(rawSecret, saltHex, expectedHashHex) {
  if (!rawSecret || !saltHex || !expectedHashHex) return false;
  const derived = scryptSync(String(rawSecret), saltHex, 32);
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

async function verifyDeviceCredential(deviceId, rawSecret) {
  if (!deviceId || !rawSecret || !hasServiceRole()) return null;
  const cached = deviceAuthCache.get(deviceId);
  if (cached && cached.expires > Date.now()) {
    return verifySecretHash(rawSecret, cached.salt, cached.hash)
      ? { userId: cached.userId, deviceId }
      : null;
  }
  const rows = await supabaseRest(
    `device_credentials?device_id=eq.${encodeURIComponent(deviceId)}&revoked_at=is.null&select=user_id,device_id,secret_salt,secret_hash&limit=1`,
    { requireServiceRole: true }
  );
  const row = rows?.[0];
  if (!row) return null;
  deviceAuthCache.set(deviceId, {
    userId: row.user_id,
    salt: row.secret_salt,
    hash: row.secret_hash,
    expires: Date.now() + 60_000
  });
  if (!verifySecretHash(rawSecret, row.secret_salt, row.secret_hash)) return null;

  const now = Date.now();
  if (now - (lastAuthTouch.get(deviceId) || 0) > 300_000) {
    lastAuthTouch.set(deviceId, now);
    supabaseRest(
      `device_credentials?user_id=eq.${encodeURIComponent(row.user_id)}&device_id=eq.${encodeURIComponent(deviceId)}`,
      { method: 'PATCH', body: { last_auth_at: new Date(now).toISOString() }, requireServiceRole: true }
    ).catch(() => {});
  }
  return { userId: row.user_id, deviceId };
}

function mapTelemetryRow(userId, deviceId, data) {
  const angle = Number.isFinite(Number(data.servo_angle)) ? Number(data.servo_angle)
    : Number.isFinite(Number(data.servoAngle)) ? Number(data.servoAngle)
      : Number.isFinite(Number(data.angle)) ? Number(data.angle) : 45;
  const mode = ['auto', 'manual'].includes(data.control_mode) ? data.control_mode
    : ['auto', 'manual'].includes(data.mode) ? data.mode : 'auto';

  const panelVolts = Number.isFinite(Number(data.panelVolts)) ? Number(data.panelVolts)
    : Number.isFinite(Number(data.panelVoltage)) ? Number(data.panelVoltage)
      : Number.isFinite(Number(data.solar_voltage)) ? Number(data.solar_voltage) : null;
  const loadVolts = Number.isFinite(Number(data.loadVolts)) ? Number(data.loadVolts)
    : Number.isFinite(Number(data.loadVoltage)) ? Number(data.loadVoltage)
      : Number.isFinite(Number(data.load_voltage)) ? Number(data.load_voltage) : null;
  const panelAmps = Number.isFinite(Number(data.panelAmps)) ? Number(data.panelAmps)
    : Number.isFinite(Number(data.current)) ? Number(data.current)
      : Number.isFinite(Number(data.solar_current)) ? Number(data.solar_current) : null;
  const panelWatts = Number.isFinite(Number(data.panelWatts)) ? Number(data.panelWatts)
    : Number.isFinite(Number(data.power)) ? Number(data.power)
      : Number.isFinite(Number(data.solar_power)) ? Number(data.solar_power)
        : (panelVolts !== null && panelAmps !== null ? panelVolts * panelAmps : null);

  const batteryVolts = Number.isFinite(Number(data.batteryVolts)) ? Number(data.batteryVolts)
    : Number.isFinite(Number(data.batteryVoltage)) ? Number(data.batteryVoltage)
      : Number.isFinite(Number(data.battery_voltage)) ? Number(data.battery_voltage) : null;
  const batteryAmps = Number.isFinite(Number(data.batteryAmps)) ? Number(data.batteryAmps)
    : Number.isFinite(Number(data.battery_current)) ? Number(data.battery_current) : null;
  const batteryWatts = Number.isFinite(Number(data.batteryWatts)) ? Number(data.batteryWatts)
    : Number.isFinite(Number(data.battery_power)) ? Number(data.battery_power)
      : (batteryVolts !== null && batteryAmps !== null ? batteryVolts * batteryAmps : null);
  const batteryPct = Number.isFinite(Number(data.batteryPercent)) ? Number(data.batteryPercent)
    : Number.isFinite(Number(data.batteryPercentage)) ? Number(data.batteryPercentage)
      : Number.isFinite(Number(data.battery_percent)) ? Number(data.battery_percent) : null;

  const boardType = data.boardType || data.board_type ? normalizeBoardType(data.boardType || data.board_type, null) : null;
  const sensorType = normalizeSensorType(data.sensorType || data.sensor_type, 'none');
  const rawTemp = data.temperature ?? data.temperatureC ?? data.temperature_c;
  const parsedTemp = rawTemp === null || rawTemp === undefined || rawTemp === '' ? null : Number(rawTemp);
  const tempC = sensorType !== 'none' && parsedTemp !== null && Number.isFinite(parsedTemp) && parsedTemp >= -55 && parsedTemp <= 125
    ? Math.round(parsedTemp * 100) / 100
    : null;
  const rawHum = data.humidity ?? data.humidityPct ?? data.humidity_pct;
  const parsedHum = rawHum === null || rawHum === undefined || rawHum === '' ? null : Number(rawHum);
  const humidityPct = sensorType === 'dht22' && parsedHum !== null && Number.isFinite(parsedHum) && parsedHum >= 0 && parsedHum <= 100
    ? Math.round(parsedHum * 100) / 100
    : null;
  const sensorStatus = normalizeSensorStatus(data.sensorStatus || data.sensor_status, sensorType, tempC);

  const wifiRssi = Number.isFinite(Number(data.wifiRssiDbm)) ? Number(data.wifiRssiDbm)
    : Number.isFinite(Number(data.wifiRSSI)) ? Number(data.wifiRSSI) : null;
  const uptimeSec = Number.isFinite(Number(data.uptimeSeconds)) ? Number(data.uptimeSeconds)
    : Number.isFinite(Number(data.uptime)) ? Number(data.uptime) : null;

  const eastBool = typeof data.eastLightDetected === 'boolean' ? data.eastLightDetected
    : typeof data.east_light_detected === 'boolean' ? data.east_light_detected : null;
  const westBool = typeof data.westLightDetected === 'boolean' ? data.westLightDetected
    : typeof data.west_light_detected === 'boolean' ? data.west_light_detected : null;

  const upperLdr = Number.isFinite(Number(data.upperLdr)) ? Number(data.upperLdr)
    : Number.isFinite(Number(data.upper_ldr)) ? Number(data.upper_ldr)
      : Number.isFinite(Number(data.east)) ? Number(data.east)
        : eastBool !== null ? (eastBool ? 1 : 0) : null;
  const lowerLdr = Number.isFinite(Number(data.lowerLdr)) ? Number(data.lowerLdr)
    : Number.isFinite(Number(data.lower_ldr)) ? Number(data.lower_ldr)
      : Number.isFinite(Number(data.west)) ? Number(data.west)
        : westBool !== null ? (westBool ? 1 : 0) : null;

  return {
    user_id: userId,
    device_id: deviceId,
    board_type: boardType,
    temperature_c: tempC,
    humidity_pct: humidityPct,
    sensor_type: sensorType,
    sensor_status: sensorStatus,
    servo_angle: Math.min(180, Math.max(0, Math.round(angle))),
    upper_ldr: upperLdr,
    lower_ldr: lowerLdr,
    east_light_detected: eastBool,
    west_light_detected: westBool,
    solar_voltage: panelVolts,
    load_voltage: loadVolts,
    solar_current: panelAmps,
    solar_power: panelWatts,
    solar_shunt_mv: Number.isFinite(Number(data.panelShuntMv)) ? Number(data.panelShuntMv) : null,
    battery_voltage: batteryVolts,
    battery_current: batteryAmps,
    battery_power: batteryWatts,
    battery_shunt_mv: Number.isFinite(Number(data.batteryShuntMv)) ? Number(data.batteryShuntMv) : null,
    battery_percent: batteryPct,
    wifi_rssi_dbm: wifiRssi,
    uptime_seconds: uptimeSec,
    control_mode: mode,
    recorded_at: new Date().toISOString()
  };
}

async function logDeviceEvent(userId, deviceId, eventType, severity, message, metadata = {}) {
  if (!hasServiceRole()) return;
  await supabaseRest('device_events', {
    method: 'POST',
    body: { user_id: userId, device_id: deviceId, event_type: eventType, severity, message, metadata },
    requireServiceRole: true
  }).catch(() => {});
}

async function createDeviceAlert(userId, deviceId, alertType, severity, title, message) {
  if (!hasServiceRole()) return;
  await supabaseRest('device_alerts', {
    method: 'POST',
    body: { user_id: userId, device_id: deviceId, alert_type: alertType, severity, title, message },
    requireServiceRole: true
  }).catch(() => {});
}

// ============================================================================
// MQTT OVER TLS BRIDGE (HiveMQ Cloud / EMQX Cloud / TLS Broker on port 8883)
// ============================================================================
let mqttClient = null;
let mqttConnected = false;

function normalizeMqttBrokerUrl(raw) {
  if (!raw) return '';
  let val = String(raw).trim();
  if (!/^[a-z]+:\/\//i.test(val)) {
    val = 'mqtts://' + val + (val.includes(':') ? '' : ':8883');
  }
  return val;
}

function getMqttConnectionDetails() {
  const normalized = normalizeMqttBrokerUrl(MQTT_BROKER_URL);
  if (!normalized) return null;
  const parsed = new URL(normalized);
  return {
    url: normalized,
    host: parsed.hostname,
    port: Number(parsed.port) || (parsed.protocol === 'mqtts:' ? 8883 : 1883),
    tls: parsed.protocol === 'mqtts:'
  };
}

async function handleMqttMessage(topic, payloadBuffer) {
  if (!payloadBuffer || payloadBuffer.length > 8192) return;
  const match = /^solstice\/(?:v1\/)?devices\/([a-zA-Z0-9_-]{2,64})\/(telemetry|status|ack|events)$/.exec(topic);
  if (!match) return;
  const [, deviceId, kind] = match;

  let payload;
  try {
    payload = JSON.parse(payloadBuffer.toString('utf8'));
  } catch {
    return;
  }
  if (!payload || typeof payload !== 'object') return;

  const auth = await verifyDeviceCredential(deviceId, payload.deviceSecret);
  if (!auth) return;
  const { userId } = auth;
  const nowIso = new Date().toISOString();

  if (kind === 'telemetry') {
    const existingRows = await supabaseRest(
      `user_esp_devices?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}&select=is_connected`,
      { requireServiceRole: true }
    ).catch(() => []);
    const wasOnline = Boolean(existingRows?.[0]?.is_connected);

    const row = mapTelemetryRow(userId, deviceId, payload);
    await supabaseRest('esp_telemetry', { method: 'POST', body: row, requireServiceRole: true });

    const devicePatch = {
      is_connected: true,
      last_seen_at: nowIso,
      last_online_at: nowIso,
      control_mode: row.control_mode,
      target_angle: clampAngle(row.servo_angle)
    };
    if (typeof payload.wifiSsid === 'string' && payload.wifiSsid.length <= 64) devicePatch.wifi_ssid = payload.wifiSsid;
    if (typeof payload.ipAddress === 'string' && payload.ipAddress.length <= 64) devicePatch.ip_address = payload.ipAddress;
    if (typeof payload.firmwareVersion === 'string' && payload.firmwareVersion.length <= 32) devicePatch.firmware_version = payload.firmwareVersion;
    if (Number.isFinite(Number(row.wifi_rssi_dbm))) devicePatch.wifi_rssi_dbm = Math.round(Number(row.wifi_rssi_dbm));
    if (row.board_type) devicePatch.board_type = row.board_type;
    if (row.sensor_type) devicePatch.sensor_type = row.sensor_type;

    await supabaseRest(
      `user_esp_devices?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}`,
      { method: 'PATCH', body: devicePatch, requireServiceRole: true }
    );

    if (!wasOnline) {
      await logDeviceEvent(userId, deviceId, 'online', 'info', 'Device came online via MQTT TLS.', {
        wifiSsid: devicePatch.wifi_ssid || null,
        ipAddress: devicePatch.ip_address || null
      });
    }

    if (Number.isFinite(row.battery_percent)) {
      const cfgRows = await supabaseRest(
        `device_configs?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}&select=low_battery_threshold`,
        { requireServiceRole: true }
      ).catch(() => []);
      const threshold = Number(cfgRows?.[0]?.low_battery_threshold ?? 20);
      if (row.battery_percent <= threshold && Date.now() - (lastLowBatteryAlert.get(deviceId) || 0) > 900_000) {
        lastLowBatteryAlert.set(deviceId, Date.now());
        await createDeviceAlert(
          userId,
          deviceId,
          'low_battery',
          'warning',
          'Low Battery Warning',
          `Battery level dropped to ${Math.round(row.battery_percent)}% on ${deviceId}.`
        );
      }
    }
    return;
  }

  if (kind === 'status') {
    const isOnline = payload.online !== false;
    const existingRows = await supabaseRest(
      `user_esp_devices?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}&select=is_connected`,
      { requireServiceRole: true }
    ).catch(() => []);
    const wasOnline = Boolean(existingRows?.[0]?.is_connected);

    const patch = { is_connected: isOnline, last_seen_at: nowIso };
    if (isOnline) patch.last_online_at = nowIso;
    if (typeof payload.wifiSsid === 'string') patch.wifi_ssid = payload.wifiSsid.slice(0, 64);
    if (typeof payload.ipAddress === 'string') patch.ip_address = payload.ipAddress.slice(0, 64);
    if (Number.isFinite(Number(payload.wifiRssiDbm))) patch.wifi_rssi_dbm = Math.round(Number(payload.wifiRssiDbm));
    if (typeof payload.firmwareVersion === 'string') patch.firmware_version = payload.firmwareVersion.slice(0, 32);

    await supabaseRest(
      `user_esp_devices?user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}`,
      { method: 'PATCH', body: patch, requireServiceRole: true }
    );

    if (isOnline && !wasOnline) {
      await logDeviceEvent(userId, deviceId, 'online', 'info', 'Device connected to Solstice Cloud.', patch);
    } else if (!isOnline && wasOnline) {
      const reason = payload.reason || 'disconnected';
      await logDeviceEvent(userId, deviceId, 'offline', 'warning', `Device went offline (${reason}).`, { reason });
      await createDeviceAlert(userId, deviceId, 'device_offline', 'warning', 'Device Offline', `${deviceId} disconnected (${reason}).`);
    }
    return;
  }

  if (kind === 'ack') {
    const commandId = typeof payload.commandId === 'string' ? payload.commandId : '';
    if (!commandId) return;
    const ok = payload.ok !== false;
    await supabaseRest(
      `device_commands?id=eq.${encodeURIComponent(commandId)}&user_id=eq.${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: {
          status: ok ? 'acknowledged' : 'failed',
          acknowledged_at: nowIso,
          error_message: ok ? null : String(payload.error || 'Rejected by firmware').slice(0, 200)
        },
        requireServiceRole: true
      }
    );
    return;
  }

  if (kind === 'events') {
    const eventType = String(payload.eventType || 'device_event').slice(0, 64);
    const severity = ['info', 'warning', 'critical'].includes(payload.severity) ? payload.severity : 'info';
    const message = String(payload.message || eventType).slice(0, 240);
    await logDeviceEvent(userId, deviceId, eventType, severity, message, payload.metadata || {});
  }
}

function startMqttBridge() {
  const details = getMqttConnectionDetails();
  if (!details) return;
  const clientId = 'solstice-backend-' + randomBytes(6).toString('hex');
  mqttClient = mqtt.connect(details.url, {
    clientId,
    username: MQTT_USERNAME || undefined,
    password: MQTT_PASSWORD || undefined,
    rejectUnauthorized: true,
    clean: true,
    reconnectPeriod: 4000,
    connectTimeout: 10000
  });

  mqttClient.on('connect', () => {
    mqttConnected = true;
    console.log(`MQTT TLS bridge connected to ${details.host}:${details.port}`);
    mqttClient.subscribe('solstice/v1/devices/+/telemetry', { qos: 0 });
    mqttClient.subscribe('solstice/v1/devices/+/status', { qos: 1 });
    mqttClient.subscribe('solstice/v1/devices/+/ack', { qos: 1 });
    mqttClient.subscribe('solstice/v1/devices/+/events', { qos: 1 });
  });

  mqttClient.on('reconnect', () => { mqttConnected = false; });
  mqttClient.on('close', () => { mqttConnected = false; });
  mqttClient.on('error', err => {
    mqttConnected = false;
    console.warn('MQTT bridge error:', err?.message || err);
  });
  mqttClient.on('message', (topic, message) => {
    handleMqttMessage(topic, message).catch(err => {
      console.warn('MQTT message handler error:', err?.message || err);
    });
  });
}

function publishMqtt(topic, payload, qos = 1) {
  return new Promise((resolve, reject) => {
    if (!mqttClient || !mqttConnected) {
      return reject(new Error('MQTT broker is not connected'));
    }
    mqttClient.publish(topic, JSON.stringify(payload), { qos }, err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

// Watchdog: marks MQTT devices offline if no heartbeat/telemetry arrives within 45s
setInterval(async () => {
  if (!hasServiceRole()) return;
  try {
    const cutoff = new Date(Date.now() - 45_000).toISOString();
    const staleDevices = await supabaseRest(
      `user_esp_devices?is_connected=eq.true&chip_id=not.is.null&last_seen_at=lt.${encodeURIComponent(cutoff)}&select=user_id,device_id,device_name`,
      { requireServiceRole: true }
    );
    if (!Array.isArray(staleDevices)) return;
    for (const dev of staleDevices) {
      await supabaseRest(
        `user_esp_devices?user_id=eq.${encodeURIComponent(dev.user_id)}&device_id=eq.${encodeURIComponent(dev.device_id)}`,
        { method: 'PATCH', body: { is_connected: false }, requireServiceRole: true }
      );
      await logDeviceEvent(dev.user_id, dev.device_id, 'offline', 'warning', 'Device timed out (no telemetry for 45s).');
      await createDeviceAlert(dev.user_id, dev.device_id, 'device_offline', 'warning', 'Device Offline', `${dev.device_name || dev.device_id} stopped sending telemetry.`);
    }
  } catch { /* ignore transient watchdog error */ }
}, 15_000).unref();

// ============================================================================
// LEGACY LOCAL HTTP BRIDGE SUPPORT (Preserved for existing local setups)
// ============================================================================
async function deviceRequest(targetUrl, path, authorization, command, timeoutMs = 2300) {
  const base = (targetUrl || defaultDevice)?.href?.replace(/\/+$/, '');
  if (!base) throw new Error('No ESP8266 device URL configured');
  const headers = {};
  if (authorization) headers.Authorization = authorization;
  if (command) headers['Content-Type'] = 'application/json';
  return fetch(base + path, {
    method: command ? 'POST' : 'GET',
    headers,
    body: command ? JSON.stringify(command) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
}

async function getReading(response) {
  const data = await response.json();
  if (!data || !Number.isFinite(data.angle) || data.angle < 0 || data.angle > 180 ||
      !['auto', 'manual'].includes(data.mode)) {
    throw new Error('Unexpected ESP8266 status');
  }
  return data;
}

async function verifyEspCredentials(targetUrl, username, password) {
  const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  const unauthenticated = await deviceRequest(targetUrl, '/status');
  await unauthenticated.body?.cancel();
  if (![401, 403].includes(unauthenticated.status)) {
    throw Object.assign(new Error('The ESP8266 must require HTTP Basic authentication on GET /status.'), { statusCode: 502 });
  }
  const response = await deviceRequest(targetUrl, '/status', authorization);
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) {
      throw Object.assign(new Error('The ESP8266 rejected those credentials.'), { statusCode: 401 });
    }
    throw Object.assign(new Error('The ESP8266 returned an error.'), { statusCode: 502 });
  }
  const reading = await getReading(response);
  return { authorization, reading };
}

async function fetchUserEspDevice(userId, deviceId, userToken) {
  const filter = deviceId
    ? `user_id=eq.${encodeURIComponent(userId)}&device_id=eq.${encodeURIComponent(deviceId)}`
    : `user_id=eq.${encodeURIComponent(userId)}&order=updated_at.desc&limit=1`;
  const rows = await supabaseRest(`user_esp_devices?${filter}&select=*`, { userToken });
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function recordTelemetryAndStatus(relay, reading) {
  const nowIso = new Date().toISOString();
  const telemetryRow = mapTelemetryRow(relay.userId, relay.deviceId, reading);
  await supabaseRest('esp_telemetry', { method: 'POST', body: telemetryRow, userToken: relay.userToken });
  await supabaseRest(
    `user_esp_devices?user_id=eq.${encodeURIComponent(relay.userId)}&device_id=eq.${encodeURIComponent(relay.deviceId)}`,
    {
      method: 'PATCH',
      body: { is_connected: true, last_seen_at: nowIso, last_online_at: nowIso, control_mode: reading.mode, target_angle: clampAngle(reading.angle) },
      userToken: relay.userToken
    }
  );
  relay.lastKnownMode = reading.mode;
  relay.lastKnownAngle = clampAngle(reading.angle);
  relay.lastSeenAt = nowIso;
  relay.isConnected = true;
}

function registerRelay({ userId, deviceId, targetUrl, authorization, userToken, controlMode, targetAngle }) {
  const key = `${userId}:${deviceId}`;
  const relay = activeRelays.get(key) || {
    key, userId, deviceId, inFlight: false, isConnected: true,
    lastKnownMode: controlMode || 'auto', lastKnownAngle: clampAngle(targetAngle ?? 45),
    desiredMode: controlMode || 'auto', desiredAngle: clampAngle(targetAngle ?? 45), lastSupabaseSyncAt: 0
  };
  relay.targetUrl = targetUrl;
  relay.authorization = authorization;
  if (userToken) relay.userToken = userToken;
  activeRelays.set(key, relay);
  return relay;
}

setInterval(() => {
  for (const relay of activeRelays.values()) {
    if (relay.inFlight) continue;
    relay.inFlight = true;
    (async () => {
      try {
        const response = await deviceRequest(relay.targetUrl, '/status', relay.authorization, undefined, 1800);
        if (!response.ok) { await response.body?.cancel(); throw new Error('ESP status HTTP ' + response.status); }
        const reading = await getReading(response);
        await recordTelemetryAndStatus(relay, reading);
      } catch {
        if (relay.isConnected) {
          relay.isConnected = false;
          supabaseRest(
            `user_esp_devices?user_id=eq.${encodeURIComponent(relay.userId)}&device_id=eq.${encodeURIComponent(relay.deviceId)}`,
            { method: 'PATCH', body: { is_connected: false }, userToken: relay.userToken }
          ).catch(() => {});
        }
      } finally {
        relay.inFlight = false;
      }
    })();
  }
}, 1000).unref();

// ============================================================================
// HTTP ROUTER
// ============================================================================
function generatePairingCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  let out = 'SOL-';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const ip = getClientIp(req);
  const next = url.searchParams.get('next') === 'admin' ? 'admin' : 'device';
  const token = /(?:^|;\s*)solstice_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  const existing = sessions.get(token);
  const session = existing?.expires > Date.now() ? existing : null;

  // Allow hardware ESP8266 POST /api/v2/pairing/claim without a browser Origin header
  if (req.method === 'POST' && path !== '/api/v2/pairing/claim' && !isOriginAllowed(req)) {
    return reply(res, 403, 'Invalid request origin.');
  }

  // Health check for Render
  if (req.method === 'GET' && path === '/healthz') {
    return json(res, 200, {
      ok: true,
      service: 'solstice-cloud-v2',
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      supabaseConfigured: hasSupabasePublic(),
      serviceRoleConfigured: hasServiceRole(),
      mqttConfigured: hasMqttConfig(),
      mqttConnected
    });
  }

  // Static pages & assets
  if (req.method === 'GET' && assets.has(path)) {
    const [body, type] = assets.get(path);
    return reply(res, 200, body, type);
  }
  if (req.method === 'GET' && path === '/signin') return redirect(res, '/auth?mode=signin');
  if (req.method === 'GET' && path === '/signup') return redirect(res, '/auth?mode=signup');
  if (req.method === 'GET' && path === '/login') {
    if (session && next === 'admin') return redirect(res, '/admin');
    return loginPage(res, next);
  }
  if (req.method === 'GET' && path === '/admin') {
    return session ? adminPage(res, session) : redirect(res, '/login?next=admin');
  }

  // Legacy local Basic-Auth login/logout
  if (req.method === 'POST' && path === '/login') {
    const fields = new URLSearchParams(await readBody(req, 4096));
    const target = fields.get('next') === 'admin' ? 'admin' : 'device';
    if (!defaultDevice) return loginPage(res, target, 'Set the device URL before signing in.', 503);
    const username = fields.get('username') ?? '';
    const password = fields.get('password') ?? '';
    if (!username || username.length > 128 || username.includes(':') || !password || password.length > 256) {
      return loginPage(res, target, 'Enter your ESP8266 credentials.', 400);
    }
    if (!checkRateLimit('legacy_login', ip, 8, 60_000)) {
      return loginPage(res, target, 'Too many attempts. Try again shortly.', 429);
    }
    try {
      const { authorization } = await verifyEspCredentials(defaultDevice, username, password);
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
      sessions.delete(token);
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { username, authorization, expires: Date.now() + sessionAge });
      res.setHeader('Set-Cookie', cookieValue(id, sessionAge / 1000));
      return redirect(res, target === 'admin' ? '/admin' : '/');
    } catch (err) {
      return loginPage(res, target, err.message || 'Could not verify ESP8266 credentials.', err.statusCode || 502);
    }
  }
  if (req.method === 'POST' && path === '/logout') {
    sessions.delete(token);
    res.setHeader('Set-Cookie', cookieValue('', 0));
    return redirect(res, '/');
  }

  // ==========================================================================
  // V2 ESP8266 HARDWARE PAIRING CLAIM (HTTPS, single-use expiring code)
  // ==========================================================================
  // Hardware-authenticated reset: revoke server credentials before unlinking ownership.
  if (req.method === 'POST' && path === '/api/v2/device/reset') {
    if (!hasServiceRole()) return json(res, 503, { error: 'Server credentials unavailable; device was not reset.' });
    const payload = await readJsonBody(req);
    const deviceId = String(payload?.deviceId || '').trim();
    const deviceSecret = String(payload?.deviceSecret || '');
    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(deviceId) || !deviceSecret || deviceSecret.length > 256) return json(res, 400, { error: 'Valid device credentials are required.' });
    if (!checkRateLimit('device_reset', deviceId, 5, 60000)) return json(res, 429, { error: 'Too many reset attempts.' });
    const auth = await verifyDeviceCredential(deviceId, deviceSecret);
    if (!auth) return json(res, 401, { error: 'Device authentication failed; reset was not performed.' });
    await supabaseRest('device_credentials?user_id=eq.' + encodeURIComponent(auth.userId) + '&device_id=eq.' + encodeURIComponent(deviceId) + '&revoked_at=is.null', { method: 'PATCH', body: { revoked_at: new Date().toISOString() }, requireServiceRole: true });
    deviceAuthCache.delete(deviceId);
    activeRelays.delete(auth.userId + ':' + deviceId);
    await supabaseRest('pairing_sessions?user_id=eq.' + encodeURIComponent(auth.userId) + '&or=(claimed_device_id.eq.' + encodeURIComponent(deviceId) + ',target_device_id.eq.' + encodeURIComponent(deviceId) + ')', { method: 'DELETE', requireServiceRole: true }).catch(() => {});
    await supabaseRest('user_esp_devices?user_id=eq.' + encodeURIComponent(auth.userId) + '&device_id=eq.' + encodeURIComponent(deviceId), { method: 'DELETE', requireServiceRole: true });
    return json(res, 200, { ok: true, unlinked: true, credentialsRevoked: true, deviceId });
  }
  if (req.method === 'POST' && path === '/api/v2/pairing/claim') {
    if (!checkRateLimit('pairing_claim', ip, 15, 60_000)) {
      return json(res, 429, { error: 'Too many pairing attempts. Try again in a minute.' });
    }
    if (!hasServiceRole()) {
      return json(res, 503, { error: 'Server missing SUPABASE_SERVICE_ROLE_KEY for cloud pairing.' });
    }
    const payload = await readJsonBody(req);
    const pairingCode = String(payload?.pairingCode || '').trim().toUpperCase();
    const rawChipId = String(payload?.chipId || '').trim().replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    const claimedBoardType = payload?.boardType ? normalizeBoardType(payload.boardType, null) : null;
    if (!/^SOL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(pairingCode)) {
      return json(res, 400, { error: 'Invalid pairing code format.' });
    }
    if (!rawChipId || rawChipId.length < 4 || rawChipId.length > 32) {
      return json(res, 400, { error: 'Valid hardware chipId is required.' });
    }

    const nowIso = new Date().toISOString();
    // Atomic single-use claim: only succeeds if used_at IS NULL and expires_at > now()
    const claimedSessions = await supabaseRest(
      `pairing_sessions?pairing_code=eq.${encodeURIComponent(pairingCode)}&used_at=is.null&expires_at=gt.${encodeURIComponent(nowIso)}`,
      {
        method: 'PATCH',
        body: { used_at: nowIso },
        prefer: 'return=representation',
        requireServiceRole: true
      }
    );
    const sessionRow = claimedSessions?.[0];
    if (!sessionRow) {
      return json(res, 404, { error: 'Pairing code is invalid, expired, or already used.' });
    }

    const userId = sessionRow.user_id;
    const boardType = normalizeBoardType(sessionRow.board_type || claimedBoardType, 'esp8266');
    const sensorType = normalizeSensorType(sessionRow.sensor_type, 'none');
    const deviceLocation = sessionRow.device_location || null;
    if (claimedBoardType && sessionRow.board_type && claimedBoardType !== normalizeBoardType(sessionRow.board_type)) {
      return json(res, 409, { error: `Board mismatch: session expects ${sessionRow.board_type.toUpperCase()} but hardware reported ${claimedBoardType.toUpperCase()}.` });
    }
    // Reuse existing permanent device_id if this chipId or target_device_id already belongs to user
    const requestedDeviceId = String(payload?.deviceId || '').trim();
    if (requestedDeviceId && !/^[a-zA-Z0-9_-]{2,64}$/.test(requestedDeviceId)) return json(res, 400, { error: 'Invalid permanent device ID.' });
    if (requestedDeviceId && sessionRow.target_device_id && requestedDeviceId !== sessionRow.target_device_id) {
      return json(res, 409, { error: 'Pairing session device ID does not match the permanent hardware ID.' });
    }
    let deviceId = requestedDeviceId || sessionRow.target_device_id || '';
    if (!deviceId) {
      const existingChip = await supabaseRest(
        `user_esp_devices?user_id=eq.${encodeURIComponent(userId)}&chip_id=eq.${encodeURIComponent(rawChipId)}&select=device_id&limit=1`,
        { requireServiceRole: true }
      );
      deviceId = existingChip?.[0]?.device_id || (`${boardType}-${rawChipId}`);
    }

    const deviceSecret = randomBytes(24).toString('base64url');
    const { saltHex, hashHex } = hashSecret(deviceSecret);
    const mqttDetails = getMqttConnectionDetails();

    await supabaseRest('user_esp_devices?on_conflict=user_id,device_id', {
      method: 'POST',
      body: {
        user_id: userId,
        device_id: deviceId,
        device_name: sessionRow.device_name || 'Solar Tracker',
        board_type: boardType,
        sensor_type: sensorType,
        location: deviceLocation,
        chip_id: rawChipId,
        firmware_version: typeof payload.firmwareVersion === 'string' ? payload.firmwareVersion.slice(0, 32) : '2.1.0',
        ip_address: typeof payload.ipAddress === 'string' ? payload.ipAddress.slice(0, 64) : null,
        wifi_ssid: typeof payload.wifiSsid === 'string' ? payload.wifiSsid.slice(0, 64) : null,
        wifi_rssi_dbm: Number.isFinite(Number(payload.wifiRssiDbm)) ? Math.round(Number(payload.wifiRssiDbm)) : null,
        is_connected: true,
        last_seen_at: nowIso,
        last_online_at: nowIso
      },
      prefer: 'resolution=merge-duplicates,return=minimal',
      requireServiceRole: true
    });

    await supabaseRest('device_credentials?on_conflict=user_id,device_id', {
      method: 'POST',
      body: {
        user_id: userId,
        device_id: deviceId,
        secret_salt: saltHex,
        secret_hash: hashHex,
        mqtt_client_id: deviceId,
        revoked_at: null,
        last_auth_at: nowIso
      },
      prefer: 'resolution=merge-duplicates,return=minimal',
      requireServiceRole: true
    });
    deviceAuthCache.delete(deviceId);

    const cfgRows = await supabaseRest('device_configs?on_conflict=user_id,device_id', {
      method: 'POST',
      body: { user_id: userId, device_id: deviceId, board_type: boardType, sensor_type: sensorType },
      prefer: 'resolution=merge-duplicates,return=representation',
      requireServiceRole: true
    });
    const cfg = cfgRows?.[0] || { min_angle: 20, max_angle: 160, step_angle: 5, telemetry_interval_ms: 2000, ldr_active_low: true, sensor_type: sensorType };

    await supabaseRest(
      `pairing_sessions?id=eq.${encodeURIComponent(sessionRow.id)}`,
      { method: 'PATCH', body: { claimed_device_id: deviceId }, requireServiceRole: true }
    );

    await logDeviceEvent(userId, deviceId, 'paired', 'info', `Paired ${boardType.toUpperCase()} (${deviceId}) via one-time code.`, {
      chipId: rawChipId,
      boardType,
      sensorType,
      wifiSsid: payload.wifiSsid || null
    });

    return json(res, 200, {
      ok: true,
      deviceId,
      deviceName: sessionRow.device_name || 'Solar Tracker',
      boardType,
      sensorType,
      deviceLocation,
      deviceSecret,
      mqttConfigured: Boolean(mqttDetails),
      mqttBrokerHost: mqttDetails?.host || '',
      mqttBrokerPort: mqttDetails?.port || 8883,
      mqttTls: mqttDetails?.tls ?? true,
      mqttUsername: MQTT_DEVICE_USERNAME,
      mqttPassword: MQTT_DEVICE_PASSWORD,
      topicPrefix: `solstice/v1/devices/${deviceId}`,
      config: {
        minAngle: cfg.min_angle,
        maxAngle: cfg.max_angle,
        stepAngle: cfg.step_angle,
        telemetryIntervalMs: cfg.telemetry_interval_ms,
        ldrActiveLow: cfg.ldr_active_low,
        sensorType: cfg.sensor_type || sensorType
      }
    });
  }

  // ==========================================================================
  // V2 AUTHENTICATED USER CLOUD ENDPOINTS
  // ==========================================================================
  if (path.startsWith('/api/v2/')) {
    const user = await verifySupabaseUser(req);
    if (!user) return json(res, 401, { error: 'Supabase account sign-in required' });

    // 1. Create temporary single-use pairing code
    if (req.method === 'POST' && path === '/api/v2/pairing/create') {
      if (!checkRateLimit('pairing_create', user.id, 15, 60_000)) {
        return json(res, 429, { error: 'Too many pairing codes created. Wait a moment.' });
      }
      const payload = await readJsonBody(req);
      const deviceName = String(payload?.deviceName || 'Solar Tracker').trim().slice(0, 64) || 'Solar Tracker';
      const boardType = normalizeBoardType(payload?.boardType, null);
      if (!boardType) {
        return json(res, 400, { error: 'Please select a valid board type (ESP8266 or ESP32).' });
      }
      const sensorType = normalizeSensorType(payload?.sensorType, 'none');
      const deviceLocation = payload?.deviceLocation ? String(payload.deviceLocation).trim().slice(0, 96) : null;
      const targetDeviceId = payload?.targetDeviceId ? String(payload.targetDeviceId).trim() : null;
      if (targetDeviceId && !/^[a-zA-Z0-9_-]{2,64}$/.test(targetDeviceId)) {
        return json(res, 400, { error: 'Invalid target device ID.' });
      }

      await supabaseRest('user_profiles?on_conflict=id', {
        method: 'POST',
        body: { id: user.id, email: user.email || '' },
        prefer: 'resolution=merge-duplicates,return=minimal',
        userToken: user.token
      });

      const pairingCode = generatePairingCode();
      const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      await supabaseRest('pairing_sessions', {
        method: 'POST',
        body: {
          user_id: user.id,
          pairing_code: pairingCode,
          device_name: deviceName,
          board_type: boardType,
          sensor_type: sensorType,
          device_location: deviceLocation,
          target_device_id: targetDeviceId,
          expires_at: expiresAt
        },
        userToken: user.token
      });

      return json(res, 200, {
        pairingCode,
        expiresAt,
        deviceName,
        boardType,
        sensorType,
        deviceLocation,
        cloudUrl: getEffectiveOrigin(req),
        mqttReady: hasMqttConfig()
      });
    }

    // 2. Check pairing session claim status
    const pairingStatusMatch = /^\/api\/v2\/pairing\/([A-Z0-9-]+)\/status$/i.exec(path);
    if (req.method === 'GET' && pairingStatusMatch) {
      const code = pairingStatusMatch[1].toUpperCase();
      const rows = await supabaseRest(
        `pairing_sessions?user_id=eq.${encodeURIComponent(user.id)}&pairing_code=eq.${encodeURIComponent(code)}&select=*&limit=1`,
        { userToken: user.token }
      );
      const row = rows?.[0];
      if (!row) return json(res, 404, { error: 'Pairing code not found' });

      let device = null;
      let latestTelemetry = null;
      if (row.claimed_device_id) {
        const [devRows, telRows] = await Promise.all([
          supabaseRest(
            `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(row.claimed_device_id)}&select=*&limit=1`,
            { userToken: user.token }
          ),
          supabaseRest(
            `esp_telemetry?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(row.claimed_device_id)}&order=recorded_at.desc&limit=1&select=*`,
            { userToken: user.token }
          ).catch(() => [])
        ]);
        device = sanitizeDevice(devRows?.[0]);
        latestTelemetry = telRows?.[0] || null;
      }

      const expired = !row.used_at && new Date(row.expires_at).getTime() <= Date.now();
      const heartbeatSeen = Boolean(device?.is_connected && device?.last_seen_at);
      const verificationState = row.used_at
        ? (heartbeatSeen ? 'connected' : 'pairing')
        : expired ? 'failed' : 'waiting';
      return json(res, 200, {
        status: row.used_at ? 'claimed' : expired ? 'expired' : 'pending',
        verificationState,
        claimedDeviceId: row.claimed_device_id || null,
        boardType: row.board_type || device?.board_type || 'esp8266',
        sensorType: row.sensor_type || device?.sensor_type || 'none',
        expiresAt: row.expires_at,
        device,
        latestTelemetry
      });
    }

    // 3. Dashboard overview (devices summary + latest telemetry + alerts + events)
    if (req.method === 'GET' && path === '/api/v2/dashboard') {
      const [deviceRows, alertRows, eventRows] = await Promise.all([
        supabaseRest(`user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&select=*`, { userToken: user.token }),
        supabaseRest(`device_alerts?user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=25&select=*`, { userToken: user.token }).catch(() => []),
        supabaseRest(`device_events?user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=25&select=*`, { userToken: user.token }).catch(() => [])
      ]);

      const devices = (deviceRows || []).map(sanitizeDevice);
      const latestTelemetryByDevice = {};
      await Promise.all(devices.map(async d => {
        const tRows = await supabaseRest(
          `esp_telemetry?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(d.device_id)}&order=recorded_at.desc&limit=1&select=*`,
          { userToken: user.token }
        ).catch(() => []);
        if (tRows?.[0]) latestTelemetryByDevice[d.device_id] = tRows[0];
      }));

      const onlineCount = devices.filter(d => d.is_connected).length;
      const alerts = alertRows || [];
      return json(res, 200, {
        summary: {
          total: devices.length,
          online: onlineCount,
          offline: devices.length - onlineCount
        },
        devices,
        latestTelemetryByDevice,
        alerts,
        unacknowledgedAlertsCount: alerts.filter(a => !a.acknowledged).length,
        recentEvents: eventRows || [],
        mqttConfigured: hasMqttConfig(),
        mqttConnected
      });
    }

    // 4. Devices list
    if (req.method === 'GET' && path === '/api/v2/devices') {
      const rows = await supabaseRest(
        `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&select=*`,
        { userToken: user.token }
      );
      return json(res, 200, { devices: (rows || []).map(sanitizeDevice) });
    }

    // 5. Alerts list & acknowledgement
    if (req.method === 'GET' && path === '/api/v2/alerts') {
      const rows = await supabaseRest(
        `device_alerts?user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=50&select=*`,
        { userToken: user.token }
      );
      return json(res, 200, { alerts: rows || [] });
    }
    if (req.method === 'POST' && path === '/api/v2/alerts/ack-all') {
      await supabaseRest(
        `device_alerts?user_id=eq.${encodeURIComponent(user.id)}&acknowledged=eq.false`,
        { method: 'PATCH', body: { acknowledged: true, acknowledged_at: new Date().toISOString() }, userToken: user.token }
      );
      return json(res, 200, { ok: true });
    }
    const ackOneMatch = /^\/api\/v2\/alerts\/(\d+)\/ack$/.exec(path);
    if (req.method === 'POST' && ackOneMatch) {
      await supabaseRest(
        `device_alerts?id=eq.${ackOneMatch[1]}&user_id=eq.${encodeURIComponent(user.id)}`,
        { method: 'PATCH', body: { acknowledged: true, acknowledged_at: new Date().toISOString() }, userToken: user.token }
      );
      return json(res, 200, { ok: true });
    }

    // 6. Device-specific routes (/api/v2/devices/:deviceId[/subroute])
    const devRouteMatch = /^\/api\/v2\/devices\/([a-zA-Z0-9_-]{2,64})(?:\/(history|events|config|command))?$/.exec(path);
    if (devRouteMatch) {
      const [, deviceId, subroute] = devRouteMatch;
      const owned = await fetchUserEspDevice(user.id, deviceId, user.token);
      if (!owned) return json(res, 404, { error: 'Device not found or access denied' });

      if (!subroute && req.method === 'GET') {
        const [telRows, cfgRows, cmdRows, evtRows] = await Promise.all([
          supabaseRest(`esp_telemetry?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}&order=recorded_at.desc&limit=1&select=*`, { userToken: user.token }),
          supabaseRest(`device_configs?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}&limit=1&select=*`, { userToken: user.token }).catch(() => []),
          supabaseRest(`device_commands?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}&order=created_at.desc&limit=10&select=*`, { userToken: user.token }).catch(() => []),
          supabaseRest(`device_events?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}&order=created_at.desc&limit=15&select=*`, { userToken: user.token }).catch(() => [])
        ]);
        return json(res, 200, {
          device: sanitizeDevice(owned),
          latestTelemetry: telRows?.[0] || null,
          config: cfgRows?.[0] || null,
          recentCommands: cmdRows || [],
          recentEvents: evtRows || []
        });
      }

      if (!subroute && req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const deviceName = String(body?.device_name || body?.deviceName || '').trim().slice(0, 64);
        if (!deviceName) return json(res, 400, { error: 'Device name cannot be empty' });
        const updated = await supabaseRest(
          `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}`,
          { method: 'PATCH', body: { device_name: deviceName }, prefer: 'return=representation', userToken: user.token }
        );
        return json(res, 200, { device: sanitizeDevice(updated?.[0]) });
      }

      if (!subroute && req.method === 'DELETE') {
        deviceAuthCache.delete(deviceId);
        activeRelays.delete(`${user.id}:${deviceId}`);
        await supabaseRest(
          `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}`,
          { method: 'DELETE', userToken: user.token }
        );
        return json(res, 200, { deleted: true });
      }

      if (subroute === 'history' && req.method === 'GET') {
        const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit')) || 60));
        const rows = await supabaseRest(
          `esp_telemetry?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}&order=recorded_at.desc&limit=${limit}&select=*`,
          { userToken: user.token }
        );
        return json(res, 200, { history: rows || [] });
      }

      if (subroute === 'events' && req.method === 'GET') {
        const rows = await supabaseRest(
          `device_events?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}&order=created_at.desc&limit=50&select=*`,
          { userToken: user.token }
        );
        return json(res, 200, { events: rows || [] });
      }

      if (subroute === 'config' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const minAngle = Math.min(90, Math.max(0, Math.round(Number(body.min_angle ?? 20))));
        const maxAngle = Math.min(180, Math.max(90, Math.round(Number(body.max_angle ?? 160))));
        const stepAngle = Math.min(45, Math.max(1, Math.round(Number(body.step_angle ?? 5))));
        const telemetryMs = Math.min(60000, Math.max(1000, Math.round(Number(body.telemetry_interval_ms ?? 2000))));
        const ldrActiveLow = body.ldr_active_low !== false;
        const lowBattery = Math.min(100, Math.max(0, Number(body.low_battery_threshold ?? 20)));
        const sensorType = body.sensor_type !== undefined
          ? normalizeSensorType(body.sensor_type, 'none')
          : normalizeSensorType(owned.sensor_type, 'none');
        if (minAngle >= maxAngle) return json(res, 400, { error: 'min_angle must be less than max_angle' });

        const saved = await supabaseRest('device_configs?on_conflict=user_id,device_id', {
          method: 'POST',
          body: {
            user_id: user.id,
            device_id: deviceId,
            board_type: normalizeBoardType(owned.board_type, 'esp8266'),
            sensor_type: sensorType,
            min_angle: minAngle,
            max_angle: maxAngle,
            step_angle: stepAngle,
            telemetry_interval_ms: telemetryMs,
            ldr_active_low: ldrActiveLow,
            low_battery_threshold: lowBattery
          },
          prefer: 'resolution=merge-duplicates,return=representation',
          userToken: user.token
        });

        await supabaseRest(
          `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}`,
          { method: 'PATCH', body: { sensor_type: sensorType }, userToken: user.token }
        ).catch(() => {});

        let pushedViaMqtt = false;
        if (mqttConnected) {
          await publishMqtt(`solstice/v1/devices/${deviceId}/config`, {
            minAngle, maxAngle, stepAngle, telemetryIntervalMs: telemetryMs, ldrActiveLow, sensorType, ts: Date.now()
          }).then(() => { pushedViaMqtt = true; }).catch(() => {});
        }
        return json(res, 200, { config: saved?.[0] || null, pushedViaMqtt });
      }

      if (subroute === 'command' && req.method === 'POST') {
        if (!checkRateLimit('device_cmd', `${user.id}:${deviceId}`, 60, 60_000)) {
          return json(res, 429, { error: 'Command rate limit exceeded. Slow down slightly.' });
        }
        const payload = await readJsonBody(req);
        const hasMode = 'mode' in payload;
        const hasAngle = 'angle' in payload;
        const action = payload.action;
        if (hasMode && !['auto', 'manual'].includes(payload.mode)) {
          return json(res, 400, { error: 'Invalid mode' });
        }
        if (hasAngle && (!Number.isInteger(payload.angle) || payload.angle < 0 || payload.angle > 180)) {
          return json(res, 400, { error: 'Angle must be an integer between 0 and 180' });
        }
        if (!hasMode && !hasAngle && !action) {
          return json(res, 400, { error: 'Empty command' });
        }

        const commandType = action ? String(action).slice(0, 32)
          : hasMode && hasAngle ? 'set_mode_and_angle'
            : hasMode ? 'set_mode' : 'set_angle';

        const cmdRows = await supabaseRest('device_commands', {
          method: 'POST',
          body: {
            user_id: user.id,
            device_id: deviceId,
            command_type: commandType,
            payload,
            status: 'pending'
          },
          prefer: 'return=representation',
          userToken: user.token
        });
        const cmdRecord = cmdRows?.[0];

        const patch = {};
        if (hasMode) patch.control_mode = payload.mode;
        if (hasAngle) patch.target_angle = clampAngle(payload.angle, 0, 180);
        if (Object.keys(patch).length) {
          await supabaseRest(
            `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceId)}`,
            { method: 'PATCH', body: patch, userToken: user.token }
          );
        }

        // Cloud MQTT TLS delivery (primary path for remote anywhere control)
        if (mqttConnected && owned.chip_id) {
          await publishMqtt(`solstice/v1/devices/${deviceId}/command`, {
            commandId: cmdRecord?.id,
            ...payload,
            ts: Date.now()
          });
          if (cmdRecord?.id) {
            await supabaseRest(
              `device_commands?id=eq.${encodeURIComponent(cmdRecord.id)}`,
              { method: 'PATCH', body: { status: 'sent' }, userToken: user.token }
            ).catch(() => {});
          }
          return json(res, 200, { acknowledged: true, transport: 'mqtt', commandId: cmdRecord?.id });
        }

        // Legacy local HTTP Basic Auth fallback if device was paired locally without MQTT
        if (owned.esp_username && owned.esp_password && (owned.device_url || defaultDevice)) {
          const authHeader = 'Basic ' + Buffer.from(owned.esp_username + ':' + owned.esp_password).toString('base64');
          const targetUrl = owned.device_url ? validateDeviceBaseUrl(owned.device_url) : defaultDevice;
          const espResp = await deviceRequest(targetUrl, '/command', authHeader, payload);
          if (!espResp.ok) {
            await espResp.body?.cancel();
            return json(res, 502, { error: 'ESP8266 rejected command' });
          }
          await espResp.body?.cancel();
          const stResp = await deviceRequest(targetUrl, '/status', authHeader);
          const reading = stResp.ok ? await getReading(stResp) : null;
          if (cmdRecord?.id) {
            await supabaseRest(
              `device_commands?id=eq.${encodeURIComponent(cmdRecord.id)}`,
              { method: 'PATCH', body: { status: 'acknowledged', acknowledged_at: new Date().toISOString() }, userToken: user.token }
            ).catch(() => {});
          }
          return json(res, 200, { acknowledged: true, transport: 'http-local', reading });
        }

        return json(res, 503, { error: 'MQTT broker disconnected or device not yet connected to Solstice Cloud.' });
      }
    }

    return json(res, 404, { error: 'Unknown API v2 endpoint' });
  }

  // ==========================================================================
  // LEGACY V1 ENDPOINTS (Preserved for compatibility)
  // ==========================================================================
  if (req.method === 'POST' && path === '/api/device/pair') {
    const user = await verifySupabaseUser(req);
    if (!user) return json(res, 401, { error: 'Supabase account sign-in required' });

    const payload = await readJsonBody(req);
    const deviceId = String(payload?.deviceId || 'solar-tracker-main').trim();
    const espUsername = String(payload?.espUsername || '').trim();
    const espPassword = String(payload?.espPassword || '');
    const rawUrl = String(payload?.deviceUrl || '').trim();

    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(deviceId)) {
      return json(res, 400, { error: 'Device ID must be 2-64 characters (letters, numbers, - or _).' });
    }
    if (!espUsername || espUsername.length > 128 || espUsername.includes(':') || !espPassword || espPassword.length > 256) {
      return json(res, 400, { error: 'Enter a valid ESP8266 username and password.' });
    }

    let targetUrl = defaultDevice;
    if (rawUrl) {
      try { targetUrl = validateDeviceBaseUrl(rawUrl); } catch (err) { return json(res, 400, { error: err.message }); }
    }
    if (!targetUrl) {
      return json(res, 400, { error: 'Enter the ESP8266 URL/IP (e.g. http://192.168.1.50) or use Cloud Pairing.' });
    }

    try {
      const { authorization, reading } = await verifyEspCredentials(targetUrl, espUsername, espPassword);
      const nowIso = new Date().toISOString();

      await supabaseRest('user_profiles?on_conflict=id', {
        method: 'POST',
        body: { id: user.id, email: user.email || '' },
        prefer: 'resolution=merge-duplicates,return=minimal',
        userToken: user.token
      });

      const savedRows = await supabaseRest('user_esp_devices?on_conflict=user_id,device_id', {
        method: 'POST',
        body: {
          user_id: user.id, device_id: deviceId, esp_username: espUsername, esp_password: espPassword,
          device_url: targetUrl.href.replace(/\/+$/, ''), control_mode: reading.mode,
          target_angle: clampAngle(reading.angle), is_connected: true, last_seen_at: nowIso, last_online_at: nowIso
        },
        prefer: 'resolution=merge-duplicates,return=representation',
        userToken: user.token
      });

      const relay = registerRelay({
        userId: user.id, deviceId, targetUrl, authorization, userToken: user.token,
        controlMode: reading.mode, targetAngle: clampAngle(reading.angle)
      });
      await recordTelemetryAndStatus(relay, reading);

      return json(res, 200, { paired: true, connected: true, device: sanitizeDevice(savedRows?.[0]), reading });
    } catch (err) {
      return json(res, err.statusCode || 502, { error: err.message || 'Could not pair ESP8266 device.' });
    }
  }

  if (req.method === 'POST' && path === '/api/device/connect') {
    const user = await verifySupabaseUser(req);
    if (!user) return json(res, 401, { error: 'Supabase account sign-in required' });

    const payload = await readJsonBody(req);
    const deviceRow = await fetchUserEspDevice(user.id, payload?.deviceId, user.token);
    if (!deviceRow) return json(res, 200, { paired: false, connected: false });

    // If cloud MQTT device (has chip_id and no local esp_username/device_url), return cloud state directly
    if (deviceRow.chip_id && !deviceRow.esp_username) {
      return json(res, 200, {
        paired: true,
        connected: Boolean(deviceRow.is_connected),
        device: sanitizeDevice(deviceRow)
      });
    }

    let targetUrl = defaultDevice;
    if (deviceRow.device_url) {
      try { targetUrl = validateDeviceBaseUrl(deviceRow.device_url); } catch { /* ignore */ }
    }
    if (!targetUrl || !deviceRow.esp_username) {
      return json(res, 200, { paired: true, connected: Boolean(deviceRow.is_connected), device: sanitizeDevice(deviceRow) });
    }

    try {
      const { authorization, reading } = await verifyEspCredentials(targetUrl, deviceRow.esp_username, deviceRow.esp_password);
      const relay = registerRelay({
        userId: user.id, deviceId: deviceRow.device_id, targetUrl, authorization,
        userToken: user.token, controlMode: deviceRow.control_mode, targetAngle: deviceRow.target_angle
      });
      await recordTelemetryAndStatus(relay, reading);
      return json(res, 200, {
        paired: true, connected: true,
        device: { ...sanitizeDevice(deviceRow), is_connected: true, control_mode: reading.mode, target_angle: clampAngle(reading.angle), last_seen_at: relay.lastSeenAt },
        reading
      });
    } catch (err) {
      return json(res, 200, { paired: true, connected: false, device: { ...sanitizeDevice(deviceRow), is_connected: false }, error: err.message });
    }
  }

  if (req.method === 'POST' && path === '/api/device/disconnect-view') {
    const user = await verifySupabaseUser(req);
    if (user) {
      for (const [key, relay] of activeRelays) {
        if (relay.userId === user.id) activeRelays.delete(key);
      }
    }
    return json(res, 200, { detached: true });
  }

  if (req.method === 'GET' && path === '/api/session') {
    const user = await verifySupabaseUser(req);
    return json(res, 200, { authenticated: Boolean(session && user) });
  }

  const statusRoute = path === '/api/status' && req.method === 'GET';
  const commandRoute = path === '/api/command' && req.method === 'POST';
  if (!statusRoute && !commandRoute) return reply(res, 404, 'Page not found.');

  const user = await verifySupabaseUser(req);
  if (!user) return json(res, 401, { error: 'Supabase account sign-in required' });

  const payload = commandRoute ? await readJsonBody(req) : null;
  const requestedDeviceId = commandRoute
    ? (payload?.deviceId ? String(payload.deviceId) : undefined)
    : (url.searchParams.get('deviceId') || undefined);

  const saved = await fetchUserEspDevice(user.id, requestedDeviceId, user.token);
  if (!saved) return json(res, 401, { error: 'No paired ESP8266 device found.' });

  if (commandRoute && mqttConnected && saved.chip_id) {
    // Route legacy /api/command smoothly through MQTT V2 when paired via Cloud
    const hasMode = 'mode' in (payload ?? {});
    const hasAngle = 'angle' in (payload ?? {});
    if (hasMode && !['auto', 'manual'].includes(payload.mode)) return json(res, 400, { error: 'Invalid mode' });
    if (hasAngle && (!Number.isInteger(payload.angle) || payload.angle < 20 || payload.angle > 160)) return json(res, 400, { error: 'Invalid angle' });
    const patch = {};
    if (hasMode) patch.control_mode = payload.mode;
    if (hasAngle) patch.target_angle = payload.angle;
    if (Object.keys(patch).length) {
      await supabaseRest(
        `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(saved.device_id)}`,
        { method: 'PATCH', body: patch, userToken: user.token }
      );
    }
    await publishMqtt(`solstice/v1/devices/${saved.device_id}/command`, { ...payload, ts: Date.now() });
    return json(res, 200, { acknowledged: true, transport: 'mqtt' });
  }

  let relay = activeRelays.get(`${user.id}:${saved.device_id}`);
  let authorization = relay?.authorization || session?.authorization || (saved.esp_username ? 'Basic ' + Buffer.from(saved.esp_username + ':' + saved.esp_password).toString('base64') : null);
  let targetUrl = relay?.targetUrl || (saved.device_url ? validateDeviceBaseUrl(saved.device_url) : defaultDevice);

  if (!authorization || !targetUrl) {
    return json(res, 503, { error: 'Device uses Cloud MQTT or is not connected.' });
  }

  let command;
  if (commandRoute) {
    const hasMode = 'mode' in (payload ?? {});
    const hasAngle = 'angle' in (payload ?? {});
    if (hasMode && !['auto', 'manual'].includes(payload.mode)) return json(res, 400, { error: 'Invalid tracking mode' });
    if (hasAngle && (!Number.isInteger(payload.angle) || payload.angle < 20 || payload.angle > 160)) return json(res, 400, { error: 'Invalid angle' });
    if (!hasMode && !hasAngle) return json(res, 400, { error: 'Invalid tracker command' });
    command = hasMode && !hasAngle ? { mode: payload.mode } : hasAngle && !hasMode ? { angle: payload.angle } : { mode: payload.mode, angle: payload.angle };
  }

  try {
    const response = await deviceRequest(targetUrl, statusRoute ? '/status' : '/command', authorization, command);
    if (!response.ok) {
      await response.body?.cancel();
      return json(res, response.status === 401 ? 401 : 502, { error: 'ESP8266 rejected request' });
    }
    if (statusRoute) {
      const reading = await getReading(response);
      if (relay) await recordTelemetryAndStatus(relay, reading).catch(() => {});
      return json(res, 200, reading);
    }
    await response.body?.cancel();
    return json(res, 200, { acknowledged: true });
  } catch {
    return json(res, 502, { error: 'ESP8266 unavailable' });
  }
}

const listener = (req, res) => handle(req, res).catch(err => {
  if (!res.headersSent) {
    const status = err?.statusCode || 400;
    if (req.url?.startsWith('/api/')) json(res, status, { error: err?.message || 'Invalid request.' });
    else reply(res, status, err?.message || 'Invalid request.');
  } else {
    res.end();
  }
});

startMqttBridge();

const server = tls ? createHttpsServer(tls, listener) : createServer(listener);
const listenPort = Number(process.env.PORT) || config.port || 3000;
const listenHost = '0.0.0.0';

server.listen(listenPort, listenHost, () => {
  console.log(`Solstice Cloud V2 listening at ${protocol}//${listenHost}:${server.address().port}`);
  if (!hasServiceRole()) {
    console.warn('Warning: SUPABASE_SERVICE_ROLE_KEY is not set. Cloud pairing & MQTT telemetry ingestion require it.');
  }
  if (!hasMqttConfig()) {
    console.warn('Warning: MQTT_BROKER_URL is not set. Configure HiveMQ Cloud / EMQX TLS URL to enable remote MQTT.');
  }
});
