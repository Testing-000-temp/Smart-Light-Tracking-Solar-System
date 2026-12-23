# Two-Board Setup Guide (Arduino Nano + ESP8266 Bridge)

This setup splits hardware control and cloud networking across two boards while keeping the existing Solstice website, Render backend, MQTT broker, and Supabase database unchanged.

- **Arduino Nano** (`firmware/solar_tracker_nano/solar_tracker_nano.ino`): reads both LDRs, both INA219 modules, and the configured temperature sensor (`ds18b20` or `dht22`), runs solar tracking logic, and controls the SG90 servo.
- **ESP8266 NodeMCU / Wemos D1 Mini** (`firmware/solstice_esp8266_bridge/solstice_esp8266_bridge.ino`): communication only — handles Wi-Fi, captive portal provisioning, HTTPS pairing, MQTT over TLS, and forwards validated data/commands between the Nano and the existing backend.

> Existing single-board firmware files are left untouched.

---

## Data & Command Flows

- **Telemetry:** `Sensors → Arduino Nano → framed UART (9600) → ESP8266 Bridge → MQTT TLS (solstice/v1/devices/<id>/telemetry) → Backend → Website`
- **Commands:** `Website → Backend → MQTT TLS (solstice/v1/devices/<id>/command) → ESP8266 Bridge → framed UART CMD → Arduino Nano → Servo / Mode → framed UART ACK → ESP8266 Bridge → MQTT TLS (solstice/v1/devices/<id>/ack)`

The ESP8266 publishes MQTT `/ack` **only after** the Nano replies with a valid matching `ACK` frame (or after a `3.5 s` timeout with `ok: false`).

---

## Wiring & Pinout

> **3.3 V Safety (Critical):** The Arduino Nano runs at **5 V logic** while the ESP8266 runs at **3.3 V logic**. **Never** connect Nano TX (`D11`) directly to ESP8266 RX (`D5`). Use a bidirectional logic level shifter or a voltage divider (`1 kΩ` series from `D11` to `D5`, `2 kΩ` from `D5` to `GND` → ~`3.33 V`).

### Power & Ground
- **Shared Ground:** Connect **GND** of Arduino Nano, ESP8266, both LDR modules, both INA219 modules, temperature sensor, and external servo 5 V supply together.
- **SG90 Servo Power:** Power the SG90 from a dedicated regulated **5 V supply (≥ 1 A)**. Do not power the servo from the ESP8266 `3V3` pin or USB rail shared with Wi-Fi bursts.

### Arduino Nano Pins
| Function | Nano Pin | Notes |
| --- | --- | --- |
| East LDR (Digital) | `D2` | Digital module output (`active-LOW` default) |
| West LDR (Digital) | `D3` | Digital module output (`active-LOW` default) |
| Temperature Sensor | `D4` | `DS18B20` (4.7 kΩ pull-up to 5 V) or `DHT22` data |
| SG90 Servo PWM | `D9` | Servo signal (external 5 V power + common GND) |
| UART RX (from ESP8266) | `D10` | Connect directly to ESP8266 `D6` (`GPIO12`, 3.3 V TX) |
| UART TX (to ESP8266) | `D11` | **Via 5 V → 3.3 V divider / shifter** to ESP8266 `D5` (`GPIO14`) |
| INA219 I2C SDA | `A4` | Shared bus: Solar `0x40`, Battery `0x41` |
| INA219 I2C SCL | `A5` | Shared bus: Solar `0x40`, Battery `0x41` |

### ESP8266 Bridge Pins (NodeMCU / Wemos D1 Mini)
| Function | NodeMCU Pin | GPIO | Notes |
| --- | --- | --- | --- |
| UART RX (from Nano) | `D5` | `GPIO14` | **Via 5 V → 3.3 V divider / shifter** from Nano `D11` |
| UART TX (to Nano) | `D6` | `GPIO12` | Connect to Nano `D10` |
| Setup Portal Button | `D3` | `GPIO0` | Hold 3 s to open `Solstice-Setup-XXXX` (`192.168.4.1`) |

USB `Serial` (`115200` baud) on both boards remains free for flashing and debug output.

---

## Sensor Selection (`DS18B20` or `DHT22`)

