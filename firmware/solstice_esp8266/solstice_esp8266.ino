/*
 * Solstice Cloud V2 - ESP8266 Firmware (NodeMCU / Wemos D1 Mini)
 * Features:
 *   - Dual 2.4 GHz Wi-Fi provisioning (Primary Router + Secondary Mobile Hotspot failover)
 *   - Captive Setup Portal AP (Solstice-Setup-XXXX @ 192.168.4.1) with Wi-Fi network scan
 *   - Permanent Device ID & per-device secret persisted in LittleFS (/solstice.json)
 *   - One-time HTTPS pairing claim (/api/v2/pairing/claim)
 *   - MQTT over TLS (port 8883, HiveMQ Cloud / EMQX Cloud) with LWT offline detection
 *   - Auto (dual digital LDRs) & Manual SG90 servo control + dual INA219 telemetry
 *
 * Required Arduino Libraries (Library Manager):
 *   - PubSubClient (Nick O'Leary) - set MQTT_MAX_PACKET_SIZE >= 512 or call setBufferSize(768)
 *   - ArduinoJson v6 or v7 (Benoit Blanchon)
 *   - Adafruit INA219
 *   - Built-in ESP8266 core libraries: ESP8266WiFi, ESP8266WebServer, DNSServer,
 *     ESP8266HTTPClient, WiFiClientSecure, LittleFS, Servo, Wire
 */

#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <DNSServer.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <LittleFS.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Servo.h>
#include <Wire.h>
#include <Adafruit_INA219.h>
#include <time.h>

// ---------------- Pin Mapping (NodeMCU / Wemos D1 Mini) ----------------
static const uint8_t SERVO_PIN     = D4; // GPIO2
static const uint8_t LDR_EAST_PIN  = D5; // GPIO14
static const uint8_t LDR_WEST_PIN  = D6; // GPIO12
static const uint8_t SETUP_BTN_PIN = D3; // GPIO0 (Flash button, active LOW)
static const char*   FW_VERSION    = "2.0.0";
static const char*   CONFIG_FILE   = "/solstice.json";

// Optional: Paste HiveMQ Cloud ISRG Root X1 PEM here for strict cert pinning.
// Leave empty to use BearSSL setInsecure() (saves RAM on ESP8266, still TLS encrypted).
static const char* MQTT_ROOT_CA_PEM = "";

// ---------------- Persisted Configuration ----------------
struct SolsticeConfig {
  char ssid1[65]        = "";
  char pass1[65]        = "";
  char ssid2[65]        = "";
  char pass2[65]        = "";
  char cloudUrl[160]    = "";
  char pendingCode[24]  = "";
  char deviceId[65]     = "";
  char deviceSecret[65] = "";
  char mqttHost[128]    = "";
  uint16_t mqttPort     = 8883;
  char mqttUser[65]     = "";
  char mqttPass[96]     = "";
  int minAngle          = 20;
  int maxAngle          = 160;
  int stepAngle         = 2;
  uint32_t telemetryMs  = 2000;
  bool ldrActiveLow     = true;
  char mode[10]         = "auto";
  int currentAngle      = 90;
  int targetAngle       = 90;
};

SolsticeConfig cfg;
Servo trackerServo;
Adafruit_INA219 inaSolar(0x40);
Adafruit_INA219 inaBattery(0x41);
bool hasSolarIna = false;
bool hasBatteryIna = false;

BearSSL::WiFiClientSecure tlsClient;
PubSubClient mqtt(tlsClient);
ESP8266WebServer portalServer(80);
DNSServer dnsServer;

bool portalActive = false;
uint8_t activeWifiSlot = 0; // 1 = router, 2 = hotspot
unsigned long lastTelemetryAt = 0;
unsigned long lastAutoTrackAt = 0;
unsigned long lastMqttAttemptAt = 0;
unsigned long wifiLostSinceMs = 0;
unsigned long setupBtnPressedAt = 0;
bool pendingFullReset = false;
bool pendingWifiPortal = false;

String getChipIdHex() {
  char buf[16];
  snprintf(buf, sizeof(buf), "%08x", ESP.getChipId());
  return String(buf);
}

