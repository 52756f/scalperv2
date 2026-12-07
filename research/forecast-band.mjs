#!/usr/bin/env node
// Research (read-only): does the forecast gate separate winners from losers *inside the buy band*?
// research/forecast-gate.mjs showed that a flat rest-of-day forecast predicts late new maxima — but the market already knows the
// forecast, so in-band moments (0.87–0.93) may be exactly the flat-forecast days. This replays the recorded ladders of the old bot
// (xai_scalper_market_snapshots, 10.–28.11.2026, 27 cities, winners in sv2_research_outcomes): first moment per city-day in the
// window (peak hour ± 2 h; Beijing/Shanghai real windows) where the unique leader (exact/"or below") has ask 0.87–0.93.
//   head = max(forecast, hours after t .. 23) − forecast(t) + (newest METAR − running METAR max)   (as in forecast-gate.mjs)
// Forecast: Open-Meteo historical-forecast API. Usage: node --env-file=.env research/forecast-band.mjs [City]
import { sql, closeDb } from '../lib/db.mjs';
import { localClock } from '../lib/clock.mjs';
const ONLY = process.argv[2] ?? null;   // e.g. Munich

const WIN = { Beijing: [847, 1020], Shanghai: [690, 840], ...(process.env.CUR_WIN ? { Munich: [840, 1020], Paris: [840, 1020], Milan: [810, 990] } : {}) };   // CUR_WIN=1: today's windows
const BINS = [[-99, -1.5], [-1.5, -1], [-1, -0.5], [-0.5, 0], [0, 99]];
const binOf = v => BINS.findIndex(([a, b]) => v >= a && v < b);
const cfg = await sql`SELECT document->>'label' city, document->'station'->>'icao' icao, document->>'timezone' tz,
    (document->'station'->>'latitude')::float lat, (document->'station'->>'longitude')::float lon,
    coalesce((document->'schedule'->'seasonal_peak_hours'->>'11')::int, (document->'schedule'->>'peak_hour')::int) peak
  FROM xai_scalper_config_current WHERE scope = 'city' ORDER BY 1`;
const outcomes = new Map((await sql`SELECT event_slug, winner_temp FROM sv2_research_outcomes WHERE winner_temp IS NOT NULL`).map(o => [o.event_slug, Number(o.winner_temp)]));
const firsts = [], allMoments = BINS.map(() => ({ n: 0, w: 0 }));

