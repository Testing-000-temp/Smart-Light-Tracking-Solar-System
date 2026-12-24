'use strict';

const el = id => document.getElementById(id);
const brandName = document.querySelector('.brand span');
if (brandName?.firstChild?.nodeType === Node.TEXT_NODE) {
  brandName.firstChild.textContent = 'SSMTS';
}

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

// ---- Demo / Offline / Live state (UI only; nothing here is ever written to the database) ----
let telemetryIntervalMs = 5000, dashLoaded = false, liveNow = false, telemetryVisibleNow = false;
const lastRowAt = {}, lastRx = {};
const staleMs = () => Math.max(15000, 3 * telemetryIntervalMs);
// Track sensor readings separately from the device's cloud heartbeat.
function noteTelemetry(row) {
  const id = row?.device_id, ts = row?.recorded_at;
  if (!id || lastRowAt[id] === ts) return;
  const first = !(id in lastRowAt);
  lastRowAt[id] = ts;
  const age = Date.now() - new Date(ts).getTime();
  lastRx[id] = first && !(age < staleMs()) ? 0 : Date.now();
}
function isLive() {
  const seen = Date.parse(pairedDevice?.last_seen_at || '');
  return Boolean(bridge && online && pairedDevice && Number.isFinite(seen) && Date.now() - seen < 45000);
}
function hasFreshTelemetry() {
  return Boolean(pairedDevice && Date.now() - (lastRx[pairedDevice.device_id] || 0) < staleMs());
}
let toastTimer = 0;
function toast(msg, kind) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg; t.dataset.kind = kind || 'info'; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 4200);
}
function setWifiBars(dbm) {
  const bars = document.getElementById('wifiBars');
  if (bars) bars.dataset.level = dbm === null ? 0 : dbm > -55 ? 4 : dbm > -67 ? 3 : dbm > -75 ? 2 : dbm > -85 ? 1 : 0;
}
function setStatusBadge() {
  const b = el('status');
  if (!b) return;
  const loading = Boolean(authUser && !bridge && !dashLoaded);
  b.textContent = !authUser ? 'Demo mode' : loading ? 'Connecting…' : !bridge ? 'Not paired' : liveNow ? 'Live · Online' : 'Offline';
  b.classList.toggle('live', liveNow);
  b.classList.toggle('loading', loading);
}
function applyDevState() {
  const s = liveNow ? 'live' : bridge ? 'offline' : authUser ? 'notpaired' : 'demo';
  setStatusBadge();
  const prev = document.body.dataset.devState;
  if (prev === s) return;
  document.body.dataset.devState = s;
  if (!prev) return;
  const v = el('view-dashboard');
  if (v) { v.classList.remove('switching'); void v.offsetWidth; v.classList.add('switching'); setTimeout(() => v.classList.remove('switching'), 700); }
  if (s === 'live') toast('Tracker connected. Showing LIVE data.', 'ok');
  else if (prev === 'live') toast('Tracker went offline.', 'warn');
}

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
  if (viewName === 'temperature') loadTemperatureView();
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
  const userChip = el('userEmailChip');
  const espPill = el('espStatusPill');

  if (guestNav) guestNav.hidden = Boolean(authUser);
  if (userNav) userNav.hidden = !authUser;
  if (cloudNav) cloudNav.hidden = !authUser;
  if (userChip) userChip.textContent = authUser?.email || '';

  if (!authUser) {
    document.querySelectorAll('.v2-view').forEach(sec => {
      sec.hidden = sec.id !== 'view-dashboard';
    });
  }

  if (espPill) {
    espPill.classList.toggle('connected', Boolean(authUser && pairedDevice && isLive()));
    if (!authUser || !pairedDevice) {
      espPill.textContent = 'No device paired';
    } else if (isLive()) {
      const bt = (pairedDevice.board_type || 'esp8266').toUpperCase();
      espPill.textContent = `${bt}: LIVE (${pairedDevice.device_name || pairedDevice.device_id})`;
    } else {
      const bt = (pairedDevice.board_type || 'esp8266').toUpperCase();
      espPill.textContent = `${bt}: Offline (${pairedDevice.device_name || pairedDevice.device_id})`;
    }
  }
}

