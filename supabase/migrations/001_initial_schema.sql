-- Account-Based Personal Web Browser: Supabase PostgreSQL Schema & RLS Policies
-- Run this migration in your Supabase SQL Editor or via `supabase db push`.

create extension if not exists "pgcrypto";

-- 1. User Profiles
create table if not exists public.user_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  display_name text not null,
  avatar_color text not null default '#6366f1',
  sync_preferences jsonb not null default '{
    "bookmarks": true,
    "history": true,
    "workspaces": true,
    "tab_groups": true,
    "tabs": true,
    "settings": true,
    "themes": true,
    "downloads": true,
    "extensions": true,
    "credentials": true
  }'::jsonb,
  vault_salt text,
  vault_verifier text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. Workspaces
create table if not exists public.workspaces (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  name text not null,
  icon text not null default 'globe',
  color text not null default '#6366f1',
  is_default boolean not null default false,
  sort_order integer not null default 0,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 3. Tab Groups
create table if not exists public.tab_groups (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  workspace_id text not null,
  title text not null,
  color text not null default '#3b82f6',
  collapsed boolean not null default false,
  sort_order integer not null default 0,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 4. Tabs & Session State
create table if not exists public.tabs (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  workspace_id text not null,
  group_id text,
  url text not null,
  title text not null default '',
  favicon text,
  pinned boolean not null default false,
  is_active boolean not null default false,
  sort_order integer not null default 0,
  last_accessed_at timestamptz,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 5. Bookmarks
create table if not exists public.bookmarks (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  folder text not null default 'Bookmarks Bar',
  title text not null,
  url text not null,
  favicon text,
  sort_order integer not null default 0,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 6. Browsing History
create table if not exists public.history_entries (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  url text not null,
  title text not null default '',
  visit_count integer not null default 1,
  visited_at timestamptz not null default now(),
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 7. Download Records
create table if not exists public.download_records (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  url text not null,
  filename text not null,
  save_path text,
  mime_type text,
  total_bytes bigint not null default 0,
  state text not null default 'completed',
  started_at timestamptz not null default now(),
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 8. Extensions & Extension Settings
create table if not exists public.extensions (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  name text not null,
  version_str text not null default '1.0.0',
  enabled boolean not null default true,
  settings jsonb not null default '{}'::jsonb,
  source_url text,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 9. Browser Settings & Theme Customization
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  settings jsonb not null default '{
    "homepage": "https://duckduckgo.com",
    "searchEngine": "duckduckgo",
    "restoreSessionOnLogin": true,
    "clearVolatileCookiesOnLogout": false,
    "blockThirdPartyCookies": true,
    "doNotTrack": true,
    "syncIntervalSeconds": 30
  }'::jsonb,
  theme jsonb not null default '{
    "mode": "dark",
    "accentColor": "#6366f1",
    "compactMode": false
  }'::jsonb,
  active_workspace_id text,
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);

-- 10. End-to-End Encrypted Saved Passwords & Credentials
-- The server only stores AES-256-GCM ciphertext in `encrypted_payload`.
create table if not exists public.vault_credentials (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  origin text not null,
  encrypted_payload text not null,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);

-- 11. Registered Devices for Cross-Device Session Visibility
create table if not exists public.device_sessions (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  device_name text not null,
  platform text not null,
  last_sync_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

-- Indexes for delta sync queries
create index if not exists idx_workspaces_sync on public.workspaces (user_id, updated_at);
create index if not exists idx_tab_groups_sync on public.tab_groups (user_id, updated_at);
create index if not exists idx_tabs_sync on public.tabs (user_id, updated_at);
create index if not exists idx_bookmarks_sync on public.bookmarks (user_id, updated_at);
create index if not exists idx_history_sync on public.history_entries (user_id, updated_at);
create index if not exists idx_downloads_sync on public.download_records (user_id, updated_at);
create index if not exists idx_extensions_sync on public.extensions (user_id, updated_at);
create index if not exists idx_vault_sync on public.vault_credentials (user_id, updated_at);

-- Enable Row Level Security (RLS) on every user table
alter table public.user_profiles enable row level security;
alter table public.workspaces enable row level security;
alter table public.tab_groups enable row level security;
alter table public.tabs enable row level security;
alter table public.bookmarks enable row level security;
alter table public.history_entries enable row level security;
alter table public.download_records enable row level security;
alter table public.extensions enable row level security;
alter table public.user_settings enable row level security;
alter table public.vault_credentials enable row level security;
alter table public.device_sessions enable row level security;

-- Strict Per-User Policies: auth.uid() must equal user_id (or id for user_profiles)
create policy "Users manage own profile"
  on public.user_profiles for all
  using (auth.uid() = id)
  with check (auth.uid() = id);

create policy "Users manage own workspaces"
  on public.workspaces for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own tab_groups"
  on public.tab_groups for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own tabs"
  on public.tabs for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own bookmarks"
  on public.bookmarks for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own history"
  on public.history_entries for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own downloads"
  on public.download_records for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own extensions"
  on public.extensions for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own settings"
  on public.user_settings for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own encrypted vault"
  on public.vault_credentials for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users manage own device sessions"
  on public.device_sessions for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Automatic profile & default settings provisioning on Supabase Auth signup
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.user_profiles (id, email, display_name)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data ->> 'display_name', split_part(coalesce(new.email, 'User'), '@', 1))
  )
  on conflict (id) do nothing;

  insert into public.user_settings (user_id)
  values (new.id)
  on conflict (user_id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();
