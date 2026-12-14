#pragma once
#include <Arduino.h>

// ESP32 DevKit V1 Pin Configuration (3.3V logic - DO NOT connect 5V directly to GPIO!)
// Avoids strapping pins (GPIO0/2/12/15) for sensors/servo; uses standard I2C 21/22.
static const uint8_t PIN_SERVO       = 18; // GPIO18 (LEDC PWM Servo)
static const uint8_t PIN_LDR_EAST    = 26; // GPIO26 (Digital LDR East)
static const uint8_t PIN_LDR_WEST    = 27; // GPIO27 (Digital LDR West)
static const uint8_t PIN_TEMP_SENSOR = 4;  // GPIO4  (DS18B20 OneWire or DHT22 Data)
static const uint8_t PIN_SETUP_BTN   = 0;  // GPIO0  (BOOT button, active LOW)
static const uint8_t PIN_I2C_SDA     = 21; // GPIO21 (INA219 SDA)
static const uint8_t PIN_I2C_SCL     = 22; // GPIO22 (INA219 SCL)
