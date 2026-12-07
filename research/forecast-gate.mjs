#!/usr/bin/env node
// Research (read-only): a forecast gate against "flat days" like Munich 2026-12-06 (inversion, OVC004, −3 all day, one −2 at 17:50).
// Idea: after the peak a normal winter day cools 2–4 °C by evening; on inversion days the forecast stays flat until midnight,
// so the temperature hovers at the rounding edge and any report can still add +1. Feature at buy time t (local):
//   restRise = max(forecast over the hours after t until 23:00) − forecast at t   (≈ 0 or positive = flat / warming)
//   head     = restRise + (current obs − running obs max)                         (how far the rest of the day stays below the max)
// Buy = running obs max at t (whole °C, as the market resolves); win = nothing higher later that day.
// Forecast: Open-Meteo historical-forecast API (best model, stitched short-lead runs ≈ better than what is known live; caveat).
// Usage: node --env-file=.env research/forecast-gate.mjs [months=11,12,1,2] [from=2022-11-01] [to=2026-11-30]
import { sql, closeDb } from '../lib/db.mjs';

const MONTHS = new Set((process.argv[2] ?? '11,12,1,2').split(',').map(Number));
const FROM = process.argv[3] ?? '2022-11-01', TO = process.argv[4] ?? '2026-11-30';
const PRICE = 0.92;
// SOURCE=prev1 → forecast issued the day before (Open-Meteo previous-runs API, from 2024) — worse than what is known live.
const PREV = process.env.SOURCE === 'prev1';
const RULES = { 'rise≥0': x => x.rise >= 0, 'head≥0': x => x.head >= 0, 'head≥-0.5': x => x.head >= -0.5,
  'head≥0+Spanne≤1': x => x.head >= 0 && x.range != null && x.range <= 1 };   // inversion day (Munich 2026-12-06)
const ONLY = process.env.CITY ?? null;
const ST = { EDDM: [48.3538, 11.7861], LFPB: [48.9694, 2.4414], LIMC: [45.6306, 8.7231], ZBAA: [40.0801, 116.5846], ZSPD: [31.1434, 121.8052], SAEZ: [-34.8222, -58.5358] };
const cities = await sql`SELECT city, icao, timezone, entry_start_min, entry_end_min FROM sv2_cities WHERE instance = 'beijing-shanghai' ORDER BY city`;

const BINS = [[-99, -2], [-2, -1.5], [-1.5, -1], [-1, -0.5], [-0.5, 0], [0, 99]];
const binOf = v => BINS.findIndex(([a, b]) => v >= a && v < b);
const fmtBin = ([a, b]) => a === -99 ? `< ${b}` : b === 99 ? `≥ ${a}` : `${a}..${b}`;
const roi = (w, n) => n ? (100 * (w * (1 - PRICE) / PRICE - (n - w)) / n).toFixed(1) : '—';
const all = {};

