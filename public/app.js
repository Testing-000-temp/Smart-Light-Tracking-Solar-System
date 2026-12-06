'use strict';

const el = id => document.getElementById(id);

// Supabase browser client (uses public URL + Publishable key only).
const authConfig = window.SOLSTICE_SUPABASE_CONFIG || {};
const authConfigured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(authConfig.url || '') &&
  typeof authConfig.publishableKey === 'string' && authConfig.publishableKey.length > 20 &&
  !authConfig.publishableKey.includes('PASTE_');

let supabaseClient = null;
let authUser = null;
let authReady = false;
let pairedDevice = null;
let realtimeChannel = null;
let lastConnectAttemptAt = 0;
let initializingForUserId = null;

if (authConfigured && window.supabase?.createClient) {
  supabaseClient = window.supabase.createClient(authConfig.url, authConfig.publishableKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
}

function setDeviceModalError(message = '') {
  const node = el('deviceError');
  if (node) node.textContent = message;
}

function updateCornerControls() {
  const guestNav = el('guestNav');
  const userNav = el('userNav');
  const userChip = el('userEmailChip');
  const espPill = el('espStatusPill');

  if (guestNav) guestNav.hidden = Boolean(authUser);
  if (userNav) userNav.hidden = !authUser;
  if (userChip) userChip.textContent = authUser?.email || '';

  if (espPill) {
    espPill.classList.toggle('connected', Boolean(authUser && pairedDevice && online));
    if (!authUser) {
      espPill.textContent = 'ESP: Demo';
    } else if (!pairedDevice) {
      espPill.textContent = 'ESP: Not paired';
    } else if (online) {
      espPill.textContent = 'ESP: Connected (' + pairedDevice.device_id + ')';
    } else if (bridge) {
      espPill.textContent = 'ESP: Connecting…';
    } else {
      espPill.textContent = 'ESP: Offline (' + pairedDevice.device_id + ')';
    }
  }
}

function renderAccount() {
  updateCornerControls();
}

el('addDeviceButton')?.addEventListener('click', () => {
  if (!authUser) {
    location.href = '/auth?mode=signin';
    return;
  }
  setDeviceModalError('');
  if (el('espDeviceId')) {
    el('espDeviceId').value = pairedDevice?.device_id || authConfig.deviceId || 'solar-tracker-main';
  }
  if (el('espDeviceUrl')) {
    el('espDeviceUrl').value = pairedDevice?.device_url || '';
  }
  if (el('espPassword')) el('espPassword').value = '';
  if (!el('deviceDialog').open) el('deviceDialog').showModal();
});

el('closeDeviceDialog')?.addEventListener('click', () => el('deviceDialog').close());
el('cancelDeviceButton')?.addEventListener('click', () => el('deviceDialog').close());

async function ensureUserProfile(user) {
  if (!supabaseClient || !user?.id) return;
  try {
    await supabaseClient.from('user_profiles').upsert(
      { id: user.id, email: user.email || '' },
      { onConflict: 'id' }
    );
  } catch { /* Handled by auth trigger or schema setup */ }
}

el('headerSignOut')?.addEventListener('click', async () => {
  if (!supabaseClient) return;
  try {
    const authSession = (await supabaseClient.auth.getSession()).data.session;
    if (authSession?.access_token) {
      // Detach browser dashboard relay without stopping physical ESP/Arduino tracking.
      await fetch('/api/device/disconnect-view', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + authSession.access_token }
      }).catch(() => {});
    }
  } catch { /* ignore */ }

  const { error } = await supabaseClient.auth.signOut();
  if (error) {
    el('feedback').textContent = error.message;
    return;
  }
  teardownLiveConnection();
  authUser = null;
  renderAccount();
  render();
});