// ---------------- LittleFS Persistence ----------------
bool loadConfig() {
  if (!LittleFS.begin()) return false;
  if (!LittleFS.exists(CONFIG_FILE)) return false;
  File f = LittleFS.open(CONFIG_FILE, "r");
  if (!f) return false;

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return false;

  strlcpy(cfg.ssid1, doc["ssid1"] | "", sizeof(cfg.ssid1));
  strlcpy(cfg.pass1, doc["pass1"] | "", sizeof(cfg.pass1));
  strlcpy(cfg.ssid2, doc["ssid2"] | "", sizeof(cfg.ssid2));
  strlcpy(cfg.pass2, doc["pass2"] | "", sizeof(cfg.pass2));
  strlcpy(cfg.cloudUrl, doc["cloudUrl"] | "", sizeof(cfg.cloudUrl));
  strlcpy(cfg.pendingCode, doc["pendingCode"] | "", sizeof(cfg.pendingCode));
  strlcpy(cfg.deviceId, doc["deviceId"] | "", sizeof(cfg.deviceId));
  strlcpy(cfg.deviceSecret, doc["deviceSecret"] | "", sizeof(cfg.deviceSecret));
  strlcpy(cfg.mqttHost, doc["mqttHost"] | "", sizeof(cfg.mqttHost));
  cfg.mqttPort = doc["mqttPort"] | 8883;
  strlcpy(cfg.mqttUser, doc["mqttUser"] | "", sizeof(cfg.mqttUser));
  strlcpy(cfg.mqttPass, doc["mqttPass"] | "", sizeof(cfg.mqttPass));
  cfg.minAngle = constrain((int)(doc["minAngle"] | 20), 0, 90);
  cfg.maxAngle = constrain((int)(doc["maxAngle"] | 160), 90, 180);
  cfg.stepAngle = constrain((int)(doc["stepAngle"] | 2), 1, 45);
  cfg.telemetryMs = constrain((uint32_t)(doc["telemetryMs"] | 2000), 1000UL, 60000UL);
  cfg.ldrActiveLow = doc["ldrActiveLow"] | true;
  strlcpy(cfg.mode, doc["mode"] | "auto", sizeof(cfg.mode));
  cfg.targetAngle = constrain((int)(doc["targetAngle"] | 90), cfg.minAngle, cfg.maxAngle);
  cfg.currentAngle = cfg.targetAngle;
  return true;
}

bool saveConfig() {
  JsonDocument doc;
  doc["ssid1"] = cfg.ssid1;
  doc["pass1"] = cfg.pass1;
  doc["ssid2"] = cfg.ssid2;
  doc["pass2"] = cfg.pass2;
  doc["cloudUrl"] = cfg.cloudUrl;
  doc["pendingCode"] = cfg.pendingCode;
  doc["deviceId"] = cfg.deviceId;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["mqttHost"] = cfg.mqttHost;
  doc["mqttPort"] = cfg.mqttPort;
  doc["mqttUser"] = cfg.mqttUser;
  doc["mqttPass"] = cfg.mqttPass;
  doc["minAngle"] = cfg.minAngle;
  doc["maxAngle"] = cfg.maxAngle;
  doc["stepAngle"] = cfg.stepAngle;
  doc["telemetryMs"] = cfg.telemetryMs;
  doc["ldrActiveLow"] = cfg.ldrActiveLow;
  doc["mode"] = cfg.mode;
  doc["targetAngle"] = cfg.targetAngle;

  File f = LittleFS.open(CONFIG_FILE, "w");
  if (!f) return false;
  serializeJson(doc, f);
  f.close();
  return true;
}

// ---------------- Setup Captive Portal (192.168.4.1) ----------------
String htmlEscape(const String& in) {
  String out = in;
  out.replace("&", "&amp;");
  out.replace("<", "&lt;");
  out.replace(">", "&gt;");
  out.replace("\"", "&quot;");
  return out;
}

