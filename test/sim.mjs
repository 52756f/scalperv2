#!/usr/bin/env node
// Simulation test of the gate chain with synthetic books and the real METAR timeline in sv2_metar.
// Usage: node test/sim.mjs test-bs   (needs instance test-bs = copy of beijing-shanghai; cleans up after itself)
// Writes only rows of instance test-bs and never flushes synthetic samples to the DB.
import assert from 'node:assert/strict';
import { sql, closeDb } from '../lib/db.mjs';
import { processCity, hist, stats, loadConfig, metarState } from '../worker.mjs';
import { prePublicationRace } from '../lib/knife.mjs';
import { stationStats } from '../lib/metar.mjs';
import { inversionCheck } from '../lib/forecast.mjs';

// Keep synthetic BUY/EXIT lines out of the real worker log.
process.env.SV2_LOG_FILE ||= '/mnt/abf24/logs/vps-debian13/scalperv2-sim.log';

if (process.argv[2] !== 'test-bs') { console.error('run with instance test-bs'); process.exit(1); }
const { p, cities } = await loadConfig();
const MIN_DROP = Number(p.metar_min_drop_c ?? 0);
p.metar_min_drop_c = 0;   // the real METAR timeline decides whether the temperature has fallen → off for the other scenarios, own scenario below
const city = n => cities.find(c => c.city === n);
for (const c of cities) stats.set(c.icao, await stationStats(c.icao));
const [obs] = await sql`SELECT obs_time, receipt_time FROM sv2_metar WHERE icao = 'ZBAA' AND receipt_time IS NOT NULL
  AND obs_time < now() - interval '35 minutes' ORDER BY obs_time DESC LIMIT 1`;
const T = obs.obs_time.getTime() / 1000, R = obs.receipt_time.getTime() / 1000;
console.log(`timeline: obs ${obs.obs_time.toISOString()} published ${obs.receipt_time.toISOString()}`);

const ladder = (temps, prefix) => temps.map(t => ({ label: `${t}°C`, temp: t, kind: 'exact', token_id: `sim-${prefix}-${t}`,
  condition_id: `sim-c-${prefix}-${t}`, market_slug: `sim-${prefix}-${t}c` }));