el('deviceForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!supabaseClient || !authUser) {
    setDeviceModalError('Please sign in first.');
    return;
  }
  const deviceId = el('espDeviceId').value.trim() || 'solar-tracker-main';
  const deviceUrl = el('espDeviceUrl').value.trim();
  const espUsername = el('espUsername').value.trim();
  const espPassword = el('espPassword').value;

  setDeviceModalError('');
  el('deviceSubmit').disabled = true;
  el('deviceSubmit').textContent = 'Verifying…';

  try {
    const authSession = (await supabaseClient.auth.getSession()).data.session;
    if (!authSession?.access_token) throw new Error('Session expired. Please sign in again.');

    const response = await fetch('/api/device/pair', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + authSession.access_token
      },
      body: JSON.stringify({ deviceId, deviceUrl, espUsername, espPassword }),
      cache: 'no-store'
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result.error || 'Could not pair ESP8266 device.');
    }

    pairedDevice = result.device;
    bridge = { deviceId: pairedDevice.device_id };
    online = Boolean(result.connected);
    if (result.reading) {
      reading = { ...reading, ...result.reading };
      setTarget(reading.angle);
    }
    el('feedback').textContent = 'ESP8266 paired and connected.';
    el('deviceDialog').close();
    subscribeToDeviceRealtime(pairedDevice.device_id);
    updateCornerControls();
    render();
  } catch (error) {
    setDeviceModalError(error.message || 'Failed to pair device.');
  } finally {
    el('deviceSubmit').disabled = false;
    el('deviceSubmit').textContent = 'Verify & Pair';
  }
});

const sample = {
  angle: 45, mode: 'auto', eastLightDetected: true, westLightDetected: false,
  panelVolts: 16.9, panelAmps: 0.37, panelWatts: 6.25, panelShuntMv: 37,
  batteryVolts: 12.4, batteryAmps: 0.24, batteryShuntMv: 24,
  batteryPercent: 78
};
const metrics = [
  ['watts','panelWatts','W',2], ['volts','panelVolts','V',2], ['amps','panelAmps','A',3], ['pvShunt','panelShuntMv','mV',2],
  ['battery','batteryVolts','V',2], ['batteryAmps','batteryAmps','A',3], ['batteryWatts','batteryWatts','W',2], ['batteryShunt','batteryShuntMv','mV',2]
];
const within = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;

function metric(key) {
  const value = reading[key];
  if (Number.isFinite(value)) return value;
  if (key === 'panelWatts' || key === 'batteryWatts') {
    const prefix = key.slice(0, -5);
    const volts = reading[prefix + 'Volts'], amps = reading[prefix + 'Amps'];
    if (within(volts, 0, 26) && Number.isFinite(amps)) return volts * amps;
  }
  return null;
}

function renderLights(visible) {
  let numericMode = false;
  for (const side of ['east', 'west']) {
    const detected = reading[side + 'LightDetected'];
    const rawVal = reading[side];
    const digital = visible && typeof detected === 'boolean';
    const pct = visible && !digital && within(rawVal, 0, 100);
    const adc = visible && !digital && !pct && within(rawVal, 100.01, 1023);
    numericMode ||= (pct || adc);
    el(side).textContent = digital
      ? (detected ? 'Detected' : 'Below threshold')
      : pct
        ? Math.round(rawVal) + '%'
        : adc
          ? Math.round(rawVal) + ' raw'
          : '—';
    el(side + 'Bar').style.width = pct
      ? rawVal + '%'
      : adc
        ? Math.min(100, Math.round((rawVal / 1023) * 100)) + '%'
        : digital && detected
          ? '100%'
          : '0%';
  }
  el('lightHelp').textContent = numericMode
    ? 'Controller reports numeric LDR sensor values.'
    : 'Digital inputs report a light threshold, not intensity.';
}

function renderDiagnostics(visible) {
  const signal = reading.wifiRssiDbm, uptime = reading.uptimeSeconds;
  el('wifi').textContent = visible && within(signal, -127, 0) ? Math.round(signal) + ' dBm' : '—';
  const parts = n => n >= 3600 ? Math.floor(n / 3600) + ' h ' + Math.floor(n % 3600 / 60) + ' min' : n >= 60 ? Math.floor(n / 60) + ' min ' + Math.floor(n % 60) + ' s' : Math.floor(n) + ' s';
  el('uptime').textContent = visible && within(uptime, 0, Number.MAX_SAFE_INTEGER) ? parts(uptime) : '—';
}

let reading = { ...sample };
let bridge = null;
let online = false;
let busy = false;
let polling = false;

function syncSceneAngle(angleValue) {
  if (typeof window.solsticeScene?.setServoAngle === 'function') {
    window.solsticeScene.setServoAngle(angleValue);
  } else {
    window.solsticeScene?.show(angleValue);
  }
}

