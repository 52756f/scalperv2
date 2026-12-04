#!/usr/bin/env node
// Historical METARs from the IEM ASOS archive (mesonet.agron.iastate.edu) for all old city stations, 8.–30.11.2026.
import { sql, closeDb } from '../lib/db.mjs';
const stations = (await sql`SELECT DISTINCT document->'station'->>'icao' AS icao FROM xai_scalper_config_current WHERE scope = 'city'`).map(r => r.icao).filter(Boolean);
for (const icao of stations) {
  const url = `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?station=${icao}&data=metar&year1=2026&month1=11&day1=8&year2=2026&month2=11&day2=30&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&direct=no&report_type=3&report_type=4`;
  const txt = await (await fetch(url, { signal: AbortSignal.timeout(120_000) })).text();
  const rows = [];
  for (const line of txt.split('\n').slice(1)) {
    const [, valid, raw] = line.split(/,(.+)/s).length ? [null, line.split(',')[1], line.split(',').slice(2).join(',')] : [];
    if (!valid || !raw) continue;
    const m = /\s(M?\d{2})\/(M?\d{2})?(\s|$)/.exec(raw);
    const temp = m ? (m[1].startsWith('M') ? -Number(m[1].slice(1)) : Number(m[1])) : null;
    rows.push({ icao, obs_time: new Date(valid.replace(' ', 'T') + ':00Z'), temp_c: temp, raw: raw.trim() });
  }
  for (let i = 0; i < rows.length; i += 500) await sql`INSERT INTO sv2_research_metar ${sql(rows.slice(i, i + 500))} ON CONFLICT DO NOTHING`;
  console.log(icao, rows.length);
  await new Promise(r => setTimeout(r, 1500));
}
await closeDb();