for (const c of cfg) {
  if (c.lat == null || (ONLY && c.city !== ONLY)) continue;
  const win = WIN[c.city] ?? [(c.peak - 2) * 60, (c.peak + 2) * 60];
  const j = await (await fetch(`https://historical-forecast-api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}&hourly=temperature_2m&start_date=2026-11-08&end_date=2026-11-30&timezone=${encodeURIComponent(c.tz)}`,
    { signal: AbortSignal.timeout(30_000) })).json();
  if (!j.hourly) { console.log(c.city, 'forecast error'); continue; }
  const fc = new Map(); j.hourly.time.forEach((t, i) => { const d = t.slice(0, 10); (fc.get(d) ?? fc.set(d, []).get(d))[+t.slice(11, 13)] = j.hourly.temperature_2m[i]; });
  const metars = (await sql`SELECT obs_time, temp_c FROM sv2_research_metar WHERE icao = ${c.icao} AND temp_c IS NOT NULL AND raw NOT LIKE 'SPECI%' ORDER BY obs_time`)
    .map(m => ({ ts: m.obs_time.getTime() / 1000, t: Number(m.temp_c), ymd: localClock(c.tz, m.obs_time.getTime()).ymd }));
  const events = await sql`SELECT DISTINCT event_slug, market_date FROM xai_scalper_market_snapshots WHERE city = ${c.city} AND event_slug IS NOT NULL`;
  for (const ev of events) {
    const winner = outcomes.get(ev.event_slug); if (winner == null) continue;
    const ymd = ev.market_date.toISOString().slice(0, 10), f = fc.get(ymd); if (!f || f.some(v => v == null)) continue;
    const snaps = await sql`SELECT captured_at, (SELECT jsonb_agg(jsonb_build_object('t', x->'temp_c', 'k', x->'bracket_kind', 'a', x->'best_ask'))
        FROM jsonb_array_elements(snapshot->'brackets') x) br
      FROM xai_scalper_market_snapshots WHERE event_slug = ${ev.event_slug} AND captured_at >= ${ymd}::date - interval '1 day' ORDER BY captured_at`;
    let first = null;
    for (const s of snaps) {
      const ts = s.captured_at.getTime() / 1000, clk = localClock(c.tz, ts * 1000);
      if (clk.ymd !== ymd || !s.br || clk.minutes < win[0] || clk.minutes >= win[1]) continue;
      const br = s.br.filter(x => x.t != null && x.a != null).map(x => ({ t: Number(x.t), k: x.k, a: Number(x.a) })).sort((a, b) => b.a - a.a);
      const L = br[0]; if (!L || (br[1] && br[1].a === L.a) || L.a < 0.87 || L.a > 0.93 || L.k === 'above') continue;
      const seen = metars.filter(m => m.ymd === ymd && m.ts <= ts - 330); if (!seen.length) continue;
      const M = Math.max(...seen.map(m => m.t)), cur = seen.at(-1).t;
      const h = Math.floor(clk.minutes / 60), fNow = f[h] + (f[h + 1] - f[h]) * (clk.minutes % 60) / 60;
      const head = Math.max(...f.slice(h + 1)) - fNow + (cur - M), w = L.t === winner;
      const morning = seen.filter(m => localClock(c.tz, m.ts * 1000).minutes >= 360);
      const range = morning.length ? M - Math.min(...morning.map(m => m.t)) : null;   // day range since 06:00 local (inversion ≈ ≤ 1)
      const b = allMoments[binOf(head)]; b.n++; if (w) b.w++;
      if (!first) first = { city: c.city, ymd, temp: L.t, ask: L.a, head, range, win: w, hhmm: `${String(h).padStart(2, '0')}:${String(clk.minutes % 60).padStart(2, '0')}` };
    }
    if (first) firsts.push(first);
  }
}
const show = (title, arr) => console.log(`${title}: ` + BINS.map((bn, i) => { const x = arr[i]; return x.n ? `[${bn[0] === -99 ? '<' + bn[1] : bn[1] === 99 ? '≥' + bn[0] : bn[0] + '..' + bn[1]}] ${x.n} ${(100 * x.w / x.n).toFixed(0)}%` : null; }).filter(Boolean).join(' | '));
const fb = BINS.map(() => ({ n: 0, w: 0 })); for (const x of firsts) { const b = fb[binOf(x.head)]; b.n++; if (x.win) b.w++; }
const tot = firsts.length, wins = firsts.filter(x => x.win).length, avgAsk = firsts.reduce((a, x) => a + x.ask, 0) / Math.max(1, tot);
console.log(`Erster Moment im Band je Stadt-Tag: ${tot}, gewonnen ${wins} (${(100 * wins / tot).toFixed(1)} %, Ø Preis ${avgAsk.toFixed(3)})`);
show('  nach head (erster Moment)', fb);
show('  nach head (alle Momente) ', allMoments);
for (const thr of [0, -0.5]) {
  const k = firsts.filter(x => x.head < thr), kw = k.filter(x => x.win).length, pnl = arr => arr.reduce((a, x) => a + (x.win ? 1 - x.ask : -x.ask), 0);
  console.log(`  Gate head ≥ ${thr} sperrt: behalten ${k.length} (${(100 * kw / Math.max(1, k.length)).toFixed(1)} %, PnL/Aktie ${pnl(k).toFixed(2)}) vs. ohne Gate PnL/Aktie ${pnl(firsts).toFixed(2)}`);
}
const inv = x => x.head >= 0 && x.range != null && x.range <= 1;
{ const k = firsts.filter(x => !inv(x)), kw = k.filter(x => x.win).length;
  console.log(`  Gate head ≥ 0 UND Spanne ≤ 1 °C sperrt: ${firsts.length - k.length}, behalten ${k.length} (${(100 * kw / Math.max(1, k.length)).toFixed(1)} %)`); }
console.log('  Tage:', firsts.map(x => `${x.ymd.slice(5)} ${x.hhmm.slice(0, 5)} ${x.temp}° @${x.ask} head ${x.head.toFixed(1)} Spanne ${x.range} ${x.win ? 'W' : 'L'}${inv(x) ? ' GESPERRT' : ''}`).join('\n        '));
console.log('  Verluste:', firsts.filter(x => !x.win).map(x => `${x.city} ${x.ymd.slice(5)} ${x.hhmm} ${x.temp}° @${x.ask} head ${x.head.toFixed(1)}`).join('; '));
await closeDb();
