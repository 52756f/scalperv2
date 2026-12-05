-- Current market price of open positions (paper or live), refreshed by the worker every cycle.
-- Value of an open position = shares × last_bid (what it would fetch if sold now).
ALTER TABLE sv2_positions
  ADD COLUMN IF NOT EXISTS last_bid      numeric,
  ADD COLUMN IF NOT EXISTS last_ask      numeric,
  ADD COLUMN IF NOT EXISTS last_price_at timestamptz;
