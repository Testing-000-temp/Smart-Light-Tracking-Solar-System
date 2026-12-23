/*
 * Solstice Two-Board Setup — Arduino Nano Main Controller
 *
 * Role:
 *   - Reads East/West digital LDR modules.
 *   - Reads two INA219 sensors (Solar @ 0x40, Battery @ 0x41) with I2C presence detection.
 *   - Reads the configured temperature sensor: DS18B20 (temp only) or DHT22 (temp + humidity).
 *   - Runs local auto/manual solar tracking logic and drives the SG90 servo.
 *   - Communicates with the ESP8266 Wi-Fi/MQTT bridge over a framed, checksummed UART protocol.
 *
 * IMPORTANT:
 *   - Keep existing single-board sketches untouched; this file is standalone for the Nano.
 *   - Connect Nano TX (D11, 5V) to ESP8266 RX (D5, 3.3V) THROUGH a voltage divider
 *     (e.g. 1 kOhm + 2 kOhm) or logic level shifter. NEVER wire 5V TX directly to ESP8266.
 *   - Share a common GND between Nano, ESP8266, sensors, and external servo 5V supply.
 *   - SG90 has no position feedback; reported `angle` is the commanded angle only.
 *   - Matching LDR readings (both lit or both dark) are normal and NOT treated as a fault.
 *
 * Serial Protocol (9600 baud, ASCII line framed):
 *   $<TYPE>,<SEQ>,<JSON_PAYLOAD>*<XOR_HEX>\n
 *   - XOR checksum is computed over every byte strictly between '$' and '*'.
 *   - Nano -> ESP: TEL (telemetry), ACK (command acknowledgement)
 *   - ESP -> Nano: CMD (mode/angle command), CFG (config update), SYN (request telemetry)
 *
 * Required Arduino Libraries (Library Manager):
 *   - ArduinoJson (v7)
 *   - Adafruit INA219 (plus Adafruit BusIO)
 *   - OneWire + DallasTemperature (for DS18B20)
 *   - DHT sensor library + Adafruit Unified Sensor (for DHT22)
 *   - Built-in: Wire, Servo, SoftwareSerial, EEPROM
 */

#include <Arduino.h>
#include <Wire.h>
#include <Servo.h>
#include <SoftwareSerial.h>
#include <EEPROM.h>
#include <ArduinoJson.h>
#include <Adafruit_INA219.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <DHT.h>

// ---------------- Pin Assignment (Arduino Nano, 5V Logic) ----------------
static const uint8_t PIN_LDR_EAST    = 2;  // D2 - Digital LDR East module
static const uint8_t PIN_LDR_WEST    = 3;  // D3 - Digital LDR West module
static const uint8_t PIN_TEMP_SENSOR = 4;  // D4 - DS18B20 (4.7k pull-up to 5V) or DHT22 data
static const uint8_t PIN_SERVO       = 9;  // D9 - SG90 servo PWM (external 5V power)
static const uint8_t PIN_LINK_RX     = 10; // D10 <- ESP8266 TX (D6 / GPIO12, 3.3V)
static const uint8_t PIN_LINK_TX     = 11; // D11 -> Voltage divider (5V->3.3V) -> ESP8266 RX (D5)
// I2C hardware pins on Nano: A4 (SDA), A5 (SCL) -> Solar INA219 (0x40), Battery INA219 (0x41)

static const uint8_t INA_ADDR_SOLAR   = 0x40;
static const uint8_t INA_ADDR_BATTERY = 0x41;

static const uint32_t LINK_BAUD   = 9600;
static const uint32_t DEBUG_BAUD  = 115200;
static const char*    FW_VERSION  = "2.2.0-nano";

// Default sensor type before ESP8266 sends CFG: "ds18b20", "dht22", or "none"
#ifndef DEFAULT_TEMP_SENSOR
#define DEFAULT_TEMP_SENSOR "none"
#endif

// ---------------- Persisted Runtime Configuration ----------------
static const uint32_t EEPROM_MAGIC = 0x534C5431UL; // "SLT1"
struct NanoConfig {
  uint32_t magic;
  char sensorType[12];    // "ds18b20", "dht22", "none"
  char mode[8];           // "auto", "manual"
  int16_t minAngle;
  int16_t maxAngle;
  int16_t stepAngle;
  int16_t targetAngle;
  uint32_t telemetryMs;
  uint8_t ldrActiveLow;   // 1 = LOW means light detected, 0 = HIGH means light detected
};

