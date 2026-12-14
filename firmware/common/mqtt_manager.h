#pragma once
#include <Arduino.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include "device_identity.h"

inline String solsticeTopic(const SolsticeConfig& cfg, const char* suffix) {
  return String("solstice/v1/devices/") + cfg.deviceId + "/" + suffix;
}

inline void publishMqttStatus(PubSubClient& mqtt, const SolsticeConfig& cfg, bool online, const char* reason = nullptr) {
  if (!mqtt.connected() || strlen(cfg.deviceId) == 0) return;
  JsonDocument doc;
  doc["deviceId"] = cfg.deviceId;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["boardType"] = cfg.boardType;
  doc["online"] = online;
  doc["wifiSsid"] = WiFi.SSID();
  doc["ipAddress"] = WiFi.localIP().toString();
  doc["wifiRssiDbm"] = WiFi.RSSI();
  doc["firmwareVersion"] = SOLSTICE_FW_VERSION;
  if (reason) doc["reason"] = reason;
  char buf[384];
  size_t len = serializeJson(doc, buf, sizeof(buf));
  mqtt.publish(solsticeTopic(cfg, "status").c_str(), (const uint8_t*)buf, len, true);
}

inline bool ensureMqttConnected(
  PubSubClient& mqtt,
  SolsticeConfig& cfg,
  unsigned long& lastAttemptMs,
  void (*onMessage)(char*, uint8_t*, unsigned int)
) {
  if (mqtt.connected()) return true;
  if (strlen(cfg.mqttHost) == 0 || strlen(cfg.deviceId) == 0) return false;
  if (millis() - lastAttemptMs < 4000) return false;
  lastAttemptMs = millis();

  mqtt.setServer(cfg.mqttHost, cfg.mqttPort);
  mqtt.setBufferSize(1024);
  mqtt.setCallback(onMessage);

  String willTopic = solsticeTopic(cfg, "status");
  JsonDocument lwt;
  lwt["deviceId"] = cfg.deviceId;
  lwt["deviceSecret"] = cfg.deviceSecret;
  lwt["online"] = false;
  lwt["reason"] = "lwt_disconnect";
  char lwtBuf[256];
  serializeJson(lwt, lwtBuf, sizeof(lwtBuf));

  String clientId = String("solstice-") + cfg.deviceId;
  bool ok = strlen(cfg.mqttUser) > 0
    ? mqtt.connect(clientId.c_str(), cfg.mqttUser, cfg.mqttPass, willTopic.c_str(), 1, true, lwtBuf)
    : mqtt.connect(clientId.c_str(), willTopic.c_str(), 1, true, lwtBuf);

  if (ok) {
    // Subscribe once per clean session (avoid duplicate subscriptions)
    mqtt.subscribe(solsticeTopic(cfg, "command").c_str(), 1);
    mqtt.subscribe(solsticeTopic(cfg, "config").c_str(), 1);
    publishMqttStatus(mqtt, cfg, true);
  }
  return ok;
}
