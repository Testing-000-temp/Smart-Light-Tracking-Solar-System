/*
 * Solstice Cloud V2 - ESP32 DevKit Firmware
 * Supports:
 *   - Dual 2.4 GHz Wi-Fi (Router + Mobile Hotspot failover) & Captive Setup Portal
 *   - Permanent Device ID & per-device secret in LittleFS (/solstice.json)
 *   - MQTT over TLS (port 8883) with LWT offline detection
 *   - Auto (dual digital LDRs) & Manual SG90 servo control + dual INA219 telemetry
 *   - Optional DS18B20 or DHT22 temperature/humidity sensor
 */

#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_INA219.h>
#include <PubSubClient.h>

#include "pin_config.h"
#include "platform_config.h"
#include "../common/device_identity.h"
#include "../common/sensor_manager.h"
#include "../common/telemetry.h"
#include "../common/mqtt_manager.h"
#include "../common/wifi_manager.h"

SolsticeConfig cfg;
Servo trackerServo;
Adafruit_INA219 inaSolar(0x40);
Adafruit_INA219 inaBattery(0x41);
SolsticeSensorManager tempSensor(PIN_TEMP_SENSOR);

bool hasSolarIna = false;
bool hasBatteryIna = false;
bool portalActive = false;
uint8_t activeWifiSlot = 0;

SolsticeTlsClient tlsClient;
PubSubClient mqtt(tlsClient);
SolsticeWebServer portalServer(80);
DNSServer dnsServer;

unsigned long lastTelemetryAt = 0;
unsigned long lastAutoTrackAt = 0;
unsigned long lastMqttAttemptAt = 0;
unsigned long setupBtnPressedAt = 0;

void moveServoTo(int angle) {
  cfg.currentAngle = constrain(angle, cfg.minAngle, cfg.maxAngle);
  trackerServo.write(cfg.currentAngle);
}

void onMqttMessage(char* topic, uint8_t* payload, unsigned int length) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, length)) return;

  String t(topic);
  if (t.endsWith("/config")) {
    if (doc["minAngle"].is<int>()) cfg.minAngle = constrain((int)doc["minAngle"], 0, 90);
    if (doc["maxAngle"].is<int>()) cfg.maxAngle = constrain((int)doc["maxAngle"], 90, 180);
    if (doc["stepAngle"].is<int>()) cfg.stepAngle = constrain((int)doc["stepAngle"], 1, 45);
    if (doc["telemetryIntervalMs"].is<uint32_t>()) cfg.telemetryMs = constrain((uint32_t)doc["telemetryIntervalMs"], 1000U, 60000U);
    if (doc["ldrActiveLow"].is<bool>()) cfg.ldrActiveLow = doc["ldrActiveLow"];
    if (doc["sensorType"].is<const char*>()) {
      strlcpy(cfg.sensorType, doc["sensorType"], sizeof(cfg.sensorType));
      tempSensor.begin(cfg.sensorType);
    }
    saveSolsticeConfig(cfg);
    return;
  }

  if (t.endsWith("/command")) {
    if (doc["mode"].is<const char*>()) {
      String m = doc["mode"].as<String>();
      if (m == "auto" || m == "manual") strlcpy(cfg.mode, m.c_str(), sizeof(cfg.mode));
    }
    if (doc["angle"].is<int>()) {
      cfg.targetAngle = constrain((int)doc["angle"], cfg.minAngle, cfg.maxAngle);
      if (String(cfg.mode) == "manual") moveServoTo(cfg.targetAngle);
    }
    saveSolsticeConfig(cfg);

    if (doc["commandId"].is<const char*>()) {
      JsonDocument ack;
      ack["deviceId"] = cfg.deviceId;
      ack["deviceSecret"] = cfg.deviceSecret;
      ack["commandId"] = doc["commandId"];
      ack["ok"] = true;
      char buf[256];
      size_t len = serializeJson(ack, buf, sizeof(buf));
      mqtt.publish(solsticeTopic(cfg, "ack").c_str(), (const uint8_t*)buf, len, false);
    }
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_LDR_EAST, INPUT);
  pinMode(PIN_LDR_WEST, INPUT);
  pinMode(PIN_SETUP_BTN, INPUT_PULLUP);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  hasSolarIna = inaSolar.begin();
  hasBatteryIna = inaBattery.begin();

  LittleFS.begin(true); // Format on first boot if needed on ESP32
  loadSolsticeConfig(cfg);

  ESP32PWM::allocateTimer(0);
  trackerServo.setPeriodHertz(50);
  trackerServo.attach(PIN_SERVO, 500, 2400);
  moveServoTo(cfg.targetAngle);
  tempSensor.begin(cfg.sensorType);
  solsticeConfigureTls(tlsClient);

  if (strlen(cfg.ssid1) == 0 && strlen(cfg.ssid2) == 0) {
    startCaptivePortal(cfg, portalServer, dnsServer, portalActive);
    return;
  }

  if (!connectBestWifi(cfg, activeWifiSlot)) {
    startCaptivePortal(cfg, portalServer, dnsServer, portalActive);
    return;
  }

  if (strlen(cfg.pendingCode) > 0) {
    claimPairingCode(cfg, tlsClient);
  }
}

void loop() {
  if (digitalRead(PIN_SETUP_BTN) == LOW) {
    if (setupBtnPressedAt == 0) setupBtnPressedAt = millis();
    else if (millis() - setupBtnPressedAt > 4000 && !portalActive) {
      startCaptivePortal(cfg, portalServer, dnsServer, portalActive);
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
    connectBestWifi(cfg, activeWifiSlot);
    return;
  }

  ensureMqttConnected(mqtt, cfg, lastMqttAttemptAt, onMqttMessage);
  mqtt.loop();

  bool eastLight = (digitalRead(PIN_LDR_EAST) == (cfg.ldrActiveLow ? LOW : HIGH));
  bool westLight = (digitalRead(PIN_LDR_WEST) == (cfg.ldrActiveLow ? LOW : HIGH));

  if (String(cfg.mode) == "auto" && millis() - lastAutoTrackAt >= 250) {
    lastAutoTrackAt = millis();
    if (eastLight && !westLight) moveServoTo(cfg.currentAngle - cfg.stepAngle);
    else if (westLight && !eastLight) moveServoTo(cfg.currentAngle + cfg.stepAngle);
  }

  if (mqtt.connected() && millis() - lastTelemetryAt >= cfg.telemetryMs) {
    lastTelemetryAt = millis();
    TempReading env = tempSensor.read();
    JsonDocument doc;
    buildTelemetryPayload(doc, cfg, env, eastLight, westLight, inaSolar, hasSolarIna, inaBattery, hasBatteryIna);
    char buf[768];
    size_t len = serializeJson(doc, buf, sizeof(buf));
    mqtt.publish(solsticeTopic(cfg, "telemetry").c_str(), (const uint8_t*)buf, len, false);
  }
}