void handlePortalRoot() {
  int n = WiFi.scanNetworks();
  String options;
  for (int i = 0; i < n && i < 15; i++) {
    String ssid = WiFi.SSID(i);
    if (ssid.length() == 0) continue;
    options += "<option value='" + htmlEscape(ssid) + "'>" + htmlEscape(ssid) + " (" + String(WiFi.RSSI(i)) + " dBm)</option>";
  }

  String page = F("<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
    "<title>Solstice Setup</title><style>body{font-family:system-ui;background:#0d1312;color:#f4f7ed;padding:18px;max-width:460px;margin:auto}"
    "input,select,button{width:100%;padding:10px;margin:6px 0 14px;border-radius:8px;border:1px solid #2a3831;background:#141d1b;color:#f4f7ed;box-sizing:border-box}"
    "button{background:#ddf98a;color:#17230e;font-weight:700;cursor:pointer}h2{margin-top:0}small{color:#afbeb5}</style></head><body>"
    "<h2>SOLSTICE</h2><p>Smart Solar Tracking &amp; Monitoring System<br>EEE<br>Final Year Diploma Project</p><form method='POST' action='/save'>");
  if (options.length() > 0) {
    page += "<label>Nearby 2.4 GHz Networks (copy to Primary/Hotspot)</label><select onchange=\"document.getElementById('s1').value=this.value\"><option value=''>-- Select scanned Wi-Fi --</option>" + options + "</select>";
  }
  page += "<label>Primary Wi-Fi SSID (Home Router)</label><input id='s1' name='ssid1' value='" + htmlEscape(cfg.ssid1) + "' required>";
  page += "<label>Primary Wi-Fi Password</label><input name='pass1' type='password' autocomplete='new-password' placeholder='Enter Wi-Fi password'>";
  page += "<label>Secondary Wi-Fi SSID (Mobile Hotspot)</label><input name='ssid2' value='" + htmlEscape(cfg.ssid2) + "'>";
  page += "<label>Secondary Wi-Fi Password</label><input name='pass2' type='password' autocomplete='new-password' placeholder='Optional mobile hotspot password'>";
  page += "<label>Solstice Cloud URL</label><input name='cloudUrl' placeholder='https://your-app.onrender.com' value='" + htmlEscape(cfg.cloudUrl) + "' required>";
  page += "<label>One-Time Pairing Code <small>(blank if already paired)</small></label><input name='pairingCode' placeholder='SOL-XXXX-XXXX' value='" + htmlEscape(cfg.pendingCode) + "'>";
  page += "<button type='submit'>Save &amp; Connect</button></form>";
  page += "<hr><p><strong>Device ID:</strong> " + htmlEscape(cfg.deviceId) + "</p>";
  page += "<form method='POST' action='/full-reset' onsubmit=\"return confirm('Full Reset unlinks this device and clears Wi-Fi/cloud credentials. Device ID stays the same. Continue?')\"><button type='submit'>Full Reset</button></form>";
  page += "</body></html>";
  portalServer.send(200, "text/html", page);
}

void handlePortalSave() {
  strlcpy(cfg.ssid1, portalServer.arg("ssid1").c_str(), sizeof(cfg.ssid1));
  strlcpy(cfg.pass1, portalServer.arg("pass1").c_str(), sizeof(cfg.pass1));
  strlcpy(cfg.ssid2, portalServer.arg("ssid2").c_str(), sizeof(cfg.ssid2));
  strlcpy(cfg.pass2, portalServer.arg("pass2").c_str(), sizeof(cfg.pass2));
  strlcpy(cfg.cloudUrl, portalServer.arg("cloudUrl").c_str(), sizeof(cfg.cloudUrl));
  String code = portalServer.arg("pairingCode");
  code.trim();
  code.toUpperCase();
  strlcpy(cfg.pendingCode, code.c_str(), sizeof(cfg.pendingCode));
  saveConfig();

  portalServer.send(200, "text/html", "<html><body style='font-family:system-ui;background:#0d1312;color:#f4f7ed;padding:20px'><h3>Saved!</h3><p>Rebooting and connecting to Solstice Cloud...</p></body></html>");
  delay(1200);
  ESP.restart();
}

void handlePortalFullReset() {
  pendingFullReset = true;
  portalServer.send(200, "text/html", "<h2>Solstice Full Reset</h2><p>Secure cloud unlink requested. Existing credentials will be kept if cloud verification fails.</p>");
}

