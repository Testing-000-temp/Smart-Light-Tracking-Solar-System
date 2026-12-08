'use strict';

const el = id => document.getElementById(id);

const authConfig = window.SOLSTICE_SUPABASE_CONFIG || {};
const authConfigured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(authConfig.url || '') &&
  typeof authConfig.publishableKey === 'string' && authConfig.publishableKey.length > 20 &&
  !authConfig.publishableKey.includes('PASTE_');

let supabaseClient = null;
let authUser = null;
let authReady = false;
let devicesList = [];
let pairedDevice = null;
let latestTelemetryMap = {};
let alertsList = [];
let recentEventsList = [];
let activeView = 'dashboard';
let realtimeChannel = null;
let lastConnectAttemptAt = 0;
let initializingForUserId = null;
let pairingPollTimer = null;
let pairingExpireTimer = null;

if (authConfigured && window.supabase?.createClient) {
  supabaseClient = window.supabase.createClient(authConfig.url, authConfig.publishableKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
}

async function getAccessToken() {
  if (!supabaseClient) return null;
  const { data } = await supabaseClient.auth.getSession();
  return data?.session?.access_token || null;
}

async function apiFetch(path, options = {}) {
  const token = await getAccessToken();
  if (!token) throw new Error('Supabase sign-in required');
  const headers = { ...(options.headers || {}), Authorization: 'Bearer ' + token };
  if (options.body && typeof options.body !== 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(path, {
    ...options,
    headers,
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
    cache: 'no-store'
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function setDeviceModalError(message = '') {
  if (el('deviceError')) el('deviceError').textContent = message;
}

function stopPairingTimers() {
  if (pairingPollTimer) clearInterval(pairingPollTimer);
  if (pairingExpireTimer) clearInterval(pairingExpireTimer);
  pairingPollTimer = null;
  pairingExpireTimer = null;
}

function switchCloudView(viewName) {
  activeView = viewName;
  document.querySelectorAll('.cloud-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.v2-view').forEach(sec => {
    sec.hidden = sec.id !== 'view-' + viewName;
  });
  if (viewName === 'details') loadActiveDeviceDetails();
  if (viewName === 'config') loadActiveDeviceConfig();
  if (viewName === 'history') loadActiveDeviceHistory();
  if (viewName === 'alerts') renderAlertsView();
  if (viewName === 'profile') renderProfileView();
  if (viewName === 'devices') renderDevicesGrid();
}

document.querySelectorAll('.cloud-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!authUser) return;
    switchCloudView(btn.dataset.view);
  });
});

function updateCornerControls() {
  const guestNav = el('guestNav');
  const userNav = el('userNav');
  const cloudNav = el('cloudNav');
  const fleetSummary = el('fleetSummary');
  const userChip = el('userEmailChip');
  const espPill = el('espStatusPill');

  if (guestNav) guestNav.hidden = Boolean(authUser);
  if (userNav) userNav.hidden = !authUser;
  if (cloudNav) cloudNav.hidden = !authUser;
  if (fleetSummary) fleetSummary.hidden = !authUser;
  if (userChip) userChip.textContent = authUser?.email || '';

  if (!authUser) {
    document.querySelectorAll('.v2-view').forEach(sec => {
      sec.hidden = sec.id !== 'view-dashboard';
    });
  }

  if (espPill) {
    espPill.classList.toggle('connected', Boolean(authUser && pairedDevice && online));
    if (!authUser) {
      espPill.textContent = 'ESP: Demo';
    } else if (!pairedDevice) {
      espPill.textContent = 'ESP: Not paired';
    } else if (online) {
      espPill.textContent = 'ESP: Connected (' + (pairedDevice.device_name || pairedDevice.device_id) + ')';
    } else if (bridge) {
      espPill.textContent = 'ESP: Offline (' + (pairedDevice.device_name || pairedDevice.device_id) + ')';
    } else {
      espPill.textContent = 'ESP: Offline';
    }
  }
}

function renderFleetSummary() {
  const total = devicesList.length;
  const onlineCount = devicesList.filter(d => d.is_connected).length;
  const offlineCount = Math.max(0, total - onlineCount);
  if (el('kpiTotal')) el('kpiTotal').textContent = String(total);
  if (el('kpiOnline')) el('kpiOnline').textContent = String(onlineCount);
  if (el('kpiOffline')) el('kpiOffline').textContent = String(offlineCount);
  if (el('navDeviceCount')) el('navDeviceCount').textContent = String(total);

  const unackCount = alertsList.filter(a => !a.acknowledged).length;
  if (el('navAlertCount')) {
    el('navAlertCount').textContent = String(unackCount);
    el('navAlertCount').hidden = unackCount === 0;
  }

  const select = el('activeDeviceSelect');
  if (select) {
    select.replaceChildren();
    if (!devicesList.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No paired devices (Demo mode)';
      select.append(opt);
    } else {
      for (const dev of devicesList) {
        const opt = document.createElement('option');
        opt.value = dev.device_id;
        opt.textContent = `${dev.device_name || dev.device_id} (${dev.is_connected ? 'Online' : 'Offline'})`;
        if (pairedDevice && pairedDevice.device_id === dev.device_id) opt.selected = true;
        select.append(opt);
      }
    }
  }
  if (el('activeLastSeen')) {
    el('activeLastSeen').textContent = pairedDevice?.last_seen_at
      ? 'Last seen: ' + formatDateTime(pairedDevice.last_seen_at)
      : 'Last seen: —';
  }
}

function openAddDeviceModal() {
  if (!authUser) {
    location.href = '/auth?mode=signin';
    return;
  }
  stopPairingTimers();
  setPairingTab('cloud');
  if (el('pairingResultBox')) el('pairingResultBox').hidden = true;
  if (el('cloudPairError')) el('cloudPairError').textContent = '';
  setDeviceModalError('');
  if (el('espDeviceId')) el('espDeviceId').value = pairedDevice?.device_id || authConfig.deviceId || 'solar-tracker-main';
  if (el('espDeviceUrl')) el('espDeviceUrl').value = pairedDevice?.device_url || '';
  if (el('espPassword')) el('espPassword').value = '';
  if (!el('deviceDialog').open) el('deviceDialog').showModal();
}

function setPairingTab(tab) {
  const isCloud = tab === 'cloud';
  el('cloudPairTab')?.classList.toggle('primary', isCloud);
  el('localPairTab')?.classList.toggle('primary', !isCloud);
  el('cloudPairTab')?.setAttribute('aria-selected', String(isCloud));
  el('localPairTab')?.setAttribute('aria-selected', String(!isCloud));
  if (el('cloudPairForm')) el('cloudPairForm').hidden = !isCloud;
  if (el('deviceForm')) el('deviceForm').hidden = isCloud;
}

el('cloudPairTab')?.addEventListener('click', () => setPairingTab('cloud'));
el('localPairTab')?.addEventListener('click', () => setPairingTab('local'));
el('addDeviceButton')?.addEventListener('click', openAddDeviceModal);
el('devicesAddBtn')?.addEventListener('click', openAddDeviceModal);
el('closeDeviceDialog')?.addEventListener('click', () => { stopPairingTimers(); el('deviceDialog').close(); });
el('cancelDeviceButton')?.addEventListener('click', () => { stopPairingTimers(); el('deviceDialog').close(); });

el('copyPairingCodeBtn')?.addEventListener('click', () => {
  const txt = el('generatedPairingCode')?.textContent || '';
  if (txt && navigator.clipboard) navigator.clipboard.writeText(txt).catch(() => {});
});
el('copyCloudUrlBtn')?.addEventListener('click', () => {
  const txt = el('pairingCloudUrl')?.textContent || '';
  if (txt && navigator.clipboard) navigator.clipboard.writeText(txt).catch(() => {});
});

el('cloudPairForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!authUser) return;
  stopPairingTimers();
  el('cloudPairError').textContent = '';
  el('generatePairingBtn').disabled = true;
  el('generatePairingBtn').textContent = 'Generating…';

  try {
    const deviceName = el('cloudDeviceName').value.trim() || 'Solar Tracker';
    const data = await apiFetch('/api/v2/pairing/create', {
      method: 'POST',
      body: { deviceName }
    });

    el('generatedPairingCode').textContent = data.pairingCode;
    el('pairingCloudUrl').textContent = data.cloudUrl || location.origin;
    el('pairingResultBox').hidden = false;

    const expiresMs = new Date(data.expiresAt).getTime();
    const updateCountdown = () => {
      const remaining = Math.max(0, Math.floor((expiresMs - Date.now()) / 1000));
      const mins = Math.floor(remaining / 60);
      const secs = String(remaining % 60).padStart(2, '0');
      if (remaining === 0) {
        el('pairingCountdown').textContent = 'Pairing code expired. Generate a new code.';
        stopPairingTimers();
      } else {
        el('pairingCountdown').textContent = `Waiting for ESP8266 to connect… (expires in ${mins}:${secs})`;
      }
    };
    updateCountdown();
    pairingExpireTimer = setInterval(updateCountdown, 1000);

    pairingPollTimer = setInterval(async () => {
      try {
        const statusData = await apiFetch(`/api/v2/pairing/${encodeURIComponent(data.pairingCode)}/status`);
        if (statusData.status === 'claimed' && statusData.claimedDeviceId) {
          stopPairingTimers();
          el('pairingCountdown').textContent = `Device ${statusData.claimedDeviceId} paired and connected!`;
          await refreshDashboardState(statusData.claimedDeviceId);
          setTimeout(() => {
            if (el('deviceDialog').open) el('deviceDialog').close();
          }, 1200);
        } else if (statusData.status === 'expired') {
          stopPairingTimers();
          el('pairingCountdown').textContent = 'Pairing code expired. Generate a new code.';
        }
      } catch { /* ignore transient poll failure */ }
    }, 2000);
  } catch (err) {
    el('cloudPairError').textContent = err.message || 'Could not generate pairing code.';
  } finally {
    el('generatePairingBtn').disabled = false;
    el('generatePairingBtn').textContent = 'Generate Pairing Code';
  }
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
    const result = await apiFetch('/api/device/pair', {
      method: 'POST',
      body: { deviceId, deviceUrl, espUsername, espPassword }
    });
    if (result.reading) {
      reading = { ...reading, ...result.reading };
      setTarget(reading.angle);
    }
    el('feedback').textContent = 'ESP8266 paired and connected.';
    el('deviceDialog').close();
    await refreshDashboardState(result.device?.device_id || deviceId);
  } catch (error) {
    setDeviceModalError(error.message || 'Failed to pair device.');
  } finally {
    el('deviceSubmit').disabled = false;
    el('deviceSubmit').textContent = 'Verify & Pair';
  }
});