NanoConfig cfg;
Servo trackerServo;
SoftwareSerial espLink(PIN_LINK_RX, PIN_LINK_TX);

Adafruit_INA219 inaSolar(INA_ADDR_SOLAR);
Adafruit_INA219 inaBattery(INA_ADDR_BATTERY);
bool solarInaOk = false;
bool batteryInaOk = false;

OneWire oneWire(PIN_TEMP_SENSOR);
DallasTemperature dallas(&oneWire);
DHT dht(PIN_TEMP_SENSOR, DHT22);
bool tempSensorInitialized = false;

int currentAngle = 90;
uint16_t txSeq = 0;
uint32_t rxErrorCount = 0;

unsigned long lastTrackMs = 0;
unsigned long lastTelemetryMs = 0;
unsigned long lastInaProbeMs = 0;

// Framed RX buffer (single line)
static const size_t RX_BUF_SIZE = 256;
char rxBuf[RX_BUF_SIZE];
size_t rxLen = 0;
bool rxOverflow = false;

// ---------------- Helpers ----------------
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

void setDefaults() {
  cfg.magic = EEPROM_MAGIC;
  strlcpy(cfg.sensorType, DEFAULT_TEMP_SENSOR, sizeof(cfg.sensorType));
  strlcpy(cfg.mode, "auto", sizeof(cfg.mode));
  cfg.minAngle = 20;
  cfg.maxAngle = 160;
  cfg.stepAngle = 2;
  cfg.targetAngle = 90;
  cfg.telemetryMs = 2000;
  cfg.ldrActiveLow = 1;
}

void saveConfig() {
  cfg.magic = EEPROM_MAGIC;
  EEPROM.put(0, cfg);
}

void loadConfig() {
  NanoConfig loaded;
  EEPROM.get(0, loaded);
  if (loaded.magic != EEPROM_MAGIC) {
    setDefaults();
    return;
  }
  cfg = loaded;
  cfg.sensorType[sizeof(cfg.sensorType) - 1] = '\0';
  cfg.mode[sizeof(cfg.mode) - 1] = '\0';
  if (strcmp(cfg.mode, "auto") != 0 && strcmp(cfg.mode, "manual") != 0) {
    strlcpy(cfg.mode, "auto", sizeof(cfg.mode));
  }
  if (strcmp(cfg.sensorType, "ds18b20") != 0 && strcmp(cfg.sensorType, "dht22") != 0) {
    strlcpy(cfg.sensorType, "none", sizeof(cfg.sensorType));
  }
  cfg.minAngle = constrain(cfg.minAngle, 0, 90);
  cfg.maxAngle = constrain(cfg.maxAngle, 90, 180);
  if (cfg.minAngle >= cfg.maxAngle) { cfg.minAngle = 20; cfg.maxAngle = 160; }
  cfg.stepAngle = constrain(cfg.stepAngle, 1, 45);
  cfg.targetAngle = constrain(cfg.targetAngle, cfg.minAngle, cfg.maxAngle);
  cfg.telemetryMs = constrain(cfg.telemetryMs, 1000UL, 60000UL);
  cfg.ldrActiveLow = cfg.ldrActiveLow ? 1 : 0;
}

bool i2cDevicePresent(uint8_t address) {
  Wire.beginTransmission(address);
  return (Wire.endTransmission() == 0);
}

void probeInaSensors() {
  bool sFound = i2cDevicePresent(INA_ADDR_SOLAR);
  if (sFound && !solarInaOk) {
    solarInaOk = inaSolar.begin();
  } else if (!sFound) {
    solarInaOk = false;
  }

  bool bFound = i2cDevicePresent(INA_ADDR_BATTERY);
  if (bFound && !batteryInaOk) {
    batteryInaOk = inaBattery.begin();
  } else if (!bFound) {
    batteryInaOk = false;
  }
}

void initTempSensor() {
  if (strcmp(cfg.sensorType, "ds18b20") == 0) {
    dallas.begin();
    dallas.setWaitForConversion(true);
    tempSensorInitialized = true;
  } else if (strcmp(cfg.sensorType, "dht22") == 0) {
    dht.begin();
    tempSensorInitialized = true;
  } else {
    tempSensorInitialized = false;
  }
}

