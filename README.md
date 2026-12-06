# Solstice Solar Tracker

One computer runs the dashboard server. Phones, tablets, and other computers open it in a browser. The dashboard, sign-in screen, and admin page adapt to the screen width.

## Start in demo mode

1. Extract the entire ZIP into a folder.
2. Open a terminal in that folder with Node.js 22 or later installed.
3. Run `node server.mjs`.
4. Open http://127.0.0.1:8080 in your browser. Demo mode is available immediately.

## Use your ESP8266 account

1. Set `deviceUrl` in `config.json` to the device's base address, for example `http://192.168.1.50`. The computer running the server must be able to reach that address.
2. Confirm that the ESP8266 firmware implements the API below and uses HTTP Basic authentication on both routes.
3. Restart the server. Open **Device setup**, enter the username and password configured in your ESP8266 firmware, and select **Sign in**. Your dashboard will load live telemetry.
4. Open **Admin** using the same session. You can see the connected device address and sign out there. There are no separate dashboard accounts.

Sessions expire after eight hours or when the server restarts. The dashboard sends the credentials to the configured ESP8266 to verify them and retains them in server memory while the session is active. The ZIP contains no device password.

### Firmware API

| Route | Required behavior |
| --- | --- |
| `GET /status` | Reject invalid or missing credentials with HTTP 401. Return JSON such as `{"angle":45,"mode":"auto","batteryPercent":78}` for valid credentials. |
| `POST /command` | Reject invalid or missing credentials with HTTP 401. Accept `{"mode":"auto"}`, `{"mode":"manual"}`, or `{"angle":45}`. Return 2xx after accepting the command. Enforce your tracker’s physical limits in firmware. |

The status response can also report `eastLightDetected`, `westLightDetected`, `panelVolts`, `panelAmps`, `panelWatts`, `panelShuntMv`, `batteryVolts`, `batteryAmps`, `batteryWatts`, `batteryShuntMv`, `wifiRssiDbm`, and `uptimeSeconds`. Use numeric values except for the two light detection booleans. Send `batteryPercent` only when your controller has a charge estimate.

If your sketch uses an `ESP8266WebServer` instance named `server`, put this at the beginning of both route handlers using the same credential variables from your sketch:

```cpp
if (!server.authenticate(deviceUsername, devicePassword)) {
  server.requestAuthentication(BASIC_AUTH);
  return;
}
```

The rest of each handler continues with your existing telemetry or motor-control logic. If the firmware currently uses a web form or a bearer token, adapt the two API handlers to the contract above.

## Open from a phone or tablet

Set `host` to `"0.0.0.0"` in `config.json` and restart. Put your devices on the same Wi-Fi as the server computer. On each device, browse to the server computer's LAN IP and port, such as `http://192.168.1.20:8080`. Keep the computer and server running. If the connection times out, check that the computer's firewall allows the port on the private network.

Plain HTTP sends the credentials without encryption. Keep HTTP use on a trusted local network and avoid exposing this server to the internet. For HTTPS between the browser and dashboard server, add `"tls": {"key":"certs/server-key.pem","cert":"certs/server-cert.pem"}` to the config using a certificate trusted by your devices. Use an HTTPS device URL if your firmware or device bridge supports it.


## Supabase user accounts and telemetry history

The dashboard now includes a separate **Account** popup for Supabase Email/Password Sign In and Sign Up. This is different from **Device setup**, which still authenticates to the ESP8266. The existing dashboard layout, scene, cards, colours, and controls are otherwise preserved.

1. In Supabase, open **Project Settings > API** and copy the **Project URL** and **Publishable key** (or legacy anon key).
2. Edit `public/supabase-config.js` and replace the two placeholder strings. Do not put a `service_role` or secret key in this public file.
3. In Supabase **SQL Editor**, run `supabase/schema.sql`. It creates user-owned telemetry and command-history tables with Row Level Security.
4. In Supabase **Authentication > URL Configuration**, set the Site URL and allowed redirect URLs to the actual dashboard origin. For local testing include `http://127.0.0.1:8080` and `http://localhost:8080` as applicable.
5. In **Authentication > Providers**, keep Email enabled. If email confirmation is enabled, confirm the address before signing in.
6. Start the app with `node server.mjs`, open the dashboard, then use **Account > Sign Up**.

The browser saves signed-in users' telemetry snapshots to `tracker_telemetry` (at most once every 15 seconds) and can load the latest saved snapshot when opening the dashboard. Supabase credentials are not included in this ZIP; you must paste your own Project URL and Publishable key.

### Important integration boundary

This is the first software integration stage. The ESP8266's existing local HTTP Basic-auth bridge remains separate and still needs `deviceUrl` plus compatible firmware. A Supabase account is required before the browser uses the live device bridge. The SQL schema prepares per-user telemetry and command-history tables, but does **not** yet implement secure device pairing, a trusted Edge Function, or cloud-to-device command delivery. Do not put a Supabase service-role key in browser code or ESP8266 firmware. Those final hardware/cloud steps require a device-specific secret and the exact firmware/API contract.


### Server-side account check for live device access

For live ESP8266 API access, start the server with these environment variables set to the same Supabase project used in `public/supabase-config.js`:

- `SUPABASE_URL` — your Supabase Project URL
- `SUPABASE_PUBLISHABLE_KEY` — your Supabase Publishable key (legacy anon key is also accepted)

The server validates the signed-in user's access token with Supabase before proxying live device status or commands. Both the Supabase Account sign-in and the separate ESP8266 Device setup sign-in are required for the existing local device bridge. Do not use a service-role key.


### Social buttons (Instagram, GitHub, LinkedIn)

The bottom of the website now contains only three social buttons. Each button opens a small popup with two entries: **My Account** and **Friend's Account**. Add the URLs in `public/app.js` inside the `socialProfiles` object (`me` and `friend` for each platform). Use full `https://` URLs. The links are intentionally blank until you add them.
