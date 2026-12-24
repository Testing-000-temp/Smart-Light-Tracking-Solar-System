/*
 * Solstice Cloud V2 - ESP8266 Firmware (NodeMCU / Wemos D1 Mini)
 * Features:
 *   - Dual 2.4 GHz Wi-Fi provisioning (Primary Router + Secondary Mobile Hotspot failover)
 *   - Captive Setup Portal AP (SSMTS-Wifi-Setup @ 192.168.4.1) with Wi-Fi scan
 *   - Permanent Device ID & per-device secret persisted in LittleFS (/solstice.json)
 *   - One-time HTTPS pairing claim (/api/v2/pairing/claim)
 *   - MQTT over TLS (port 8883, HiveMQ Cloud / EMQX Cloud) with LWT offline detection
 *   - Arduino Nano UART telemetry and command relay
 *   - 16x2 PCF8574 I2C LCD (0x27 or 0x3F)
 *
 * Nano UART: 9600 baud, one JSON object per line.
 * Nano -> ESP: {"type":"telemetry","data":{"angle":90,"mode":"auto","panelVolts":12.4}}
 * ESP -> Nano: {"type":"command","commandId":"...","mode":"manual","angle":90}
 * Nano -> ESP: {"type":"ack","commandId":"...","ok":true}
 * Config messages use type="config". Use common GND and 3.3V logic at ESP RX.
 *
 * Required Arduino Libraries (Library Manager):
 *   - PubSubClient (Nick O'Leary)
 *   - ArduinoJson v7 (Benoit Blanchon)
 *   - Built-in ESP8266 core libraries: ESP8266WiFi, ESP8266WebServer, DNSServer,
 *     ESP8266HTTPClient, WiFiClientSecure, LittleFS, Wire
 */

#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <DNSServer.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <LittleFS.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <SoftwareSerial.h>
#include <time.h>

// ---------------- Pin Mapping (NodeMCU / Wemos D1 Mini) ----------------
static const uint8_t SETUP_BTN_PIN = D3; // GPIO0 (Flash button, active LOW)
static const char*   FW_VERSION    = "2.0.0";
static const char*   CONFIG_FILE   = "/solstice.json";

// Optional: Paste HiveMQ Cloud ISRG Root X1 PEM here for strict cert pinning.
// Leave empty to use BearSSL setInsecure() (saves RAM on ESP8266, still TLS encrypted).
static const char* MQTT_ROOT_CA_PEM = "";

// ---------------- Persisted Configuration ----------------
struct SolsticeConfig {
  char sensorType[16] = "none";
  char ssid1[65]        = "";
  char pass1[65]        = "";
  char ssid2[65]        = "";
  char pass2[65]        = "";
  char cloudUrl[160]    = "";
  char pendingCode[24]  = "";
  char deviceId[65]     = "";
  char deviceSecret[65] = "";
  char mqttHost[128]    = "";
  uint16_t mqttPort     = 8883;
  char mqttUser[65]     = "";
  char mqttPass[96]     = "";
  int minAngle          = 20;
  int maxAngle          = 160;
  int stepAngle         = 2;
  uint32_t telemetryMs  = 5000;
  bool ldrActiveLow     = true;
  char mode[10]         = "auto";
  int currentAngle      = 90;
  int targetAngle       = 90;
};

SolsticeConfig cfg;

BearSSL::WiFiClientSecure tlsClient;
PubSubClient mqtt(tlsClient);
ESP8266WebServer portalServer(80);
DNSServer dnsServer;

bool portalActive = false;
bool portalTesting = false;
String portalResult = "idle";
unsigned long portalSuccessAt = 0;
bool backendConfirmed=false, readySent=false, finishRequested=false;
unsigned long readySentAt=0, readyStartedAt=0, finishAt=0, lcdStageAt=0;
String readyRequest;
enum LcdStage { LCD_TITLE, LCD_WIFI, LCD_CONNECTING, LCD_SUCCESS, LCD_READY };
uint8_t lcdStage=LCD_TITLE;
bool lcdSuccessShown=false;
void setLcdStage(uint8_t stage) {
  if (stage==LCD_CONNECTING && lcdStage==LCD_WIFI && millis()-lcdStageAt<3000UL) return;
  lcdStage=stage; lcdStageAt=millis();
}
void beginPortalTest();
unsigned long lastTelemetryAt = 0;
unsigned long setupBtnPressedAt = 0;

String getChipIdHex() {
  char buf[16];
  snprintf(buf, sizeof(buf), "%08x", ESP.getChipId());
  return String(buf);
}

