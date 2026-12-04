-- Historical METARs (IEM archive) for replays; separate from the live sv2_metar.
CREATE TABLE sv2_research_metar (
  icao      text NOT NULL,
  obs_time  timestamptz NOT NULL,
  temp_c    int,
  raw       text,
  PRIMARY KEY (icao, obs_time)
);
