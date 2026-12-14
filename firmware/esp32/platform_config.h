#pragma once
#define SOLSTICE_BOARD_TYPE "esp32"

#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <LittleFS.h>
#include <ESP32Servo.h>

using SolsticeWebServer  = WebServer;
using SolsticeHttpClient = HTTPClient;
using SolsticeTlsClient  = WiFiClientSecure;

inline String solsticeChipIdHex() {
  uint64_t mac = ESP.getEfuseMac();
  char buf[16];
  snprintf(buf, sizeof(buf), "%08lx", (unsigned long)(mac & 0xFFFFFFFFUL));
  return String(buf);
}

inline void solsticeConfigureTls(SolsticeTlsClient& client) {
  client.setInsecure(); // TLS encrypted without embedded CA bundle
}
