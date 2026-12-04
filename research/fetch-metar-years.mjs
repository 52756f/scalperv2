#!/usr/bin/env node
// Multi-year METAR history from the IEM ASOS archive → sv2_research_metar. Usage: node research/fetch-metar-years.mjs ZBAA,ZSPD 2018 2026
import { sql, closeDb } from '../lib/db.mjs';
const [stations, y1, y2] = [process.argv[2].split(','), Number(process.argv[3]), Number(process.argv[4])];
for (const icao of stations) for (let y = y1; y <= y2; y++) {
  const url = `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?station=${icao}&data=metar&year1=${y}&month1=1&day1=1&year2=${y + 1}&month2=1&day2=1&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&direct=no&report_type=3&report_type=4`;
  let txt;
  for (let i = 0; i < 3 && !txt; i++) txt = await fetch(url, { signal: AbortSignal.timeout(300_000) }).then(r => r.ok ? r.text() : null).catch(() => null);
  if (!txt) { console.log(icao, y, 'FAILED'); continue; }
  const rows = [];
  for (const line of txt.split('\n').slice(1)) {
    const parts = line.split(','); const valid = parts[1], raw = parts.slice(2).join(',');
    if (!valid || !raw) continue;
    const m = /\s(M?\d{2})\/(M?\d{2})?(\s|$)/.exec(raw);
    rows.push({ icao, obs_time: new Date(valid.replace(' ', 'T') + ':00Z'), temp_c: m ? (m[1][0] === 'M' ? -Number(m[1].slice(1)) : Number(m[1])) : null, raw: raw.trim() });
  }
  for (let i = 0; i < rows.length; i += 1000) await sql`INSERT INTO sv2_research_metar ${sql(rows.slice(i, i + 1000))} ON CONFLICT DO NOTHING`;
  console.log(icao, y, rows.length);
  await new Promise(r => setTimeout(r, 2000));
}
await closeDb();