el('headerSignOut')?.addEventListener('click', async () => {
  if (!supabaseClient) return;
  try {
    await apiFetch('/api/device/disconnect-view', { method: 'POST' }).catch(() => {});
  } catch { /* ignore */ }
  await supabaseClient.auth.signOut().catch(() => {});
  teardownLiveConnection();
  authUser = null;
  updateCornerControls();
  render();
});

el('activeDeviceSelect')?.addEventListener('change', async event => {
  const chosenId = event.target.value;
  if (!chosenId) return;
  await selectActiveDevice(chosenId);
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
  const signal = reading.wifiRssiDbm ?? pairedDevice?.wifi_rssi_dbm;
  const uptime = reading.uptimeSeconds;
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

  el('electricalHelp').textContent = !bridge ? 'Simulated readings' : !online ? 'Device offline' : found ? 'Reported by the device' : 'Waiting for electrical readings.';
  el('status').textContent = bridge ? (online ? 'Device online' : 'Device offline') : 'Demo mode';
  el('status').classList.toggle('live', Boolean(bridge && online));
  el('modeHelp').textContent = manual
    ? 'Choose an angle, then select Set angle.'
    : bridge
      ? 'The device adjusts the angle using its light sensors.'
      : 'The demo follows a simulated light source.';
  updateCornerControls();
  renderFleetSummary();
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
  latestTelemetryMap[row.device_id] = row;
  if (!pairedDevice || row.device_id !== pairedDevice.device_id) return;

  const nextReading = telemetryRowToReading(row);
  if (reading.mode !== nextReading.mode || nextReading.mode === 'auto') {
    setTarget(nextReading.angle);
  }
  reading = { ...reading, ...nextReading };
  online = Boolean(pairedDevice.is_connected);
  if (row.recorded_at && Date.now() - new Date(row.recorded_at).getTime() < 15_000) {
    online = true;
    pairedDevice.is_connected = true;
    pairedDevice.last_seen_at = row.recorded_at;
  }
  render();
}

function unsubscribeRealtime() {
  if (realtimeChannel && supabaseClient) {
    supabaseClient.removeChannel(realtimeChannel).catch(() => {});
  }
  realtimeChannel = null;
}

function subscribeUserRealtime() {
  unsubscribeRealtime();
  if (!supabaseClient || !authUser) return;

  realtimeChannel = supabaseClient
    .channel('solstice-cloud-' + authUser.id)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'esp_telemetry' }, payload => {
      if (payload?.new?.user_id === authUser?.id) applyLiveTelemetryRow(payload.new);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'user_esp_devices' }, payload => {
      if (payload?.new?.user_id === authUser?.id) {
        const idx = devicesList.findIndex(d => d.device_id === payload.new.device_id);
        if (idx >= 0) devicesList[idx] = { ...devicesList[idx], ...payload.new };
        else devicesList.unshift(payload.new);
        if (pairedDevice && pairedDevice.device_id === payload.new.device_id) {
          pairedDevice = { ...pairedDevice, ...payload.new };
          online = Boolean(pairedDevice.is_connected);
        }
        render();
        if (activeView === 'devices') renderDevicesGrid();
      }
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'device_alerts' }, () => {
      apiFetch('/api/v2/alerts').then(r => {
        alertsList = r.alerts || [];
        renderFleetSummary();
        if (activeView === 'alerts') renderAlertsView();
      }).catch(() => {});
    })
    .subscribe();
}

