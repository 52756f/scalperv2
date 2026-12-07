-- "Gefallen" gate off for the running instance (user 2026-12-07): once the newest METAR is ≥ 1 °C below the day max the
-- market already prices the leader above the 0.87–0.93 band, so the gate blocked almost every buy (it would have blocked
-- 3 of the 4 paper buys 2026-12-05..06: 2 wins, Munich −3°C loss). test-bs keeps 1 so sim scenario 13 still tests the code.
UPDATE sv2_instances SET params = params || '{"metar_min_drop_c": 0}'::jsonb WHERE name = 'beijing-shanghai';