void startSetupPortal() {
  if (portalActive) return;
  portalActive = true;
  WiFi.mode(WIFI_AP_STA);
  String apName = "Solstice-Setup-" + getChipIdHex().substring(4);
  apName.toUpperCase();
  WiFi.softAP(apName.c_str());
  dnsServer.start(53, "*", WiFi.softAPIP());
  portalServer.on("/", HTTP_GET, handlePortalRoot);
  portalServer.on("/save", HTTP_POST, handlePortalSave);
  portalServer.on("/full-reset", HTTP_POST, handlePortalFullReset);
  portalServer.onNotFound(handlePortalRoot);
  portalServer.begin();
  Serial.println("Setup Portal AP active: " + apName + " -> http://192.168.4.1");
}

// ---------------- Dual Wi-Fi Manager ----------------
bool tryConnectSlot(const char* ssid, const char* pass, uint8_t slot) {
  if (!ssid || strlen(ssid) == 0) return false;
  Serial.printf("Connecting Wi-Fi slot %u (%s)...\n", slot, ssid);
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, pass);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000UL) {
    delay(250);
    yield();
  }
  if (WiFi.status() == WL_CONNECTED) {
    activeWifiSlot = slot;
    wifiLostSinceMs = 0;
    Serial.println("Wi-Fi connected! IP: " + WiFi.localIP().toString());
    configTime(0, 0, "pool.ntp.org", "time.nist.gov");
    return true;
  }
  WiFi.disconnect();
  return false;
}

bool connectDualWifi() {
  if (tryConnectSlot(cfg.ssid1, cfg.pass1, 1)) return true;
  if (tryConnectSlot(cfg.ssid2, cfg.pass2, 2)) return true;
  return false;
}

// ---------------- Cloud One-Time Pairing Claim ----------------
bool claimPairingCodeIfNeeded() {
  if (strlen(cfg.pendingCode) == 0 || strlen(cfg.cloudUrl) == 0) return true;
  if (WiFi.status() != WL_CONNECTED) return false;

  BearSSL::WiFiClientSecure httpTls;
  httpTls.setBufferSizes(1024, 1024);
  httpTls.setInsecure();

  HTTPClient http;
  String endpoint = String(cfg.cloudUrl);
  while (endpoint.endsWith("/")) endpoint.remove(endpoint.length() - 1);
  endpoint += "/api/v2/pairing/claim";

  if (!http.begin(httpTls, endpoint)) return false;
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(10000);

  JsonDocument reqDoc;
  reqDoc["pairingCode"] = cfg.pendingCode;
  reqDoc["chipId"] = getChipIdHex();
  reqDoc["deviceId"] = cfg.deviceId;
  reqDoc["firmwareVersion"] = FW_VERSION;
  reqDoc["wifiSsid"] = WiFi.SSID();
  reqDoc["wifiRssiDbm"] = WiFi.RSSI();
  reqDoc["ipAddress"] = WiFi.localIP().toString();

  String body;
  serializeJson(reqDoc, body);
  int code = http.POST(body);
  String resp = http.getString();
  http.end();

  if (code != 200) {
    Serial.printf("Pairing claim HTTP %d: %s\n", code, resp.c_str());
    return false;
  }

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resp) != DeserializationError::Ok || !(resDoc["ok"] | false)) {
    return false;
  }

  strlcpy(cfg.deviceId, resDoc["deviceId"] | "", sizeof(cfg.deviceId));
  strlcpy(cfg.deviceSecret, resDoc["deviceSecret"] | "", sizeof(cfg.deviceSecret));
  strlcpy(cfg.mqttHost, resDoc["mqttBrokerHost"] | "", sizeof(cfg.mqttHost));
  cfg.mqttPort = resDoc["mqttBrokerPort"] | 8883;
  strlcpy(cfg.mqttUser, resDoc["mqttUsername"] | "", sizeof(cfg.mqttUser));
  strlcpy(cfg.mqttPass, resDoc["mqttPassword"] | "", sizeof(cfg.mqttPass));

  JsonObject c = resDoc["config"];
  if (!c.isNull()) {
    cfg.minAngle = constrain((int)(c["minAngle"] | 20), 0, 90);
    cfg.maxAngle = constrain((int)(c["maxAngle"] | 160), 90, 180);
    cfg.stepAngle = constrain((int)(c["stepAngle"] | 2), 1, 45);
    cfg.telemetryMs = constrain((uint32_t)(c["telemetryIntervalMs"] | 2000), 1000UL, 60000UL);
    cfg.ldrActiveLow = c["ldrActiveLow"] | true;
  }

  cfg.pendingCode[0] = '\0';
  saveConfig();
  Serial.println("Paired permanently as deviceId: " + String(cfg.deviceId));
  return true;
}