let deviceOptionsSignature = '';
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
  const signature = JSON.stringify([pairedDevice?.device_id, devicesList.map(d => [d.device_id, d.device_name, d.is_connected])]);
  if (select && signature !== deviceOptionsSignature) {
    deviceOptionsSignature = signature;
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

let selectedBoardType = 'esp8266';
let lastClaimedDeviceId = null;

function setAddDeviceStep(step) {
  if (el('pairStep1')) el('pairStep1').hidden = step !== 1;
  if (el('cloudPairForm')) el('cloudPairForm').hidden = step !== 2;
  if (el('pairingResultBox')) el('pairingResultBox').hidden = step < 3;
  document.querySelectorAll('#pairStepper li').forEach(li => {
    const n = Number(li.dataset.step);
    li.classList.toggle('active', n === step);
    li.classList.toggle('done', n < step);
  });
}

function selectBoardCard(board) {
  selectedBoardType = board === 'esp32' ? 'esp32' : 'esp8266';
  const label = selectedBoardType === 'esp32' ? 'ESP32 DevKit' : 'ESP8266 NodeMCU';
  document.querySelectorAll('.board-card').forEach(card => {
    const active = card.dataset.board === selectedBoardType;
    card.classList.toggle('selected', active);
    card.setAttribute('aria-pressed', String(active));
  });
  if (el('pairBoardLabel')) el('pairBoardLabel').textContent = label;
  if (el('provisionBoardName')) el('provisionBoardName').textContent = label;
}

document.querySelectorAll('.board-card').forEach(card => {
  card.addEventListener('click', () => selectBoardCard(card.dataset.board));
});

function openAddDeviceModal() {
  if (!authUser) {
    location.href = '/auth?mode=signin';
    return;
  }
  stopPairingTimers();
  lastClaimedDeviceId = null;
  selectBoardCard('esp8266');
  setPairingTab('cloud');
  setAddDeviceStep(1);
  if (el('cloudPairError')) el('cloudPairError').textContent = '';
  if (el('pairOpenDashboardBtn')) el('pairOpenDashboardBtn').hidden = true;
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
  if (el('cloudPairFlow')) el('cloudPairFlow').hidden = !isCloud;
  if (el('deviceForm')) el('deviceForm').hidden = isCloud;
}

el('pairNextToStep2')?.addEventListener('click', () => setAddDeviceStep(2));
el('pairBackToStep1')?.addEventListener('click', () => setAddDeviceStep(1));
el('pairBackBtn2')?.addEventListener('click', () => setAddDeviceStep(1));
el('pairRestartBtn')?.addEventListener('click', () => {
  stopPairingTimers();
  setAddDeviceStep(1);
});
el('pairOpenDashboardBtn')?.addEventListener('click', async () => {
  const targetId = lastClaimedDeviceId;
  stopPairingTimers();
  el('deviceDialog')?.close();
  if (targetId) {
    await refreshDashboardState(targetId);
    switchCloudView('dashboard');
  }
});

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
    const deviceLocation = el('cloudDeviceLocation')?.value.trim() || '';
    const sensorType = el('cloudSensorType')?.value || 'none';
    const data = await apiFetch('/api/v2/pairing/create', {
      method: 'POST',
      body: {
        deviceName,
        deviceLocation,
        boardType: selectedBoardType,
        sensorType
      }
    });

    el('generatedPairingCode').textContent = data.pairingCode;
    el('pairingCloudUrl').textContent = data.cloudUrl || location.origin;
    if (el('pairCredBoard')) el('pairCredBoard').textContent = selectedBoardType === 'esp32' ? 'ESP32 DevKit' : 'ESP8266 NodeMCU';
    if (el('pairCredSensor')) el('pairCredSensor').textContent = sensorType === 'none' ? 'None' : sensorType.toUpperCase();
    if (el('pairCredDeviceId')) el('pairCredDeviceId').textContent = 'Assigned on claim';
    if (el('pairOpenDashboardBtn')) el('pairOpenDashboardBtn').hidden = true;
    const vbox = el('pairVerifyBox');
    if (vbox) vbox.dataset.state = 'waiting';
    if (el('pairingVerifyTitle')) el('pairingVerifyTitle').textContent = 'Waiting for Device';
    setAddDeviceStep(3);

    const expiresMs = new Date(data.expiresAt).getTime();
    const updateCountdown = () => {
      const remaining = Math.max(0, Math.floor((expiresMs - Date.now()) / 1000));
      const mins = Math.floor(remaining / 60);
      const secs = String(remaining % 60).padStart(2, '0');
      if (remaining === 0) {
        if (vbox) vbox.dataset.state = 'failed';
        if (el('pairingVerifyTitle')) el('pairingVerifyTitle').textContent = 'Connection Failed';
        el('pairingCountdown').textContent = 'Pairing code expired. Click Start Over to generate a new code.';
        stopPairingTimers();
      } else if (vbox?.dataset.state === 'waiting') {
        el('pairingCountdown').textContent = `Waiting for ${selectedBoardType.toUpperCase()} to connect… (expires in ${mins}:${secs})`;
      }
    };
    updateCountdown();
    pairingExpireTimer = setInterval(updateCountdown, 1000);

    pairingPollTimer = setInterval(async () => {
      try {
        const statusData = await apiFetch(`/api/v2/pairing/${encodeURIComponent(data.pairingCode)}/status`);
        if (statusData.claimedDeviceId) {
          lastClaimedDeviceId = statusData.claimedDeviceId;
          if (el('pairCredDeviceId')) el('pairCredDeviceId').textContent = statusData.claimedDeviceId;
        }
        if (statusData.verificationState === 'connected') {
          stopPairingTimers();
          if (vbox) vbox.dataset.state = 'connected';
          if (el('pairingVerifyTitle')) el('pairingVerifyTitle').textContent = 'Connected';
          el('pairingCountdown').textContent = `${statusData.claimedDeviceId} (${(statusData.boardType || selectedBoardType).toUpperCase()}) verified and online!`;
          setAddDeviceStep(5);
          if (el('pairOpenDashboardBtn')) el('pairOpenDashboardBtn').hidden = false;
          await refreshDashboardState(statusData.claimedDeviceId);
        } else if (statusData.status === 'claimed' || statusData.verificationState === 'pairing') {
          if (vbox) vbox.dataset.state = 'pairing';
          if (el('pairingVerifyTitle')) el('pairingVerifyTitle').textContent = 'Pairing · Connecting to MQTT';
          el('pairingCountdown').textContent = `Credentials claimed by ${statusData.claimedDeviceId || 'device'}. Waiting for first MQTT heartbeat…`;
          setAddDeviceStep(5);
        } else if (statusData.status === 'expired' || statusData.verificationState === 'failed') {
          stopPairingTimers();
          if (vbox) vbox.dataset.state = 'failed';
          if (el('pairingVerifyTitle')) el('pairingVerifyTitle').textContent = 'Connection Failed';
          el('pairingCountdown').textContent = 'Pairing code expired before device connected.';
        }
      } catch { /* ignore transient poll failure */ }
    }, 2000);
  } catch (err) {
    el('cloudPairError').textContent = err.message || 'Could not generate pairing code.';
  } finally {
    el('generatePairingBtn').disabled = false;
    el('generatePairingBtn').textContent = 'Generate Credentials';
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
  if (activeView === 'temperature') loadTemperatureView();
});

