#!/usr/bin/env node
// When is the day's maximum settled? From multi-year METAR history (sv2_research_metar, whole °C as in the report body):
// per local half-hour, share of days whose running max at that time already equals the final day max ("max reached"),
// and share where it still rises by ≥ 1 °C later. Used to set entry windows per season (2026-12-06).
// Usage: node --env-file=.env research/max-timing.mjs ICAO:Timezone[,ICAO:Timezone…] months(e.g. 12,1) [from=8] [to=19]
import { sql, closeDb } from '../lib/db.mjs';

const stations = process.argv[2].split(',').map(s => { const [icao, tz] = s.split(':'); return { icao, tz }; });
const months = process.argv[3].split(',').map(Number);
const FROM = Number(process.argv[4] ?? 8), TO = Number(process.argv[5] ?? 19);
const slots = []; for (let m = FROM * 60; m <= TO * 60; m += 30) slots.push(m);
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

for (const { icao, tz } of stations) {
  // Routine reports only (no SPECI), local date/time, years before 2026.
  const rows = await sql`SELECT (obs_time AT TIME ZONE ${tz})::date AS d,
      extract(hour FROM obs_time AT TIME ZONE ${tz})::int * 60 + extract(minute FROM obs_time AT TIME ZONE ${tz})::int AS mins, temp_c
    FROM sv2_research_metar WHERE icao = ${icao} AND temp_c IS NOT NULL AND raw NOT LIKE 'SPECI%'
      AND extract(month FROM obs_time AT TIME ZONE ${tz})::int = ANY(${months}) AND obs_time < '2026-01-01'
    ORDER BY obs_time`;
  const days = new Map();
  for (const r of rows) { const k = String(r.d); (days.get(k) ?? days.set(k, []).get(k)).push(r); }
  const good = [...days.values()].filter(l => l.length >= 20);            // skip days with large gaps
  const out = {};
  for (const s of slots) {
    let reached = 0, rise2 = 0, n = 0;
    for (const l of good) {
      const final = Math.max(...l.map(x => x.temp_c));
      const sofar = l.filter(x => x.mins <= s).map(x => x.temp_c);
      if (!sofar.length) continue;
      const m = Math.max(...sofar); n++;
      if (m >= final) reached++;
      if (final - m >= 2) rise2++;
    }
    out[hhmm(s)] = { 'Max erreicht': n ? (100 * reached / n).toFixed(0) + ' %' : '-', 'steigt noch ≥ 2 °C': n ? (100 * rise2 / n).toFixed(0) + ' %' : '-' };
  }
  console.log(`\n${icao} (${tz}), Monate ${months.join('/')}, ${good.length} Tage`);
  console.table(out);
}
await closeDb();