// ---------------- MQTT over TLS Communication ----------------
String topicFor(const char* suffix) {
  return "solstice/v1/devices/" + String(cfg.deviceId) + "/" + suffix;
}

void publishAck(const char* commandId, bool ok, const char* errMsg = nullptr) {
  if (!mqtt.connected() || !commandId || strlen(commandId) == 0) return;
  JsonDocument doc;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["commandId"] = commandId;
  doc["ok"] = ok;
  if (errMsg) doc["error"] = errMsg;
  String out;
  serializeJson(doc, out);
  mqtt.publish(topicFor("ack").c_str(), out.c_str());
}

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if (length == 0 || length > 700) return;
  JsonDocument doc;
  if (deserializeJson(doc, payload, length) != DeserializationError::Ok) return;

  String t(topic);
  if (t.endsWith("/command")) {
    const char* action = doc["action"] | "";
    if (strcmp(action, "full_reset") == 0) { pendingFullReset = true; return; }
    if (strcmp(action, "change_wifi") == 0) { pendingWifiPortal = true; return; }
    const char* cmdId = doc["commandId"] | "";
    if (!doc["mode"].isNull()) {
      const char* m = doc["mode"];
      if (strcmp(m, "auto") == 0 || strcmp(m, "manual") == 0) {
        strlcpy(cfg.mode, m, sizeof(cfg.mode));
      }
    }
    if (!doc["angle"].isNull()) {
      int ang = constrain((int)doc["angle"], cfg.minAngle, cfg.maxAngle);
      cfg.targetAngle = ang;
      if (strcmp(cfg.mode, "manual") == 0) {
        cfg.currentAngle = ang;
        trackerServo.write(cfg.currentAngle);
      }
    }
    saveConfig();
    publishAck(cmdId, true);
    lastTelemetryAt = 0; // Push updated state immediately
    return;
  }

  if (t.endsWith("/config")) {
    cfg.minAngle = constrain((int)(doc["minAngle"] | cfg.minAngle), 0, 90);
    cfg.maxAngle = constrain((int)(doc["maxAngle"] | cfg.maxAngle), 90, 180);
    cfg.stepAngle = constrain((int)(doc["stepAngle"] | cfg.stepAngle), 1, 45);
    cfg.telemetryMs = constrain((uint32_t)(doc["telemetryIntervalMs"] | cfg.telemetryMs), 1000UL, 60000UL);
    if (!doc["ldrActiveLow"].isNull()) cfg.ldrActiveLow = doc["ldrActiveLow"];
    cfg.currentAngle = constrain(cfg.currentAngle, cfg.minAngle, cfg.maxAngle);
    cfg.targetAngle = constrain(cfg.targetAngle, cfg.minAngle, cfg.maxAngle);
    trackerServo.write(cfg.currentAngle);
    saveConfig();
  }
}