el('activeDeviceSelect')?.addEventListener('change', async event => {
  const chosenId = event.target.value;
  if (!chosenId) return;
  await selectActiveDevice(chosenId);
});

const sample = {
  angle: 45, mode: 'auto', eastLightDetected: true, westLightDetected: false,
  panelVolts: 16.9, panelAmps: 0.37, panelWatts: 6.25,
  batteryVolts: 12.4, batteryAmps: 0.24,
  batteryPercent: 78, temperature: 28.5, wifiRssiDbm: -58, uptimeSeconds: 5025
};
const metrics = [
  ['watts','panelWatts','W',2], ['volts','panelVolts','V',2], ['amps','panelAmps','A',3],
  ['battery','batteryVolts','V',2], ['batteryAmps','batteryAmps','A',3], ['batteryWatts','batteryWatts','W',2]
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
          : '--';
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

function renderDiagnostics() {
  const dev = pairedDevice || null;
  const signal = liveNow ? (reading.wifiRssiDbm ?? dev?.wifi_rssi_dbm) : (bridge ? null : reading.wifiRssiDbm);
  const uptime = reading.uptimeSeconds;
  const okSig = within(signal, -127, 0);
  el('wifi').textContent = okSig ? Math.round(signal) + ' dBm' : '—';
  setWifiBars(okSig ? signal : null);
  const parts = n => n >= 3600 ? Math.floor(n / 3600) + ' h ' + Math.floor(n % 3600 / 60) + ' min' : n >= 60 ? Math.floor(n / 60) + ' min ' + Math.floor(n % 60) + ' s' : Math.floor(n) + ' s';
  el('uptime').textContent = within(uptime, 0, Number.MAX_SAFE_INTEGER) ? parts(uptime) : '—';
  const ts = dev ? latestTelemetryMap[dev.device_id]?.recorded_at : null;
  el('lastTelemetry').textContent = ts ? new Date(ts).toLocaleString() : '—';
  el('diagDeviceId').textContent = dev?.device_id || '—';
  const boardLabel = dev?.board_type === 'esp32' ? 'ESP32 DevKit' : dev?.board_type === 'esp8266' ? 'ESP8266 NodeMCU' : '—';
  if (el('diagBoardType')) el('diagBoardType').textContent = boardLabel;
  if (el('diagSubtitle')) el('diagSubtitle').textContent = dev ? `${boardLabel} health & link` : 'Controller health & link';
  const sType = dev?.sensor_type && dev.sensor_type !== 'none' ? dev.sensor_type.toUpperCase() : 'None';
  if (el('diagSensorType')) el('diagSensorType').textContent = dev ? sType : '—';
  el('fwVersion').textContent = dev?.firmware_version || '—';
  el('wifiSsid').textContent = dev?.wifi_ssid || '—';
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

// Offline devices render clearly-labelled DEMO values; real readings are only shown while LIVE.
function render() {
  liveNow = isLive();
  telemetryVisibleNow = hasFreshTelemetry();
  const real = reading;
  if (bridge && (!liveNow || !hasFreshTelemetry())) reading = { mode: pairedDevice?.control_mode || 'auto' };
  try { renderCore(); } finally { reading = real; }
  applyDevState();
}

function renderCore() {
  const visible = !bridge || (liveNow && hasFreshTelemetry());
  const ctl = !bridge || (liveNow && visible);
  el('summaryAngle').textContent = visible && Number.isFinite(reading.angle) ? reading.angle + '°' : '—';
  const hasAngle = visible && Number.isFinite(reading.angle);
  el('angle').textContent = hasAngle ? reading.angle + '°' : '90°';
  const angleLabel = document.querySelector('.readout small');
  const label = hasAngle ? 'COMMANDED ANGLE' : 'PREVIEW ANGLE';
  if (angleLabel && angleLabel.textContent !== label) angleLabel.textContent = label;
  if (visible) document.querySelector('.dial')?.style.setProperty('--ang', (reading.angle - 90) + 'deg');
  renderLights(visible);
  // Keep the 3D model available as a clearly labelled preview until Nano data arrives.
  syncSceneAngle(hasAngle ? reading.angle : 90);

  const manual = reading.mode === 'manual';
  el('auto').setAttribute('aria-pressed', visible && !manual);
  el('manual').setAttribute('aria-pressed', visible && manual);
  el('auto').disabled = busy || !ctl;
  el('manual').disabled = busy || !ctl;
  el('target').disabled = busy || !ctl || !manual;
  el('apply').disabled = el('center').disabled = el('target').disabled;

  let found = false;
  for (const [id, key, unit, digits] of metrics) {
    const value = metric(key);
    const ready = visible && Number.isFinite(value);
    found ||= ready;
    el(id).textContent = ready ? value.toFixed(digits) + ' ' + unit : '--';
  }
  const activeSensorType = String(pairedDevice?.sensor_type || reading.sensorType || 'none').toLowerCase();
  const isDht22 = Boolean(bridge && activeSensorType === 'dht22');
  const tempEl = el('dashboardTemp');
  if (tempEl) {
    const sensorHealthy = reading.sensorStatus !== 'offline' && reading.sensorStatus !== 'error';
    if (!bridge) {
      tempEl.textContent = Number.isFinite(reading.temperature) ? reading.temperature.toFixed(1) + ' °C' : '--';
    } else if (liveNow && activeSensorType !== 'none' && sensorHealthy && Number.isFinite(reading.temperature)) {
      tempEl.textContent = reading.temperature.toFixed(1) + ' °C';
    } else {
      tempEl.textContent = '--';
    }
  }
  const humRow = el('dashboardHumidityRow');
  const humEl = el('dashboardHumidity');
  if (humRow) humRow.hidden = !isDht22;
  if (humEl) {
    const sensorHealthy = reading.sensorStatus !== 'offline' && reading.sensorStatus !== 'error';
    humEl.textContent = (isDht22 && liveNow && sensorHealthy && Number.isFinite(reading.humidity))
      ? reading.humidity.toFixed(1) + ' %'
      : '--';
  }
  el('summaryWatts').textContent = el('watts').textContent;
  el('summaryVolts').textContent = el('volts').textContent;
  renderBattery(visible);

  const flow = metric('batteryAmps');
  el('batteryFlow').textContent = !visible || !Number.isFinite(flow) ? '--' : Math.abs(flow) < 0.005 ? 'Idle' : flow > 0 ? 'Charging' : 'Discharging';
  renderDiagnostics();

  el('electricalHelp').textContent = !liveNow ? (bridge ? 'Device offline' : 'Simulated readings') : found ? 'Live from the device' : 'Waiting for electrical readings.';
  el('modeHelp').textContent = manual
    ? 'Choose an angle, then select Set angle.'
    : liveNow
      ? (visible ? 'The device adjusts the angle using its light sensors.' : 'ESP connected. Waiting for Nano telemetry.')
      : bridge
        ? 'Device offline: showing demo values, controls paused.'
        : 'The demo follows a simulated light source.';
  updateCornerControls();
  renderFleetSummary();
}

function renderBattery(visible) {
  const value = reading.batteryPercent;
  const valid = visible && Number.isFinite(value) && value >= 0 && value <= 100;
  const display = valid ? Math.round(value) + '%' : '--';
  const status = !bridge ? 'Sample reading' : !liveNow ? 'Device offline' :
    !valid ? 'Charge not reported' : value <= 20 ? 'Low charge' : 'Reported charge';
  for (const id of ['summaryBattery', 'batteryPercent', 'chargeNumber']) el(id).textContent = display;
  for (const id of ['summaryBatteryStatus', 'chargeState']) el(id).textContent = status;
  el('chargeFill').style.height = valid ? value + '%' : '0%';
  el('battery-charge').dataset.level = !valid ? 'unknown' : value === 0 ? 'empty' : value <= 20 ? 'low' : 'normal';
  el('chargeMeter').hidden = !valid;
  el('battery-charge').dataset.flow = liveNow && Number(reading.batteryAmps) > 0.005 ? 'charging' : 'idle';
  if (valid) el('chargeMeter').value = value;
  el('chargeHelp').textContent = !liveNow ? (bridge ? 'Waiting for the tracker to reconnect.' : 'Simulated battery reading.') : valid
      ? 'Charge estimate reported by the controller.' : 'The controller has not reported a charge estimate.';
}

function telemetryRowToReading(row) {
  const eastBool = typeof row.east_light_detected === 'boolean' ? row.east_light_detected : undefined;
  const westBool = typeof row.west_light_detected === 'boolean' ? row.west_light_detected : undefined;
  const num = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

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
    batteryVolts: num(row.battery_voltage),
    batteryAmps: num(row.battery_current),
    batteryWatts: num(row.battery_power),
    batteryPercent: num(row.battery_percent),
    temperature: num(row.temperature_c),
    humidity: num(row.humidity_pct),
    sensorType: row.sensor_type || undefined,
    sensorStatus: row.sensor_status || undefined,
    wifiRssiDbm: num(row.wifi_rssi_dbm),
    uptimeSeconds: num(row.uptime_seconds)
  };
}

function applyLiveTelemetryRow(row) {
  if (!row || row.servo_angle == null || !Number.isFinite(Number(row.servo_angle))) return;
  if (latestTelemetryMap[row.device_id]?.recorded_at === row.recorded_at) return;
  latestTelemetryMap[row.device_id] = row;
  noteTelemetry(row);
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
  if (activeView === 'temperature') loadTemperatureView();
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
        const wasOnline = online;
        if (pairedDevice && pairedDevice.device_id === payload.new.device_id) {
          pairedDevice = { ...pairedDevice, ...payload.new };
          online = Boolean(pairedDevice.is_connected);
        }
        if (wasOnline !== online) render();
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
  dashLoaded = false;
  reading = { ...sample };
  setTarget(reading.angle);
}

async function selectActiveDevice(deviceId) {
  const found = devicesList.find(d => d.device_id === deviceId) || null;
  if (!found) return;
  lastPresencePollAt = 0;
  pairedDevice = found;
  bridge = { deviceId: found.device_id };
  online = Boolean(found.is_connected);
  reading = { mode: found.control_mode || 'auto', angle: found.target_angle || 45 };
  try { localStorage.setItem('solstice-active-device', found.device_id); } catch {}

  const cachedTel = latestTelemetryMap[found.device_id];
  if (cachedTel) {
    reading = { ...reading, ...telemetryRowToReading(cachedTel) };
    noteTelemetry(cachedTel);
  }
  setTarget(reading.angle);
  render();
  apiFetch('/api/v2/devices/' + encodeURIComponent(found.device_id)).then(r => {
    const ms = Number(r?.config?.telemetry_interval_ms);
    if (ms >= 1000 && ms <= 60000) telemetryIntervalMs = ms;
  }).catch(() => {});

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
    dashLoaded = true;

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
    dashLoaded = true;
    render();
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
      lastRx[pairedDevice.device_id] = Date.now();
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
      ['Board Type', dev.board_type === 'esp32' ? 'ESP32 DevKit' : 'ESP8266 NodeMCU'],
      ['Temperature Sensor', dev.sensor_type && dev.sensor_type !== 'none' ? dev.sensor_type.toUpperCase() : 'None'],
      ['Location', dev.location || '—'],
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
      if (el('cfgSensorType')) el('cfgSensorType').value = cfg.sensor_type || pairedDevice?.sensor_type || 'none';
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
        sensor_type: el('cfgSensorType')?.value || 'none',
        ldr_active_low: el('cfgLdrActiveLow').checked
      }
    });
    if (pairedDevice && el('cfgSensorType')) pairedDevice.sensor_type = el('cfgSensorType').value;
    const bt = (pairedDevice?.board_type || 'esp8266').toUpperCase();
    el('configStatusMsg').textContent = res.pushedViaMqtt
      ? `Configuration saved and pushed to ${bt} via MQTT TLS.`
      : 'Configuration saved in cloud (will sync when device connects via MQTT).';
  } catch (err) {
    el('configStatusMsg').textContent = err.message || 'Failed to save configuration.';
  }
});

