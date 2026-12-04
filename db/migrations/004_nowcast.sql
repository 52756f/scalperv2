-- Empirical nowcast: P(day max still rises by k °C | station, season, local half-hour slot, gap = max so far − current temp, 1h trend).
CREATE TABLE sv2_nowcast (
  icao   text NOT NULL,
  month  int  NOT NULL,          -- centre month; trained on month ±1 of past years
  slot   int  NOT NULL,          -- local minutes since midnight (0, 30, …, 1410)
  gap    int  NOT NULL,          -- max so far − current temp, 0…4 (4 = 4+); -1 = any
  trend  int  NOT NULL,          -- current − 1 h ago: -1 (≤-1), 0, 1 (≥+1); -9 = any
  n      int  NOT NULL,
  p0 numeric NOT NULL, p1 numeric NOT NULL, p2 numeric NOT NULL, p3 numeric NOT NULL,   -- rise 0, 1, 2, ≥3 °C
  built_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (icao, month, slot, gap, trend)
);
