#!/usr/bin/env node
// Builds sv2_nowcast for ZBAA/ZSPD (UTC+8) from IEM METAR history, training data strictly before the test period,
// then evaluates on 2026-11-10 … 2026-12-03: calibration of P(no further rise) and the leader bracket in the scalper band.
import { sql, closeDb } from '../lib/db.mjs';
import { dayStates, riseBucket, lookup, loadTable, bracketProb } from '../lib/nowcast.mjs';
// Usage: node research/build-nowcast.mjs [month …]  — default 11 (with test on Nov 10 – Dec 3, 2026). Other months: trained on all
// history up to today, no test (for live use).
const STATIONS = { ZBAA: 'Beijing', ZSPD: 'Shanghai' }, TZ = 480;
const MONTHS = process.argv.slice(2).map(Number).filter(Boolean);
for (const MONTH of MONTHS.length ? MONTHS : [11]) {
const TEST_FROM = MONTH === 11 ? '2026-11-10' : new Date().toISOString().slice(0, 10), EVAL = MONTH === 11;
const WIN = { Beijing: [847, 1020], Shanghai: [690, 840] };

for (const icao of Object.keys(STATIONS)) {
  const obs = (await sql`SELECT extract(epoch FROM obs_time)::float AS ts, temp_c AS temp FROM sv2_research_metar WHERE icao = ${icao} AND temp_c IS NOT NULL ORDER BY obs_time`);
  const days = dayStates(obs, TZ), cnt = new Map();
  for (const [ymd, d] of days) {
    const m = Number(ymd.slice(5, 7));
    if (ymd >= TEST_FROM || !d.complete || Math.min(Math.abs(m - MONTH), 12 - Math.abs(m - MONTH)) > 1) continue;
    for (const x of d.list) {
      const b = riseBucket(d.finalMax - x.M);
      for (const k of [`${x.min}|${x.gap}|${x.trend}`, `${x.min}|${x.gap}|-9`, `${x.min}|-1|-9`]) { const c = cnt.get(k) ?? [0, 0, 0, 0]; c[b]++; cnt.set(k, c); }
    }
  }
  await sql`DELETE FROM sv2_nowcast WHERE icao = ${icao} AND month = ${MONTH}`;
  const rows = [...cnt].map(([k, c]) => { const [slot, gap, trend] = k.split('|').map(Number), n = c.reduce((a, b) => a + b, 0);
    return { icao, month: MONTH, slot, gap, trend, n, p0: c[0] / n, p1: c[1] / n, p2: c[2] / n, p3: c[3] / n }; });
  for (let i = 0; i < rows.length; i += 500) await sql`INSERT INTO sv2_nowcast ${sql(rows.slice(i, i + 500))}`;
  const table = await loadTable(icao, MONTH);

  // Readable excerpt: P(no further rise) by hour, gap 0 (currently at the max), any trend.
  console.log(`\n=== ${STATIONS[icao]} (${icao}), Training Monat ±1, 2018 bis Stichtag = ${[...days].filter(([y, d]) => y < TEST_FROM && d.complete && Math.min(Math.abs(Number(y.slice(5, 7)) - MONTH), 12 - Math.abs(Number(y.slice(5, 7)) - MONTH)) <= 1).length} Tage, Monat ${MONTH} ===`);
  console.log('Ortszeit  P(bleibt) wenn gerade am Max: Trend fallend / gleich / steigend   | wenn 1 °C unter Max | 2 °C unter');
  for (let h = 9; h <= 17; h++) {
    const f = (g, t) => { const r = table.get(`${h * 60}|${g}|${t}`); return r && r.n >= 40 ? `${(r.p0 * 100).toFixed(0).padStart(3)} %` : '  –  '; };
    console.log(`  ${String(h).padStart(2)}:00     ${f(0, -1)} / ${f(0, 0)} / ${f(0, 1)}                         | ${f(1, -9)}            | ${f(2, -9)}`);
  }

  if (!EVAL) continue;
  // Test 1: calibration of P(no further rise) on test days.
  const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
  let brier = 0, nb = 0;
  for (const [ymd, d] of days) {
    if (ymd < TEST_FROM || !d.complete) continue;
    for (const x of d.list) { if (x.min < 540 || x.min > 1080) continue;
      const r = lookup(table, x.min, x.gap, x.trend); if (!r) continue;
      const y = d.finalMax === x.M ? 1 : 0, b = bins[Math.min(9, Math.floor(r.p0 * 10))];
      b.n++; b.p += r.p0; b.y += y; brier += (r.p0 - y) ** 2; nb++; }
  }
  console.log(`Test ${TEST_FROM}…: Kalibrierung P(bleibt), 09–18 Uhr, ${nb} Messungen, Brier ${(brier / nb).toFixed(3)}`);
  console.log('  ' + bins.filter(b => b.n).map(b => `vorh. ${(b.p / b.n * 100).toFixed(0)} % → echt ${(b.y / b.n * 100).toFixed(0)} % (n ${b.n})`).join(' · '));

  // Test 2: market moments with the leader in the scalper band (entry window): model P vs ask vs outcome.
  const city = STATIONS[icao], win = WIN[city];
  const outc = new Map((await sql`SELECT event_slug, winner_temp FROM sv2_research_outcomes WHERE city = ${city} AND winner_temp IS NOT NULL`).map(o => [o.event_slug, o.winner_temp]));
  const snaps = await sql`SELECT DISTINCT ON (event_slug, floor(extract(epoch FROM captured_at) / 600))
      event_slug, market_date, captured_at, (SELECT jsonb_agg(jsonb_build_object('t', x->'temp_c', 'k', x->'bracket_kind', 'a', x->'best_ask')) FROM jsonb_array_elements(snapshot->'brackets') x) br
    FROM xai_scalper_market_snapshots WHERE city = ${city} AND event_slug IS NOT NULL ORDER BY event_slug, floor(extract(epoch FROM captured_at) / 600), captured_at`;
  const obsTs = obs.filter(o => o.ts * 1000 >= Date.parse(TEST_FROM) - 86400000);
  const res = { hi: { n: 0, w: 0 }, mid: { n: 0, w: 0 }, lo: { n: 0, w: 0 } }; let ev = 0;
  for (const s of snaps) {
    const w = outc.get(s.event_slug); if (w == null || !s.br) continue;
    const ts = s.captured_at.getTime() / 1000, loc = new Date((ts + TZ * 60) * 1000), min = loc.getUTCHours() * 60 + loc.getUTCMinutes(), ymd = loc.toISOString().slice(0, 10);
    if (min < win[0] || min >= win[1] || s.market_date.toISOString().slice(0, 10) !== ymd) continue;
    const priced = s.br.filter(b => b.a != null && b.t != null), top = Math.max(...priced.map(b => Number(b.a)));
    const L = priced.filter(b => Number(b.a) === top); if (L.length !== 1 || top < 0.87 || top > 0.93) continue;
    const known = obsTs.filter(o => o.ts <= ts - 330 && new Date((o.ts + TZ * 60) * 1000).toISOString().slice(0, 10) === ymd);
    if (!known.length) continue;
    const st = dayStates(known, TZ).get(ymd); const last = st?.list.at(-1); if (!last) continue;
    const r = lookup(table, last.min, last.gap, last.trend); if (!r) continue;
    const p = bracketProb(r, last.M, Number(L[0].t), L[0].k), g = p >= 0.95 ? 'hi' : p >= 0.90 ? 'mid' : 'lo';
    res[g].n++; res[g].w += Number(L[0].t) === w ? 1 : 0; ev++;
  }
  console.log(`Markt-Momente (alle 10 min) mit Führer 0,87–0,93 im Kauffenster: ${ev}`);
  for (const [g, l] of [['hi', 'Modell ≥ 95 %'], ['mid', 'Modell 90–95 %'], ['lo', 'Modell < 90 %']]) if (res[g].n) console.log(`  ${l}: ${res[g].n} Momente, Führer gewann ${(res[g].w / res[g].n * 100).toFixed(1)} %`);
}
}
await closeDb();
