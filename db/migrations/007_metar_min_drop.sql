-- "Gefallen" gate (user 2026-12-06): buy exact / "or below" brackets only when the newest METAR is ≥ 1 °C below the day max.
-- Set to 0 in sv2_instances.params to switch it off. See worker.mjs (metar_not_falling) and research/flat-day.mjs.
UPDATE sv2_instances SET params = params || '{"metar_min_drop_c": 1}'::jsonb WHERE name IN ('beijing-shanghai', 'test-bs');
