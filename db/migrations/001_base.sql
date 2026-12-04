-- ScalperV2 base schema. Everything lives in the DB (no JSON state files).

-- One row per bot instance. params = all thresholds (ported from the old instance .env).
CREATE TABLE sv2_instances (
  name        text PRIMARY KEY,
  label       text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  dry_run     boolean NOT NULL DEFAULT true,          -- paper mode; LIVE only on the user's instruction
  wallet      text NOT NULL DEFAULT 'poly-sports',    -- user decision 2026-12-04: same wallet as poly-sports (used only once LIVE exists)
  params      jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Cities per instance: station, time zone, entry window (local minutes), optional per-city ask band.
CREATE TABLE sv2_cities (
  instance        text NOT NULL REFERENCES sv2_instances(name),
  city            text NOT NULL,              -- display name, e.g. Beijing
  slug_key        text NOT NULL,              -- polymarket slug part, e.g. beijing
  icao            text NOT NULL,
  timezone        text NOT NULL,
  entry_start_min int  NOT NULL,              -- local minutes after midnight
  entry_end_min   int  NOT NULL,
  ask_min         numeric,
  ask_max         numeric,
  enabled         boolean NOT NULL DEFAULT true,
  PRIMARY KEY (instance, city)
);

-- Order-book samples per bracket token (knife-gate history). Pruned after a few days.
CREATE TABLE sv2_samples (
  token_id  text NOT NULL,
  ts        timestamptz NOT NULL,
  ask       numeric,
  bid       numeric,
  depth     numeric,      -- ask size within best ask + max_slippage
  PRIMARY KEY (token_id, ts)
);
CREATE INDEX sv2_samples_ts ON sv2_samples (ts);

-- Per-event distribution centre (mu, sigma) and capital flow per scan (distribution/flow drift gates).
CREATE TABLE sv2_event_flow (
  event_key text NOT NULL,   -- City/YYYY-MM-DD
  ts        timestamptz NOT NULL,
  mu        numeric NOT NULL,
  sigma     numeric NOT NULL,
  net_flow  numeric NOT NULL,
  PRIMARY KEY (event_key, ts)
);

-- METAR reports (aviationweather.gov). receipt_time - obs_time = publication delay per station.
CREATE TABLE sv2_metar (
  icao         text NOT NULL,
  obs_time     timestamptz NOT NULL,
  receipt_time timestamptz,
  report_type  text,
  temp_c       numeric,
  raw          text,
  seen_at      timestamptz NOT NULL DEFAULT now(),   -- when this bot first saw it
  PRIMARY KEY (icao, obs_time)
);

-- Decision log: one row per run of the same outcome per event (consecutive identical decisions are merged).
CREATE TABLE sv2_decisions (
  id           bigserial PRIMARY KEY,
  instance     text NOT NULL,
  city         text NOT NULL,
  ymd          date NOT NULL,
  event_slug   text NOT NULL,
  decision     text NOT NULL,          -- BUY | SKIP
  reason       text NOT NULL,
  leader_temp  text,
  leader_ask   numeric,
  metar_phase  text,                   -- pre | hard | post | free
  detail       jsonb,
  first_at     timestamptz NOT NULL DEFAULT now(),
  last_at      timestamptz NOT NULL DEFAULT now(),
  n            int NOT NULL DEFAULT 1
);
CREATE INDEX sv2_decisions_event ON sv2_decisions (instance, event_slug, id DESC);

-- Positions (paper and later live). Live trades additionally go to public.trades.
CREATE TABLE sv2_positions (
  id            bigserial PRIMARY KEY,
  instance      text NOT NULL,
  dry_run       boolean NOT NULL,
  city          text NOT NULL,
  ymd           date NOT NULL,
  event_slug    text NOT NULL,
  market_slug   text,
  condition_id  text NOT NULL,
  token_id      text NOT NULL,
  temp_label    text NOT NULL,
  temp_c        int,
  bracket_kind  text,
  entry_price   numeric NOT NULL,
  shares        numeric NOT NULL,
  cost          numeric NOT NULL,
  opened_at     timestamptz NOT NULL DEFAULT now(),
  metar_phase   text,                  -- METAR phase at entry
  min_from_obs  numeric,               -- minutes since the last observation time at entry
  gates         jsonb,                 -- gate details at entry (knife, metar, risk)
  status        text NOT NULL DEFAULT 'open',   -- open | exited | resolved
  exit_price    numeric,
  exit_at       timestamptz,
  exit_reason   text,
  result        text,                  -- win | loss | void (market outcome for our bracket)
  winner_label  text,
  resolved_at   timestamptz,
  pnl           numeric,
  UNIQUE (instance, city, ymd)         -- max 1 buy per city and day
);

-- Price collapses (a leader-level bracket losing >= 0.15 inside 15 min), with the METAR phase.
CREATE TABLE sv2_collapses (
  id            bigserial PRIMARY KEY,
  instance      text NOT NULL,
  city          text NOT NULL,
  ymd           date NOT NULL,
  token_id      text NOT NULL,
  temp_label    text,
  from_ask      numeric NOT NULL,
  to_ask        numeric NOT NULL,
  started_at    timestamptz NOT NULL,
  detected_at   timestamptz NOT NULL DEFAULT now(),
  metar_phase   text,
  min_from_obs  numeric,
  UNIQUE (token_id, started_at)
);

-- Worker heartbeat / status for the dashboard.
CREATE TABLE sv2_status (
  instance    text PRIMARY KEY,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  status      jsonb NOT NULL
);

-- Beijing-Shanghai, thresholds 1:1 from the old instance .env (2026-12-04).
INSERT INTO sv2_instances (name, label, params) VALUES ('beijing-shanghai', 'BeijShang', '{
  "ask_min": 0.87, "ask_max": 0.93, "min_ask_depth": 5, "max_slippage": 0.02,
  "size_shares": 5,
  "max_open_per_city_day": 1, "max_open_total": 2,
  "balance_cap_usd": 20, "daily_notional_cap": 20, "daily_loss_cap": -5,
  "knife_lookback_samples": 5, "knife_lookback_secs": 900, "knife_drop_max": 0.02, "knife_oneshot_drop": 0.03,
  "knife_leader_gap": 0.50, "knife_challenger_rise": 0.03, "knife_challenger_rel_rise": 1.00,
  "knife_next_bracket_threshold": 0.20, "knife_next_bracket_strict_threshold": 0.10,
  "knife_next_bracket_strict_until_hour": 15, "knife_next_bracket_disable_from_hour": 17,
  "knife_next_bracket_fall_pct": 0.30, "knife_depth_stable": 3, "knife_flat_eps": 0.005,
  "knife_upward_spike_rise": 0.02, "knife_upward_spike_confirm_secs": 120,
  "knife_dist_drift": 0.5, "knife_flow_drift": 1.0, "knife_dist_min_snaps": 2,
  "exit_trigger_price": 0.55,
  "metar_pre_min": 15, "metar_hard_after_receipt_secs": 60, "metar_post_min": 8, "metar_max_wait_min": 30, "metar_max_age_min": 120,
  "pub_leader_drop_min": 0.02, "pub_peer_rise_min": 0.02, "pub_leader_gap_max": 0.05,
  "collapse_drop": 0.15, "collapse_from_min": 0.80,
  "poll_secs": 15, "warmup_min": 20
}');
INSERT INTO sv2_cities (instance, city, slug_key, icao, timezone, entry_start_min, entry_end_min) VALUES
  ('beijing-shanghai', 'Shanghai', 'shanghai', 'ZSPD', 'Asia/Shanghai', 690, 840),   -- 11:30–14:00
  ('beijing-shanghai', 'Beijing',  'beijing',  'ZBAA', 'Asia/Shanghai', 847, 1020);  -- 14:07–17:00