// prices: temp → ask (constant over the 6 samples) or array of 6 asks.
function feed(rows, prices, ts) {
  hist.rings.clear(); hist.flow.clear(); hist.pending.length = 0; hist.pendingFlow.length = 0;
  for (let i = 0; i < 6; i++) {
    const t = ts - (5 - i) * 60;
    for (const r of rows) {
      const v = prices[r.temp] ?? 0.005, ask = Array.isArray(v) ? v[i] : v;
      hist.record(r.token_id, { ask, bid: Math.max(0.001, ask - 0.01), depth: 50 }, t);
    }
    hist.recordFlow('sim', rows.map(r => ({ ...r, ask: Array.isArray(prices[r.temp]) ? prices[r.temp][i] : prices[r.temp] ?? 0.005 })), t);
  }
  hist.pending.length = 0; hist.pendingFlow.length = 0;     // never write synthetic samples
  return rows.map(r => { const s = hist.samples(r.token_id).at(-1); return { ...r, ask: s.ask, bid: Math.max(0.001, s.ask - 0.01), depth: 50 }; });
}
const clkBeijing = { ymd: new Date(T * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }), hour: 15, minutes: 900 };
const reset = () => sql`DELETE FROM sv2_positions WHERE instance = 'test-bs'`;
const results = [];
async function scenario(name, fn) {
  try { await fn(); results.push(`PASS ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); }
}

try {
  await reset();
  const bj = ladder([5, 6, 7, 8, 9, 10, 11], 'bj');
  const calm = { 8: 0.04, 9: 0.90, 10: 0.03 };

  await scenario('METAR fetch failing for > 3 min → metar_fetch_stale', async () => {
    metarState.lastOkAt = Date.now() - 4 * 60_000;
    const s = await processCity(city('Beijing'), feed(bj, calm, R + 180), clkBeijing, p, 'sim-bj-stale', R + 180);
    assert.equal(s.decision, 'SKIP metar_fetch_stale');
  });
  metarState.lastOkAt = Date.now() + 3600_000;   // the other scenarios: METAR fetch counts as fresh for the whole run
  await reset();
  await scenario('post-publication, calm market → BUY 5 @ 0.90', async () => {
    const rows = feed(bj, calm, R + 180);
    const s = await processCity(city('Beijing'), rows, clkBeijing, p, 'sim-bj-post', R + 180);
    assert.match(s.decision, /^BUY 9°C @0.9/);
    const [pos] = await sql`SELECT entry_price, shares, cost, metar_phase FROM sv2_positions WHERE instance = 'test-bs'`;
    assert.equal(Number(pos.cost), 4.5); assert.equal(pos.metar_phase, 'post');
  });
  await scenario('no exit: leader falls to 0.50 → position stays open until resolution', async () => {
    await processCity(city('Beijing'), feed(bj, { 8: 0.30, 9: 0.50, 10: 0.05 }, R + 240), clkBeijing, p, 'sim-bj-post', R + 240);
    const [x] = await sql`SELECT status, pnl FROM sv2_positions WHERE instance = 'test-bs'`;
    assert.equal(x.status, 'open'); assert.equal(x.pnl, null);
  });
  await scenario('same city/day again → city_day_done', async () => {
    const s = await processCity(city('Beijing'), feed(bj, calm, R + 180), clkBeijing, p, 'sim-bj-again', R + 180);
    assert.equal(s.decision, 'SKIP city_day_done');
  });
  await reset();
  await scenario('between observation and publication → metar_hard_block', async () => {
    const s = await processCity(city('Beijing'), feed(bj, calm, T + 120), clkBeijing, p, 'sim-bj-hard', T + 120);
    assert.equal(s.decision, 'SKIP metar_hard_block');
  });
  await scenario('pre-window, calm market → BUY allowed', async () => {
    const ts = T + 20 * 60;   // 10 min before the next observation
    const s = await processCity(city('Beijing'), feed(bj, calm, ts), clkBeijing, p, 'sim-bj-pre', ts);
    assert.equal(s.phase, 'pre'); assert.match(s.decision, /^BUY/);
  });
  await reset();
  await scenario('observed day max above bracket → metar_contradiction', async () => {
    const [dm] = await sql`SELECT max(temp_c)::int mx FROM sv2_metar WHERE icao = 'ZBAA' AND (obs_time AT TIME ZONE 'Asia/Shanghai')::date = ${clkBeijing.ymd}::date`;
    const low = dm.mx - 1, rows = ladder([low - 2, low - 1, low, low + 1, low + 2], 'bjc');
    const s = await processCity(city('Beijing'), feed(rows, { [low - 1]: 0.04, [low]: 0.90, [low + 1]: 0.03 }, R + 180), clkBeijing, p, 'sim-bj-contra', R + 180);
    assert.equal(s.decision, 'SKIP metar_contradiction');
  });
  await reset();
  await scenario('newest METAR not ≥ 1 °C below the day max → metar_not_falling', async () => {
    assert.ok(MIN_DROP > 0, 'metar_min_drop_c must be set (migration 007)');
    const [dm] = await sql`SELECT max(temp_c)::int mx FROM sv2_metar WHERE icao = 'ZBAA' AND (obs_time AT TIME ZONE 'Asia/Shanghai')::date = ${clkBeijing.ymd}::date`;
    const mx = dm.mx, rows = ladder([mx - 2, mx - 1, mx, mx + 1, mx + 2], 'bjf');
    const pf = { ...p, metar_min_drop_c: 99 };          // impossible drop → must block whatever the real timeline shows
    const s = await processCity(city('Beijing'), feed(rows, { [mx - 1]: 0.04, [mx]: 0.90, [mx + 1]: 0.03 }, R + 180), clkBeijing, pf, 'sim-bj-fall', R + 180);
    assert.equal(s.decision, 'SKIP metar_not_falling');
  });
  // Inversion gate: synthetic ZBAA forecast rows (removed in finally); range limit 99 so the real METAR day does not matter.
  const setFc = (f, fetched = new Date()) => sql`INSERT INTO sv2_forecast ${sql(Array.from({ length: 24 }, (_, h) =>
      ({ icao: 'ZBAA', ymd: clkBeijing.ymd, hour: h, temp_c: f(h), fetched_at: fetched })))}
    ON CONFLICT (icao, ymd, hour) DO UPDATE SET temp_c = EXCLUDED.temp_c, fetched_at = EXCLUDED.fetched_at`;
  const invCity = () => ({ ...city('Beijing'), inversion_gate: true }), pInv = { ...p, inversion_max_range_c: 99 };
  const invRun = async tag => {
    const [dm] = await sql`SELECT max(temp_c)::int mx FROM sv2_metar WHERE icao = 'ZBAA' AND (obs_time AT TIME ZONE 'Asia/Shanghai')::date = ${clkBeijing.ymd}::date`;
    const mx = dm.mx, rows = ladder([mx - 2, mx - 1, mx, mx + 1, mx + 2], tag);
    return processCity(invCity(), feed(rows, { [mx - 1]: 0.04, [mx]: 0.90, [mx + 1]: 0.03 }, R + 180), clkBeijing, pInv, `sim-bj-${tag}`, R + 180);
  };
  await scenario('inversion check: Munich 2026-12-06 16:27 (real forecast) → head ≥ 0, range 1', async () => {
    const temps = [-4, -4, -4, -4, -4, -4, -4, -4, -3.9, -3.9, -3.6, -3.3, -2.8, -2.5, -2.3, -2.7, -2.8, -2.9, -2.9, -2.8, -2.7, -2.7, -2.8, -2.8];
    const r = inversionCheck({ temps, minutes: 16 * 60 + 27, maxC: -3, lastC: -3, min6C: -4 });
    assert.ok(r.head >= 0, `head ${r.head}`); assert.equal(r.range, 1);
  });
  await reset();
  await scenario('inversion gate: forecast stays warm for the rest of the day → inversion_flat', async () => {
    await setFc(h => h * 2);
    const s = await invRun('inv1');
    assert.equal(s.decision, 'SKIP inversion_flat');
  });
  await reset();
  await scenario('inversion gate: forecast cools in the evening → not blocked by it', async () => {
    await setFc(h => -10 * h);
    const s = await invRun('inv2');
    assert.ok(!['SKIP inversion_flat', 'SKIP forecast_unavailable'].includes(s.decision), s.decision);
  });
  await reset();
  await scenario('inversion gate: forecast older than 3 h → forecast_unavailable', async () => {
    await setFc(h => -10 * h, new Date(Date.now() - 4 * 3600_000));
    const s = await invRun('inv3');
    assert.equal(s.decision, 'SKIP forecast_unavailable');
  });
  await sql`DELETE FROM sv2_forecast WHERE icao = 'ZBAA'`;
  await scenario('upper neighbour at 0.12 before 15:00 → next_bracket_high', async () => {
    const s = await processCity(city('Beijing'), feed(bj, { 8: 0.02, 9: 0.88, 10: 0.12 }, R + 180), { ...clkBeijing, hour: 14, minutes: 870 }, p, 'sim-bj-nb', R + 180);
    assert.equal(s.decision, 'SKIP next_bracket_high');
  });
  await scenario('leader falling 0.92 → 0.89 → falling_knife', async () => {
    const s = await processCity(city('Beijing'), feed(bj, { ...calm, 9: [0.92, 0.92, 0.91, 0.90, 0.90, 0.89] }, R + 180), clkBeijing, p, 'sim-bj-knife', R + 180);
    assert.equal(s.decision, 'SKIP falling_knife');
  });
  await scenario('ask 0.95 → ask_band', async () => {
    const s = await processCity(city('Beijing'), feed(bj, { ...calm, 9: 0.95 }, R + 180), clkBeijing, p, 'sim-bj-band', R + 180);
    assert.equal(s.decision, 'SKIP ask_band');
  });
  await scenario('pre-publication race (all brackets): gap narrow + rising peer → blocked', async () => {
    const rows = feed(bj, { 8: [0.30, 0.31, 0.32, 0.33, 0.34, 0.35], 9: 0.38, 10: 0.05 }, T + 20 * 60);
    const r = prePublicationRace(rows, hist, p);
    assert.equal(r.blocked, true); assert.equal(r.why, 'leader_gap_narrow');
  });
  await scenario('daily loss −5 reached (settled today) → risk_stopped', async () => {
    await sql`INSERT INTO sv2_positions (instance, dry_run, city, ymd, event_slug, condition_id, token_id, temp_label, entry_price, shares, cost,
      status, result, resolved_at, pnl) VALUES ('test-bs', true, 'Beijing', '2026-01-01', 'sim', 'sim', 'sim', 'x', 0.9, 5, 4.5, 'resolved', 'loss', now(), -5)`;
    const s = await processCity(city('Beijing'), feed(bj, calm, R + 180), clkBeijing, p, 'sim-bj-risk', R + 180);
    assert.equal(s.decision, 'SKIP risk_stopped');
  });
} finally {
  await sql`DELETE FROM sv2_positions WHERE instance = 'test-bs'`;
  await sql`DELETE FROM sv2_decisions WHERE instance = 'test-bs'`;
  await sql`DELETE FROM sv2_forecast WHERE icao = 'ZBAA'`;   // synthetic rows of the inversion scenarios (ZBAA has no live gate)
  await sql`DELETE FROM sv2_collapses WHERE instance = 'test-bs'`;
  console.log(results.join('\n'));
  await closeDb();
  process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
}