function renderTempSvgChart(wrap, points, unit, strokeColor) {
  wrap.replaceChildren();
  if (!points.length) {
    wrap.textContent = 'No Data Available';
    return;
  }
  const W = 640, H = 180, P = 24;
  const vals = points.map(p => p.v);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = Math.max(1, maxV - minV);
  const coords = points.map((p, i) => {
    const x = P + (points.length === 1 ? (W - 2 * P) / 2 : (i / (points.length - 1)) * (W - 2 * P));
    const y = H - P - ((p.v - minV) / span) * (H - 2 * P);
    return [x, y];
  });
  const lineD = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const areaD = `${lineD} L${coords[coords.length - 1][0].toFixed(1)},${H - P} L${coords[0][0].toFixed(1)},${H - P} Z`;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'history-svg');
  svg.setAttribute('aria-label', `Live ${unit} chart`);
  const area = document.createElementNS(NS, 'path');
  area.setAttribute('d', areaD);
  area.setAttribute('fill', strokeColor);
  area.setAttribute('fill-opacity', '0.14');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', lineD);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', strokeColor);
  path.setAttribute('stroke-width', '2.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  const lblMax = document.createElementNS(NS, 'text');
  lblMax.setAttribute('x', '6'); lblMax.setAttribute('y', '16'); lblMax.setAttribute('fill', 'currentColor'); lblMax.setAttribute('font-size', '11');
  lblMax.textContent = `${maxV.toFixed(1)}${unit}`;
  const lblMin = document.createElementNS(NS, 'text');
  lblMin.setAttribute('x', '6'); lblMin.setAttribute('y', String(H - 6)); lblMin.setAttribute('fill', 'currentColor'); lblMin.setAttribute('font-size', '11');
  lblMin.textContent = `${minV.toFixed(1)}${unit}`;
  svg.append(area, path, lblMax, lblMin);
  wrap.append(svg);
}