// ---------------- LittleFS Persistence ----------------
bool loadConfig() {
  if (!LittleFS.begin()) return false;
  if (!LittleFS.exists(CONFIG_FILE)) return false;
  File f = LittleFS.open(CONFIG_FILE, "r");
  if (!f) return false;

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return false;

  strlcpy(cfg.sensorType, doc["sensorType"] | "none", sizeof(cfg.sensorType));
  strlcpy(cfg.ssid1, doc["ssid1"] | "", sizeof(cfg.ssid1));
  strlcpy(cfg.pass1, doc["pass1"] | "", sizeof(cfg.pass1));
  strlcpy(cfg.ssid2, doc["ssid2"] | "", sizeof(cfg.ssid2));
  strlcpy(cfg.pass2, doc["pass2"] | "", sizeof(cfg.pass2));
  strlcpy(cfg.cloudUrl, doc["cloudUrl"] | "", sizeof(cfg.cloudUrl));
  strlcpy(cfg.pendingCode, doc["pendingCode"] | "", sizeof(cfg.pendingCode));
  strlcpy(cfg.deviceId, doc["deviceId"] | "", sizeof(cfg.deviceId));
  strlcpy(cfg.deviceSecret, doc["deviceSecret"] | "", sizeof(cfg.deviceSecret));
  strlcpy(cfg.mqttHost, doc["mqttHost"] | "", sizeof(cfg.mqttHost));
  cfg.mqttPort = doc["mqttPort"] | 8883;
  strlcpy(cfg.mqttUser, doc["mqttUser"] | "", sizeof(cfg.mqttUser));
  strlcpy(cfg.mqttPass, doc["mqttPass"] | "", sizeof(cfg.mqttPass));
  cfg.minAngle = constrain((int)(doc["minAngle"] | 20), 0, 90);
  cfg.maxAngle = constrain((int)(doc["maxAngle"] | 160), 90, 180);
  cfg.stepAngle = constrain((int)(doc["stepAngle"] | 2), 1, 45);
  cfg.telemetryMs = constrain((uint32_t)(doc["telemetryMs"] | 5000), 1000UL, 60000UL);
  cfg.ldrActiveLow = doc["ldrActiveLow"] | true;
  strlcpy(cfg.mode, doc["mode"] | "auto", sizeof(cfg.mode));
  cfg.targetAngle = constrain((int)(doc["targetAngle"] | 90), cfg.minAngle, cfg.maxAngle);
  cfg.currentAngle = cfg.targetAngle;
  return true;
}

bool saveConfig() {
  JsonDocument doc;
  doc["sensorType"] = cfg.sensorType;
  doc["ssid1"] = cfg.ssid1;
  doc["pass1"] = cfg.pass1;
  doc["ssid2"] = cfg.ssid2;
  doc["pass2"] = cfg.pass2;
  doc["cloudUrl"] = cfg.cloudUrl;
  doc["pendingCode"] = cfg.pendingCode;
  doc["deviceId"] = cfg.deviceId;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["mqttHost"] = cfg.mqttHost;
  doc["mqttPort"] = cfg.mqttPort;
  doc["mqttUser"] = cfg.mqttUser;
  doc["mqttPass"] = cfg.mqttPass;
  doc["minAngle"] = cfg.minAngle;
  doc["maxAngle"] = cfg.maxAngle;
  doc["stepAngle"] = cfg.stepAngle;
  doc["telemetryMs"] = cfg.telemetryMs;
  doc["ldrActiveLow"] = cfg.ldrActiveLow;
  doc["mode"] = cfg.mode;
  doc["targetAngle"] = cfg.targetAngle;

  File f = LittleFS.open(CONFIG_FILE, "w");
  if (!f) return false;
  serializeJson(doc, f);
  f.close();
  return true;
}

// ---------------- Setup Captive Portal (192.168.4.1) ----------------
String htmlEscape(const String& in) {
  String out = in;
  out.replace("&", "&amp;");
  out.replace("<", "&lt;");
  out.replace(">", "&gt;");
  out.replace("\"", "&quot;");
  out.replace("'", "&#39;");
  return out;
}

// PCF8574 I2C character LCD, 16x2. Shared with the INA219 bus.
uint8_t lcdAddress = 0;
uint8_t lcdBacklight = 0x08;
void lcdNibble(uint8_t n, uint8_t rs) {
  uint8_t v = (n & 0xF0) | lcdBacklight | rs;
  Wire.beginTransmission(lcdAddress);
  Wire.write(v | 0x04); Wire.write(v & ~0x04);
  Wire.endTransmission(); delayMicroseconds(50);
}
void lcdByte(uint8_t v, uint8_t rs) {
  lcdNibble(v, rs); lcdNibble(v << 4, rs);
}
void beginLcd() {
  const uint8_t addresses[] = {0x27, 0x3F};
  for (uint8_t addr : addresses) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) { lcdAddress = addr; break; }
  }
  if (!lcdAddress) return;
  delay(50); lcdNibble(0x30, 0); delay(5);
  lcdNibble(0x30, 0); delay(5); lcdNibble(0x30, 0);
  lcdNibble(0x20, 0);
  lcdByte(0x28, 0); lcdByte(0x0C, 0); lcdByte(0x06, 0);
  lcdByte(0x01, 0); delay(2);
}
void lcdLine(uint8_t row, const String& value) {
  if (!lcdAddress) return;
  lcdByte(row ? 0xC0 : 0x80, 0);
  for (unsigned int i=0; i<16; i++) lcdByte(i < value.length() ? value[i] : ' ', 1);
}
void lcdShow(const String& a, const String& b) {
  static String oldA, oldB;
  if (a == oldA && b == oldB) return;
  oldA=a; oldB=b; lcdLine(0,a); lcdLine(1,b);
}

void updateLcd() {
  unsigned long age=millis()-lcdStageAt;
  if (lcdStage==LCD_TITLE && age<2500UL) { lcdShow("SSMTS",""); return; }
  if (lcdStage==LCD_TITLE && age<5000UL) { lcdShow("SMART SOLAR","TRACKING SYSTEM"); return; }
  if (lcdStage==LCD_WIFI && age<3000UL) {
    String name=WiFi.SSID();
    unsigned int offset=name.length()>16 ? (age/600UL) % (name.length()-15) : 0;
    lcdShow("WiFi Connected",name.substring(offset,offset+16)); return;
  }
  if (backendConfirmed && !lcdSuccessShown) {
    lcdSuccessShown=true; setLcdStage(LCD_SUCCESS); age=0;
  }
  if (lcdStage==LCD_SUCCESS && age<3500UL) { lcdShow("Device Connected","Successfully!"); return; }
  if (backendConfirmed) { lcdStage=LCD_READY; lcdShow("SSMTS",""); return; }
  if (WiFi.status()==WL_CONNECTED) { lcdStage=LCD_CONNECTING; lcdShow("Connecting.....",""); return; }
  if (portalActive) { lcdShow("Setup IP","192.168.4.1"); return; }
  lcdShow("SMART SOLAR","TRACKING SYSTEM");
}

