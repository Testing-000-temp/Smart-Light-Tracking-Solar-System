#pragma once
#define SOLSTICE_BOARD_TYPE "esp8266"

#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <LittleFS.h>
#include <Servo.h>

using SolsticeWebServer  = ESP8266WebServer;
using SolsticeHttpClient = HTTPClient;
using SolsticeTlsClient  = BearSSL::WiFiClientSecure;

inline String solsticeChipIdHex() {
  char buf[16];
  snprintf(buf, sizeof(buf), "%08x", ESP.getChipId());
  return String(buf);
}

inline void solsticeConfigureTls(SolsticeTlsClient& client) {
  client.setInsecure(); // Saves RAM on ESP8266 while keeping TLS encryption
}