async function loadTemperatureView() {
  const tempVal = el('tempCurrentVal');
  const tempUpdated = el('tempUpdatedAt');
  const humCard = el('humidityKpiCard');
  const humVal = el('humidityCurrentVal');
  const humChartCard = el('humidityChartCard');
  const sensorTypeEl = el('tempSensorTypeVal');
  const boardEl = el('tempBoardVal');
  const statusEl = el('tempSensorStatusVal');
  const statusDetail = el('tempStatusDetail');
  const badge = el('tempSensorBadge');
  const emptyBox = el('tempEmptyState');
  const tempWrap = el('tempChartWrap');
  const humWrap = el('humidityChartWrap');
  const tbody = el('tempTableBody');
  if (!tempVal || !tbody) return;

  tbody.replaceChildren();
  if (!pairedDevice) {
    tempVal.textContent = 'No Data Available';
    if (tempUpdated) tempUpdated.textContent = 'Pair a device to view temperature readings';
    if (humCard) humCard.hidden = true;
    if (humChartCard) humChartCard.hidden = true;
    if (sensorTypeEl) sensorTypeEl.textContent = 'None';
    if (boardEl) boardEl.textContent = 'No device selected';
    if (statusEl) statusEl.textContent = 'Not Configured';
    if (badge) { badge.textContent = 'No device'; badge.classList.remove('live'); }
    if (emptyBox) emptyBox.hidden = false;
    if (tempWrap) tempWrap.textContent = 'No Data Available';
    return;
  }

  const configuredSensor = (pairedDevice.sensor_type || 'none').toLowerCase();
  const isDht22 = configuredSensor === 'dht22';
  const boardLabel = pairedDevice.board_type === 'esp32' ? 'ESP32 DevKit' : 'ESP8266 NodeMCU';
  if (sensorTypeEl) sensorTypeEl.textContent = configuredSensor === 'none' ? 'None' : configuredSensor.toUpperCase();
  if (boardEl) boardEl.textContent = `${boardLabel} · ${pairedDevice.device_name || pairedDevice.device_id}`;
  if (humCard) humCard.hidden = !isDht22;
  if (humChartCard) humChartCard.hidden = !isDht22;
  if (el('humidityTableCol')) el('humidityTableCol').hidden = !isDht22;

  try {
    const { history } = await apiFetch(`/api/v2/devices/${encodeURIComponent(pairedDevice.device_id)}/history?limit=60`);
    const rows = Array.isArray(history) ? history : [];
    const latest = rows[0] || latestTelemetryMap[pairedDevice.device_id] || null;
    const validTemp = latest && latest.temperature_c !== null && latest.temperature_c !== undefined && Number.isFinite(Number(latest.temperature_c));
    const validHum = isDht22 && latest && latest.humidity_pct !== null && latest.humidity_pct !== undefined && Number.isFinite(Number(latest.humidity_pct));
    const sensorOnline = Boolean(pairedDevice.is_connected && latest?.sensor_status === 'online' && validTemp);

    if (configuredSensor === 'none') {
      tempVal.textContent = 'No Data Available';
      if (tempUpdated) tempUpdated.textContent = 'No sensor configured on this device';
      if (statusEl) statusEl.textContent = 'Not Configured';
      if (statusDetail) statusDetail.textContent = 'Select DS18B20 or DHT22 in Configuration';
      if (badge) { badge.textContent = 'No sensor'; badge.classList.remove('live'); }
      if (emptyBox) emptyBox.hidden = false;
    } else if (!validTemp || !pairedDevice.is_connected || latest?.sensor_status === 'offline' || latest?.sensor_status === 'error') {
      tempVal.textContent = 'No Data Available';
      if (tempUpdated) tempUpdated.textContent = latest?.recorded_at ? 'Last seen: ' + formatDateTime(latest.recorded_at) : 'No readings yet';
      if (humVal) humVal.textContent = 'No Data Available';
      if (statusEl) statusEl.textContent = 'Sensor Offline';
      if (statusDetail) statusDetail.textContent = pairedDevice.is_connected ? 'Check sensor wiring or pin connection' : 'Tracker is offline';
      if (badge) { badge.textContent = 'Sensor Offline'; badge.classList.remove('live'); }
      if (emptyBox) emptyBox.hidden = false;
    } else {
      tempVal.textContent = `${Number(latest.temperature_c).toFixed(1)} °C`;
      if (tempUpdated) tempUpdated.textContent = 'Updated ' + formatDateTime(latest.recorded_at);
      if (isDht22 && humVal) humVal.textContent = validHum ? `${Number(latest.humidity_pct).toFixed(1)} %` : 'No Data Available';
      if (statusEl) statusEl.textContent = 'Online';
      if (statusDetail) statusDetail.textContent = 'Receiving live sensor telemetry';
      if (badge) { badge.textContent = sensorOnline ? 'Sensor Online' : 'Stale'; badge.classList.toggle('live', sensorOnline); }
      if (emptyBox) emptyBox.hidden = true;
    }

    const chronological = [...rows].reverse();
    const tempPoints = chronological
      .filter(r => r.temperature_c !== null && r.temperature_c !== undefined && Number.isFinite(Number(r.temperature_c)))
      .map(r => ({ t: r.recorded_at, v: Number(r.temperature_c) }));
    if (tempWrap) renderTempSvgChart(tempWrap, tempPoints, '°C', '#f97316');

    if (isDht22 && humWrap) {
      const humPoints = chronological
        .filter(r => r.humidity_pct !== null && r.humidity_pct !== undefined && Number.isFinite(Number(r.humidity_pct)))
        .map(r => ({ t: r.recorded_at, v: Number(r.humidity_pct) }));
      renderTempSvgChart(humWrap, humPoints, '%', '#38bdf8');
    }

    const tempRows = rows.filter(r => r.temperature_c !== null || r.sensor_status === 'offline' || r.sensor_status === 'error').slice(0, 30);
    if (!tempRows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = isDht22 ? 5 : 4;
      td.textContent = 'No Data Available';
      tr.append(td);
      tbody.append(tr);
    } else {
      for (const r of tempRows) {
        const tr = document.createElement('tr');
        const tCell = document.createElement('td'); tCell.textContent = formatDateTime(r.recorded_at);
        const tempCell = document.createElement('td');
        tempCell.textContent = r.temperature_c !== null && r.temperature_c !== undefined ? `${Number(r.temperature_c).toFixed(1)} °C` : '--';
        const sCell = document.createElement('td'); sCell.textContent = (r.sensor_type || configuredSensor).toUpperCase();
        const stCell = document.createElement('td'); stCell.textContent = r.sensor_status === 'online' ? 'Online' : 'Sensor Offline';
        if (isDht22) {
          const humCell = document.createElement('td');
          humCell.textContent = (r.humidity_pct !== null && r.humidity_pct !== undefined)
            ? `${Number(r.humidity_pct).toFixed(1)} %`
            : '--';
          tr.append(tCell, tempCell, humCell, sCell, stCell);
        } else {
          tr.append(tCell, tempCell, sCell, stCell);
        }
        tbody.append(tr);
      }
    }
  } catch (err) {
    if (tempWrap) tempWrap.textContent = err.message || 'Could not load temperature history.';
  }
}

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

  if (!liveNow) {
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

let ticks = 0, lastPresencePollAt = 0;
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
    reading.temperature = 28.5 + sunlight * 1.2;
    render();
    return;
  }

  polling = true;
  try {
    if (Date.now() - lastPresencePollAt < 15000) return;
    lastPresencePollAt = Date.now();
    const deviceId = pairedDevice.device_id;
    const [presence, telemetry] = await Promise.allSettled([
      apiFetch('/api/v2/devices/' + encodeURIComponent(deviceId) + '/presence'),
      supabaseClient
      .from('esp_telemetry')
      .select('*')
      .eq('user_id', authUser.id)
      .eq('device_id', deviceId)
      .order('recorded_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    ]);

    if (connection !== bridge || busy) return;
    if (presence.status === 'fulfilled' && presence.value.device) {
      const before = online;
      pairedDevice = { ...pairedDevice, ...presence.value.device };
      online = Boolean(pairedDevice.is_connected);
      if (before !== online) render();
    }
    const row = telemetry.status === 'fulfilled' ? telemetry.value.data : null;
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

// Detect stale telemetry / resumed telemetry without any manual refresh
setInterval(() => {
  if (isLive() !== liveNow || hasFreshTelemetry() !== telemetryVisibleNow) render();
}, 5000);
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

/* ===== Liquid Glass UI: password show/hide (UI only; values are never read or changed) ===== */
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const icon = off => {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); s.append(n); };
    add('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' });
    add('circle', { cx: 12, cy: 12, r: 3 });
    if (off) add('path', { d: 'M4 4l16 16' });
    return s;
  };
  document.querySelectorAll('input[type="password"]').forEach(input => {
    if (input.closest('.pw-field')) return;
    const wrap = document.createElement('div');
    wrap.className = 'pw-field';
    input.parentNode.insertBefore(wrap, input);
    wrap.append(input);
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'pw-toggle';
    btn.setAttribute('aria-label', 'Show password'); btn.setAttribute('aria-pressed', 'false'); btn.title = 'Show password';
    btn.append(icon(false));
    btn.addEventListener('mousedown', e => e.preventDefault()); // keep input focus & caret
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      const a = input.selectionStart, b = input.selectionEnd;
      input.type = show ? 'text' : 'password';
      try { if (a !== null) input.setSelectionRange(a, b); } catch {}
      btn.setAttribute('aria-pressed', String(show));
      const label = show ? 'Hide password' : 'Show password';
      btn.setAttribute('aria-label', label); btn.title = label;
      btn.replaceChildren(icon(show));
    });
    wrap.append(btn);
  });
  // Re-hide passwords whenever a dialog closes
  document.querySelectorAll('dialog').forEach(d => d.addEventListener('close', () => {
    d.querySelectorAll('.pw-toggle[aria-pressed="true"]').forEach(b => b.click());
  }));
})();