function teardownLiveConnection() {
  stopPairingTimers();
  unsubscribeRealtime();
  initializingForUserId = null;
  devicesList = [];
  pairedDevice = null;
  latestTelemetryMap = {};
  alertsList = [];
  recentEventsList = [];
  bridge = null;
  online = false;
  reading = { ...sample };
  setTarget(reading.angle);
}

async function selectActiveDevice(deviceId) {
  const found = devicesList.find(d => d.device_id === deviceId) || null;
  if (!found) return;
  pairedDevice = found;
  bridge = { deviceId: found.device_id };
  online = Boolean(found.is_connected);
  reading = { ...sample, mode: found.control_mode || 'auto', angle: found.target_angle || 45 };
  try { localStorage.setItem('solstice-active-device', found.device_id); } catch {}

  const cachedTel = latestTelemetryMap[found.device_id];
  if (cachedTel) {
    reading = { ...reading, ...telemetryRowToReading(cachedTel) };
  }
  setTarget(reading.angle);
  render();

  if (!found.chip_id && found.device_url) {
    await connectSavedDevice();
  }
  if (activeView === 'details') loadActiveDeviceDetails();
  if (activeView === 'config') loadActiveDeviceConfig();
  if (activeView === 'history') loadActiveDeviceHistory();
}

