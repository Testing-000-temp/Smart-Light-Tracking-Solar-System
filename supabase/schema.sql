-- Solstice Cloud V2: Complete Supabase Database Schema
-- Idempotent script safe for fresh setups and additive upgrades.
-- Browser uses ONLY the Publishable key; server.mjs uses SUPABASE_SERVICE_ROLE_KEY for device_credentials & MQTT ingestion.

create extension if not exists pgcrypto;

-- 1. User profiles linked to auth.users
create table if not exists public.user_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now()
);

alter table public.user_profiles enable row level security;

drop policy if exists "Users can view their own profile" on public.user_profiles;
create policy "Users can view their own profile"
  on public.user_profiles for select to authenticated
  using ((select auth.uid()) = id);

drop policy if exists "Users can insert their own profile" on public.user_profiles;
create policy "Users can insert their own profile"
  on public.user_profiles for insert to authenticated
  with check ((select auth.uid()) = id);

drop policy if exists "Users can update their own profile" on public.user_profiles;
create policy "Users can update their own profile"
  on public.user_profiles for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.user_profiles (id, email)
  values (new.id, coalesce(new.email, ''))
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

insert into public.user_profiles (id, email)
select id, coalesce(email, '')
from auth.users
on conflict (id) do nothing;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;


-- 2. Registered ESP8266 devices & ownership
create table if not exists public.user_esp_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null default 'solar-tracker-main',
  device_name text not null default 'Solar Tracker',
  board_type text not null default 'esp8266' check (board_type in ('esp8266', 'esp32')),
  sensor_type text not null default 'none' check (sensor_type in ('ds18b20', 'dht22', 'none')),
  location text,
  chip_id text,
  esp_username text,
  esp_password text,
  device_url text,
  firmware_version text,
  ip_address text,
  wifi_ssid text,
  wifi_rssi_dbm integer,
  control_mode text not null default 'auto' check (control_mode in ('auto', 'manual')),
  target_angle integer not null default 45 check (target_angle >= 20 and target_angle <= 160),
  is_connected boolean not null default false,
  last_seen_at timestamptz,
  last_online_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_esp_devices_user_device_unique unique (user_id, device_id)
);

alter table public.user_esp_devices
  add column if not exists device_name text not null default 'Solar Tracker',
  add column if not exists board_type text not null default 'esp8266',
  add column if not exists sensor_type text not null default 'none',
  add column if not exists location text,
  add column if not exists chip_id text,
  add column if not exists firmware_version text,
  add column if not exists ip_address text,
  add column if not exists wifi_ssid text,
  add column if not exists wifi_rssi_dbm integer,
  add column if not exists last_online_at timestamptz;

alter table public.user_esp_devices
  alter column esp_username drop not null,
  alter column esp_password drop not null;

create index if not exists user_esp_devices_user_idx
  on public.user_esp_devices (user_id, updated_at desc);

create unique index if not exists user_esp_devices_user_chip_unique_idx
  on public.user_esp_devices (user_id, chip_id)
  where chip_id is not null;

drop trigger if exists trg_user_esp_devices_updated_at on public.user_esp_devices;
create trigger trg_user_esp_devices_updated_at
  before update on public.user_esp_devices
  for each row execute function public.set_updated_at();

alter table public.user_esp_devices enable row level security;

drop policy if exists "Users can view their own ESP devices" on public.user_esp_devices;
create policy "Users can view their own ESP devices"
  on public.user_esp_devices for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can pair their own ESP devices" on public.user_esp_devices;
create policy "Users can pair their own ESP devices"
  on public.user_esp_devices for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own ESP devices" on public.user_esp_devices;
create policy "Users can update their own ESP devices"
  on public.user_esp_devices for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own ESP devices" on public.user_esp_devices;
create policy "Users can delete their own ESP devices"
  on public.user_esp_devices for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.user_esp_devices to authenticated;


-- 3. Temporary one-time expiring pairing sessions
create table if not exists public.pairing_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  pairing_code text not null unique,
  device_name text not null default 'Solar Tracker',
  board_type text not null default 'esp8266' check (board_type in ('esp8266', 'esp32')),
  sensor_type text not null default 'none' check (sensor_type in ('ds18b20', 'dht22', 'none')),
  device_location text,
  target_device_id text,
  claimed_device_id text,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists pairing_sessions_user_created_idx
  on public.pairing_sessions (user_id, created_at desc);