/* ===== Liquid Glass UI: mobile drawer (account + menu), desktop sidebar, animated active pill ===== */
(() => {
  const root = document.documentElement;
  const nav = document.getElementById('cloudNav');
  const drawer = document.getElementById('navDrawer');
  if (!nav || !drawer) return;
  const toggle = document.getElementById('menuToggle');
  const overlay = document.getElementById('navOverlay');
  const closeBtn = document.getElementById('menuClose');
  const collapseBtn = document.getElementById('sidebarCollapse');
  const pill = nav.querySelector('.nav-pill');
  const actions = document.querySelector('.mast .header-actions');
  const bar = actions?.parentElement;
  const main = nav.parentElement;
  const desktop = matchMedia('(min-width:1024px)');
  const store = {
    get: k => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }
  };

  // On mobile the SAME existing nodes (listeners intact) move into the drawer; on desktop they go back.
  function place() {
    if (desktop.matches) {
      if (nav.parentElement !== main) main.prepend(nav);
      if (actions && bar && actions.parentElement !== bar) bar.append(actions);
    } else {
      document.getElementById('drawerNav').append(nav);
      if (actions) document.getElementById('drawerAccount').append(actions);
    }
  }

  let raf = 0;
  const movePill = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const active = nav.querySelector('.cloud-tab.active');
      if (!pill || !active || !active.offsetHeight) return;
      pill.style.transform = 'translateY(' + active.offsetTop + 'px)';
      pill.style.height = active.offsetHeight + 'px';
      pill.style.opacity = '1';
    });
  };

  function setCollapsed(collapsed, persist) {
    root.classList.toggle('sb-collapsed', collapsed);
    if (collapseBtn) {
      collapseBtn.setAttribute('aria-expanded', String(!collapsed));
      collapseBtn.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    }
    if (desktop.matches) toggle?.setAttribute('aria-expanded', String(!collapsed));
    if (persist) store.set('solstice-sidebar', collapsed ? '1' : '0');
    setTimeout(movePill, 480);
  }

  function setOpen(open, returnFocus) {
    drawer.classList.toggle('open', open);
    overlay?.classList.toggle('show', open);
    document.body.classList.toggle('menu-open', open);
    toggle?.setAttribute('aria-expanded', String(open));
    if (open) { movePill(); closeBtn?.focus({ preventScroll: true }); }
    else if (returnFocus) toggle?.focus({ preventScroll: true });
  }

  toggle?.addEventListener('click', () => {
    if (desktop.matches) setCollapsed(!root.classList.contains('sb-collapsed'), true);
    else setOpen(!drawer.classList.contains('open'), false);
  });
  collapseBtn?.addEventListener('click', () => setCollapsed(!root.classList.contains('sb-collapsed'), true));
  closeBtn?.addEventListener('click', () => setOpen(false, true));
  overlay?.addEventListener('click', () => setOpen(false, false));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && drawer.classList.contains('open')) setOpen(false, true);
  });
  // Close after choosing a view, Add Device, Sign out or Sign in/up (Dark mode stays open so the change is visible)
  drawer.addEventListener('click', e => {
    if (e.target.closest('.cloud-tab, #addDeviceButton, #headerSignOut, a.header-btn')) setOpen(false, false);
  });
  nav.addEventListener('click', e => {
    const tab = e.target.closest('.cloud-tab');
    if (tab) store.set('solstice-view', tab.dataset.view || 'dashboard');
  });
  desktop.addEventListener('change', () => {
    setOpen(false, false);
    place();
    toggle?.setAttribute('aria-expanded', desktop.matches ? String(!root.classList.contains('sb-collapsed')) : 'false');
    movePill();
  });

  new MutationObserver(movePill).observe(nav, { subtree: true, attributes: true, attributeFilter: ['class'] });
  addEventListener('resize', movePill);

  let restored = false;
  const restore = () => {
    if (restored || nav.hidden) return;
    restored = true;
    const saved = store.get('solstice-view');
    const tab = [...nav.querySelectorAll('.cloud-tab')].find(b => b.dataset.view === saved);
    if (tab && saved !== 'dashboard') { try { switchCloudView(saved); } catch {} }
    movePill();
  };
  new MutationObserver(restore).observe(nav, { attributes: true, attributeFilter: ['hidden'] });

  root.classList.add('no-anim');
  place();
  nav.querySelectorAll('.cloud-tab').forEach((t, i) => t.style.setProperty('--i', i + 3));
  document.getElementById('drawerAccount')?.style.setProperty('--i', 0);
  setCollapsed(store.get('solstice-sidebar') === '1', false);
  toggle?.setAttribute('aria-expanded', desktop.matches ? String(!root.classList.contains('sb-collapsed')) : 'false');
  restore();
  requestAnimationFrame(() => requestAnimationFrame(() => { root.classList.remove('no-anim'); movePill(); }));
})();