async function refreshDashboardState(preferredDeviceId) {
  if (!authUser) return;
  try {
    const dash = await apiFetch('/api/v2/dashboard');
    devicesList = dash.devices || [];
    latestTelemetryMap = dash.latestTelemetryByDevice || {};
    alertsList = dash.alerts || [];
    recentEventsList = dash.recentEvents || [];

    if (!devicesList.length) {
      pairedDevice = null;
      bridge = null;
      online = false;
      render();
      return;
    }

    let savedChoice = preferredDeviceId;
    if (!savedChoice) {
      try { savedChoice = localStorage.getItem('solstice-active-device'); } catch {}
    }
    const targetDev = devicesList.find(d => d.device_id === savedChoice) || devicesList[0];
    await selectActiveDevice(targetDev.device_id);
  } catch (err) {
    console.warn('Dashboard refresh error:', err);
  }
}

async function initializeAuthenticatedTracker() {
  if (!supabaseClient || !authUser) return;
  if (initializingForUserId === authUser.id && devicesList.length) return;
  initializingForUserId = authUser.id;
  subscribeUserRealtime();
  await refreshDashboardState();
}

async function connectSavedDevice() {
  if (!supabaseClient || !authUser || !pairedDevice) return;
  lastConnectAttemptAt = Date.now();
  try {
    const result = await apiFetch('/api/device/connect', {
      method: 'POST',
      body: { deviceId: pairedDevice.device_id }
    });
    if (!result.paired) return;
    if (result.device) pairedDevice = { ...pairedDevice, ...result.device };
    online = Boolean(result.connected);
    if (result.reading) {
      reading = { ...reading, ...result.reading };
      setTarget(reading.angle);
    }
    render();
  } catch { /* ignore */ }
}

