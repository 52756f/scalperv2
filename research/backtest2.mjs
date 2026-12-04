#!/usr/bin/env node
// Follow-up: (1) scalper band 0.87–0.93 without gates, by phase; (2) selling cheap YES at the best bid (= buying NO).
import { sql, closeDb } from '../lib/db.mjs';
const outcomes = new Map((await sql`SELECT event_slug, winner_temp FROM sv2_research_outcomes WHERE winner_temp IS NOT NULL`).map(o => [o.event_slug, o.winner_temp]));
// Hourly sample per event (UTC hour), brackets flattened.
const rows = await sql`SELECT DISTINCT ON (event_slug, date_trunc('hour', captured_at)) event_slug, market_date, captured_at,
    (SELECT jsonb_agg(jsonb_build_object('t', x->'temp_c', 'k', x->'bracket_kind', 'a', x->'best_ask', 'b', x->'best_bid', 'bd', x->'bid_depth_l1'))
       FROM jsonb_array_elements(snapshot->'brackets') x) AS br
  FROM xai_scalper_market_snapshots WHERE event_slug IS NOT NULL ORDER BY event_slug, date_trunc('hour', captured_at), captured_at DESC`;
const day = r => (r.captured_at.toISOString().slice(0, 10) < r.market_date.toISOString().slice(0, 10)) ? 'D-1' : 'D';
const seen = new Set(), s1 = {}, s2 = {};
for (const r of rows) {
  const w = outcomes.get(r.event_slug); if (w == null || !r.br) continue;
  const d = day(r);
  for (const b of r.br) {
    if (b.t == null) continue;
    const a = Number(b.a), bid = Number(b.b), win = w === b.t ? 1 : 0;
    // (1) first time a bracket is in 0.87–0.93 per event/day
    if (a >= 0.87 && a <= 0.93) { const k = `${r.event_slug}|${b.t}|${d}`; if (!seen.has(k)) { seen.add(k); const x = s1[d] ??= { n: 0, w: 0, s: 0 }; x.n++; x.w += win; x.s += a; } }
    // (2) sell YES at bid (bid size ≥ 5), first time per event/day/bid band
    if (bid > 0 && Number(b.bd ?? 0) >= 5 && bid <= 0.20) {
      const band = bid < 0.02 ? '1–2 ¢' : bid < 0.05 ? '2–5 ¢' : bid < 0.10 ? '5–10 ¢' : '10–20 ¢';
      const k = `S|${r.event_slug}|${b.t}|${d}|${band}`; if (seen.has(k)) continue; seen.add(k);
      const x = s2[`${d} ${band}`] ??= { n: 0, w: 0, s: 0 }; x.n++; x.w += win; x.s += bid;
    }
  }
}
console.log('(1) Scalper-Band 0,87–0,93 ohne Gates (erstes Auftreten je Stufe/Tag):');
for (const [d, x] of Object.entries(s1)) console.log(`  ${d}: n ${x.n}, gewonnen ${(x.w / x.n * 100).toFixed(1)} %, Ø Ask ${(x.s / x.n).toFixed(3)}, EV/Share ${(x.w / x.n - x.s / x.n).toFixed(3)}`);
console.log('(2) Billige Stufe zum Bid VERKAUFEN (= Nein kaufen), EV je Share = Bid − Trefferquote:');
for (const [k, x] of Object.entries(s2).sort()) console.log(`  ${k.padEnd(12)} n ${String(x.n).padStart(4)}, Stufe gewann ${(x.w / x.n * 100).toFixed(1)} %, Ø Bid ${(x.s / x.n).toFixed(3)}, EV/Share ${(x.s / x.n - x.w / x.n >= 0 ? '+' : '') + (x.s / x.n - x.w / x.n).toFixed(3)}, Rendite auf Einsatz (1−Bid) ${(((x.s / x.n - x.w / x.n) / (1 - x.s / x.n)) * 100).toFixed(1)} %`);
await closeDb();