function render() {
  const visible = !bridge || online;
  el('angle').textContent = el('summaryAngle').textContent = visible ? reading.angle + '°' : '—';
  renderLights(visible);
  syncSceneAngle(visible ? reading.angle : null);

  const manual = reading.mode === 'manual';
  el('auto').setAttribute('aria-pressed', visible && !manual);
  el('manual').setAttribute('aria-pressed', visible && manual);
  el('auto').disabled = busy || !visible;
  el('manual').disabled = busy || !visible;
  el('target').disabled = busy || !visible || !manual;
  el('apply').disabled = el('center').disabled = el('target').disabled;

  let found = false;
  for (const [id, key, unit, digits] of metrics) {
    const value = metric(key);
    const ready = visible && Number.isFinite(value);
    found ||= ready;
    el(id).textContent = ready ? value.toFixed(digits) + ' ' + unit : '—';
  }
  el('summaryWatts').textContent = el('watts').textContent;
  el('summaryVolts').textContent = el('volts').textContent;
  renderBattery(visible);

  const flow = metric('batteryAmps');
  el('batteryFlow').textContent = !visible || !Number.isFinite(flow) ? '—' : Math.abs(flow) < 0.005 ? 'Idle' : flow > 0 ? 'Charging' : 'Discharging';
  renderDiagnostics(visible);

  el('electricalHelp').textContent = !bridge ? 'Simulated readings' : !online ? 'Device offline' : found ? 'Reported by the device' : 'The bridge is not sending electrical readings yet.';
  el('status').textContent = bridge ? (online ? 'Device online' : 'Device offline') : 'Demo mode';
  el('status').classList.toggle('live', Boolean(bridge && online));
  el('modeHelp').textContent = manual
    ? 'Choose an angle, then select Set angle.'
    : bridge
      ? 'The device adjusts the angle using its light sensors.'
      : 'The demo follows a simulated light source.';
  if (el('source')) {
    el('source').textContent = bridge ? 'Telemetry from ESP8266' : 'Simulated readings · Device disconnected';
  }
  updateCornerControls();
}

function renderBattery(visible) {
  const value = reading.batteryPercent;
  const valid = visible && Number.isFinite(value) && value >= 0 && value <= 100;
  const display = valid ? Math.round(value) + '%' : '—';
  const status = !bridge ? 'Demo reading' : !visible ? 'Device offline' :
    !valid ? 'Charge not reported' : value <= 20 ? 'Low charge' : 'Reported charge';
  for (const id of ['summaryBattery', 'batteryPercent', 'chargeNumber']) el(id).textContent = display;
  for (const id of ['summaryBatteryStatus', 'chargeState']) el(id).textContent = status;
  el('chargeFill').style.height = valid ? value + '%' : '0%';
  el('battery-charge').dataset.level = !valid ? 'unknown' : value === 0 ? 'empty' : value <= 20 ? 'low' : 'normal';
  el('chargeMeter').hidden = !valid;
  if (valid) el('chargeMeter').value = value;
  el('chargeHelp').textContent = !bridge ? 'Simulated battery reading.' : !visible
    ? 'Waiting for the tracker to reconnect.' : valid
      ? 'Charge estimate reported by the controller.' : 'The controller has not reported a charge estimate.';
}

function telemetryRowToReading(row) {
  const eastBool = typeof row.east_light_detected === 'boolean' ? row.east_light_detected : undefined;
  const westBool = typeof row.west_light_detected === 'boolean' ? row.west_light_detected : undefined;
  const num = v => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined);

  return {
    angle: Number(row.servo_angle),
    mode: row.control_mode === 'manual' ? 'manual' : 'auto',
    eastLightDetected: eastBool,
    westLightDetected: westBool,
    east: eastBool === undefined ? num(row.upper_ldr) : undefined,
    west: westBool === undefined ? num(row.lower_ldr) : undefined,
    panelVolts: num(row.solar_voltage),
    panelAmps: num(row.solar_current),
    panelWatts: num(row.solar_power),
    panelShuntMv: num(row.solar_shunt_mv),
    batteryVolts: num(row.battery_voltage),
    batteryAmps: num(row.battery_current),
    batteryWatts: num(row.battery_power),
    batteryShuntMv: num(row.battery_shunt_mv),
    batteryPercent: num(row.battery_percent),
    wifiRssiDbm: num(row.wifi_rssi_dbm),
    uptimeSeconds: num(row.uptime_seconds)
  };
}

