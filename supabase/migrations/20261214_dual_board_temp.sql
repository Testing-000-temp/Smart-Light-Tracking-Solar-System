-- Solstice Cloud V2 -> Dual-Board (ESP8266 & ESP32) + Temperature Sensor Migration
-- Safe, idempotent migration: preserves all existing users, devices, credentials, and telemetry.

alter table public.user_esp_devices
  add column if not exists board_type text not null default 'esp8266',
  add column if not exists sensor_type text not null default 'none',
  add column if not exists location text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'user_esp_devices_board_type_check'
  ) then
    alter table public.user_esp_devices
      add constraint user_esp_devices_board_type_check check (board_type in ('esp8266', 'esp32'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'user_esp_devices_sensor_type_check'
  ) then
    alter table public.user_esp_devices
      add constraint user_esp_devices_sensor_type_check check (sensor_type in ('ds18b20', 'dht22', 'none'));
  end if;
end $$;

alter table public.pairing_sessions
  add column if not exists board_type text not null default 'esp8266',
  add column if not exists sensor_type text not null default 'none',
  add column if not exists device_location text;

alter table public.device_configs
  add column if not exists board_type text not null default 'esp8266',
  add column if not exists sensor_type text not null default 'none';

alter table public.esp_telemetry
  add column if not exists board_type text,
  add column if not exists temperature_c numeric,
  add column if not exists humidity_pct numeric,
  add column if not exists sensor_type text,
  add column if not exists sensor_status text,
  add column if not exists load_voltage numeric;