void ensureMqttConnected() {
  if (strlen(cfg.mqttHost) == 0 || strlen(cfg.deviceId) == 0 || strlen(cfg.deviceSecret) == 0) return;
  if (mqtt.connected() || millis() - lastMqttAttemptAt < 4000UL) return;
  lastMqttAttemptAt = millis();

  tlsClient.setBufferSizes(1024, 1024);
  if (strlen(MQTT_ROOT_CA_PEM) > 32) {
    static BearSSL::X509List cert(MQTT_ROOT_CA_PEM);
    tlsClient.setTrustAnchors(&cert);
  } else {
    tlsClient.setInsecure();
  }

  mqtt.setServer(cfg.mqttHost, cfg.mqttPort);
  mqtt.setBufferSize(768);
  mqtt.setCallback(onMqttMessage);

  JsonDocument willDoc;
  willDoc["online"] = false;
  willDoc["reason"] = "lwt";
  willDoc["deviceSecret"] = cfg.deviceSecret;
  String willPayload;
  serializeJson(willDoc, willPayload);

  bool connected = mqtt.connect(
    cfg.deviceId,
    strlen(cfg.mqttUser) ? cfg.mqttUser : nullptr,
    strlen(cfg.mqttPass) ? cfg.mqttPass : nullptr,
    topicFor("status").c_str(),
    1,
    false,
    willPayload.c_str()
  );

  if (connected) {
    mqtt.subscribe(topicFor("command").c_str(), 1);
    mqtt.subscribe(topicFor("config").c_str(), 1);

    JsonDocument onlineDoc;
    onlineDoc["online"] = true;
    onlineDoc["deviceSecret"] = cfg.deviceSecret;
    onlineDoc["wifiSsid"] = WiFi.SSID();
    onlineDoc["wifiRssiDbm"] = WiFi.RSSI();
    onlineDoc["ipAddress"] = WiFi.localIP().toString();
    onlineDoc["firmwareVersion"] = FW_VERSION;
    String out;
    serializeJson(onlineDoc, out);
    mqtt.publish(topicFor("status").c_str(), out.c_str(), false);
    Serial.println("MQTT TLS connected!");
  }
}

bool revokeCloudDeviceBeforeReset() {
  if (!cfg.deviceId[0] || !cfg.deviceSecret[0]) return true;
  if (!cfg.cloudUrl[0] || WiFi.status() != WL_CONNECTED) return false;
  BearSSL::WiFiClientSecure resetTls;
  resetTls.setBufferSizes(1024, 1024);
  resetTls.setInsecure();
  HTTPClient http;
  String endpoint = String(cfg.cloudUrl);
  while (endpoint.endsWith("/")) endpoint.remove(endpoint.length() - 1);
  endpoint += "/api/v2/device/reset";
  if (!http.begin(resetTls, endpoint)) return false;
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(10000);
  JsonDocument bodyDoc;
  bodyDoc["deviceId"] = cfg.deviceId;
  bodyDoc["deviceSecret"] = cfg.deviceSecret;
  String body;
  serializeJson(bodyDoc, body);
  int status = http.POST(body);
  http.end();
  return status == 200;
}

void performFullReset() {
  Serial.println("Starting secure Full Reset...");
  if (!revokeCloudDeviceBeforeReset()) {
    Serial.println("Cloud unlink failed; credentials retained. Reset cancelled.");
    pendingFullReset = false;
    return;
  }
  String permanentId = cfg.deviceId;
  String cloudBaseUrl = cfg.cloudUrl; // Public endpoint, not a credential; keep setup convenient.
  if (mqtt.connected()) mqtt.disconnect();
  WiFi.persistent(false);
  WiFi.disconnect(true, true);
  WiFi.mode(WIFI_OFF);
  cfg = SolsticeConfig();
  strlcpy(cfg.deviceId, permanentId.c_str(), sizeof(cfg.deviceId));
  strlcpy(cfg.cloudUrl, cloudBaseUrl.c_str(), sizeof(cfg.cloudUrl));
  saveConfig();
  Serial.println("Device ID preserved: " + permanentId);
  delay(500);
  ESP.restart();
}

// ---------------- Sensors & Local Solar Tracking ----------------
bool readLdr(uint8_t pin) {
  int v = digitalRead(pin);
  return cfg.ldrActiveLow ? (v == LOW) : (v == HIGH);
}

void updateSolarTracking() {
  if (strcmp(cfg.mode, "auto") != 0) return;
  if (millis() - lastAutoTrackAt < 250UL) return;
  lastAutoTrackAt = millis();

  bool east = readLdr(LDR_EAST_PIN);
  bool west = readLdr(LDR_WEST_PIN);
  if (east && !west && cfg.currentAngle > cfg.minAngle) {
    cfg.currentAngle = max(cfg.minAngle, cfg.currentAngle - cfg.stepAngle);
    trackerServo.write(cfg.currentAngle);
  } else if (west && !east && cfg.currentAngle < cfg.maxAngle) {
    cfg.currentAngle = min(cfg.maxAngle, cfg.currentAngle + cfg.stepAngle);
    trackerServo.write(cfg.currentAngle);
  }
}

