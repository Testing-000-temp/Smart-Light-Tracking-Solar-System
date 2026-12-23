/*
 * Solstice Cloud V2 — ESP8266 Communication Bridge (Two-Board Setup)
 *
 * Role:
 *   - Communication ONLY: handles Wi-Fi provisioning, LittleFS config, HTTPS pairing,
 *     and MQTT over TLS (port 8883) with the existing Solstice website/backend.
 *   - Does NOT read LDRs, INA219, DS18B20/DHT22, or drive the SG90 servo directly.
 *   - Receives framed telemetry from the Arduino Nano and publishes it to the existing
 *     MQTT topics using the exact field names the website expects.
 *   - Forwards website MQTT commands to the Nano and publishes MQTT /ack ONLY AFTER
 *     the Nano replies with a valid matching ACK frame (or reports a timeout/error).
 *   - Detects and clearly reports malformed frames, checksum errors, and stale Nano data.
 *
 * IMPORTANT:
 *   - Leave existing single-board sketches untouched; this file is standalone.
 *   - Protect ESP8266 RX (D5 / GPIO14, 3.3V max) from Nano TX (D11, 5V) using a voltage
 *     divider (e.g. 1 kOhm + 2 kOhm) or logic level shifter.
 *   - Share a common GND between ESP8266, Arduino Nano, and servo power supply.
 *
 * Pinout (NodeMCU / Wemos D1 Mini):
 *   - D5 (GPIO14): SoftwareSerial RX <- voltage divider <- Nano D11 TX
 *   - D6 (GPIO12): SoftwareSerial TX -> Nano D10 RX
 *   - D3 (GPIO0 / FLASH): Hold 3s to open Setup Portal AP (Solstice-Setup-XXXX)
 *   - USB Serial (115200): Debug logs and serial link diagnostics
 *
 * Required Arduino Libraries (Library Manager):
 *   - PubSubClient (Nick O'Leary)
 *   - ArduinoJson (v7)
 *   - Built-in ESP8266 core: ESP8266WiFi, ESP8266WebServer, DNSServer,
 *     ESP8266HTTPClient, WiFiClientSecureBearSSL, LittleFS, SoftwareSerial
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
#include <SoftwareSerial.h>
#include <time.h>

// ---------------- Pin Assignment (ESP8266 NodeMCU, 3.3V Logic) ----------------
static const uint8_t PIN_NANO_RX   = D5; // GPIO14 <- 5V->3.3V divider <- Nano D11 TX
static const uint8_t PIN_NANO_TX   = D6; // GPIO12 -> Nano D10 RX
static const uint8_t SETUP_BTN_PIN = D3; // GPIO0 (FLASH button, active LOW)

static const uint32_t LINK_BAUD         = 9600;
static const uint32_t DEBUG_BAUD        = 115200;
static const uint32_t NANO_STALE_MS     = 10000UL;
static const uint32_t CMD_ACK_TIMEOUT   = 3500UL;
static const uint32_t SERIAL_ERR_EVT_MS = 30000UL;

static const char* FW_VERSION  = "2.2.0-bridge";
static const char* CONFIG_FILE = "/solstice.json";

// Optional: Paste HiveMQ Cloud ISRG Root X1 PEM for strict cert pinning.
// Leave empty to use BearSSL setInsecure() (saves RAM on ESP8266, still TLS encrypted).
static const char* MQTT_ROOT_CA_PEM = "";

// ---------------- Persisted Configuration ----------------
struct BridgeConfig {
  char boardType[16]    = "esp8266";
  char sensorType[16]   = "none"; // "ds18b20", "dht22", "none"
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
};

BridgeConfig cfg;
SoftwareSerial nanoLink(PIN_NANO_RX, PIN_NANO_TX);
BearSSL::WiFiClientSecure tlsClient;
PubSubClient mqtt(tlsClient);
ESP8266WebServer portalServer(80);
DNSServer dnsServer;

bool portalActive = false;
uint8_t activeWifiSlot = 0;
uint16_t txSeq = 0;

unsigned long lastMqttAttemptAt = 0;
unsigned long wifiLostSinceMs = 0;
unsigned long setupBtnPressedAt = 0;
unsigned long lastNanoFrameAt = 0;
unsigned long lastNanoSyncAt = 0;
unsigned long lastSerialErrEventAt = 0;
unsigned long lastStaleLogAt = 0;
uint32_t serialErrorCount = 0;
bool nanoLinkStaleReported = false;

// Pending MQTT command awaiting Nano ACK
struct PendingCommand {
  bool active = false;
  char commandId[64] = "";
  unsigned long sentAt = 0;
};
PendingCommand pendingCmd;

// Framed RX buffer
static const size_t RX_BUF_SIZE = 384;
char rxBuf[RX_BUF_SIZE];
size_t rxLen = 0;
bool rxOverflow = false;

String getChipIdHex() {
  char buf[16];
  snprintf(buf, sizeof(buf), "%08x", ESP.getChipId());
  return String(buf);
}

// ---------------- Serial Protocol Helpers ----------------
uint8_t computeXorChecksum(const char* data, size_t len) {
  uint8_t cs = 0;
  for (size_t i = 0; i < len; i++) {
    cs ^= static_cast<uint8_t>(data[i]);
  }
  return cs;
}

bool hexNibble(char c, uint8_t& out) {
  if (c >= '0' && c <= '9') { out = static_cast<uint8_t>(c - '0'); return true; }
  if (c >= 'A' && c <= 'F') { out = static_cast<uint8_t>(c - 'A' + 10); return true; }
  if (c >= 'a' && c <= 'f') { out = static_cast<uint8_t>(c - 'a' + 10); return true; }
  return false;
}

void sendFrameToNano(const char* type, const String& jsonPayload) {
  char header[20];
  snprintf(header, sizeof(header), "%s,%u,", type, txSeq++);

  uint8_t cs = 0;
  for (size_t i = 0; header[i] != '\0'; i++) cs ^= static_cast<uint8_t>(header[i]);
  for (size_t i = 0; i < jsonPayload.length(); i++) cs ^= static_cast<uint8_t>(jsonPayload[i]);

  char csHex[4];
  snprintf(csHex, sizeof(csHex), "%02X", cs);

  nanoLink.print('$');
  nanoLink.print(header);
  nanoLink.print(jsonPayload);
  nanoLink.print('*');
  nanoLink.print(csHex);
  nanoLink.print('\n');
}

void forwardConfigToNano() {
  JsonDocument doc;
  doc["minAngle"] = cfg.minAngle;
  doc["maxAngle"] = cfg.maxAngle;
  doc["stepAngle"] = cfg.stepAngle;
  doc["telemetryIntervalMs"] = cfg.telemetryMs;
  doc["ldrActiveLow"] = cfg.ldrActiveLow;
  doc["sensorType"] = cfg.sensorType;
  String out;
  serializeJson(doc, out);
  sendFrameToNano("CFG", out);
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

  strlcpy(cfg.boardType, doc["boardType"] | "esp8266", sizeof(cfg.boardType));
  strlcpy(cfg.sensorType, doc["sensorType"] | "none", sizeof(cfg.sensorType));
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
  return true;
}

bool saveConfig() {
  if (!LittleFS.begin()) return false;
  JsonDocument doc;
  doc["boardType"] = cfg.boardType;
  doc["sensorType"] = cfg.sensorType;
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

  File f = LittleFS.open(CONFIG_FILE, "w");
  if (!f) return false;
  serializeJson(doc, f);
  f.close();
  return true;
}

// ---------------- MQTT Topic & Event Helpers ----------------
String topicFor(const char* suffix) {
  return "solstice/v1/devices/" + String(cfg.deviceId) + "/" + suffix;
}

void publishEvent(const char* eventType, const char* severity, const char* message) {
  if (!mqtt.connected() || strlen(cfg.deviceId) == 0) return;
  JsonDocument doc;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["eventType"] = eventType;
  doc["severity"] = severity;
  doc["message"] = message;
  String out;
  serializeJson(doc, out);
  mqtt.publish(topicFor("events").c_str(), out.c_str());
}

void reportSerialError(const char* message) {
  serialErrorCount++;
  Serial.print(F("[SERIAL ERROR] "));
  Serial.println(message);
  if (millis() - lastSerialErrEventAt >= SERIAL_ERR_EVT_MS) {
    lastSerialErrEventAt = millis();
    publishEvent("serial_error", "warning", message);
  }
}

void publishAck(const char* commandId, bool ok, const char* errMsg = nullptr) {
  if (!mqtt.connected() || !commandId || strlen(commandId) == 0) return;
  JsonDocument doc;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["commandId"] = commandId;
  doc["ok"] = ok;
  if (errMsg && errMsg[0] != '\0') doc["error"] = errMsg;
  String out;
  serializeJson(doc, out);
  mqtt.publish(topicFor("ack").c_str(), out.c_str());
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
    "<title>Solstice Bridge Setup</title><style>body{font-family:system-ui;background:#0d1312;color:#f4f7ed;padding:18px;max-width:460px;margin:auto}"
    "input,select,button{width:100%;padding:10px;margin:6px 0 14px;border-radius:8px;border:1px solid #2a3831;background:#141d1b;color:#f4f7ed;box-sizing:border-box}"
    "button{background:#ddf98a;color:#17230e;font-weight:700;cursor:pointer}h2{margin-top:0}small{color:#afbeb5}</style></head><body>"
    "<h2>Solstice Bridge Setup</h2><form method='POST' action='/save'>");
  if (options.length() > 0) {
    page += "<label>Nearby 2.4 GHz Networks</label><select onchange=\"document.getElementById('s1').value=this.value\"><option value=''>-- Select scanned Wi-Fi --</option>" + options + "</select>";
  }
  page += "<label>Primary Wi-Fi SSID (Home Router)</label><input id='s1' name='ssid1' value='" + htmlEscape(cfg.ssid1) + "' required>";
  page += "<label>Primary Wi-Fi Password</label><input name='pass1' type='password' value='" + htmlEscape(cfg.pass1) + "'>";
  page += "<label>Secondary Wi-Fi SSID (Mobile Hotspot)</label><input name='ssid2' value='" + htmlEscape(cfg.ssid2) + "'>";
  page += "<label>Secondary Wi-Fi Password</label><input name='pass2' type='password' value='" + htmlEscape(cfg.pass2) + "'>";
  page += "<label>Solstice Cloud URL</label><input name='cloudUrl' placeholder='https://your-app.onrender.com' value='" + htmlEscape(cfg.cloudUrl) + "' required>";
  page += "<label>One-Time Pairing Code <small>(blank if already paired)</small></label><input name='pairingCode' placeholder='SOL-XXXX-XXXX' value='" + htmlEscape(cfg.pendingCode) + "'>";
  page += "<button type='submit'>Save &amp; Connect</button></form></body></html>";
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

  portalServer.send(200, "text/html", "<html><body style='font-family:system-ui;background:#0d1312;color:#f4f7ed;padding:20px'><h3>Saved!</h3><p>Rebooting bridge and connecting to Solstice Cloud...</p></body></html>");
  delay(1000);
  ESP.restart();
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
  reqDoc["boardType"] = cfg.boardType;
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
  strlcpy(cfg.boardType, resDoc["boardType"] | cfg.boardType, sizeof(cfg.boardType));
  strlcpy(cfg.sensorType, resDoc["sensorType"] | cfg.sensorType, sizeof(cfg.sensorType));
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
    if (!c["sensorType"].isNull()) {
      strlcpy(cfg.sensorType, c["sensorType"] | cfg.sensorType, sizeof(cfg.sensorType));
    }
  }

  cfg.pendingCode[0] = '\0';
  saveConfig();
  forwardConfigToNano();
  Serial.println("Paired permanently as deviceId: " + String(cfg.deviceId));
  return true;
}

// ---------------- MQTT over TLS ----------------
void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if (length == 0 || length > 768) return;
  JsonDocument doc;
  if (deserializeJson(doc, payload, length) != DeserializationError::Ok) return;

  String t(topic);
  if (t.endsWith("/command")) {
    const char* cmdId = doc["commandId"] | "";
    if (pendingCmd.active) {
      publishAck(cmdId, false, "Previous command awaiting Nano ACK");
      return;
    }

    // Build compact CMD frame for Nano
    JsonDocument fwd;
    fwd["id"] = cmdId;
    if (!doc["mode"].isNull()) fwd["mode"] = doc["mode"];
    if (!doc["angle"].isNull()) fwd["angle"] = doc["angle"];

    String fwdJson;
    serializeJson(fwd, fwdJson);
    sendFrameToNano("CMD", fwdJson);

    // Hold ACK until Nano confirms execution (or times out)
    strlcpy(pendingCmd.commandId, cmdId, sizeof(pendingCmd.commandId));
    pendingCmd.sentAt = millis();
    pendingCmd.active = (strlen(cmdId) > 0);
    return;
  }

  if (t.endsWith("/config")) {
    cfg.minAngle = constrain((int)(doc["minAngle"] | cfg.minAngle), 0, 90);
    cfg.maxAngle = constrain((int)(doc["maxAngle"] | cfg.maxAngle), 90, 180);
    cfg.stepAngle = constrain((int)(doc["stepAngle"] | cfg.stepAngle), 1, 45);
    cfg.telemetryMs = constrain((uint32_t)(doc["telemetryIntervalMs"] | cfg.telemetryMs), 1000UL, 60000UL);
    if (!doc["ldrActiveLow"].isNull()) cfg.ldrActiveLow = doc["ldrActiveLow"];
    if (!doc["sensorType"].isNull()) {
      strlcpy(cfg.sensorType, doc["sensorType"] | cfg.sensorType, sizeof(cfg.sensorType));
    }
    saveConfig();
    forwardConfigToNano();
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
  mqtt.setBufferSize(1024);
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
    onlineDoc["boardType"] = cfg.boardType;
    onlineDoc["wifiSsid"] = WiFi.SSID();
    onlineDoc["wifiRssiDbm"] = WiFi.RSSI();
    onlineDoc["ipAddress"] = WiFi.localIP().toString();
    onlineDoc["firmwareVersion"] = FW_VERSION;
    String out;
    serializeJson(onlineDoc, out);
    mqtt.publish(topicFor("status").c_str(), out.c_str(), false);

    // Sync active configuration and request fresh telemetry from Nano
    forwardConfigToNano();
    sendFrameToNano("SYN", "{}");
    Serial.println("MQTT TLS connected!");
  }
}

// ---------------- Nano Frame Processing ----------------
void handleNanoTelemetry(JsonDocument& src) {
  lastNanoFrameAt = millis();
  if (nanoLinkStaleReported) {
    nanoLinkStaleReported = false;
    Serial.println(F("[LINK] Nano serial telemetry recovered."));
    publishEvent("serial_recovered", "info", "Arduino Nano serial link recovered.");
  }

  if (!mqtt.connected()) return;

  JsonDocument out;
  out["deviceSecret"] = cfg.deviceSecret;
  out["boardType"] = cfg.boardType;
  out["sensorType"] = cfg.sensorType;
  out["sensorStatus"] = src["ss"] | "none";

  if (src["angle"].is<int>()) {
    out["angle"] = constrain(src["angle"].as<int>(), 0, 180);
  } else {
    reportSerialError("Nano TEL missing valid angle");
    return;
  }

  const char* mode = src["mode"] | "auto";
  if (strcmp(mode, "auto") != 0 && strcmp(mode, "manual") != 0) mode = "auto";
  out["mode"] = mode;

  if (!src["e"].isNull()) out["eastLightDetected"] = (src["e"].as<int>() != 0);
  if (!src["w"].isNull()) out["westLightDetected"] = (src["w"].as<int>() != 0);

  out["wifiSsid"] = WiFi.SSID();
  out["wifiRssiDbm"] = WiFi.RSSI();
  out["ipAddress"] = WiFi.localIP().toString();
  out["uptimeSeconds"] = !src["up"].isNull() ? src["up"].as<unsigned long>() : (millis() / 1000UL);
  out["firmwareVersion"] = FW_VERSION;

  // Temperature & Humidity: send null when unavailable; server explicitly handles null
  if (strcmp(cfg.sensorType, "none") != 0 && !src["tc"].isNull() && isfinite(src["tc"].as<float>())) {
    out["temperature"] = src["tc"].as<float>();
  } else {
    out["temperature"] = nullptr;
  }

  if (strcmp(cfg.sensorType, "dht22") == 0 && !src["hm"].isNull() && isfinite(src["hm"].as<float>())) {
    out["humidity"] = src["hm"].as<float>();
  } else {
    out["humidity"] = nullptr;
  }

  // IMPORTANT: Omit unavailable INA219 keys instead of sending JSON null,
  // because server.mjs converts Number(null) -> 0.
  bool sOk = (src["sOk"] | 0) == 1;
  if (sOk && !src["sv"].isNull() && !src["sa"].isNull()) {
    float sv = src["sv"].as<float>();
    float sa = src["sa"].as<float>();
    float sw = !src["sw"].isNull() ? src["sw"].as<float>() : (sv * sa);
    if (isfinite(sv) && isfinite(sa) && isfinite(sw)) {
      out["panelVolts"] = sv;
      out["panelAmps"] = sa;
      out["panelWatts"] = sw;
    }
  }

  bool bOk = (src["bOk"] | 0) == 1;
  if (bOk && !src["bv"].isNull() && !src["ba"].isNull()) {
    float bv = src["bv"].as<float>();
    float ba = src["ba"].as<float>();
    float bw = !src["bw"].isNull() ? src["bw"].as<float>() : (bv * ba);
    if (isfinite(bv) && isfinite(ba) && isfinite(bw)) {
      out["batteryVolts"] = bv;
      out["batteryAmps"] = ba;
      out["batteryWatts"] = bw;
      if (!src["bp"].isNull() && isfinite(src["bp"].as<float>())) {
        out["batteryPercent"] = constrain(src["bp"].as<int>(), 0, 100);
      }
    }
  }

  String payload;
  serializeJson(out, payload);
  mqtt.publish(topicFor("telemetry").c_str(), payload.c_str());
}

void handleNanoAck(JsonDocument& doc) {
  lastNanoFrameAt = millis();
  const char* ackId = doc["id"] | "";
  bool ok = doc["ok"] | false;
  const char* errMsg = doc["err"] | nullptr;

  if (strlen(ackId) == 0) {
    reportSerialError("Nano ACK missing command id");
    return;
  }

  if (pendingCmd.active && strcmp(pendingCmd.commandId, ackId) == 0) {
    pendingCmd.active = false;
  }
  publishAck(ackId, ok, ok ? nullptr : (errMsg ? errMsg : "Rejected by Nano"));
}

void processNanoFrame(char* line, size_t len) {
  if (len < 6 || line[0] != '$') {
    reportSerialError("Malformed frame from Nano (bad start)");
    return;
  }

  char* star = strrchr(line, '*');
  if (!star || static_cast<size_t>(line + len - star) != 3) {
    reportSerialError("Malformed frame from Nano (missing checksum)");
    return;
  }

  uint8_t hi = 0, lo = 0;
  if (!hexNibble(star[1], hi) || !hexNibble(star[2], lo)) {
    reportSerialError("Malformed frame from Nano (invalid checksum hex)");
    return;
  }
  uint8_t expectedCs = static_cast<uint8_t>((hi << 4) | lo);
  size_t bodyLen = static_cast<size_t>(star - (line + 1));
  uint8_t actualCs = computeXorChecksum(line + 1, bodyLen);
  if (actualCs != expectedCs) {
    reportSerialError("Nano serial checksum mismatch");
    return;
  }
  *star = '\0';

  char* body = line + 1;
  char* comma1 = strchr(body, ',');
  if (!comma1) { reportSerialError("Nano frame missing type delimiter"); return; }
  *comma1 = '\0';
  char* comma2 = strchr(comma1 + 1, ',');
  if (!comma2) { reportSerialError("Nano frame missing sequence delimiter"); return; }
  *comma2 = '\0';

  const char* type = body;
  const char* jsonStr = comma2 + 1;

  JsonDocument doc;
  if (deserializeJson(doc, jsonStr) != DeserializationError::Ok) {
    reportSerialError("Malformed JSON payload from Nano");
    return;
  }

  if (strcmp(type, "TEL") == 0) {
    handleNanoTelemetry(doc);
  } else if (strcmp(type, "ACK") == 0) {
    handleNanoAck(doc);
  } else {
    reportSerialError("Unknown frame type from Nano");
  }
}

void pollNanoLink() {
  while (nanoLink.available() > 0) {
    char c = static_cast<char>(nanoLink.read());
    if (c == '\r') continue;
    if (c == '$') {
      rxLen = 0;
      rxOverflow = false;
      rxBuf[rxLen++] = c;
      continue;
    }
    if (c == '\n') {
      if (!rxOverflow && rxLen > 0) {
        rxBuf[rxLen] = '\0';
        processNanoFrame(rxBuf, rxLen);
      } else if (rxOverflow) {
        reportSerialError("Nano serial RX buffer overflow");
      }
      rxLen = 0;
      rxOverflow = false;
      continue;
    }
    if (rxLen > 0 && !rxOverflow) {
      if (rxLen < RX_BUF_SIZE - 1) {
        rxBuf[rxLen++] = c;
      } else {
        rxOverflow = true;
      }
    }
  }
}

void checkLinkHealth() {
  // Handle pending command ACK timeout
  if (pendingCmd.active && millis() - pendingCmd.sentAt >= CMD_ACK_TIMEOUT) {
    pendingCmd.active = false;
    reportSerialError("Timed out waiting for Nano command ACK");
    publishAck(pendingCmd.commandId, false, "Nano command ACK timeout");
  }

  // Detect stale Nano telemetry (do NOT republish old values)
  unsigned long age = (lastNanoFrameAt == 0) ? millis() : (millis() - lastNanoFrameAt);
  if (age >= NANO_STALE_MS) {
    if (!nanoLinkStaleReported && millis() - lastStaleLogAt >= NANO_STALE_MS) {
      nanoLinkStaleReported = true;
      lastStaleLogAt = millis();
      reportSerialError("No valid telemetry received from Arduino Nano");
    }
    if (millis() - lastNanoSyncAt >= 5000UL) {
      lastNanoSyncAt = millis();
      sendFrameToNano("SYN", "{}");
    }
  }
}

void setup() {
  Serial.begin(DEBUG_BAUD);
  nanoLink.begin(LINK_BAUD);
  pinMode(SETUP_BTN_PIN, INPUT_PULLUP);

  loadConfig();
  Serial.print(F("Solstice ESP8266 bridge ready. FW="));
  Serial.println(FW_VERSION);

  if (!connectDualWifi()) {
    startSetupPortal();
    return;
  }

  claimPairingCodeIfNeeded();
  forwardConfigToNano();
  sendFrameToNano("SYN", "{}");
}

void loop() {
  pollNanoLink();

  // Long-press FLASH button (3s) opens Setup Portal without wiping Device ID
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
  checkLinkHealth();
}
