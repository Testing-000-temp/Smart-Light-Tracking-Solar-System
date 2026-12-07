# Solstice Cloud V2 — ESP8266 Firmware Guide

## Hardware Pinout (NodeMCU / Wemos D1 Mini)

| Component | Pin | Notes |
| --- | --- | --- |
| SG90 Servo Signal | `D4` (`GPIO2`) | Range clamped by `minAngle`..`maxAngle` (`20°`–`160°` default) |
| East LDR Digital Out | `D5` (`GPIO14`) | Active-LOW by default (configurable in Dashboard → Configuration) |
| West LDR Digital Out | `D6` (`GPIO12`) | Active-LOW by default |
| I2C SDA / SCL | `D2` (`GPIO4`) / `D1` (`GPIO5`) | Solar INA219 at `0x40`, Battery INA219 at `0x41` |
| Setup Portal Trigger | `D3` (`GPIO0` / FLASH) | Hold 3 seconds to open `Solstice-Setup-XXXX` (`192.168.4.1`) |

## Required Arduino Libraries
1. `PubSubClient` (Nick O'Leary)
2. `ArduinoJson` (v6 or v7)
3. `Adafruit INA219`
4. Standard ESP8266 Arduino Core (`ESP8266WiFi`, `ESP8266WebServer`, `DNSServer`, `ESP8266HTTPClient`, `LittleFS`, `Servo`)

## First-Time Pairing & Dual Wi-Fi Setup
1. Log into the Solstice website → click **Add Device** → **Generate Pairing Code** (valid 10 minutes, single-use).
2. Power on the ESP8266 (or hold `FLASH` for 3s). Connect your phone/laptop to the `Solstice-Setup-XXXX` 2.4 GHz hotspot.
3. Open `http://192.168.4.1` and fill in:
   - **Primary Wi-Fi** (Home/Office 2.4 GHz Router)
   - **Secondary Wi-Fi** (Mobile Hotspot 2.4 GHz fallback)
   - **Solstice Cloud URL** (`https://your-service.onrender.com`)
   - **One-Time Pairing Code** (`SOL-XXXX-XXXX`)
4. Click **Save & Connect**. The ESP8266 claims its permanent `deviceId` + `deviceSecret`, saves them in LittleFS (`/solstice.json`), and connects to MQTT over TLS (`8883`).

## ESP8266 Memory Note on TLS Certificate Validation
`BearSSL::WiFiClientSecure` on ESP8266 has ~45 KB free heap. `solstice_esp8266.ino` shrinks TLS buffers (`setBufferSizes(1024, 1024)`) and uses `setInsecure()` by default so HTTPS pairing and MQTT TLS run reliably without running out of RAM. For strict root CA pinning in production, paste the HiveMQ Cloud / ISRG Root X1 PEM into `MQTT_ROOT_CA_PEM`.
