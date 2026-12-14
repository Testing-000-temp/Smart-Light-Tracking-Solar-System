#pragma once
#include <Arduino.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <DHT.h>

struct TempReading {
  bool validTemp = false;
  float tempC = NAN;
  bool validHumidity = false;
  float humidityPct = NAN;
  const char* status = "none"; // "online", "offline", "none"
};

class SolsticeSensorManager {
public:
  SolsticeSensorManager(uint8_t pin)
    : _pin(pin), _oneWire(pin), _dallas(&_oneWire), _dht(pin, DHT22) {}

  void begin(const char* sensorType) {
    _type = String(sensorType ? sensorType : "none");
    _type.toLowerCase();
    if (_type == "ds18b20") {
      _dallas.begin();
      _dallas.setWaitForConversion(true);
    } else if (_type == "dht22") {
      _dht.begin();
    }
  }

  TempReading read() {
    TempReading out;
    if (_type == "ds18b20") {
      _dallas.requestTemperatures();
      float t = _dallas.getTempCByIndex(0);
      // DS18B20 returns DEVICE_DISCONNECTED_C (-127) or 85.0 power-on reset error
      if (!isnan(t) && t != DEVICE_DISCONNECTED_C && t > -55.0f && t < 125.0f) {
        out.validTemp = true;
        out.tempC = t;
        out.status = "online";
      } else {
        out.status = "offline";
      }
      return out;
    }

    if (_type == "dht22") {
      float t = _dht.readTemperature();
      float h = _dht.readHumidity();
      bool okT = !isnan(t) && t > -40.0f && t < 85.0f;
      bool okH = !isnan(h) && h >= 0.0f && h <= 100.0f;
      if (okT) {
        out.validTemp = true;
        out.tempC = t;
      }
      if (okH) {
        out.validHumidity = true;
        out.humidityPct = h;
      }
      out.status = (okT || okH) ? "online" : "offline";
      return out;
    }

    out.status = "none";
    return out;
  }

private:
  uint8_t _pin;
  String _type = "none";
  OneWire _oneWire;
  DallasTemperature _dallas;
  DHT _dht;
};