void publishTelemetry() {
  if (!mqtt.connected() || millis() - lastTelemetryAt < cfg.telemetryMs) return;
  lastTelemetryAt = millis();

  JsonDocument doc;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["angle"] = cfg.currentAngle;
  doc["mode"] = cfg.mode;
  doc["eastLightDetected"] = readLdr(LDR_EAST_PIN);
  doc["westLightDetected"] = readLdr(LDR_WEST_PIN);
  doc["wifiSsid"] = WiFi.SSID();
  doc["wifiRssiDbm"] = WiFi.RSSI();
  doc["ipAddress"] = WiFi.localIP().toString();
  doc["uptimeSeconds"] = millis() / 1000UL;
  doc["firmwareVersion"] = FW_VERSION;

  if (hasSolarIna) {
    float sv = inaSolar.getBusVoltage_V();
    float sa = inaSolar.getCurrent_mA() / 1000.0f;
    doc["panelVolts"] = sv;
    doc["panelAmps"] = sa;
    doc["panelWatts"] = sv * sa;
    doc["panelShuntMv"] = inaSolar.getShuntVoltage_mV();
  }
  if (hasBatteryIna) {
    float bv = inaBattery.getBusVoltage_V();
    float ba = inaBattery.getCurrent_mA() / 1000.0f;
    doc["batteryVolts"] = bv;
    doc["batteryAmps"] = ba;
    doc["batteryWatts"] = bv * ba;
    doc["batteryShuntMv"] = inaBattery.getShuntVoltage_mV();
    float pct = constrain((bv - 11.2f) / (12.8f - 11.2f) * 100.0f, 0.0f, 100.0f);
    doc["batteryPercent"] = pct;
  }

  String out;
  serializeJson(doc, out);
  mqtt.publish(topicFor("telemetry").c_str(), out.c_str());
}

void setup() {
  Serial.begin(115200);
  WiFi.persistent(false);
  pinMode(LDR_EAST_PIN, INPUT);
  pinMode(LDR_WEST_PIN, INPUT);
  pinMode(SETUP_BTN_PIN, INPUT_PULLUP);

  Wire.begin(D2, D1);
  hasSolarIna = inaSolar.begin();
  hasBatteryIna = inaBattery.begin();

  loadConfig();
  if (!cfg.deviceId[0]) {
    String permanentId = "esp8266-" + getChipIdHex();
    strlcpy(cfg.deviceId, permanentId.c_str(), sizeof(cfg.deviceId));
    saveConfig();
  }
  trackerServo.attach(SERVO_PIN);
  trackerServo.write(cfg.currentAngle);

  if (!connectDualWifi()) {
    startSetupPortal();
    return;
  }

  claimPairingCodeIfNeeded();
}

void loop() {
  if (pendingFullReset) { performFullReset(); return; }
  if (pendingWifiPortal) { pendingWifiPortal = false; startSetupPortal(); }

  // Always keep physical solar tracking running even if Wi-Fi drops
  updateSolarTracking();

  // Long-press FLASH button (3s) opens Setup Portal without wiping permanent Device ID
  if (digitalRead(SETUP_BTN_PIN) == LOW) {
    if (setupBtnPressedAt == 0) setupBtnPressedAt = millis();
    else if (millis() - setupBtnPressedAt > 3000UL) {
      setupBtnPressedAt = 0;
      startSetupPortal();
    }
  } else {
    setupBtnPressedAt = 0;
  }

  if (portalActive) {
    dnsServer.processNextRequest();
    portalServer.handleClient();
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    if (wifiLostSinceMs == 0) wifiLostSinceMs = millis();
    if (!connectDualWifi()) {
      if (millis() - wifiLostSinceMs > 180000UL) {
        startSetupPortal();
      }
      return;
    }
    claimPairingCodeIfNeeded();
  }

  ensureMqttConnected();
  mqtt.loop();
  publishTelemetry();
}
