#pragma once
#include <Arduino.h>

// ESP8266 NodeMCU / Wemos D1 Mini Pin Configuration (3.3V logic)
// Avoids GPIO15 (boot fail if pulled HIGH) and GPIO16 (no interrupt/I2C)
static const uint8_t PIN_SERVO       = D4; // GPIO2  (PWM Servo)
static const uint8_t PIN_LDR_EAST    = D5; // GPIO14 (Digital LDR East)
static const uint8_t PIN_LDR_WEST    = D6; // GPIO12 (Digital LDR West)
static const uint8_t PIN_TEMP_SENSOR = D7; // GPIO13 (DS18B20 OneWire or DHT22 Data)
static const uint8_t PIN_SETUP_BTN   = D3; // GPIO0  (Flash button, active LOW)
static const uint8_t PIN_I2C_SDA     = D2; // GPIO4  (INA219 SDA)
static const uint8_t PIN_I2C_SCL     = D1; // GPIO5  (INA219 SCL)
