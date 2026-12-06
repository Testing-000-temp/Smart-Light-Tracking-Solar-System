import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const config = JSON.parse(readFileSync(new URL('config.json', import.meta.url), 'utf8'));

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

// Read public Supabase config fallback from public/supabase-config.js if env vars are omitted.
function loadPublicSupabaseDefaults() {
  try {
    const raw = readFileSync(new URL('public/supabase-config.js', import.meta.url), 'utf8');
    const urlMatch = /url\s*:\s*["']([^"']+)["']/.exec(raw);
    const keyMatch = /publishableKey\s*:\s*["']([^"']+)["']/.exec(raw);
    return {
      url: urlMatch?.[1] || '',
      publishableKey: keyMatch?.[1] || ''
    };
  } catch {
    return { url: '', publishableKey: '' };
  }
}

const publicSupabase = loadPublicSupabaseDefaults();

// ============================================================================
// SERVER-ONLY SUPABASE CONFIGURATION
// Set these via environment variables (recommended) or paste into config.json /
// the placeholders below. NEVER expose SUPABASE_SERVICE_ROLE_KEY to the browser
// or ESP8266 firmware.
// ============================================================================
const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  config.supabaseUrl ||
  publicSupabase.url ||
  'PASTE_YOUR_SUPABASE_URL_HERE'
).replace(/\/+$/, '');

const SUPABASE_PUBLISHABLE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  config.supabasePublishableKey ||
  publicSupabase.publishableKey ||
  'PASTE_YOUR_SUPABASE_PUBLISHABLE_KEY_HERE';

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  config.supabaseServiceRoleKey ||
  'PASTE_YOUR_SUPABASE_SERVICE_ROLE_KEY_HERE';

const isConfigured = value => Boolean(value && !String(value).startsWith('PASTE_'));
const hasSupabasePublic = () => isConfigured(SUPABASE_URL) && isConfigured(SUPABASE_PUBLISHABLE_KEY);
const hasServiceRole = () => isConfigured(SUPABASE_URL) && isConfigured(SUPABASE_SERVICE_ROLE_KEY);

const verifiedSupabaseTokens = new Map();
const activeRelays = new Map();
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

const sessions = new Map();
const attempts = new Map();
const escape = value => String(value).replace(/[&<>"']/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
}[ch]));