alter table public.pairing_sessions enable row level security;

drop policy if exists "Users can view their own pairing sessions" on public.pairing_sessions;
create policy "Users can view their own pairing sessions"
  on public.pairing_sessions for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own pairing sessions" on public.pairing_sessions;
create policy "Users can create their own pairing sessions"
  on public.pairing_sessions for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own pairing sessions" on public.pairing_sessions;
create policy "Users can delete their own pairing sessions"
  on public.pairing_sessions for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, delete on public.pairing_sessions to authenticated;


-- 4. Per-device permanent credentials (hashed secrets; server-only via service_role)
create table if not exists public.device_credentials (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  secret_salt text not null,
  secret_hash text not null,
  mqtt_client_id text not null,
  revoked_at timestamptz,
  last_auth_at timestamptz,
  created_at timestamptz not null default now(),
  constraint device_credentials_user_device_unique unique (user_id, device_id),
  constraint device_credentials_device_fk
    foreign key (user_id, device_id)
    references public.user_esp_devices (user_id, device_id)
    on delete cascade
);

alter table public.device_credentials enable row level security;
revoke all on public.device_credentials from anon, authenticated;


-- 5. Per-device configuration parameters
create table if not exists public.device_configs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  min_angle integer not null default 20 check (min_angle >= 0 and min_angle <= 90),
  max_angle integer not null default 160 check (max_angle >= 90 and max_angle <= 180),
  step_angle integer not null default 5 check (step_angle >= 1 and step_angle <= 45),
  telemetry_interval_ms integer not null default 2000 check (telemetry_interval_ms >= 1000 and telemetry_interval_ms <= 60000),
  ldr_active_low boolean not null default true,
  low_battery_threshold numeric not null default 20 check (low_battery_threshold >= 0 and low_battery_threshold <= 100),
  board_type text not null default 'esp8266' check (board_type in ('esp8266', 'esp32')),
  sensor_type text not null default 'none' check (sensor_type in ('ds18b20', 'dht22', 'none')),
  updated_at timestamptz not null default now(),
  constraint device_configs_user_device_unique unique (user_id, device_id),
  constraint device_configs_device_fk
    foreign key (user_id, device_id)
    references public.user_esp_devices (user_id, device_id)
    on delete cascade
);

drop trigger if exists trg_device_configs_updated_at on public.device_configs;
create trigger trg_device_configs_updated_at
  before update on public.device_configs
  for each row execute function public.set_updated_at();

alter table public.device_configs enable row level security;

drop policy if exists "Users can view their own device configs" on public.device_configs;
create policy "Users can view their own device configs"
  on public.device_configs for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert their own device configs" on public.device_configs;
create policy "Users can insert their own device configs"
  on public.device_configs for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own device configs" on public.device_configs;
create policy "Users can update their own device configs"
  on public.device_configs for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own device configs" on public.device_configs;
create policy "Users can delete their own device configs"
  on public.device_configs for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.device_configs to authenticated;


-- 6. Live & historical ESP telemetry
create table if not exists public.esp_telemetry (
  id bigint generated by default as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  board_type text check (board_type in ('esp8266', 'esp32')),
  temperature_c numeric,
  humidity_pct numeric,
  sensor_type text check (sensor_type in ('ds18b20', 'dht22', 'none')),
  sensor_status text check (sensor_status in ('online', 'offline', 'none', 'error')),
  servo_angle integer not null check (servo_angle >= 0 and servo_angle <= 180),
  upper_ldr numeric,
  lower_ldr numeric,
  east_light_detected boolean,
  west_light_detected boolean,
  solar_voltage numeric,
  load_voltage numeric,
  solar_current numeric,
  solar_power numeric,
  solar_shunt_mv numeric,
  battery_voltage numeric,
  battery_current numeric,
  battery_power numeric,
  battery_shunt_mv numeric,
  battery_percent numeric,
  wifi_rssi_dbm numeric,
  uptime_seconds numeric,
  control_mode text not null default 'auto' check (control_mode in ('auto', 'manual')),
  recorded_at timestamptz not null default now(),
  constraint esp_telemetry_device_fk
    foreign key (user_id, device_id)
    references public.user_esp_devices (user_id, device_id)
    on delete cascade
);

