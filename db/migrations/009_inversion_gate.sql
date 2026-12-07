-- Inversion gate (user 2026-12-07, after Munich −3°C lost on 2026-12-06: high pressure, OVC004, −4..−3 all day, one −2 at 17:50).
-- No buy of an exact / "or below" bracket when the hourly forecast for the rest of the day does not fall below the current
-- level (head ≥ 0) AND the observed day range since 06:00 is ≤ inversion_max_range_c. research/forecast-gate.mjs,
-- research/forecast-band.mjs. Per city switch sv2_cities.inversion_gate (Munich only for now).
ALTER TABLE sv2_cities ADD COLUMN IF NOT EXISTS lat double precision,
  ADD COLUMN IF NOT EXISTS lon double precision,
  ADD COLUMN IF NOT EXISTS inversion_gate boolean NOT NULL DEFAULT false;
UPDATE sv2_cities SET lat = 48.3538, lon = 11.7861 WHERE icao = 'EDDM';
UPDATE sv2_cities SET lat = 48.9694, lon = 2.4414 WHERE icao = 'LFPB';
UPDATE sv2_cities SET lat = 45.6306, lon = 8.7231 WHERE icao = 'LIMC';
UPDATE sv2_cities SET lat = 40.0801, lon = 116.5846 WHERE icao = 'ZBAA';
UPDATE sv2_cities SET lat = 31.1434, lon = 121.8052 WHERE icao = 'ZSPD';
UPDATE sv2_cities SET lat = -34.8222, lon = -58.5358 WHERE icao = 'SAEZ';
UPDATE sv2_cities SET inversion_gate = true WHERE instance = 'beijing-shanghai' AND city = 'Munich';

-- Hourly point forecast (Open-Meteo, best model) per station and local day; replaced on every fetch.
CREATE TABLE IF NOT EXISTS sv2_forecast (
  icao       text NOT NULL,
  ymd        date NOT NULL,
  hour       int  NOT NULL,
  temp_c     numeric NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (icao, ymd, hour)
);
UPDATE sv2_instances SET params = params || '{"inversion_max_range_c": 1, "forecast_max_age_min": 180}'::jsonb
  WHERE name IN ('beijing-shanghai', 'test-bs');