for (const c of cities) {
  const [lat, lon] = ST[c.icao] ?? [];
  if (lat == null || (ONLY && c.city !== ONLY)) continue;
  const v = PREV ? 'temperature_2m_previous_day1' : 'temperature_2m';
  const url = `https://${PREV ? 'previous-runs-api' : 'historical-forecast-api'}.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${v}&start_date=${FROM}&end_date=${TO}&timezone=${encodeURIComponent(c.timezone)}`;
  const j = await (await fetch(url, { signal: AbortSignal.timeout(60_000) })).json();
  if (!j.hourly) { console.log(c.city, 'forecast error', JSON.stringify(j).slice(0, 200)); continue; }
  const fc = new Map();                                   // 'YYYY-MM-DD' → [24 temps]
  j.hourly.time.forEach((t, i) => { const d = t.slice(0, 10); (fc.get(d) ?? fc.set(d, []).get(d))[+t.slice(11, 13)] = j.hourly[v][i]; });

  const rows = await sql`SELECT to_char(obs_time AT TIME ZONE ${c.timezone}, 'YYYY-MM-DD') d,
      extract(hour FROM obs_time AT TIME ZONE ${c.timezone})::int * 60 + extract(minute FROM obs_time AT TIME ZONE ${c.timezone})::int m, temp_c t
    FROM sv2_research_metar WHERE icao = ${c.icao} AND temp_c IS NOT NULL AND raw NOT LIKE 'SPECI%'
      AND obs_time >= ${FROM}::date - 1 AND obs_time < ${TO}::date + 2 ORDER BY obs_time`;
  const days = new Map();
  for (const r of rows) if (MONTHS.has(+r.d.slice(5, 7))) (days.get(r.d) ?? days.set(r.d, []).get(r.d)).push({ m: r.m, t: Number(r.t) });

  const res = {};
  const add = (k, win) => { const x = res[k] ??= { n: 0, w: 0 }; x.n++; if (win) x.w++; const y = all[k] ??= { n: 0, w: 0 }; y.n++; if (win) y.w++; };
  const examples = [];
  for (const [d, obs] of days) {
    const f = fc.get(d);
    if (obs.length < 30 || !f || f.some(v => v == null)) continue;
    const dayMax = Math.max(...obs.map(o => o.t));
    for (const [label, at] of [['Mitte', (c.entry_start_min + c.entry_end_min) / 2], ['Ende', c.entry_end_min]]) {
      const seen = obs.filter(o => o.m <= at); if (seen.length < 10) continue;
      const M = Math.max(...seen.map(o => o.t)), cur = seen.at(-1).t, win = M === dayMax;
      const h = Math.floor(at / 60), fNow = f[h] + (f[h + 1] - f[h]) * (at % 60) / 60;
      const restRise = Math.max(...f.slice(h + 1)) - fNow;
      const head = restRise + (cur - M);
      const morning = seen.filter(o => o.m >= 360), range = morning.length ? M - Math.min(...morning.map(o => o.t)) : null;
      add(`${label}|alle`, win);
      add(`${label}|rise:${binOf(restRise)}`, win);
      add(`${label}|head:${binOf(head)}`, win);
      for (const [rk, rf] of Object.entries(RULES)) add(`${label}|rule:${rk}:${rf({ rise: restRise, head, range }) ? 'skip' : 'keep'}`, win);
      if (d === '2026-11-30' || (!win && label === 'Ende')) examples.push(`${d} ${label} M=${M} cur=${cur} restRise=${restRise.toFixed(1)} head=${head.toFixed(1)} ${win ? 'WIN' : 'LOSS'}`);
    }
  }
  console.log(`\n${c.city} (${c.icao}) ${FROM}..${TO}, Monate ${[...MONTHS]}`);
  for (const label of ['Mitte', 'Ende']) {
    const a = res[`${label}|alle`]; if (!a) continue;
    console.log(`  ${label}: alle ${a.n} Tage, Treffer ${(100 * a.w / a.n).toFixed(1)} %, Ertrag ${roi(a.w, a.n)} %/Kauf @${PRICE}`);
    for (const feat of ['rise', 'head'])
      console.log(`    ${feat.padEnd(4)} ` + BINS.map((b, i) => { const x = res[`${label}|${feat}:${i}`]; return x ? `[${fmtBin(b)}] ${x.n} ${(100 * x.w / x.n).toFixed(0)}%` : null; }).filter(Boolean).join(' | '));
  }
  for (const label of ['Mitte', 'Ende']) console.log(`  Regeln ${label}: ` + Object.keys(RULES).map(rk => {
    const k = res[`${label}|rule:${rk}:keep`] ?? { n: 0, w: 0 }, s = res[`${label}|rule:${rk}:skip`] ?? { n: 0, w: 0 };
    return `${rk} → behalten ${k.n} (${(100 * k.w / Math.max(1, k.n)).toFixed(1)} %, ${roi(k.w, k.n)} %) / gesperrt ${s.n} (${(100 * s.w / Math.max(1, s.n)).toFixed(0)} %)`;
  }).join(' | '));
  if (process.env.EXAMPLES) console.log(examples.slice(-15).join('\n'));
}
console.log('\nAlle Städte:');
for (const label of ['Mitte', 'Ende']) for (const rk of Object.keys(RULES)) {
  const k = all[`${label}|rule:${rk}:keep`] ?? { n: 0, w: 0 }, s = all[`${label}|rule:${rk}:skip`] ?? { n: 0, w: 0 };
  console.log(`  ${label} ${rk}: behalten ${k.n} (${(100 * k.w / Math.max(1, k.n)).toFixed(1)} %, Ertrag ${roi(k.w, k.n)} %) / gesperrt ${s.n} (${(100 * s.w / Math.max(1, s.n)).toFixed(1)} %)`);
}
for (const label of ['Mitte', 'Ende']) for (const feat of ['rise', 'head'])
  console.log(`  ${label} ${feat.padEnd(4)} ` + BINS.map((b, i) => { const x = all[`${label}|${feat}:${i}`]; return x ? `[${fmtBin(b)}] ${x.n} ${(100 * x.w / x.n).toFixed(1)}%` : null; }).filter(Boolean).join(' | '));
await closeDb();