// ============================================================================
// V2 VIEWS RENDERING (Devices, Details, Config, History, Alerts, Profile)
// ============================================================================
function renderDevicesGrid() {
  const grid = el('devicesGrid');
  if (!grid) return;
  grid.replaceChildren();
  if (!devicesList.length) {
    const empty = document.createElement('div');
    empty.className = 'card empty-state';
    empty.textContent = 'No ESP8266 devices registered yet. Click "+ Add Device" to pair your solar tracker.';
    grid.append(empty);
    return;
  }

  for (const dev of devicesList) {
    const card = document.createElement('article');
    card.className = 'card device-card';

    const head = document.createElement('div');
    head.className = 'device-card-head';
    const titleWrap = document.createElement('div');
    const h3 = document.createElement('h3');
    h3.textContent = dev.device_name || dev.device_id;
    const idSmall = document.createElement('small');
    idSmall.textContent = dev.device_id;
    titleWrap.append(h3, idSmall);

    const badge = document.createElement('span');
    badge.className = 'badge' + (dev.is_connected ? ' live' : '');
    badge.textContent = dev.is_connected ? 'Online' : 'Offline';
    head.append(titleWrap, badge);

    const meta = document.createElement('div');
    meta.className = 'device-card-meta';
    const tel = latestTelemetryMap[dev.device_id];
    const items = [
      ['Mode', (dev.control_mode || 'auto').toUpperCase()],
      ['Servo Angle', (tel?.servo_angle ?? dev.target_angle ?? '—') + '°'],
      ['Wi-Fi', dev.wifi_ssid ? `${dev.wifi_ssid} (${dev.wifi_rssi_dbm ?? '—'} dBm)` : (dev.wifi_rssi_dbm ? `${dev.wifi_rssi_dbm} dBm` : '—')],
      ['Last Seen', formatDateTime(dev.last_seen_at)]
    ];
    for (const [label, val] of items) {
      const box = document.createElement('div');
      const sp = document.createElement('span');
      sp.textContent = label;
      const st = document.createElement('strong');
      st.textContent = val;
      box.append(sp, st);
      meta.append(box);
    }

    const actions = document.createElement('div');
    actions.className = 'device-card-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'primary';
    openBtn.textContent = 'Control';
    openBtn.onclick = async () => {
      await selectActiveDevice(dev.device_id);
      switchCloudView('dashboard');
    };
    const detailsBtn = document.createElement('button');
    detailsBtn.type = 'button';
    detailsBtn.textContent = 'Details';
    detailsBtn.onclick = async () => {
      await selectActiveDevice(dev.device_id);
      switchCloudView('details');
    };
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.textContent = 'Remove';
    delBtn.onclick = async () => {
      if (!confirm(`Remove device "${dev.device_name || dev.device_id}" and its telemetry history?`)) return;
      await apiFetch(`/api/v2/devices/${encodeURIComponent(dev.device_id)}`, { method: 'DELETE' });
      await refreshDashboardState();
      renderDevicesGrid();
    };
    actions.append(openBtn, detailsBtn, delBtn);

    card.append(head, meta, actions);
    grid.append(card);
  }
}