void handlePortalRoot() {
  int n = WiFi.scanComplete();
  if (n == -2) WiFi.scanNetworks(true);
  String options;
  for (int i=0; i<n && i<15; i++) {
    String ssid=WiFi.SSID(i);
    if (!ssid.length()) continue;
    options += "<option value='" + htmlEscape(ssid) + "'>" + htmlEscape(ssid)
      + " (" + String(WiFi.RSSI(i)) + " dBm)</option>";
  }
  String page=F(R"HTML(<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SSMTS Setup</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:system-ui,sans-serif;color:#fff2e4;background:radial-gradient(ellipse at 15% 10%,#d05a85,transparent 46%),radial-gradient(ellipse at 90% 85%,#c28b48,transparent 48%),linear-gradient(145deg,#321024,#701d40 55%,#35152d);background-attachment:fixed;padding:24px 14px}
main{max-width:520px;margin:auto;padding:clamp(18px,5vw,32px);border:1px solid #ffffff55;border-radius:26px;background:linear-gradient(145deg,#ffffff27,#ffffff0c);box-shadow:0 20px 60px #260a2480;backdrop-filter:blur(22px);animation:appear .4s ease-out}
@keyframes appear{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
h1{font-size:2.2rem;margin:0}p{color:#ffe0dc;margin:6px 0 18px}.progress{height:5px;border-radius:8px;background:#ffffff30;overflow:hidden;margin:14px 0}.bar{height:100%;width:25%;background:linear-gradient(90deg,#ff9dbc,#ffd68a);transition:width .3s}
label{display:block;font-size:.9rem;margin:12px 0 5px}input,select,button{width:100%;border-radius:12px;padding:12px;border:1px solid #ffffff55;font:inherit}input,select{background:#36132dc9;color:#fff2e4}button{cursor:pointer;font-weight:700;background:linear-gradient(110deg,#ff9abc,#ffd58b);color:#381524;margin-top:12px}.back{background:#ffffff20;color:#fff2e4}.step[hidden]{display:none}small{color:#ffdbd8}h2{font-size:1.25rem}

.identity{margin-bottom:12px}.identity small{letter-spacing:.09em;font-weight:700}
.loader{width:48px;height:48px;border-radius:50%;border:4px solid #ffffff35;border-top-color:#ffd68a;animation:spin 1s linear infinite;margin:20px auto}
.tick{font-size:2rem;color:#a7f4c1;text-align:center}.loader[hidden],.tick[hidden],a[hidden],button[hidden]{display:none}
#website{display:block;text-align:center;border-radius:12px;padding:12px;margin-top:12px;background:linear-gradient(110deg,#ff9abc,#ffd58b);color:#381524;text-decoration:none;font-weight:700}
#website[hidden]{display:none}
@keyframes spin{to{transform:rotate(360deg)}}
@media(min-width:800px){body{display:grid;place-items:center;padding:36px}main{width:min(100%,600px)}}
@media(max-width:700px){main{backdrop-filter:none;background:linear-gradient(145deg,#71324e,#482039)}}
@media(max-width:420px){body{padding:12px 8px}main{padding:17px;border-radius:20px}input,select,button{font-size:16px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.001ms!important;transition-duration:.001ms!important}}
</style></head><body><main><div class="identity"><small>Team Suntrix · Poly TechFest</small><h1>SSMTS</h1><p>Smart Solar Tracking System · Setup</p></div><div class="progress"><div class="bar" id="bar"></div></div><small id="stage">Step 1 · Wi-Fi</small>
<form method="POST" action="/save" id="form">
<section class="step"><h2>Wi-Fi</h2><label>Nearby networks</label><select id="networkList" onchange="document.getElementById('s1').value=this.value"><option value="">Select network</option>)HTML");
  page += options;
  page += F("</select><button type='button' class='back' onclick='scanList()'>Refresh networks</button><label>Primary Wi-Fi name</label><input id='s1' name='ssid1' required value='");
  page += htmlEscape(cfg.ssid1);
  page += F("'><label>Primary password</label><input name='pass1' type='password' autocomplete='new-password'><label>Backup hotspot name</label><input name='ssid2' value='");
  page += htmlEscape(cfg.ssid2);
  page += F("'><label>Backup password</label><input name='pass2' type='password' autocomplete='new-password'><button type='button' onclick='go(1)'>Next</button></section>");
  page += F("<section class='step' hidden><h2>Pairing</h2><label>Cloud URL</label><input name='cloudUrl' required value='");
  page += htmlEscape(strlen(cfg.cloudUrl) ? String(cfg.cloudUrl) : String("https://smartsolartracking.onrender.com"));
  page += F("'><label>Pairing code</label><input name='pairingCode' placeholder='SOL-XXXX-XXXX'><small>Leave blank if already paired.</small><button type='button' class='back' onclick='go(0)'>Back</button><button type='button' onclick='go(2)'>Review</button></section>");
  page += F("<section class='step' hidden><h2>Review</h2><p id='review'></p><label>Chip ID</label><small>");
  page += getChipIdHex();
  page += F("</small><button type='button' class='back' onclick='go(1)'>Back</button><button type='submit'>Save &amp; Connect</button></section></form><section id='connecting' hidden><div class='loader' id='loader'></div><div class='tick' id='tick' hidden>✓</div><h2 id='resultTitle'>Connecting…</h2><p id='resultText'>Check the LCD for connection status.</p><a id='website' target='_blank' rel='noopener' hidden>Open Website ↗</a><button id='retry' hidden onclick='location.href=\"/\"'>Wi-Fi / Pairing settings</button></section>");
  page += F(R"HTML(<script>
let steps=[...document.querySelectorAll('.step')], names=['Wi-Fi','Pairing','Review','Connecting'];
function go(n){let inputs=steps[n-1]?.querySelectorAll('input[required]')||[];for(let i of inputs)if(!i.reportValidity())return;
steps.forEach((s,k)=>s.hidden=k!==n);document.getElementById('bar').style.width=(n+1)*25+'%';document.getElementById('stage').textContent='Step '+(n+1)+' · '+names[n];
if(n===2){let f=document.getElementById('form');document.getElementById('review').textContent=f.ssid1.value+' · '+f.cloudUrl.value;}}
const form=document.getElementById('form'), result=document.getElementById('connecting');
async function scanList(){try{let r=await fetch('/networks',{cache:'no-store'}), s=await r.json();
if(s.scanning){setTimeout(scanList,1500);return;}
let list=document.getElementById('networkList');list.replaceChildren(new Option('Select network',''));
for(let n of s.networks||[])if(n.ssid)list.add(new Option(n.ssid+' ('+n.rssi+' dBm)',n.ssid));
}catch(e){}}
scanList();
let idlePolls=0;
async function poll(){let controller=new AbortController(), timer=setTimeout(()=>controller.abort(),6000);try{let r=await fetch('/status',{cache:'no-store',signal:controller.signal}), s=await r.json();
if(s.state==='idle' && ++idlePolls>3){failed();return;}
if(s.state==='success'){document.getElementById('loader').hidden=true;document.getElementById('tick').hidden=false;document.getElementById('resultTitle').textContent='Connected Successfully';document.getElementById('resultText').textContent='Wi-Fi, MQTT and website are connected.';let a=document.getElementById('website');if(/^https?:\/\//i.test(s.url)){a.href=s.url;a.hidden=false;}return;}
if(s.state==='error'){failed();return;}
document.getElementById('resultText').textContent=s.message||'Connecting to website…';
}catch(e){}finally{clearTimeout(timer);}setTimeout(poll,2000);}
function failed(){document.getElementById('loader').hidden=true;document.getElementById('resultTitle').textContent='Connection failed';document.getElementById('resultText').textContent='Check Wi-Fi, pairing code and cloud availability.';document.getElementById('retry').hidden=false;}
document.getElementById('website').addEventListener('click',async e=>{e.preventDefault();let url=e.currentTarget.href;try{await fetch('/finish',{method:'POST'});}catch(_){}setTimeout(()=>location.href=url,2000);});
form.addEventListener('submit',async e=>{e.preventDefault();let data=new URLSearchParams(new FormData(form));form.hidden=true;result.hidden=false;document.getElementById('bar').style.width='100%';document.getElementById('stage').textContent='Connecting';try{let r=await fetch('/save',{method:'POST',body:data});if(!r.ok){failed();return;}}catch(e){}poll();});
</script></main></body></html>)HTML");
  portalServer.send(200,"text/html",page);
}

void handlePortalSave() {
  if (portalServer.arg("ssid1") != String(cfg.ssid1) || portalServer.arg("pass1").length())
    strlcpy(cfg.pass1, portalServer.arg("pass1").c_str(), sizeof(cfg.pass1));
  strlcpy(cfg.ssid1, portalServer.arg("ssid1").c_str(), sizeof(cfg.ssid1));
  if (portalServer.arg("ssid2") != String(cfg.ssid2) || portalServer.arg("pass2").length())
    strlcpy(cfg.pass2, portalServer.arg("pass2").c_str(), sizeof(cfg.pass2));
  strlcpy(cfg.ssid2, portalServer.arg("ssid2").c_str(), sizeof(cfg.ssid2));
  strlcpy(cfg.cloudUrl, portalServer.arg("cloudUrl").c_str(), sizeof(cfg.cloudUrl));
  String code = portalServer.arg("pairingCode");
  code.trim();
  code.toUpperCase();
  strlcpy(cfg.pendingCode, code.c_str(), sizeof(cfg.pendingCode));
  if (!saveConfig()) {
    portalServer.send(500, "text/plain", "Could not save settings. Please try again.");
    return;
  }

  beginPortalTest();
  portalServer.send(200, "application/json", "{\"saved\":true}");
}

void startSetupPortal() {
  if (portalActive) return;
  portalActive = true;
  WiFi.mode(WIFI_AP_STA);
  String apName = "SSMTS-Wifi-Setup";
  lcdShow("Setup portal", "192.168.4.1");
  WiFi.softAP(apName.c_str());
  dnsServer.start(53, "*", WiFi.softAPIP());
  portalServer.on("/", HTTP_GET, handlePortalRoot);
  portalServer.on("/save", HTTP_POST, handlePortalSave);
  portalServer.on("/networks", HTTP_GET, []() {
    int n=WiFi.scanComplete();
    if (n==-2) WiFi.scanNetworks(true);
    JsonDocument doc;
    doc["scanning"]=(n<0);
    JsonArray networks=doc["networks"].to<JsonArray>();
    for (int i=0; i<n && i<15; i++) {
      JsonObject item=networks.add<JsonObject>();
      item["ssid"]=WiFi.SSID(i); item["rssi"]=WiFi.RSSI(i);
    }
    String body; serializeJson(doc,body); portalServer.send(200,"application/json",body);
  });
  portalServer.on("/finish", HTTP_POST, []() {
    if (!backendConfirmed) { portalServer.send(409,"text/plain","Not connected"); return; }
    finishRequested=true; finishAt=millis(); portalServer.send(200,"text/plain","OK");
  });
  portalServer.on("/status", HTTP_GET, []() {
    JsonDocument doc;
    doc["state"]=portalResult;
    doc["url"]=cfg.cloudUrl;
    doc["message"]=WiFi.status()!=WL_CONNECTED ? "Connecting to Wi-Fi…" :
      !mqtt.connected() ? "Connecting to MQTT…" : "Waiting for website confirmation…";
    String body; serializeJson(doc,body);
    portalServer.send(200,"application/json",body);
  });
  portalServer.onNotFound(handlePortalRoot);
  portalServer.begin();

}

// Wi-Fi attempts are scheduled in loop() so the LCD and setup button stay responsive.

// ---------------- Cloud One-Time Pairing Claim ----------------
bool claimPairingCodeIfNeeded() {
  if (strlen(cfg.pendingCode) == 0) return strlen(cfg.deviceId) && strlen(cfg.mqttHost);
  if (strlen(cfg.cloudUrl) == 0) return false;
  if (WiFi.status() != WL_CONNECTED) return false;

  BearSSL::WiFiClientSecure httpTls;
  httpTls.setBufferSizes(1024, 1024);
  httpTls.setInsecure();

  HTTPClient http;
  String endpoint = String(cfg.cloudUrl);
  while (endpoint.endsWith("/")) endpoint.remove(endpoint.length() - 1);
  endpoint += "/api/v2/pairing/claim";

  if (!http.begin(httpTls, endpoint)) return false;
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(10000);

  JsonDocument reqDoc;
  reqDoc["pairingCode"] = cfg.pendingCode;
  reqDoc["chipId"] = getChipIdHex();
  reqDoc["boardType"] = "esp8266";
  reqDoc["firmwareVersion"] = FW_VERSION;
  reqDoc["wifiSsid"] = WiFi.SSID();
  reqDoc["wifiRssiDbm"] = WiFi.RSSI();
  reqDoc["ipAddress"] = WiFi.localIP().toString();

  String body;
  serializeJson(reqDoc, body);
  int code = http.POST(body);
  String resp = http.getString();
  http.end();

  if (code != 200) {

    return false;
  }

  JsonDocument resDoc;
  if (deserializeJson(resDoc, resp) != DeserializationError::Ok || !(resDoc["ok"] | false)) {
    return false;
  }

  strlcpy(cfg.sensorType, resDoc["sensorType"] | cfg.sensorType, sizeof(cfg.sensorType));
  strlcpy(cfg.deviceId, resDoc["deviceId"] | "", sizeof(cfg.deviceId));
  strlcpy(cfg.deviceSecret, resDoc["deviceSecret"] | "", sizeof(cfg.deviceSecret));
  strlcpy(cfg.mqttHost, resDoc["mqttBrokerHost"] | "", sizeof(cfg.mqttHost));
  cfg.mqttPort = resDoc["mqttBrokerPort"] | 8883;
  strlcpy(cfg.mqttUser, resDoc["mqttUsername"] | "", sizeof(cfg.mqttUser));
  strlcpy(cfg.mqttPass, resDoc["mqttPassword"] | "", sizeof(cfg.mqttPass));

  JsonObject c = resDoc["config"];
  if (!c.isNull()) {
    cfg.minAngle = constrain((int)(c["minAngle"] | 20), 0, 90);
    cfg.maxAngle = constrain((int)(c["maxAngle"] | 160), 90, 180);
    cfg.stepAngle = constrain((int)(c["stepAngle"] | 2), 1, 45);
    cfg.telemetryMs = constrain((uint32_t)(c["telemetryIntervalMs"] | 5000), 1000UL, 60000UL);
    cfg.ldrActiveLow = c["ldrActiveLow"] | true;
  }

  cfg.pendingCode[0] = '\0';
  saveConfig();

  return true;
}

// ---------------- MQTT over TLS Communication ----------------
String topicFor(const char* suffix) {
  return "solstice/v1/devices/" + String(cfg.deviceId) + "/" + suffix;
}

void publishAck(const char* commandId, bool ok, const char* errMsg) {
  if (!mqtt.connected() || !commandId || strlen(commandId) == 0) return;
  JsonDocument doc;
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["commandId"] = commandId;
  doc["ok"] = ok;
  if (errMsg) doc["error"] = errMsg;
  String out;
  serializeJson(doc, out);
  mqtt.publish(topicFor("ack").c_str(), out.c_str());
}

// Nano UART uses newline-delimited JSON at 9600 baud. Commands are forwarded
// with type="command"; Nano returns type="telemetry" with data or type="ack".
// Nano framed link: D5 RX <- Nano D11, D6 TX -> Nano D10.
SoftwareSerial nanoLink(D5,D6);
uint8_t txSeq=0;
bool nanoSeen=false, pendingCommand=false;
unsigned long lastNanoAt=0, commandSentAt=0;
String nanoLine, pendingId;
bool nanoDiscard=false;
JsonDocument nanoData;
bool nanoFresh() { return nanoSeen && millis()-lastNanoAt<15000UL; }
uint8_t frameChecksum(const char* p, size_t len) {
  uint8_t cs=0; for(size_t i=0;i<len;i++) cs^=(uint8_t)p[i]; return cs;
}
void sendFrameToNano(const char* type, const String& json) {
  char header[20], hex[4];
  snprintf(header,sizeof(header),"%s,%u,",type,txSeq++);
  uint8_t cs=frameChecksum(header,strlen(header)) ^ frameChecksum(json.c_str(),json.length());
  snprintf(hex,sizeof(hex),"%02X",cs);
  nanoLink.print('$'); nanoLink.print(header); nanoLink.print(json);
  nanoLink.print('*'); nanoLink.print(hex); nanoLink.print('\n');
}
void sendNanoConfig() {
  JsonDocument d;
  d["minAngle"]=cfg.minAngle; d["maxAngle"]=cfg.maxAngle; d["stepAngle"]=cfg.stepAngle;
  d["telemetryIntervalMs"]=cfg.telemetryMs; d["ldrActiveLow"]=cfg.ldrActiveLow;
  d["sensorType"]=cfg.sensorType;
  String out; serializeJson(d,out); sendFrameToNano("CFG",out);
}
int hexValue(char c) {
  if(c>='0' && c<='9') return c-'0';
  if(c>='A' && c<='F') return c-'A'+10;
  if(c>='a' && c<='f') return c-'a'+10;
  return -1;
}
void processNanoLine(const String& line) {
  if(line.length()<8 || line[0]!='$') return;
  int star=line.lastIndexOf('*');
  if(star<0 || (unsigned int)star+3!=line.length()) return;
  int hi=hexValue(line[star+1]), lo=hexValue(line[star+2]);
  if(hi<0 || lo<0 || frameChecksum(line.c_str()+1,star-1)!=(uint8_t)((hi<<4)|lo)) return;
  int a=line.indexOf(','), b=line.indexOf(',',a+1);
  if(a<2 || b<0 || b>=star) return;
  String type=line.substring(1,a);
  JsonDocument src;
  if(deserializeJson(src,line.substring(b+1,star))!=DeserializationError::Ok) return;
  if(type=="ACK") {
    const char* id=src["id"] | "";
    if(pendingCommand && pendingId==id) {
      bool ok=src["ok"] | false; const char* err=src["err"] | "";
      publishAck(id,ok,ok ? nullptr : (strlen(err) ? err : "Rejected by Nano"));
      pendingCommand=false; pendingId="";
    }
    return;
  }
  if(type!="TEL" || !src["angle"].is<int>()) return;
  nanoSeen=true; lastNanoAt=millis(); nanoData.clear();
  nanoData["angle"]=src["angle"]; nanoData["mode"]=src["mode"] | "auto";
  if(!src["e"].isNull()) nanoData["eastLightDetected"]=src["e"].as<int>()!=0;
  if(!src["w"].isNull()) nanoData["westLightDetected"]=src["w"].as<int>()!=0;
  nanoData["sensorType"]=src["st"] | cfg.sensorType;
  nanoData["sensorStatus"]=src["ss"] | "none";
  if(!src["tc"].isNull()) nanoData["temperature"]=src["tc"].as<float>();
  if(!src["hm"].isNull()) nanoData["humidity"]=src["hm"].as<float>();
  if((src["sOk"] | 0)==1 && !src["sv"].isNull() && !src["sa"].isNull()) {
    nanoData["panelVolts"]=src["sv"].as<float>(); nanoData["panelAmps"]=src["sa"].as<float>();
    if(!src["sw"].isNull()) nanoData["panelWatts"]=src["sw"].as<float>();
  }
  if((src["bOk"] | 0)==1 && !src["bv"].isNull() && !src["ba"].isNull()) {
    nanoData["batteryVolts"]=src["bv"].as<float>(); nanoData["batteryAmps"]=src["ba"].as<float>();
    if(!src["bw"].isNull()) nanoData["batteryWatts"]=src["bw"].as<float>();
    if(!src["bp"].isNull()) nanoData["batteryPercent"]=src["bp"].as<int>();
  }
}
void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  if(!length || length>1000) return;
  JsonDocument doc;
  if(deserializeJson(doc,payload,length)!=DeserializationError::Ok) return;
  String t(topic);
  if(t==topicFor("ready")) {
    const char* request=doc["requestId"] | "";
    if((doc["ok"] | false) && readyRequest==request) backendConfirmed=true;
    return;
  }
  if(t==topicFor("command")) {
    const char* id=doc["commandId"] | "";
    if(pendingCommand) { publishAck(id,false,"Previous command awaiting Nano"); return; }
    JsonDocument cmd; cmd["id"]=id;
    if(!doc["mode"].isNull()) cmd["mode"]=doc["mode"];
    if(!doc["angle"].isNull()) cmd["angle"]=doc["angle"];
    String out; serializeJson(cmd,out); sendFrameToNano("CMD",out);
    pendingId=id; pendingCommand=strlen(id)>0; commandSentAt=millis();
  } else if(t==topicFor("config")) {
    cfg.minAngle=constrain((int)(doc["minAngle"] | cfg.minAngle),0,90);
    cfg.maxAngle=constrain((int)(doc["maxAngle"] | cfg.maxAngle),90,180);
    cfg.stepAngle=constrain((int)(doc["stepAngle"] | cfg.stepAngle),1,45);
    cfg.telemetryMs=constrain((uint32_t)(doc["telemetryIntervalMs"] | cfg.telemetryMs),1000UL,60000UL);
    cfg.ldrActiveLow=doc["ldrActiveLow"] | cfg.ldrActiveLow;
    strlcpy(cfg.sensorType,doc["sensorType"] | cfg.sensorType,sizeof(cfg.sensorType));
    saveConfig(); sendNanoConfig();
  }
}
void readNano() {
  while(nanoLink.available()) {
    char c=nanoLink.read();
    if(c=='\r') continue;
    if(c=='$') { nanoLine="$"; nanoDiscard=false; }
    else if(c=='\n') {
      if(!nanoDiscard) processNanoLine(nanoLine);
      nanoLine=""; nanoDiscard=false;
    } else if(nanoLine.length() && !nanoDiscard) {
      if(nanoLine.length()>=1000) { nanoLine=""; nanoDiscard=true; }
      else nanoLine+=c;
    }
  }
  if(pendingCommand && millis()-commandSentAt>8000UL) {
    publishAck(pendingId.c_str(),false,"Nano acknowledgement timed out");
    pendingCommand=false; pendingId="";
  }
}

void ensureMqttConnected() {
  if (strlen(cfg.mqttHost) == 0 || strlen(cfg.deviceId) == 0 || strlen(cfg.deviceSecret) == 0) return;
  if (mqtt.connected()) return;

  tlsClient.setBufferSizes(1024, 1024);
  if (strlen(MQTT_ROOT_CA_PEM) > 32) {
    static BearSSL::X509List cert(MQTT_ROOT_CA_PEM);
    tlsClient.setTrustAnchors(&cert);
  } else {
    tlsClient.setInsecure();
  }

  mqtt.setServer(cfg.mqttHost, cfg.mqttPort);
  mqtt.setBufferSize(1200);
  mqtt.setSocketTimeout(10);
  mqtt.setCallback(onMqttMessage);

  JsonDocument willDoc;
  willDoc["online"] = false;
  willDoc["reason"] = "lwt";
  willDoc["deviceSecret"] = cfg.deviceSecret;
  String willPayload;
  serializeJson(willDoc, willPayload);

  bool connected = mqtt.connect(
    cfg.deviceId,
    strlen(cfg.mqttUser) ? cfg.mqttUser : nullptr,
    strlen(cfg.mqttPass) ? cfg.mqttPass : nullptr,
    topicFor("status").c_str(),
    1,
    false,
    willPayload.c_str()
  );

  if (connected) {
    mqtt.subscribe(topicFor("command").c_str(), 1);
    mqtt.subscribe(topicFor("config").c_str(), 1);
    mqtt.subscribe(topicFor("ready").c_str(), 1);
    backendConfirmed=false; readySent=false;
    readyStartedAt=millis();
    sendNanoConfig(); sendFrameToNano("SYN","{}");
    readyRequest=String(getChipIdHex()) + "-" + String(millis());
    setLcdStage(LCD_CONNECTING);

    // Status is sent by serviceConnections until the website confirms it.
    // MQTT is online.
  }
}

// Publish the most recent Nano reading at the configured interval.
void publishTelemetry() {
  if (!nanoFresh() || !mqtt.connected() || millis() - lastTelemetryAt < cfg.telemetryMs) return;
  lastTelemetryAt = millis();
  JsonDocument doc;
  doc.set(nanoData);
  doc["deviceSecret"] = cfg.deviceSecret;
  doc["deviceId"] = cfg.deviceId;
  doc["boardType"] = "esp8266";
  doc["wifiSsid"] = WiFi.SSID();
  doc["wifiRssiDbm"] = WiFi.RSSI();
  doc["ipAddress"] = WiFi.localIP().toString();
  doc["uptimeSeconds"] = millis() / 1000UL;
  doc["firmwareVersion"] = FW_VERSION;

  String out;
  serializeJson(doc, out);
  mqtt.publish(topicFor("telemetry").c_str(), out.c_str());
}

// Five rounds, with up to 10 seconds per saved Wi-Fi network.
static const unsigned long ATTEMPT_MS = 10000UL;
uint8_t wifiRound=0, wifiSlot=0, mqttAttempts=0;
bool wifiAttemptActive=false, wasOnline=false, pairDone=false;
unsigned long wifiAttemptAt=0, cloudAttemptAt=0;
bool cloudAttempted=false;
bool backgroundConnecting=false;
unsigned long retryAt=0;
void scheduleRetry() {
  wifiRound=0; wifiSlot=0; wifiAttemptActive=false;
  mqttAttempts=0; cloudAttempted=false; pairDone=false;
  backgroundConnecting=false; retryAt=millis();
}
void beginPortalTest() {
  mqtt.disconnect();
  backendConfirmed=false; readySent=false; finishRequested=false; lcdSuccessShown=false;
  backgroundConnecting=false;
  WiFi.disconnect();
  WiFi.mode(WIFI_AP_STA);
  wifiRound=0; wifiSlot=0; mqttAttempts=0;
  wifiAttemptActive=false; wasOnline=false; pairDone=false; cloudAttempted=false;
  portalResult="connecting"; portalTesting=true; setLcdStage(LCD_CONNECTING);
}
void connectionFailed() {
  if (!portalActive) startSetupPortal();
  if (portalTesting || portalResult=="success") { portalTesting=false; portalResult="error"; }
  backendConfirmed=false; readySent=false; lcdSuccessShown=false;
  mqtt.disconnect();
  scheduleRetry();
}
void sendStatus() {
  JsonDocument status;
  status["online"]=true; status["deviceSecret"]=cfg.deviceSecret;
  status["wifiSsid"]=WiFi.SSID(); status["wifiRssiDbm"]=WiFi.RSSI();
  status["ipAddress"]=WiFi.localIP().toString(); status["firmwareVersion"]=FW_VERSION;
  status["requestId"]=readyRequest;
  String out; serializeJson(status,out);
  mqtt.publish(topicFor("status").c_str(),out.c_str());
  readySent=true; readySentAt=millis();
}
void serviceConnections() {
  unsigned long now=millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (wasOnline) {
      wasOnline=false; pairDone=false; mqttAttempts=0; cloudAttempted=false;
      backendConfirmed=false; readySent=false; lcdSuccessShown=false; setLcdStage(LCD_CONNECTING);
      wifiRound=0; wifiSlot=0; wifiAttemptActive=false;
    }
    if (wifiAttemptActive && now-wifiAttemptAt < ATTEMPT_MS) return;
    if (wifiAttemptActive) { wifiAttemptActive=false; wifiSlot++; }
    while (wifiRound<5) {
      if (wifiSlot>=2) { wifiSlot=0; wifiRound++; continue; }
      const char* ssid=wifiSlot ? cfg.ssid2 : cfg.ssid1;
      const char* pass=wifiSlot ? cfg.pass2 : cfg.pass1;
      if (!strlen(ssid)) { wifiSlot++; continue; }
      WiFi.mode(portalActive ? WIFI_AP_STA : WIFI_STA); WiFi.begin(ssid,pass);
      wifiAttemptAt=millis(); wifiAttemptActive=true;
      return;
    }
    connectionFailed(); return;
  }
  if (!wasOnline) {
    wasOnline=true; wifiAttemptActive=false; mqttAttempts=0; cloudAttempted=false;
    setLcdStage(LCD_WIFI);
  }
  if (lcdStage==LCD_WIFI && millis()-lcdStageAt<3000UL) return;
  if (mqtt.connected()) {
    if (!mqtt.loop() || !mqtt.connected()) return;
    mqttAttempts=0; cloudAttempted=false;
    if (!backendConfirmed && readySent && millis()-readyStartedAt>60000UL) {
      connectionFailed(); return;
    }
    if (!readySent || millis()-readySentAt>=10000UL) sendStatus();
    if (backendConfirmed && (portalTesting || backgroundConnecting)) {
      portalTesting=false; backgroundConnecting=false;
      if (portalActive) { portalResult="success"; portalSuccessAt=millis(); }
    }
    return;
  }
  if (backendConfirmed || readySent) {
    backendConfirmed=false; readySent=false; lcdSuccessShown=false;
    setLcdStage(LCD_CONNECTING);
    if (portalResult=="success") { portalResult="connecting"; portalTesting=true; }
  }
  if (cloudAttempted && now-cloudAttemptAt < ATTEMPT_MS) return;
  if (mqttAttempts>=5) { connectionFailed(); return; }
  cloudAttempted=true; cloudAttemptAt=now; mqttAttempts++;
  setLcdStage(LCD_CONNECTING);
  lcdShow("Connecting.....","");
  if (!pairDone) pairDone=claimPairingCodeIfNeeded();
  if (pairDone) {
    // Allow this scheduled attempt through the MQTT helper's rate limit.
    ensureMqttConnected();
  }
}
void setup() {
  nanoLink.begin(9600);
  pinMode(SETUP_BTN_PIN, INPUT_PULLUP);
  Wire.begin(D2,D1);
  beginLcd();
  loadConfig();
  WiFi.persistent(false);
  setLcdStage(LCD_TITLE);
}
bool flashHeld=false;
void loop() {
  readNano();
  if (digitalRead(SETUP_BTN_PIN)==LOW) {
    if (!setupBtnPressedAt) setupBtnPressedAt=millis();
    if (millis()-setupBtnPressedAt>=3000UL) { flashHeld=true; lcdShow("Release FLASH","To reset setup"); }
  } else {
    setupBtnPressedAt=0;
    if (flashHeld) {
      LittleFS.remove(CONFIG_FILE);
      WiFi.persistent(true); WiFi.disconnect(true); WiFi.persistent(false);
      delay(300); ESP.restart();
    }
  }
  if (flashHeld) return;
  if (portalActive) {
    dnsServer.processNextRequest(); portalServer.handleClient();
    if (finishRequested && millis()-finishAt>=1500UL) {
      dnsServer.stop(); portalServer.stop(); WiFi.softAPdisconnect(false);
      WiFi.mode(WIFI_STA); portalActive=false; portalResult="idle"; finishRequested=false;
    } else if (!portalTesting && portalResult!="success" && !backgroundConnecting &&
               strlen(cfg.ssid1) && millis()-retryAt>=30000UL) {
      backgroundConnecting=true; wifiRound=0; wifiSlot=0; wifiAttemptActive=false;
      mqttAttempts=0; cloudAttempted=false; pairDone=false;
    }
  }
  if (!portalActive || portalTesting || backgroundConnecting || portalResult=="success") serviceConnections();
  updateLcd();
  publishTelemetry();
}
