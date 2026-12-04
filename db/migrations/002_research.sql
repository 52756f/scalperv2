-- Resolved outcomes of past temperature events (for backtests of new strategies).
CREATE TABLE sv2_research_outcomes (
  event_slug    text PRIMARY KEY,
  city          text NOT NULL,
  market_date   date NOT NULL,
  winner_label  text,          -- e.g. "12°C", "9°C or below"; null = not resolved / not found
  winner_temp   int,
  winner_kind   text,
  fetched_at    timestamptz NOT NULL DEFAULT now()
);
