#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include <Adafruit_INA219.h>
#include "device_identity.h"
#include "sensor_manager.h"

inline void buildTelemetryPayload(
  JsonDocument& doc,
  const SolsticeConfig& cfg,
  const TempReading& env,
  bool eastLight,
  bool westLight,
  Adafruit_INA219& inaSolar,
  bool hasSolarIna,
  Adafruit_INA219& inaBattery,
  bool hasBatteryIna
) {
  doc["deviceId"] = cfg.deviceId;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["boardType"] = cfg.boardType;
  doc["sensorType"] = cfg.sensorType;
  doc["sensorStatus"] = env.status;

  if (env.validTemp) doc["temperature"] = roundf(env.tempC * 100.0f) / 100.0f;
  else doc["temperature"] = nullptr;

  if (String(cfg.sensorType) == "dht22" && env.validHumidity) {
    doc["humidity"] = roundf(env.humidityPct * 100.0f) / 100.0f;
  } else {
    doc["humidity"] = nullptr;
  }

  doc["angle"] = cfg.currentAngle;
  doc["mode"] = cfg.mode;
  doc["eastLightDetected"] = eastLight;
  doc["westLightDetected"] = westLight;
  doc["wifiRssiDbm"] = WiFi.RSSI();
  doc["wifiSsid"] = WiFi.SSID();
  doc["ipAddress"] = WiFi.localIP().toString();
  doc["firmwareVersion"] = SOLSTICE_FW_VERSION;
  doc["uptimeSeconds"] = millis() / 1000UL;

  if (hasSolarIna) {
    float v = inaSolar.getBusVoltage_V();
    float a = inaSolar.getCurrent_mA() / 1000.0f;
    float w = inaSolar.getPower_mW() / 1000.0f;
    float s = inaSolar.getShuntVoltage_mV();
    doc["panelVolts"] = roundf(v * 100.0f) / 100.0f;
    doc["panelAmps"] = roundf(a * 1000.0f) / 1000.0f;
    doc["panelWatts"] = roundf(w * 100.0f) / 100.0f;
    doc["panelShuntMv"] = roundf(s * 100.0f) / 100.0f;
  }

  if (hasBatteryIna) {
    float bv = inaBattery.getBusVoltage_V();
    float ba = inaBattery.getCurrent_mA() / 1000.0f;
    float bw = inaBattery.getPower_mW() / 1000.0f;
    float bs = inaBattery.getShuntVoltage_mV();
    float pct = constrain(((bv - 10.5f) / (12.6f - 10.5f)) * 100.0f, 0.0f, 100.0f);
    doc["batteryVolts"] = roundf(bv * 100.0f) / 100.0f;
    doc["batteryAmps"] = roundf(ba * 1000.0f) / 1000.0f;
    doc["batteryWatts"] = roundf(bw * 100.0f) / 100.0f;
    doc["batteryShuntMv"] = roundf(bs * 100.0f) / 100.0f;
    doc["batteryPercent"] = roundf(pct);
  }
}