function applyLiveTelemetryRow(row) {
  if (!row || !Number.isFinite(Number(row.servo_angle))) return;
  const nextReading = telemetryRowToReading(row);
  const ageMs = row.recorded_at ? (Date.now() - new Date(row.recorded_at).getTime()) : 0;
  const fresh = Number.isFinite(ageMs) && ageMs < 8000;

  if (reading.mode !== nextReading.mode || nextReading.mode === 'auto') {
    setTarget(nextReading.angle);
  }
  reading = { ...reading, ...nextReading };
  if (fresh) online = true;
  render();
}

function unsubscribeRealtime() {
  if (realtimeChannel && supabaseClient) {
    supabaseClient.removeChannel(realtimeChannel).catch(() => {});
  }
  realtimeChannel = null;
}

function subscribeToDeviceRealtime(deviceId) {
  unsubscribeRealtime();
  if (!supabaseClient || !authUser || !deviceId) return;

  realtimeChannel = supabaseClient
    .channel('esp-live-' + deviceId)
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'esp_telemetry',
        filter: 'device_id=eq.' + deviceId
      },
      payload => {
        if (payload?.new && payload.new.user_id === authUser?.id) {
          applyLiveTelemetryRow(payload.new);
        }
      }
    )
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'user_esp_devices',
        filter: 'device_id=eq.' + deviceId
      },
      payload => {
        if (payload?.new && payload.new.user_id === authUser?.id) {
          pairedDevice = { ...pairedDevice, ...payload.new };
          online = Boolean(payload.new.is_connected);
          if (payload.new.control_mode && payload.new.control_mode !== reading.mode) {
            reading.mode = payload.new.control_mode;
          }
          render();
        }
      }
    )
    .subscribe();
}

function teardownLiveConnection() {
  unsubscribeRealtime();
  initializingForUserId = null;
  pairedDevice = null;
  bridge = null;
  online = false;
  reading = { ...sample };
  setTarget(reading.angle);
}

async function fetchLatestSupabaseTelemetry() {
  if (!supabaseClient || !authUser || !pairedDevice) return null;
  const { data, error } = await supabaseClient
    .from('esp_telemetry')
    .select('*')
    .eq('user_id', authUser.id)
    .eq('device_id', pairedDevice.device_id)
    .order('recorded_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function initializeAuthenticatedTracker() {
  if (!supabaseClient || !authUser) return;
  if (initializingForUserId === authUser.id && bridge) return;
  initializingForUserId = authUser.id;
  await ensureUserProfile(authUser);

  try {
    // Auto-fetch saved ESP pairing for this logged-in user (excluding esp_password).
    const { data: savedDevice, error } = await supabaseClient
      .from('user_esp_devices')
      .select('id, device_id, device_url, control_mode, target_angle, is_connected, last_seen_at')
      .eq('user_id', authUser.id)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !savedDevice) {
      pairedDevice = null;
      bridge = null;
      online = false;
      render();
      return;
    }

    pairedDevice = savedDevice;
    bridge = { deviceId: savedDevice.device_id };
    online = false;
    reading.mode = savedDevice.control_mode || 'auto';
    if (Number.isFinite(savedDevice.target_angle)) {
      setTarget(savedDevice.target_angle);
    }
    subscribeToDeviceRealtime(savedDevice.device_id);
    render();

    // Load last persisted snapshot right away
    try {
      const latest = await fetchLatestSupabaseTelemetry();
      if (latest) applyLiveTelemetryRow(latest);
    } catch { /* ignore if no telemetry yet */ }

    // Automatically connect server relay to the user's saved ESP8266 without manual re-pairing
    await connectSavedDevice();
  } catch (err) {
    console.warn('Could not load paired device:', err);
  }
}

async function connectSavedDevice() {
  if (!supabaseClient || !authUser || !pairedDevice) return;
  lastConnectAttemptAt = Date.now();
  try {
    const authSession = (await supabaseClient.auth.getSession()).data.session;
    if (!authSession?.access_token) return;

    const response = await fetch('/api/device/connect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + authSession.access_token
      },
      body: JSON.stringify({ deviceId: pairedDevice.device_id }),
      cache: 'no-store'
    });
    if (!response.ok) throw new Error('Connect failed: HTTP ' + response.status);
    const result = await response.json();
    if (!result.paired) return;

    if (result.device) pairedDevice = { ...pairedDevice, ...result.device };
    online = Boolean(result.connected);
    if (result.reading) {
      reading = { ...reading, ...result.reading };
      setTarget(reading.angle);
    }
    if (!online && result.error) {
      el('feedback').textContent = result.error;
    } else if (online) {
      el('feedback').textContent = '';
    }
    render();
  } catch (err) {
    console.warn('Auto-connect ESP failed:', err);
  }
}

