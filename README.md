# Solstice Cloud V2 — Solar Tracker IoT Platform

Remote cloud-connected single-axis solar tracker platform built with **Node.js**, **Supabase (Auth + Postgres + RLS + Realtime)**, **MQTT over TLS (HiveMQ Cloud / EMQX)**, **Render**, and **ESP8266**.

## Architecture

```
Browser (Solstice Web App)
   ↕ HTTPS + Supabase Auth / Realtime
Render Node.js Server (server.mjs)
   ↕ MQTT over TLS (port 8883)
HiveMQ Cloud / EMQX Broker
   ↕ Outbound MQTT over TLS (from any Router or Mobile Hotspot)
ESP8266 Solar Tracker (firmware/solstice_esp8266/solstice_esp8266.ino)
```

## Required Environment Variables (Render / Server)

Set these in **Render → Environment** (or local shell). Never commit secrets or place them in `public/`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | Supabase Project URL (`https://<ref>.supabase.co`) |
| `SUPABASE_PUBLISHABLE_KEY` | Yes | Supabase Publishable (`sb_publishable_...`) or anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-only service role key (pairing claim, `device_credentials`, MQTT telemetry ingestion) |
| `MQTT_BROKER_URL` | Yes (Cloud) | MQTT TLS URL, e.g. `mqtts://xxxx.s1.eu.hivemq.cloud:8883` |
| `MQTT_USERNAME` | Yes (Cloud) | Backend MQTT broker username |
| `MQTT_PASSWORD` | Yes (Cloud) | Backend MQTT broker password |
| `MQTT_DEVICE_USERNAME` | Optional | Device transport username sent during pairing (defaults to `MQTT_USERNAME`) |
| `MQTT_DEVICE_PASSWORD` | Optional | Device transport password sent during pairing (defaults to `MQTT_PASSWORD`) |
| `PORT` | Auto (Render) | Listening port (server binds `0.0.0.0:${PORT}`) |

## Database Setup
Run [supabase/schema.sql](supabase/schema.sql) in **Supabase Dashboard → SQL Editor** (already applied to `solar project 2`).

## Local Development
```powershell
npm install
$env:SUPABASE_SERVICE_ROLE_KEY="your-service-role-key"
$env:MQTT_BROKER_URL="mqtts://your-cluster.s1.eu.hivemq.cloud:8883"
$env:MQTT_USERNAME="your-mqtt-user"
$env:MQTT_PASSWORD="your-mqtt-password"
npm start
```

Health check endpoint: `GET /healthz`.