function reply(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; connect-src 'self' https://*.supabase.co wss://*.supabase.co; img-src 'self' https:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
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
<p>ESP8266 endpoint <strong>${escape(defaultDevice ? defaultDevice.host : 'Configured per device')}</strong></p>
<p>Open the dashboard to view live battery and tracker telemetry or change the tracking mode.</p>
<form method="post" action="/logout"><div class="actions">
<a class="toolbar-link" href="/">Open dashboard</a><button type="submit">Sign out</button></div></form>`);
}

async function readBody(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 8192) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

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

function prune(now) {
  for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
  for (const [key, attempt] of attempts) if (attempt.until <= now) attempts.delete(key);
  for (const [key, cached] of verifiedSupabaseTokens) if (cached.expires <= now) verifiedSupabaseTokens.delete(key);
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
      signal: AbortSignal.timeout(4000),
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

// Execute a Supabase PostgREST call using service_role on the server (or user JWT fallback for user-scoped operations).
async function supabaseRest(restPath, { method = 'GET', body, userToken, prefer } = {}) {
  if (!isConfigured(SUPABASE_URL)) throw new Error('SUPABASE_URL is not configured');
  const useServiceRole = hasServiceRole();
  const apiKey = useServiceRole ? SUPABASE_SERVICE_ROLE_KEY : SUPABASE_PUBLISHABLE_KEY;
  const bearer = useServiceRole ? SUPABASE_SERVICE_ROLE_KEY : userToken;
  if (!isConfigured(apiKey) || !bearer) {
    throw new Error('Supabase server credentials are missing. Set SUPABASE_SERVICE_ROLE_KEY.');
  }
  const headers = {
    apikey: apiKey,
    Authorization: 'Bearer ' + bearer
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(SUPABASE_URL + '/rest/v1/' + restPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4000),
    redirect: 'error'
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Supabase REST ${response.status}: ${detail || response.statusText}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function sanitizeDevice(row) {
  if (!row) return null;
  return {
    id: row.id,
    device_id: row.device_id,
    device_url: row.device_url || '',
    control_mode: row.control_mode,
    target_angle: row.target_angle,
    is_connected: Boolean(row.is_connected),
    last_seen_at: row.last_seen_at
  };
}

function clampAngle(value, min = 20, max = 160) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return 45;
  return Math.min(max, Math.max(min, num));
}

function mapTelemetryRow(userId, deviceId, data) {
  const solarPower = Number.isFinite(data.panelWatts)
    ? data.panelWatts
    : (Number.isFinite(data.panelVolts) && Number.isFinite(data.panelAmps) ? data.panelVolts * data.panelAmps : null);
  const batteryPower = Number.isFinite(data.batteryWatts)
    ? data.batteryWatts
    : (Number.isFinite(data.batteryVolts) && Number.isFinite(data.batteryAmps) ? data.batteryVolts * data.batteryAmps : null);
  const upperLdr = Number.isFinite(data.upperLdr) ? data.upperLdr
    : Number.isFinite(data.upper_ldr) ? data.upper_ldr
      : Number.isFinite(data.east) ? data.east
        : typeof data.eastLightDetected === 'boolean' ? (data.eastLightDetected ? 1 : 0) : null;
  const lowerLdr = Number.isFinite(data.lowerLdr) ? data.lowerLdr
    : Number.isFinite(data.lower_ldr) ? data.lower_ldr
      : Number.isFinite(data.west) ? data.west
        : typeof data.westLightDetected === 'boolean' ? (data.westLightDetected ? 1 : 0) : null;

  return {
    user_id: userId,
    device_id: deviceId,
    servo_angle: Math.round(data.angle),
    upper_ldr: upperLdr,
    lower_ldr: lowerLdr,
    east_light_detected: typeof data.eastLightDetected === 'boolean' ? data.eastLightDetected : null,
    west_light_detected: typeof data.westLightDetected === 'boolean' ? data.westLightDetected : null,
    solar_voltage: Number.isFinite(data.panelVolts) ? data.panelVolts : null,
    solar_current: Number.isFinite(data.panelAmps) ? data.panelAmps : null,
    solar_power: Number.isFinite(solarPower) ? solarPower : null,
    solar_shunt_mv: Number.isFinite(data.panelShuntMv) ? data.panelShuntMv : null,
    battery_voltage: Number.isFinite(data.batteryVolts) ? data.batteryVolts : null,
    battery_current: Number.isFinite(data.batteryAmps) ? data.batteryAmps : null,
    battery_power: Number.isFinite(batteryPower) ? batteryPower : null,
    battery_shunt_mv: Number.isFinite(data.batteryShuntMv) ? data.batteryShuntMv : null,
    battery_percent: Number.isFinite(data.batteryPercent) ? data.batteryPercent : null,
    wifi_rssi_dbm: Number.isFinite(data.wifiRssiDbm) ? data.wifiRssiDbm : null,
    uptime_seconds: Number.isFinite(data.uptimeSeconds) ? data.uptimeSeconds : null,
    control_mode: data.mode,
    recorded_at: new Date().toISOString()
  };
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
  await supabaseRest('esp_telemetry', {
    method: 'POST',
    body: telemetryRow,
    userToken: relay.userToken
  });
  await supabaseRest(
    `user_esp_devices?user_id=eq.${encodeURIComponent(relay.userId)}&device_id=eq.${encodeURIComponent(relay.deviceId)}`,
    {
      method: 'PATCH',
      body: {
        is_connected: true,
        last_seen_at: nowIso,
        control_mode: reading.mode,
        target_angle: clampAngle(reading.angle)
      },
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
  const existing = activeRelays.get(key);
  const relay = existing || {
    key,
    userId,
    deviceId,
    inFlight: false,
    isConnected: true,
    lastKnownMode: controlMode || 'auto',
    lastKnownAngle: clampAngle(targetAngle ?? 45),
    desiredMode: controlMode || 'auto',
    desiredAngle: clampAngle(targetAngle ?? 45),
    lastSupabaseSyncAt: 0
  };
  relay.targetUrl = targetUrl;
  relay.authorization = authorization;
  if (userToken) relay.userToken = userToken;
  if (controlMode) relay.desiredMode = controlMode;
  if (Number.isFinite(targetAngle)) relay.desiredAngle = clampAngle(targetAngle);
  activeRelays.set(key, relay);
  return relay;
}

// 1-second background relay: syncs live ESP8266 telemetry & mode/angle commands with Supabase.
async function runRelayTick() {
  for (const relay of activeRelays.values()) {
    if (relay.inFlight) continue;
    relay.inFlight = true;
    (async () => {
      try {
        // Every tick, check if Supabase desired state changed (when service_role or userToken is valid)
        if (Date.now() - relay.lastSupabaseSyncAt >= 900) {
          relay.lastSupabaseSyncAt = Date.now();
          try {
            const rows = await supabaseRest(
              `user_esp_devices?user_id=eq.${encodeURIComponent(relay.userId)}&device_id=eq.${encodeURIComponent(relay.deviceId)}&select=control_mode,target_angle`,
              { userToken: relay.userToken }
            );
            const row = rows?.[0];
            if (row) {
              if (row.control_mode && row.control_mode !== relay.lastKnownMode) {
                const cmdRes = await deviceRequest(relay.targetUrl, '/command', relay.authorization, { mode: row.control_mode }, 1800);
                await cmdRes.body?.cancel();
              }
              if (row.control_mode === 'manual' && Number.isInteger(row.target_angle) && row.target_angle !== relay.lastKnownAngle) {
                const angRes = await deviceRequest(relay.targetUrl, '/command', relay.authorization, { angle: row.target_angle }, 1800);
                await angRes.body?.cancel();
              }
            }
          } catch {
            // Keep polling ESP telemetry even if Supabase desired-state check fails transiently
          }
        }

        const response = await deviceRequest(relay.targetUrl, '/status', relay.authorization, undefined, 1800);
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('ESP status HTTP ' + response.status);
        }
        const reading = await getReading(response);
        await recordTelemetryAndStatus(relay, reading);
      } catch {
        if (relay.isConnected) {
          relay.isConnected = false;
          try {
            await supabaseRest(
              `user_esp_devices?user_id=eq.${encodeURIComponent(relay.userId)}&device_id=eq.${encodeURIComponent(relay.deviceId)}`,
              {
                method: 'PATCH',
                body: { is_connected: false },
                userToken: relay.userToken
              }
            );
          } catch { /* ignore transient offline status update error */ }
        }
      } finally {
        relay.inFlight = false;
      }
    })();
  }
}

setInterval(runRelayTick, 1000).unref();

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const next = url.searchParams.get('next') === 'admin' ? 'admin' : 'device';
  const token = /(?:^|;\s*)solstice_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  const existing = sessions.get(token);
  const session = existing?.expires > Date.now() ? existing : null;

  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== protocol + '//' + req.headers.host) {
    return reply(res, 403, 'Open this page directly on your dashboard server.');
  }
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
  if (req.method === 'POST' && path === '/login') {
    const fields = new URLSearchParams(await readBody(req));
    const target = fields.get('next') === 'admin' ? 'admin' : 'device';
    if (!defaultDevice) return loginPage(res, target, 'Set the device URL before signing in.', 503);
    const username = fields.get('username') ?? '';
    const password = fields.get('password') ?? '';
    if (!username || username.length > 128 || username.includes(':') || !password || password.length > 256) {
      return loginPage(res, target, 'Enter your ESP8266 credentials.', 400);
    }
    const now = Date.now();
    prune(now);
    const ip = req.socket.remoteAddress;
    const attempt = attempts.get(ip) || { count: 0, until: now + 60_000 };
    if (++attempt.count > 8) return loginPage(res, target, 'Too many attempts. Try again shortly.', 429);
    attempts.set(ip, attempt);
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

  // Pair & save ESP8266 credentials for the logged-in Supabase user
  if (req.method === 'POST' && path === '/api/device/pair') {
    const user = await verifySupabaseUser(req);
    if (!user) return json(res, 401, { error: 'Supabase account sign-in required' });

    const payload = JSON.parse(await readBody(req));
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
      try {
        targetUrl = validateDeviceBaseUrl(rawUrl);
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }
    if (!targetUrl) {
      return json(res, 400, { error: 'Enter the ESP8266 URL/IP (e.g. http://192.168.1.50) or set deviceUrl in config.json.' });
    }

    try {
      const { authorization, reading } = await verifyEspCredentials(targetUrl, espUsername, espPassword);
      const nowIso = new Date().toISOString();

      // Ensure user_profiles row exists
      await supabaseRest('user_profiles?on_conflict=id', {
        method: 'POST',
        body: { id: user.id, email: user.email || '' },
        prefer: 'resolution=merge-duplicates,return=minimal',
        userToken: user.token
      });

      const savedRows = await supabaseRest('user_esp_devices?on_conflict=user_id,device_id', {
        method: 'POST',
        body: {
          user_id: user.id,
          device_id: deviceId,
          esp_username: espUsername,
          esp_password: espPassword,
          device_url: targetUrl.href.replace(/\/+$/, ''),
          control_mode: reading.mode,
          target_angle: clampAngle(reading.angle),
          is_connected: true,
          last_seen_at: nowIso
        },
        prefer: 'resolution=merge-duplicates,return=representation',
        userToken: user.token
      });

      const savedDevice = Array.isArray(savedRows) ? savedRows[0] : savedRows;
      const relay = registerRelay({
        userId: user.id,
        deviceId,
        targetUrl,
        authorization,
        userToken: user.token,
        controlMode: reading.mode,
        targetAngle: clampAngle(reading.angle)
      });
      await recordTelemetryAndStatus(relay, reading);

      return json(res, 200, {
        paired: true,
        connected: true,
        device: sanitizeDevice(savedDevice),
        reading
      });
    } catch (err) {
      return json(res, err.statusCode || 502, { error: err.message || 'Could not pair ESP8266 device.' });
    }
  }

  // Automatically reconnect the logged-in user's saved ESP device from Supabase
  if (req.method === 'POST' && path === '/api/device/connect') {
    const user = await verifySupabaseUser(req);
    if (!user) return json(res, 401, { error: 'Supabase account sign-in required' });

    let payload = {};
    try {
      const raw = await readBody(req);
      if (raw) payload = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: 'Invalid JSON request body.' });
    }

    const deviceRow = await fetchUserEspDevice(user.id, payload?.deviceId, user.token);
    if (!deviceRow) return json(res, 200, { paired: false, connected: false });

    let targetUrl = defaultDevice;
    if (deviceRow.device_url) {
      try { targetUrl = validateDeviceBaseUrl(deviceRow.device_url); } catch { /* fall back to defaultDevice */ }
    }
    if (!targetUrl) {
      return json(res, 200, {
        paired: true,
        connected: false,
        device: sanitizeDevice(deviceRow),
        error: 'No ESP8266 deviceUrl configured.'
      });
    }

    try {
      const { authorization, reading } = await verifyEspCredentials(targetUrl, deviceRow.esp_username, deviceRow.esp_password);
      const relay = registerRelay({
        userId: user.id,
        deviceId: deviceRow.device_id,
        targetUrl,
        authorization,
        userToken: user.token,
        controlMode: deviceRow.control_mode,
        targetAngle: deviceRow.target_angle
      });
      await recordTelemetryAndStatus(relay, reading);
      return json(res, 200, {
        paired: true,
        connected: true,
        device: {
          ...sanitizeDevice(deviceRow),
          is_connected: true,
          control_mode: reading.mode,
          target_angle: clampAngle(reading.angle),
          last_seen_at: relay.lastSeenAt
        },
        reading
      });
    } catch (err) {
      try {
        await supabaseRest(
          `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(deviceRow.device_id)}`,
          { method: 'PATCH', body: { is_connected: false }, userToken: user.token }
        );
      } catch { /* ignore */ }
      return json(res, 200, {
        paired: true,
        connected: false,
        device: { ...sanitizeDevice(deviceRow), is_connected: false },
        error: err.message || 'ESP8266 is currently offline.'
      });
    }
  }

  // Detach browser dashboard session on logout WITHOUT stopping physical ESP/Arduino tracking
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

  let payload = null;
  if (commandRoute) {
    payload = JSON.parse(await readBody(req));
  }

  const requestedDeviceId = commandRoute
    ? (payload?.deviceId ? String(payload.deviceId) : undefined)
    : (url.searchParams.get('deviceId') || undefined);

  // Resolve target ESP8266 via active relay, saved Supabase device, or legacy cookie session
  let relay = requestedDeviceId ? activeRelays.get(`${user.id}:${requestedDeviceId}`) : null;
  if (!relay) {
    for (const candidate of activeRelays.values()) {
      if (candidate.userId === user.id) { relay = candidate; break; }
    }
  }

  let authorization = relay?.authorization || session?.authorization || null;
  let targetUrl = relay?.targetUrl || defaultDevice;
  let resolvedDeviceId = relay?.deviceId || requestedDeviceId;

  if (!authorization || !targetUrl) {
    const saved = await fetchUserEspDevice(user.id, requestedDeviceId, user.token);
    if (saved) {
      resolvedDeviceId = saved.device_id;
      authorization = 'Basic ' + Buffer.from(saved.esp_username + ':' + saved.esp_password).toString('base64');
      targetUrl = saved.device_url ? validateDeviceBaseUrl(saved.device_url) : defaultDevice;
      if (targetUrl) {
        relay = registerRelay({
          userId: user.id,
          deviceId: saved.device_id,
          targetUrl,
          authorization,
          userToken: user.token,
          controlMode: saved.control_mode,
          targetAngle: saved.target_angle
        });
      }
    }
  }

  if (!authorization || !targetUrl) {
    return json(res, 401, { error: 'No paired ESP8266 device found. Click Add Device to connect.' });
  }

  let command;
  if (commandRoute) {
    const hasMode = 'mode' in (payload ?? {});
    const hasAngle = 'angle' in (payload ?? {});
    if (hasMode && !['auto', 'manual'].includes(payload.mode)) {
      return json(res, 400, { error: 'Invalid tracking mode' });
    }
    if (hasAngle && (!Number.isInteger(payload.angle) || payload.angle < 20 || payload.angle > 160)) {
      return json(res, 400, { error: 'Angle must be an integer between 20 and 160' });
    }
    if (!hasMode && !hasAngle) {
      return json(res, 400, { error: 'Invalid tracker command' });
    }
    command = hasMode && !hasAngle ? { mode: payload.mode }
      : hasAngle && !hasMode ? { angle: payload.angle }
        : { mode: payload.mode, angle: payload.angle };
  }

  try {
    if (commandRoute && resolvedDeviceId) {
      const patch = {};
      if (command.mode) patch.control_mode = command.mode;
      if (Number.isInteger(command.angle)) patch.target_angle = command.angle;
      await supabaseRest(
        `user_esp_devices?user_id=eq.${encodeURIComponent(user.id)}&device_id=eq.${encodeURIComponent(resolvedDeviceId)}`,
        { method: 'PATCH', body: patch, userToken: user.token }
      ).catch(() => {});
    }

    const response = await deviceRequest(targetUrl, statusRoute ? '/status' : '/command', authorization, command);
    if ([401, 403].includes(response.status)) {
      await response.body?.cancel();
      sessions.delete(token);
      return json(res, 401, { error: 'Device credentials rejected' });
    }
    if (!response.ok) {
      await response.body?.cancel();
      return json(res, 502, { error: 'ESP8266 rejected the request' });
    }
    if (statusRoute) {
      const reading = await getReading(response);
      if (relay) await recordTelemetryAndStatus(relay, reading).catch(() => {});
      return json(res, 200, reading);
    }
    await response.body?.cancel();

    // Immediately pull confirmed status after command so telemetry & 3D model stay in sync
    if (relay) {
      try {
        const statusRes = await deviceRequest(targetUrl, '/status', authorization);
        if (statusRes.ok) {
          const reading = await getReading(statusRes);
          await recordTelemetryAndStatus(relay, reading);
          return json(res, 200, { acknowledged: true, reading });
        }
        await statusRes.body?.cancel();
      } catch { /* ignore post-command status check failure */ }
    }
    return json(res, 200, { acknowledged: true });
  } catch {
    return json(res, 502, { error: 'ESP8266 unavailable' });
  }
}

const listener = (req, res) => handle(req, res).catch(() => {
  if (!res.headersSent) reply(res, 400, 'Invalid request.');
  else res.end();
});

const server = tls ? createHttpsServer(tls, listener) : createServer(listener);
const listenPort = Number(process.env.PORT) || config.port || 3000;
const listenHost = process.env.RENDER ? '0.0.0.0' : (config.host || '0.0.0.0');

server.listen(listenPort, listenHost, () => {
  console.log(`Solstice dashboard at ${protocol}//${config.host}:${server.address().port}`);
  if (!hasServiceRole()) {
    console.warn('Warning: SUPABASE_SERVICE_ROLE_KEY is not set. Set it in env or server.mjs for full server-side relay.');
  }
});
