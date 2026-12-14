#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>

static const char* SOLSTICE_FW_VERSION = "2.1.0";
static const char* SOLSTICE_CONFIG_FILE = "/solstice.json";

struct SolsticeConfig {
  char boardType[16]    = SOLSTICE_BOARD_TYPE; // "esp8266" or "esp32"
  char sensorType[16]   = "none";              // "ds18b20", "dht22", "none"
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

inline bool loadSolsticeConfig(SolsticeConfig& cfg) {
  if (! LittleFS.begin()) return false;
  if (! LittleFS.exists(SOLSTICE_CONFIG_FILE)) return false;
  File f = LittleFS.open(SOLSTICE_CONFIG_FILE, "r");
  if (!f) return false;

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return false;

  strlcpy(cfg.boardType, doc["boardType"] | SOLSTICE_BOARD_TYPE, sizeof(cfg.boardType));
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
  cfg.telemetryMs = constrain((uint32_t)(doc["telemetryMs"] | 2000), 1000U, 60000U);
  cfg.ldrActiveLow = doc["ldrActiveLow"] | true;
  strlcpy(cfg.mode, doc["mode"] | "auto", sizeof(cfg.mode));
  cfg.targetAngle = constrain((int)(doc["targetAngle"] | 90), cfg.minAngle, cfg.maxAngle);
  cfg.currentAngle = cfg.targetAngle;
  return true;
}

inline bool saveSolsticeConfig(const SolsticeConfig& cfg) {
  if (!LittleFS.begin()) return false;
  File f = LittleFS.open(SOLSTICE_CONFIG_FILE, "w");
  if (!f) return false;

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
  doc["mode"] = cfg.mode;
  doc["targetAngle"] = cfg.targetAngle;
  serializeJson(doc, f);
  f.close();
  return true;
}