async function loadActiveDeviceDetails() {
  const grid = el('deviceDetailsGrid');
  const eventsUl = el('deviceEventsList');
  if (!grid || !eventsUl) return;
  grid.replaceChildren();
  eventsUl.replaceChildren();
  if (!pairedDevice) {
    if (el('detailStatusBadge')) el('detailStatusBadge').textContent = 'No device';
    return;
  }

  try {
    const data = await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}`);
    const dev = data.device || pairedDevice;
    const tel = data.latestTelemetry;
    if (el('detailRenameInput')) el('detailRenameInput').value = dev.device_name || dev.device_id;
    if (el('detailStatusBadge')) {
      el('detailStatusBadge').textContent = dev.is_connected ? 'Online' : 'Offline';
      el('detailStatusBadge').classList.toggle('live', Boolean(dev.is_connected));
    }

    const rows = [
      ['Device ID', dev.device_id],
      ['Device Name', dev.device_name || 'Solar Tracker'],
      ['Connection Status', dev.is_connected ? 'Online (Cloud)' : 'Offline'],
      ['Wi-Fi SSID', dev.wifi_ssid || '—'],
      ['Wi-Fi Signal', Number.isFinite(dev.wifi_rssi_dbm) ? `${dev.wifi_rssi_dbm} dBm` : '—'],
      ['IP Address', dev.ip_address || dev.device_url || '—'],
      ['Firmware Version', dev.firmware_version || '—'],
      ['Last Online Time', formatDateTime(dev.last_online_at || dev.last_seen_at)],
      ['Live Servo Angle', tel ? `${tel.servo_angle}°` : '—'],
      ['Solar Power / Voltage', tel && tel.solar_voltage !== null ? `${Number(tel.solar_power ?? 0).toFixed(2)} W · ${Number(tel.solar_voltage).toFixed(2)} V` : '—'],
      ['Battery Voltage / %', tel && tel.battery_voltage !== null ? `${Number(tel.battery_voltage).toFixed(2)} V (${tel.battery_percent ?? '—'}%)` : '—']
    ];
    for (const [dtText, ddText] of rows) {
      const box = document.createElement('div');
      const dt = document.createElement('dt');
      dt.textContent = dtText;
      const dd = document.createElement('dd');
      dd.textContent = ddText;
      box.append(dt, dd);
      grid.append(box);
    }

    const events = data.recentEvents || [];
    if (!events.length) {
      const li = document.createElement('li');
      li.className = 'event-item';
      li.textContent = 'No lifecycle events recorded yet.';
      eventsUl.append(li);
    } else {
      for (const evt of events) {
        const li = document.createElement('li');
        li.className = 'event-item';
        const left = document.createElement('div');
        const sev = document.createElement('span');
        sev.className = 'severity-pill ' + (evt.severity || 'info');
        sev.textContent = evt.severity || 'info';
        const msg = document.createElement('span');
        msg.textContent = evt.message;
        const ts = document.createElement('small');
        ts.textContent = `${evt.event_type} · ${formatDateTime(evt.created_at)}`;
        left.append(sev, msg, ts);
        li.append(left);
        eventsUl.append(li);
      }
    }
  } catch (err) {
    console.warn('Details load error:', err);
  }
}

el('renameDeviceForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!pairedDevice) return;
  const deviceName = el('detailRenameInput').value.trim();
  if (!deviceName) return;
  await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}`, {
    method: 'PATCH',
    body: { device_name: deviceName }
  });
  await refreshDashboardState(pairedDevice.device_id);
  loadActiveDeviceDetails();
});

async function loadActiveDeviceConfig() {
  if (!pairedDevice) return;
  el('configStatusMsg').textContent = '';
  try {
    const data = await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}`);
    const cfg = data.config;
    if (cfg) {
      el('cfgMinAngle').value = cfg.min_angle ?? 20;
      el('cfgMaxAngle').value = cfg.max_angle ?? 160;
      el('cfgStepAngle').value = cfg.step_angle ?? 5;
      el('cfgIntervalMs').value = cfg.telemetry_interval_ms ?? 2000;
      el('cfgLowBatt').value = cfg.low_battery_threshold ?? 20;
      el('cfgLdrActiveLow').checked = cfg.ldr_active_low !== false;
    }
  } catch { /* ignore */ }
}

el('deviceConfigForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!pairedDevice) {
    el('configStatusMsg').textContent = 'Pair and select a device first.';
    return;
  }
  el('configStatusMsg').textContent = 'Saving configuration…';
  try {
    const res = await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}/config`, {
      method: 'PUT',
      body: {
        min_angle: Number(el('cfgMinAngle').value),
        max_angle: Number(el('cfgMaxAngle').value),
        step_angle: Number(el('cfgStepAngle').value),
        telemetry_interval_ms: Number(el('cfgIntervalMs').value),
        low_battery_threshold: Number(el('cfgLowBatt').value),
        ldr_active_low: el('cfgLdrActiveLow').checked
      }
    });
    el('configStatusMsg').textContent = res.pushedViaMqtt
      ? 'Configuration saved and pushed to ESP8266 via MQTT TLS.'
      : 'Configuration saved in cloud (will sync when device connects via MQTT).';
  } catch (err) {
    el('configStatusMsg').textContent = err.message || 'Failed to save configuration.';
  }
});