async function request(connection, path, command) {
  const headers = {};
  const authSession = supabaseClient ? (await supabaseClient.auth.getSession()).data.session : null;
  if (authSession?.access_token) headers.Authorization = 'Bearer ' + authSession.access_token;
  if (command) headers['Content-Type'] = 'application/json';
  const payload = command && pairedDevice ? { ...command, deviceId: pairedDevice.device_id } : command;
  const response = await fetch('/api' + path, {
    method: payload ? 'POST' : 'GET',
    headers,
    body: payload ? JSON.stringify(payload) : undefined,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(6000)
  });
  if (response.status === 401) {
    if (bridge === connection) {
      online = false;
      el('feedback').textContent = 'Device credentials or session expired. Click Add Device to re-verify.';
      render();
    }
    throw new Error('Unauthorized');
  }
  if (!response.ok) throw new Error('Device request returned HTTP ' + response.status);
  const data = await response.json();
  if (!command) {
    if (!data || !within(data.angle, 0, 180) || !['auto', 'manual'].includes(data.mode)) {
      throw new Error('Unexpected telemetry format');
    }
  }
  return data;
}

function setTarget(angle) {
  if (!el('target') || !el('desired')) return;
  el('target').value = Math.round(angle);
  el('desired').textContent = el('target').value + '°';
}

async function send(command) {
  if (busy) return;

  // Public visitors (not logged in) or users without a paired device can ONLY control demo simulation.
  if (!authUser || !pairedDevice || !bridge) {
    if ('angle' in command && (reading.mode !== 'manual' || !Number.isInteger(command.angle) || command.angle < 20 || command.angle > 160)) return;
    reading = { ...reading, ...command };
    setTarget(reading.angle);
    el('feedback').textContent = command.mode
      ? 'Demo tracking mode updated.'
      : 'Demo servo set to ' + reading.angle + '°.';
    render();
    return;
  }

  if (!online) {
    el('feedback').textContent = 'ESP8266 is offline. Waiting for connection.';
    return;
  }
  if ('angle' in command && (reading.mode !== 'manual' || !Number.isInteger(command.angle) || command.angle < 20 || command.angle > 160)) return;

  const connection = bridge;
  busy = true;
  el('feedback').textContent = 'Syncing command to Supabase & ESP8266…';
  render();
  let acknowledged = false;

  try {
    // 1. Persist desired mode / target angle in Supabase user_esp_devices
    const patch = {};
    if (command.mode) patch.control_mode = command.mode;
    if (Number.isInteger(command.angle)) patch.target_angle = command.angle;
    if (supabaseClient && Object.keys(patch).length) {
      await supabaseClient
        .from('user_esp_devices')
        .update(patch)
        .eq('user_id', authUser.id)
        .eq('device_id', pairedDevice.device_id);
    }

    // 2. Immediately dispatch to ESP8266 via server relay & get confirmed status
    const cmdResp = await request(connection, '/command', command);
    acknowledged = true;
    const data = cmdResp?.reading || await request(connection, '/status');
    if (connection !== bridge) return;
    reading = { ...reading, ...data };
    setTarget(reading.angle);
    el('feedback').textContent = command.mode
      ? 'Tracking mode synced (' + reading.mode + ').'
      : 'Servo angle confirmed at ' + reading.angle + '°.';
  } catch {
    if (connection !== bridge) return;
    if (acknowledged) online = false;
    el('feedback').textContent = acknowledged
      ? 'Command acknowledged. Telemetry is temporarily unavailable.'
      : 'No command confirmation. Check the ESP8266 connection.';
  } finally {
    busy = false;
    render();
  }
}

el('auto').onclick = () => send({ mode: 'auto' });
el('manual').onclick = () => send({ mode: 'manual' });
el('apply').onclick = () => send({ angle: Number(el('target').value) });
el('center').onclick = () => send({ angle: 90 });

function theme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  el('theme').textContent = dark ? 'Light mode' : 'Dark mode';
  el('theme').setAttribute('aria-pressed', dark);
  window.solsticeScene?.refresh();
}
let savedTheme;
try { savedTheme = localStorage.getItem('solstice-theme'); } catch {}
theme(savedTheme !== 'light');
el('theme').onclick = () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  theme(dark);
  try { localStorage.setItem('solstice-theme', dark ? 'dark' : 'light'); } catch {}
};
el('target').oninput = () => setTarget(el('target').value);