/* ===== Liquid Glass UI: motion (GPU-friendly; skipped for reduced-motion) ===== */
(() => {
  const still = matchMedia('(prefers-reduced-motion:reduce)').matches;
  if (still) return;

  // Smooth value transitions: flash only values that actually changed
  const view = document.getElementById('view-dashboard');
  if (view) {
    const pending = new Set();
    let queued = false;
    new MutationObserver(list => {
      for (const m of list) {
        const t = m.target;
        if (t.nodeType !== 1 || t.childNodes.length !== 1 || t.firstChild.nodeType !== 3) continue;
        const txt = t.textContent;
        if (t._v !== undefined && t._v !== txt) pending.add(t);
        t._v = txt;
      }
      if (pending.size && !queued) {
        queued = true;
        requestAnimationFrame(() => {
          pending.forEach(t => { t.classList.remove('tick'); });
          requestAnimationFrame(() => {
            pending.forEach(t => { t.classList.add('tick'); t.addEventListener('animationend', () => t.classList.remove('tick'), { once: true }); });
            pending.clear(); queued = false;
          });
        });
      }
    }).observe(view, { childList: true, subtree: true });
  }

  // Scroll reveal
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        e.target.classList.add('in');
        setTimeout(() => e.target.classList.remove('reveal', 'in'), 1000);
      }
    }, { threshold: 0.08, rootMargin: '0px 0px -6% 0px' });
    document.querySelectorAll('.intro, .card, .social-footer').forEach((n, i) => {
      n.classList.add('reveal');
      n.style.setProperty('--rd', Math.min(i, 6) * 55 + 'ms');
      io.observe(n);
    });
  }

  // Interactive light reflection following the mouse
  let frame = 0;
  document.addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse' || frame) return;
    const card = e.target.closest?.('.card');
    if (!card) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', (e.clientX - r.left) + 'px');
      card.style.setProperty('--my', (e.clientY - r.top) + 'px');
    });
  }, { passive: true });
})();

