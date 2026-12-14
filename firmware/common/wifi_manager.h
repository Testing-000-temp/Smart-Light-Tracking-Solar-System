#pragma once
#include <Arduino.h>
#include <DNSServer.h>
#include <ArduinoJson.h>
#include "device_identity.h"

inline bool connectWifiSlot(const char* ssid, const char* pass, uint32_t timeoutMs = 12000) {
  if (!ssid || strlen(ssid) == 0) return false;
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, pass);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs) {
    delay(250);
    yield();
  }
  return WiFi.status() == WL_CONNECTED;
}

inline bool connectBestWifi(SolsticeConfig& cfg, uint8_t& activeSlot) {
  if (connectWifiSlot(cfg.ssid1, cfg.pass1)) { activeSlot = 1; return true; }
  if (connectWifiSlot(cfg.ssid2, cfg.pass2)) { activeSlot = 2; return true; }
  activeSlot = 0;
  return false;
}

inline bool claimPairingCode(SolsticeConfig& cfg, SolsticeTlsClient& tlsClient) {
  if (strlen(cfg.cloudUrl) == 0 || strlen(cfg.pendingCode) == 0) return false;
  String url = String(cfg.cloudUrl);
  if (url.endsWith("/")) url.remove(url.length() - 1);
  url += "/api/v2/pairing/claim";

  JsonDocument reqDoc;
  reqDoc["pairingCode"] = cfg.pendingCode;
  reqDoc["chipId"] = solsticeChipIdHex();
  reqDoc["boardType"] = cfg.boardType;
  reqDoc["firmwareVersion"] = SOLSTICE_FW_VERSION;
  reqDoc["wifiSsid"] = WiFi.SSID();
  reqDoc["ipAddress"] = WiFi.localIP().toString();
  reqDoc["wifiRssiDbm"] = WiFi.RSSI();

  String body;
  serializeJson(reqDoc, body);

  SolsticeHttpClient http;
  if (!http.begin(tlsClient, url)) return false;
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(body);
  String resp = http.getString();
  http.end();

  if (code != 200) return false;

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resp)) return false;
  if (!resDoc["ok"]) return false;

  strlcpy(cfg.deviceId, resDoc["deviceId"] | "", sizeof(cfg.deviceId));
  strlcpy(cfg.deviceSecret, resDoc["deviceSecret"] | "", sizeof(cfg.deviceSecret));
  strlcpy(cfg.boardType, resDoc["boardType"] | cfg.boardType, sizeof(cfg.boardType));
  strlcpy(cfg.sensorType, resDoc["sensorType"] | cfg.sensorType, sizeof(cfg.sensorType));
  strlcpy(cfg.mqttHost, resDoc["mqttBrokerHost"] | "", sizeof(cfg.mqttHost));
  cfg.mqttPort = resDoc["mqttBrokerPort"] | 8883;
  strlcpy(cfg.mqttUser, resDoc["mqttUsername"] | "", sizeof(cfg.mqttUser));
  strlcpy(cfg.mqttPass, resDoc["mqttPassword"] | "", sizeof(cfg.mqttPass));
  cfg.minAngle = constrain((int)(resDoc["config"]["minAngle"] | 20), 0, 90);
  cfg.maxAngle = constrain((int)(resDoc["config"]["maxAngle"] | 160), 90, 180);
  cfg.stepAngle = constrain((int)(resDoc["config"]["stepAngle"] | 5), 1, 45);
  cfg.telemetryMs = constrain((uint32_t)(resDoc["config"]["telemetryIntervalMs"] | 2000), 1000U, 60000U);
  cfg.ldrActiveLow = resDoc["config"]["ldrActiveLow"] | true;
  cfg.pendingCode[0] = '\0';
  saveSolsticeConfig(cfg);
  return true;
}

inline void startCaptivePortal(
  SolsticeConfig& cfg,
  SolsticeWebServer& portalServer,
  DNSServer& dnsServer,
  bool& portalActive
) {
  portalActive = true;
  WiFi.mode(WIFI_AP_STA);
  String apName = "Solstice-Setup-" + solsticeChipIdHex().substring(0, 4);
  WiFi.softAP(apName.c_str());
  dnsServer.start(53, "*", WiFi.softAPIP());

  portalServer.on("/", HTTP_GET, [&]() {
    String html = F(
      "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
      "<title>Solstice Setup</title><style>body{font-family:sans-serif;max-width:460px;margin:24px auto;padding:0 16px;background:#0b1220;color:#e2e8f0}"
      "input,button{width:100%;padding:10px;margin:6px 0 12px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;box-sizing:border-box}"
      "button{background:#38bdf8;color:#082f49;font-weight:700;border:none;cursor:pointer}</style></head><body>"
      "<h2>Solstice Tracker Setup</h2><form method='POST' action='/save'>"
      "<label>Primary Wi-Fi SSID (Router)</label><input name='ssid1' required>"
      "<label>Primary Wi-Fi Password</label><input name='pass1' type='password'>"
      "<label>Backup Wi-Fi SSID (Hotspot, optional)</label><input name='ssid2'>"
      "<label>Backup Wi-Fi Password</label><input name='pass2' type='password'>"
      "<label>Cloud URL</label><input name='cloudUrl' placeholder='https://your-app.onrender.com' required>"
      "<label>One-Time Pairing Code</label><input name='code' placeholder='SOL-XXXX-XXXX'>"
      "<button type='submit'>Save &amp; Connect</button></form></body></html>"
    );
    portalServer.send(200, "text/html", html);
  });

  portalServer.on("/save", HTTP_POST, [&]() {
    strlcpy(cfg.ssid1, portalServer.arg("ssid1").c_str(), sizeof(cfg.ssid1));
    strlcpy(cfg.pass1, portalServer.arg("pass1").c_str(), sizeof(cfg.pass1));
    strlcpy(cfg.ssid2, portalServer.arg("ssid2").c_str(), sizeof(cfg.ssid2));
    strlcpy(cfg.pass2, portalServer.arg("pass2").c_str(), sizeof(cfg.pass2));
    strlcpy(cfg.cloudUrl, portalServer.arg("cloudUrl").c_str(), sizeof(cfg.cloudUrl));
    String c = portalServer.arg("code"); c.trim(); c.toUpperCase();
    strlcpy(cfg.pendingCode, c.c_str(), sizeof(cfg.pendingCode));
    saveSolsticeConfig(cfg);
    portalServer.send(200, "text/html", "<h3>Saved! Rebooting and connecting to Solstice Cloud...</h3>");
    delay(800);
    ESP.restart();
  });

  portalServer.onNotFound([&]() {
    portalServer.sendHeader("Location", "http://192.168.4.1/", true);
    portalServer.send(302, "text/plain", "");
  });
  portalServer.begin();
}
