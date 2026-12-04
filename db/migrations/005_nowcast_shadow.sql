-- Nowcast probability (shadow only, no effect on decisions): P(leader bracket wins) from sv2_nowcast + live METAR.
ALTER TABLE sv2_decisions ADD COLUMN nowcast_p numeric;
ALTER TABLE sv2_positions ADD COLUMN nowcast_p numeric;
ALTER TABLE sv2_positions ADD COLUMN nowcast jsonb;
