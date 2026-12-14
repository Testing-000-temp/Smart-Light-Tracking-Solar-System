# Solstice Dual-Board Firmware (ESP8266 & ESP32)

## Structure
- `firmware/common/` — Shared Wi-Fi provisioning, LittleFS config persistence, MQTT TLS manager, telemetry builder, and DS18B20/DHT22 sensor manager.
- `firmware/esp8266/` — ESP8266 NodeMCU / Wemos D1 Mini target (`solstice_esp8266.ino`, `pin_config.h`, `platform_config.h`).
- `firmware/esp32/` — ESP32 DevKit V1 target (`solstice_esp32.ino`, `pin_config.h`, `platform_config.h`).

---

## Pin Mappings & Wiring

> **3.3V Safety:** Both ESP8266 and ESP32 use **3.3V GPIO logic**. Never connect 5V signals directly to any GPIO pin. Power SG90 servo from an external 5V supply with common GND.

### ESP8266 NodeMCU (`firmware/esp8266/pin_config.h`)
| Function | NodeMCU Pin | GPIO | Notes |
| --- | --- | --- | --- |
| SG90 Servo PWM | `D4` | `GPIO2` | 50 Hz PWM |
| East LDR (Digital) | `D5` | `GPIO14` | 3.3V digital output |
| West LDR (Digital) | `D6` | `GPIO12` | 3.3V digital output |
| Temp Sensor (DS18B20 / DHT22) | `D7` | `GPIO13` | 4.7 kΩ pull-up to 3.3V |
| Setup / Reset Button | `D3` | `GPIO0` | Active-LOW (hold 4s for AP) |
| INA219 I2C SDA | `D2` | `GPIO4` | Solar `0x40`, Battery `0x41` |
| INA219 I2C SCL | `D1` | `GPIO5` | Shared I2C bus |

### ESP32 DevKit V1 (`firmware/esp32/pin_config.h`)
| Function | ESP32 Pin | Notes |
| --- | --- | --- |
| SG90 Servo PWM | `GPIO18` | LEDC 50 Hz PWM (`ESP32Servo`) |
| East LDR (Digital) | `GPIO26` | 3.3V digital output |
| West LDR (Digital) | `GPIO27` | 3.3V digital output |
| Temp Sensor (DS18B20 / DHT22) | `GPIO4` | 4.7 kΩ pull-up to 3.3V |
| Setup / Reset Button | `GPIO0` | BOOT button, active-LOW (hold 4s for AP) |
| INA219 I2C SDA | `GPIO21` | Solar `0x40`, Battery `0x41` |
| INA219 I2C SCL | `GPIO22` | Shared I2C bus |

---

## Required Arduino Libraries
Install via **Arduino IDE -> Library Manager**:
1. `PubSubClient` (Nick O'Leary)
2. `ArduinoJson` v7 (Benoit Blanchon)
3. `Adafruit INA219` (and `Adafruit BusIO`)
4. `OneWire` (Paul Stoffregen)
5. `DallasTemperature` (Miles Burton) — for DS18B20
6. `DHT sensor library` (Adafruit) + `Adafruit Unified Sensor` — for DHT22
7. `ESP32Servo` (Kevin Harrington) — **ESP32 only**

---

## Supabase Migration & Render Deployment
1. Run `supabase/migrations/20261214_dual_board_temp.sql` in your **Supabase SQL Editor** (safe & idempotent; preserves all existing users, devices, and telemetry).
2. Deploy to **Render** using `render.yaml` (`npm install` / `npm start`, health check `/healthz`) with:
   - `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   - `MQTT_BROKER_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `MQTT_DEVICE_USERNAME`, `MQTT_DEVICE_PASSWORD`