void moveServoTo(int angle) {
  currentAngle = constrain(angle, cfg.minAngle, cfg.maxAngle);
  trackerServo.write(currentAngle);
}

bool readLdr(uint8_t pin) {
  int v = digitalRead(pin);
  return cfg.ldrActiveLow ? (v == LOW) : (v == HIGH);
}

// ---------------- Framed TX ----------------
void sendFrame(const char* type, const String& jsonPayload) {
  char header[20];
  snprintf(header, sizeof(header), "%s,%u,", type, txSeq++);

  uint8_t cs = 0;
  for (size_t i = 0; header[i] != '\0'; i++) cs ^= static_cast<uint8_t>(header[i]);
  for (size_t i = 0; i < jsonPayload.length(); i++) cs ^= static_cast<uint8_t>(jsonPayload[i]);

  char csHex[4];
  snprintf(csHex, sizeof(csHex), "%02X", cs);

  espLink.print('$');
  espLink.print(header);
  espLink.print(jsonPayload);
  espLink.print('*');
  espLink.print(csHex);
  espLink.print('\n');
}

void sendAck(const char* cmdId, bool ok, const char* errMsg = nullptr) {
  JsonDocument doc;
  doc["id"] = cmdId ? cmdId : "";
  doc["ok"] = ok;
  doc["angle"] = currentAngle;
  doc["mode"] = cfg.mode;
  if (errMsg && errMsg[0] != '\0') {
    doc["err"] = errMsg;
  }
  String payload;
  serializeJson(doc, payload);
  sendFrame("ACK", payload);
}

// ---------------- Telemetry ----------------
void sendTelemetry() {
  // Re-probe INA219 modules periodically so disconnects are reported promptly
  probeInaSensors();

  bool east = readLdr(PIN_LDR_EAST);
  bool west = readLdr(PIN_LDR_WEST);

  JsonDocument doc;
  doc["angle"] = currentAngle;
  doc["mode"] = cfg.mode;
  doc["e"] = east ? 1 : 0;
  doc["w"] = west ? 1 : 0;
  doc["sOk"] = solarInaOk ? 1 : 0;
  doc["bOk"] = batteryInaOk ? 1 : 0;
  doc["st"] = cfg.sensorType;
  doc["up"] = millis() / 1000UL;
  doc["fw"] = FW_VERSION;

  // Solar INA219 (0x40) — only include measurements if detected and finite
  if (solarInaOk) {
    float sv = inaSolar.getBusVoltage_V();
    float sa = inaSolar.getCurrent_mA() / 1000.0f;
    if (isfinite(sv) && isfinite(sa)) {
      doc["sv"] = serialized(String(sv, 2));
      doc["sa"] = serialized(String(sa, 3));
      doc["sw"] = serialized(String(sv * sa, 2));
    } else {
      solarInaOk = false;
      doc["sOk"] = 0;
    }
  }

  // Battery INA219 (0x41) — only include measurements if detected and finite
  if (batteryInaOk) {
    float bv = inaBattery.getBusVoltage_V();
    float ba = inaBattery.getCurrent_mA() / 1000.0f;
    if (isfinite(bv) && isfinite(ba)) {
      float pct = constrain(((bv - 10.5f) / (12.6f - 10.5f)) * 100.0f, 0.0f, 100.0f);
      doc["bv"] = serialized(String(bv, 2));
      doc["ba"] = serialized(String(ba, 3));
      doc["bw"] = serialized(String(bv * ba, 2));
      doc["bp"] = static_cast<int>(roundf(pct));
    } else {
      batteryInaOk = false;
      doc["bOk"] = 0;
    }
  }

  // Temperature sensor (DS18B20 or DHT22 or none)
  if (strcmp(cfg.sensorType, "ds18b20") == 0) {
    if (!tempSensorInitialized) initTempSensor();
    dallas.requestTemperatures();
    float t = dallas.getTempCByIndex(0);
    // Reject disconnected (-127 C), power-on reset (85 C), NaN, and out-of-range
    if (isfinite(t) && t != DEVICE_DISCONNECTED_C && t != 85.0f && t > -55.0f && t < 125.0f) {
      doc["tc"] = serialized(String(t, 2));
      doc["ss"] = "online";
    } else {
      doc["ss"] = "offline";
    }
  } else if (strcmp(cfg.sensorType, "dht22") == 0) {
    if (!tempSensorInitialized) initTempSensor();
    float t = dht.readTemperature();
    float h = dht.readHumidity();
    bool okT = isfinite(t) && t > -40.0f && t < 85.0f;
    bool okH = isfinite(h) && h >= 0.0f && h <= 100.0f;
    if (okT) doc["tc"] = serialized(String(t, 2));
    if (okH) doc["hm"] = serialized(String(h, 1));
    doc["ss"] = (okT || okH) ? "online" : "offline";
  } else {
    doc["ss"] = "none";
  }

  String payload;
  serializeJson(doc, payload);
  sendFrame("TEL", payload);
}