1. Choose one sensor type per device in the website (**Add Device** or **Configuration → Temperature sensor**): `ds18b20`, `dht22`, or `none`.
2. The backend pushes the selection over MQTT `/config` and the ESP8266 forwards it to the Nano in a `CFG` frame. The Nano persists it in EEPROM and re-initializes `D4`.
3. Optionally set `#define DEFAULT_TEMP_SENSOR "ds18b20"` or `"dht22"` before compiling the Nano sketch if you want it active before the first cloud sync.
   - **DS18B20:** reports temperature (°C) only. Humidity is hidden in the dashboard and omitted from payloads.
   - **DHT22:** reports temperature (°C) and relative humidity (%). Humidity is shown in the dashboard and Temperature view.

---

## Framed Serial Protocol (`9600` baud, 8N1)

Every message is a single ASCII line:

```text
$<TYPE>,<SEQ>,<JSON_PAYLOAD>*<XOR_HEX>\n
```

- `$` — frame start byte.
- `<TYPE>` — message type:
  - Nano → ESP: `TEL` (telemetry), `ACK` (command ack)
  - ESP → Nano: `CMD` (mode/angle command), `CFG` (configuration), `SYN` (request immediate telemetry)
- `<SEQ>` — incrementing sequence number (`0–65535`).
- `<JSON_PAYLOAD>` — compact single-line JSON (no CR/LF or `*`).
- `*<XOR_HEX>` — 2-digit uppercase hex XOR checksum of all bytes strictly between `$` and `*`.

### Examples
- Nano → ESP telemetry (`TEL`):
  ```text
  $TEL,12,{"angle":90,"mode":"auto","e":1,"w":0,"sOk":1,"bOk":1,"st":"dht22","tc":28.50,"hm":61.2,"ss":"online","sv":16.80,"sa":0.350,"sw":5.88,"bv":12.30,"ba":0.220,"bw":2.71,"bp":86,"up":124,"fw":"2.2.0-nano"}*XX
  ```
- ESP → Nano command (`CMD`):
  ```text
  $CMD,4,{"id":"42","mode":"manual","angle":110}*XX
  ```
- Nano → ESP acknowledgement (`ACK`):
  ```text
  $ACK,13,{"id":"42","ok":true,"angle":110,"mode":"manual"}*XX
  ```

### Validation & Error Handling
- Frames with bad start byte, missing/invalid checksum, buffer overflow, unknown type, or invalid JSON are rejected and logged.
- If no valid frame arrives from the Nano within `10 s`, the ESP8266 stops publishing telemetry (never sends stale values as live), logs a serial error, emits a throttled MQTT `events` warning, and sends `SYN` every `5 s` to resynchronize.
- Unavailable INA219 keys are omitted from the MQTT JSON payload so the backend stores `null` instead of coercing `null` to `0`.

---

## Firmware Upload

### Required Arduino Libraries
Install via **Arduino IDE → Library Manager**:
- **Arduino Nano:** `ArduinoJson` (v7), `Adafruit INA219` (+ `Adafruit BusIO`), `OneWire`, `DallasTemperature`, `DHT sensor library` (+ `Adafruit Unified Sensor`).
- **ESP8266 Bridge:** `PubSubClient` (Nick O'Leary), `ArduinoJson` (v7).

### Steps
1. Open `firmware/solar_tracker_nano/solar_tracker_nano.ino`, select **Arduino Nano** (`ATmega328P`), and upload over USB.
2. Open `firmware/solstice_esp8266_bridge/solstice_esp8266_bridge.ino`, select **NodeMCU 1.0 (ESP-12E Module)** (or your ESP8266 board), and upload over USB.
3. Power both boards (with the voltage divider and common GND wired).
4. Connect to the `Solstice-Setup-XXXX` AP, open `http://192.168.4.1`, enter Wi-Fi credentials, Cloud URL, and one-time pairing code from the website, then click **Save & Connect**.

---

## Hardware & Fault-Reporting Limitations

- **INA219 I2C detection:** The Nano probes `0x40` (solar) and `0x41` (battery). If either fails I2C detection, it is reported unavailable (`sOk`/`bOk = 0`), its values are omitted, and the UI displays `--`.
- **LDR readings:** Matching digital LDR states (both light or both dark) happen naturally under even lighting or darkness and are **not** treated as a sensor fault.
- **SG90 servo:** The SG90 has **no position feedback**. The system can only report the commanded angle; it cannot confirm physical movement or detect a stuck/stripped servo without an external encoder or potentiometer feedback.