if (supabaseClient) {
  supabaseClient.auth.getSession().then(({ data }) => {
    authUser = data.session?.user || null;
    authReady = true;
    renderAccount();
    if (authUser) initializeAuthenticatedTracker();
  }).catch(() => {
    authReady = true;
    renderAccount();
  });

  supabaseClient.auth.onAuthStateChange((event, session) => {
    const nextUser = session?.user || null;
    const prevUserId = authUser?.id || null;
    authUser = nextUser;
    authReady = true;
    renderAccount();
    if (authUser && (event === 'SIGNED_IN' || authUser.id !== prevUserId)) {
      initializeAuthenticatedTracker();
    } else if (!authUser) {
      teardownLiveConnection();
      render();
    }
  });
} else {
  authReady = true;
  renderAccount();
}

// 1-second (1000ms) live telemetry loop from Supabase when logged in & paired, or demo simulation when logged out.
let ticks = 0;
setInterval(async () => {
  if (busy || polling) return;
  const connection = bridge;

  if (!authUser || !pairedDevice || !connection) {
    const sunlight = Math.sin((++ticks) / 33);
    if (reading.mode === 'auto') {
      reading.angle = Math.round(45 + 25 * sunlight);
      setTarget(reading.angle);
    }
    reading.eastLightDetected = sunlight > -0.42;
    reading.westLightDetected = sunlight < 0.45;
    reading.panelVolts = 16.9 + sunlight * 0.5;
    reading.panelAmps = 0.37 + sunlight * 0.04;
    reading.panelWatts = reading.panelVolts * reading.panelAmps;
    reading.panelShuntMv = reading.panelAmps * 100;
    render();
    return;
  }

  polling = true;
  try {
    const row = await fetchLatestSupabaseTelemetry();
    if (connection !== bridge || busy) return;

    if (row) {
      const ageMs = row.recorded_at ? (Date.now() - new Date(row.recorded_at).getTime()) : Infinity;
      if (ageMs < 8000) {
        applyLiveTelemetryRow(row);
      } else {
        online = false;
        render();
        // Periodically try reconnecting the relay if offline
        if (Date.now() - lastConnectAttemptAt > 5000) {
          connectSavedDevice();
        }
      }
    } else if (Date.now() - lastConnectAttemptAt > 5000) {
      connectSavedDevice();
    }
  } catch {
    if (connection !== bridge || busy) return;
    online = false;
    render();
  } finally {
    polling = false;
  }
}, 1000);

render();

const nav = Array.from(document.querySelectorAll('.section-nav a'));
function highlightSection() {
  const current = nav.find(a => a.hash === location.hash) || nav[0];
  for (const link of nav) {
    if (link === current) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange', highlightSection);
highlightSection();

// Add your Instagram, GitHub, and LinkedIn URLs here later.
// Put your own URL in "me" and your friend's URL in "friend".
const socialProfiles = {
  instagram: {
    title: 'Instagram',
    me: '',
    friend: ''
  },
  github: {
    title: 'GitHub',
    me: '',
    friend: ''
  },
  linkedin: {
    title: 'LinkedIn',
    me: '',
    friend: ''
  }
};

const socialDialog = el('socialDialog');
const socialAccountList = el('socialAccountList');
const socialDialogTitle = el('socialDialogTitle');

function openSocialProfiles(platform) {
  const profile = socialProfiles[platform];
  if (!profile || !socialDialog || !socialAccountList) return;

  socialDialogTitle.textContent = profile.title;
  socialAccountList.replaceChildren();

  [
    ['me', 'My Account'],
    ['friend', "Friend's Account"]
  ].forEach(([key, label]) => {
    const url = profile[key];
    const link = document.createElement('a');
    link.className = 'social-account-link';
    link.textContent = label;
    if (url && url.startsWith('https://')) {
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    } else {
      link.href = '#';
      link.setAttribute('aria-disabled', 'true');
      link.addEventListener('click', event => event.preventDefault());
      link.title = 'Add this account URL in public/app.js';
    }
    socialAccountList.append(link);
  });

  socialDialog.showModal();
}

document.querySelectorAll('[data-social]').forEach(button => {
  button.addEventListener('click', () => openSocialProfiles(button.dataset.social));
});
el('closeSocialDialog')?.addEventListener('click', () => socialDialog.close());