// ---------------- Framed RX Handling ----------------
void handleCommandFrame(JsonDocument& doc) {
  const char* cmdId = doc["id"] | "";
  bool changed = false;

  if (!doc["mode"].isNull()) {
    const char* m = doc["mode"];
    if (strcmp(m, "auto") == 0 || strcmp(m, "manual") == 0) {
      strlcpy(cfg.mode, m, sizeof(cfg.mode));
      changed = true;
    } else {
      sendAck(cmdId, false, "invalid_mode");
      return;
    }
  }

  if (!doc["angle"].isNull()) {
    if (!doc["angle"].is<int>() && !doc["angle"].is<long>()) {
      sendAck(cmdId, false, "invalid_angle");
      return;
    }
    int requested = doc["angle"].as<int>();
    if (requested < 0 || requested > 180) {
      sendAck(cmdId, false, "angle_out_of_range");
      return;
    }
    cfg.targetAngle = constrain(requested, cfg.minAngle, cfg.maxAngle);
    changed = true;
    if (strcmp(cfg.mode, "manual") == 0) {
      moveServoTo(cfg.targetAngle);
    }
  }

  if (changed) {
    saveConfig();
  }
  sendAck(cmdId, true);
  // Push fresh telemetry promptly so website reflects the new command state
  lastTelemetryMs = 0;
}

void handleConfigFrame(JsonDocument& doc) {
  bool changed = false;
  if (!doc["minAngle"].isNull()) {
    int v = constrain(doc["minAngle"].as<int>(), 0, 90);
    if (v != cfg.minAngle) { cfg.minAngle = v; changed = true; }
  }
  if (!doc["maxAngle"].isNull()) {
    int v = constrain(doc["maxAngle"].as<int>(), 90, 180);
    if (v != cfg.maxAngle) { cfg.maxAngle = v; changed = true; }
  }
  if (cfg.minAngle >= cfg.maxAngle) {
    cfg.minAngle = 20;
    cfg.maxAngle = 160;
  }
  if (!doc["stepAngle"].isNull()) {
    int v = constrain(doc["stepAngle"].as<int>(), 1, 45);
    if (v != cfg.stepAngle) { cfg.stepAngle = v; changed = true; }
  }
  if (!doc["telemetryIntervalMs"].isNull()) {
    uint32_t v = constrain(doc["telemetryIntervalMs"].as<uint32_t>(), 1000UL, 60000UL);
    if (v != cfg.telemetryMs) { cfg.telemetryMs = v; changed = true; }
  }
  if (!doc["ldrActiveLow"].isNull()) {
    uint8_t v = doc["ldrActiveLow"].as<bool>() ? 1 : 0;
    if (v != cfg.ldrActiveLow) { cfg.ldrActiveLow = v; changed = true; }
  }
  if (!doc["sensorType"].isNull()) {
    const char* raw = doc["sensorType"] | "none";
    char normalized[12];
    if (strcasecmp(raw, "ds18b20") == 0) strlcpy(normalized, "ds18b20", sizeof(normalized));
    else if (strcasecmp(raw, "dht22") == 0) strlcpy(normalized, "dht22", sizeof(normalized));
    else strlcpy(normalized, "none", sizeof(normalized));
    if (strcmp(normalized, cfg.sensorType) != 0) {
      strlcpy(cfg.sensorType, normalized, sizeof(cfg.sensorType));
      initTempSensor();
      changed = true;
    }
  }

  cfg.targetAngle = constrain(cfg.targetAngle, cfg.minAngle, cfg.maxAngle);
  if (currentAngle < cfg.minAngle || currentAngle > cfg.maxAngle) {
    moveServoTo(constrain(currentAngle, cfg.minAngle, cfg.maxAngle));
  }
  if (changed) saveConfig();
  lastTelemetryMs = 0;
}