create index if not exists esp_telemetry_user_device_time_idx
  on public.esp_telemetry (user_id, device_id, recorded_at desc);

create index if not exists esp_telemetry_device_time_idx
  on public.esp_telemetry (device_id, recorded_at desc);

alter table public.esp_telemetry enable row level security;

drop policy if exists "Users can read their own ESP telemetry" on public.esp_telemetry;
create policy "Users can read their own ESP telemetry"
  on public.esp_telemetry for select to authenticated
  using (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.user_esp_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = esp_telemetry.device_id
    )
  );

drop policy if exists "Users can insert their own ESP telemetry" on public.esp_telemetry;
create policy "Users can insert their own ESP telemetry"
  on public.esp_telemetry for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.user_esp_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = esp_telemetry.device_id
    )
  );

drop policy if exists "Users can delete their own ESP telemetry" on public.esp_telemetry;
create policy "Users can delete their own ESP telemetry"
  on public.esp_telemetry for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, insert, delete on public.esp_telemetry to authenticated;
grant usage, select on sequence public.esp_telemetry_id_seq to authenticated;


-- 7. Cloud-to-device commands & acknowledgements
create table if not exists public.device_commands (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  command_type text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'sent', 'acknowledged', 'failed')),
  error_message text,
  created_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  constraint device_commands_device_fk
    foreign key (user_id, device_id)
    references public.user_esp_devices (user_id, device_id)
    on delete cascade
);

create index if not exists device_commands_user_device_time_idx
  on public.device_commands (user_id, device_id, created_at desc);

alter table public.device_commands enable row level security;

drop policy if exists "Users can view their own device commands" on public.device_commands;
create policy "Users can view their own device commands"
  on public.device_commands for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own device commands" on public.device_commands;
create policy "Users can create their own device commands"
  on public.device_commands for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own device commands" on public.device_commands;
create policy "Users can update their own device commands"
  on public.device_commands for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

grant select, insert, update on public.device_commands to authenticated;


-- 8. Device lifecycle events
create table if not exists public.device_events (
  id bigint generated by default as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  event_type text not null,
  severity text not null default 'info' check (severity in ('info', 'warning', 'critical')),
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint device_events_device_fk
    foreign key (user_id, device_id)
    references public.user_esp_devices (user_id, device_id)
    on delete cascade
);

create index if not exists device_events_user_device_time_idx
  on public.device_events (user_id, device_id, created_at desc);

alter table public.device_events enable row level security;

drop policy if exists "Users can view their own device events" on public.device_events;
create policy "Users can view their own device events"
  on public.device_events for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own device events" on public.device_events;
create policy "Users can delete their own device events"
  on public.device_events for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, delete on public.device_events to authenticated;


-- 9. Alerts & notifications
create table if not exists public.device_alerts (
  id bigint generated by default as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  alert_type text not null,
  severity text not null default 'warning' check (severity in ('info', 'warning', 'critical')),
  title text not null,
  message text not null,
  acknowledged boolean not null default false,
  acknowledged_at timestamptz,
  created_at timestamptz not null default now(),
  constraint device_alerts_device_fk
    foreign key (user_id, device_id)
    references public.user_esp_devices (user_id, device_id)
    on delete cascade
);

create index if not exists device_alerts_user_ack_time_idx
  on public.device_alerts (user_id, acknowledged, created_at desc);

create index if not exists device_alerts_device_fkey_idx
  on public.device_alerts (user_id, device_id);

alter table public.device_alerts enable row level security;

drop policy if exists "Users can view their own device alerts" on public.device_alerts;
create policy "Users can view their own device alerts"
  on public.device_alerts for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own device alerts" on public.device_alerts;
create policy "Users can update their own device alerts"
  on public.device_alerts for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own device alerts" on public.device_alerts;
create policy "Users can delete their own device alerts"
  on public.device_alerts for delete to authenticated
  using ((select auth.uid()) = user_id);

grant select, update, delete on public.device_alerts to authenticated;

grant select, insert, update on public.user_profiles to authenticated;


-- 10. Enable Supabase Realtime
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'user_esp_devices',
    'esp_telemetry',
    'device_configs',
    'device_commands',
    'device_events',
    'device_alerts'
  ] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', tbl);
    end if;
  end loop;
end $$;