async function loadActiveDeviceHistory() {
  const wrap = el('historyChartWrap');
  const tbody = el('historyTableBody');
  if (!wrap || !tbody) return;
  wrap.replaceChildren();
  tbody.replaceChildren();

  if (!pairedDevice) {
    wrap.textContent = 'Select a paired device to view telemetry history.';
    return;
  }

  try {
    const { history } = await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}/history?limit=60`);
    if (!history.length) {
      wrap.textContent = 'No telemetry history recorded yet.';
      return;
    }

    const ordered = [...history].reverse();
    const w = 640, h = 160, pad = 18;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('class', 'history-svg');

    const points = ordered.map((row, idx) => {
      const x = pad + (idx / Math.max(1, ordered.length - 1)) * (w - pad * 2);
      const y = h - pad - (Math.min(180, Math.max(0, Number(row.servo_angle))) / 180) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

    const poly = document.createElementNS(svgNS, 'polyline');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', 'currentColor');
    poly.setAttribute('stroke-width', '2.2');
    poly.setAttribute('style', 'color: var(--accent)');
    poly.setAttribute('points', points);
    svg.append(poly);
    wrap.append(svg);

    for (const row of history.slice(0, 30)) {
      const tr = document.createElement('tr');
      const cells = [
        formatDateTime(row.recorded_at),
        `${row.servo_angle}°`,
        row.control_mode,
        row.solar_voltage !== null ? `${Number(row.solar_voltage).toFixed(2)}V / ${Number(row.solar_power ?? 0).toFixed(2)}W` : '—',
        row.battery_voltage !== null ? `${Number(row.battery_voltage).toFixed(2)}V (${row.battery_percent ?? '—'}%)` : '—',
        row.wifi_rssi_dbm !== null ? `${row.wifi_rssi_dbm} dBm` : '—'
      ];
      for (const text of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      tbody.append(tr);
    }
  } catch (err) {
    wrap.textContent = err.message || 'Could not load telemetry history.';
  }
}

el('refreshHistoryBtn')?.addEventListener('click', loadActiveDeviceHistory);

function renderAlertsView() {
  const list = el('alertsList');
  if (!list) return;
  list.replaceChildren();
  if (!alertsList.length) {
    const empty = document.createElement('div');
    empty.className = 'card empty-state';
    empty.textContent = 'No alerts or notifications.';
    list.append(empty);
    return;
  }

  for (const alert of alertsList) {
    const item = document.createElement('div');
    item.className = 'alert-item';
    const left = document.createElement('div');
    const sev = document.createElement('span');
    sev.className = 'severity-pill ' + (alert.severity || 'warning');
    sev.textContent = alert.severity || 'warning';
    const title = document.createElement('strong');
    title.textContent = alert.title;
    const msg = document.createElement('div');
    msg.textContent = alert.message;
    const meta = document.createElement('small');
    meta.textContent = `${alert.device_id} · ${formatDateTime(alert.created_at)}`;
    left.append(sev, title, msg, meta);

    const right = document.createElement('div');
    if (alert.acknowledged) {
      const done = document.createElement('span');
      done.className = 'badge';
      done.textContent = 'Acknowledged';
      right.append(done);
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Acknowledge';
      btn.onclick = async () => {
        await apiFetch(`/api/v2/alerts/${alert.id}/ack`, { method: 'POST' });
        alert.acknowledged = true;
        renderFleetSummary();
        renderAlertsView();
      };
      right.append(btn);
    }
    item.append(left, right);
    list.append(item);
  }
}

el('ackAllAlertsBtn')?.addEventListener('click', async () => {
  await apiFetch('/api/v2/alerts/ack-all', { method: 'POST' });
  alertsList = alertsList.map(a => ({ ...a, acknowledged: true }));
  renderFleetSummary();
  renderAlertsView();
});

function renderProfileView() {
  const grid = el('profileInfoGrid');
  if (!grid || !authUser) return;
  grid.replaceChildren();
  const rows = [
    ['Account Email', authUser.email || '—'],
    ['User ID', authUser.id],
    ['Registered Devices', String(devicesList.length)],
    ['Account Created', formatDateTime(authUser.created_at)]
  ];
  for (const [label, val] of rows) {
    const box = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = val;
    box.append(dt, dd);
    grid.append(box);
  }
}

el('changePasswordForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!supabaseClient) return;
  const password = el('newAccountPassword').value;
  el('passwordChangeMsg').textContent = 'Updating password…';
  try {
    const { error } = await supabaseClient.auth.updateUser({ password });
    if (error) throw error;
    el('newAccountPassword').value = '';
    el('passwordChangeMsg').textContent = 'Password updated successfully.';
  } catch (err) {
    el('passwordChangeMsg').textContent = err.message || 'Could not update password.';
  }
});

// ============================================================================
// TRACKING CONTROLS & 1-SECOND TELEMETRY LOOP
// ============================================================================
function setTarget(angle) {
  if (!el('target') || !el('desired')) return;
  el('target').value = Math.round(angle);
  el('desired').textContent = el('target').value + '°';
}

async function send(command) {
  if (busy) return;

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
    el('feedback').textContent = 'ESP8266 is offline. Waiting for device connection.';
    return;
  }
  if ('angle' in command && (reading.mode !== 'manual' || !Number.isInteger(command.angle) || command.angle < 20 || command.angle > 160)) return;

  const connection = bridge;
  busy = true;
  el('feedback').textContent = 'Sending command over Solstice Cloud…';
  render();

  try {
    const cmdResp = await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}/command`, {
      method: 'POST',
      body: command
    });
    if (connection !== bridge) return;
    if (cmdResp?.reading) {
      reading = { ...reading, ...cmdResp.reading };
      setTarget(reading.angle);
    } else {
      reading = { ...reading, ...command };
      if ('angle' in command) setTarget(command.angle);
    }
    el('feedback').textContent = command.mode
      ? `Tracking mode set to ${reading.mode} (${cmdResp.transport || 'cloud'}).`
      : `Angle command sent (${reading.angle}° via ${cmdResp.transport || 'cloud'}).`;
  } catch (err) {
    if (connection !== bridge) return;
    el('feedback').textContent = err.message || 'No command confirmation. Check device connection.';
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
    updateCornerControls();
    if (authUser) initializeAuthenticatedTracker();
    else render();
  }).catch(() => {
    authReady = true;
    updateCornerControls();
    render();
  });

  supabaseClient.auth.onAuthStateChange((event, session) => {
    const nextUser = session?.user || null;
    const prevUserId = authUser?.id || null;
    authUser = nextUser;
    authReady = true;
    updateCornerControls();
    if (authUser && (event === 'SIGNED_IN' || authUser.id !== prevUserId)) {
      initializeAuthenticatedTracker();
    } else if (!authUser) {
      teardownLiveConnection();
      render();
    }
  });
} else {
  authReady = true;
  updateCornerControls();
}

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
    const { data: row } = await supabaseClient
      .from('esp_telemetry')
      .select('*')
      .eq('user_id', authUser.id)
      .eq('device_id', pairedDevice.device_id)
      .order('recorded_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (connection !== bridge || busy) return;
    if (row) {
      applyLiveTelemetryRow(row);
    } else if (!pairedDevice.chip_id && pairedDevice.device_url && Date.now() - lastConnectAttemptAt > 5000) {
      connectSavedDevice();
    }
  } catch { /* ignore transient poll errors */ }
  finally {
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

const socialProfiles = {
  instagram: { title: 'Instagram', dsdp: 'https://www.instagram.com/mr__power_boy_._/', google: 'https://www.instagram.com/_itz.google_/' },
  github: { title: 'GitHub', dsdp: 'https://github.com/dsdp-4819', google: '' },
  linkedin: { title: 'LinkedIn', dsdp: 'https://www.linkedin.com/in/satya-durga-prasad-devaguptapu-17226b374/', google: '' }
};

const socialDialog = el('socialDialog');
const socialAccountList = el('socialAccountList');
const socialDialogTitle = el('socialDialogTitle');

function openSocialProfiles(platform) {
  const profile = socialProfiles[platform];
  if (!profile || !socialDialog || !socialAccountList) return;
  socialDialogTitle.textContent = profile.title;
  socialAccountList.replaceChildren();
  [['dsdp', 'dsdp'], ['google', "google"]].forEach(([key, label]) => {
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