void processFrame(char* line, size_t len) {
  if (len < 6 || line[0] != '$') { rxErrorCount++; return; }

  char* star = strrchr(line, '*');
  if (!star || static_cast<size_t>(line + len - star) != 3) {
    rxErrorCount++;
    return;
  }

  uint8_t hi = 0, lo = 0;
  if (!hexNibble(star[1], hi) || !hexNibble(star[2], lo)) {
    rxErrorCount++;
    return;
  }
  uint8_t expectedCs = static_cast<uint8_t>((hi << 4) | lo);
  size_t bodyLen = static_cast<size_t>(star - (line + 1));
  uint8_t actualCs = computeXorChecksum(line + 1, bodyLen);
  if (actualCs != expectedCs) {
    rxErrorCount++;
    Serial.println(F("[LINK] Checksum mismatch"));
    return;
  }
  *star = '\0';

  // Parse <TYPE>,<SEQ>,<JSON>
  char* body = line + 1;
  char* comma1 = strchr(body, ',');
  if (!comma1) { rxErrorCount++; return; }
  *comma1 = '\0';
  char* comma2 = strchr(comma1 + 1, ',');
  if (!comma2) { rxErrorCount++; return; }
  *comma2 = '\0';

  const char* type = body;
  const char* jsonStr = comma2 + 1;

  if (strcmp(type, "SYN") == 0) {
    lastTelemetryMs = 0;
    return;
  }

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, jsonStr);
  if (err != DeserializationError::Ok) {
    rxErrorCount++;
    Serial.println(F("[LINK] Malformed JSON payload"));
    return;
  }

  if (strcmp(type, "CMD") == 0) {
    handleCommandFrame(doc);
  } else if (strcmp(type, "CFG") == 0) {
    handleConfigFrame(doc);
  } else {
    rxErrorCount++;
  }
}

void pollEspLink() {
  while (espLink.available() > 0) {
    char c = static_cast<char>(espLink.read());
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
        processFrame(rxBuf, rxLen);
      } else if (rxOverflow) {
        rxErrorCount++;
        Serial.println(F("[LINK] RX buffer overflow"));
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

// ---------------- Local Solar Tracking ----------------
void updateAutoTracking() {
  if (strcmp(cfg.mode, "auto") != 0) return;
  if (millis() - lastTrackMs < 250UL) return;
  lastTrackMs = millis();

  bool east = readLdr(PIN_LDR_EAST);
  bool west = readLdr(PIN_LDR_WEST);

  // Matching LDR readings (both lit or both dark) are normal; hold position.
  if (east && !west && currentAngle > cfg.minAngle) {
    moveServoTo(currentAngle - cfg.stepAngle);
  } else if (west && !east && currentAngle < cfg.maxAngle) {
    moveServoTo(currentAngle + cfg.stepAngle);
  }
}

void setup() {
  Serial.begin(DEBUG_BAUD);
  espLink.begin(LINK_BAUD);
  Wire.begin(); // Nano hardware I2C: A4 (SDA), A5 (SCL)

  pinMode(PIN_LDR_EAST, INPUT);
  pinMode(PIN_LDR_WEST, INPUT);

  loadConfig();
  probeInaSensors();
  initTempSensor();

  trackerServo.attach(PIN_SERVO);
  moveServoTo(cfg.targetAngle);

  Serial.print(F("Solstice Nano controller ready. FW="));
  Serial.println(FW_VERSION);
  Serial.print(F("INA219 solar(0x40)="));
  Serial.print(solarInaOk ? F("OK") : F("MISSING"));
  Serial.print(F(" battery(0x41)="));
  Serial.println(batteryInaOk ? F("OK") : F("MISSING"));
}

void loop() {
  pollEspLink();
  updateAutoTracking();

  // Periodically check INA presence even if telemetry interval is long
  if (millis() - lastInaProbeMs >= 5000UL) {
    lastInaProbeMs = millis();
    probeInaSensors();
  }

  if (lastTelemetryMs == 0 || millis() - lastTelemetryMs >= cfg.telemetryMs) {
    lastTelemetryMs = millis();
    sendTelemetry();
  }
}
