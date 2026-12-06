// Research (read-only): would a "flat day" filter have avoided losses like Munich -3°C on 2026-12-06?
// Day max = max METAR temp of the local day. A buy at time t takes the running max; it wins when nothing higher comes later.
// Usage: node --env-file=.env research/flat-day.mjs 11,12,1,2   (months). Uses sv2_research_metar (IEM 2018–2026).
// Filters at t: drop = current temp ≤ running max − 1; range = day so far spans ≥ 2 °C; flat4h = last 4 h all at the running max.
import { sql, closeDb } from '../lib/db.mjs';
const CITIES = [['Munich', 'EDDM', 'Europe/Berlin', 840, 1020], ['Paris', 'LFPB', 'Europe/Paris', 840, 1020], ['Milan', 'LIMC', 'Europe/Rome', 810, 990],
  ['Beijing', 'ZBAA', 'Asia/Shanghai', 847, 1020], ['Shanghai', 'ZSPD', 'Asia/Shanghai', 690, 840], ['Buenos Aires', 'SAEZ', 'America/Argentina/Buenos_Aires', 900, 1080]];
const MONTHS = new Set((process.argv[2] ?? '11,12,1,2').split(',').map(Number)), PRICE = 0.93;
const pnl = (w, l) => w * (1 - PRICE) / PRICE - l;          // per $ staked: win +7.5 %, loss −100 %
for (const [city, icao, tz, start, end] of CITIES) {
  const rows = await sql`SELECT obs_time, temp_c FROM sv2_research_metar WHERE icao = ${icao} AND temp_c IS NOT NULL ORDER BY obs_time`;
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const days = new Map();
  for (const r of rows) {
    const p = Object.fromEntries(fmt.formatToParts(r.obs_time).map(x => [x.type, x.value]));
    if (!MONTHS.has(+p.month)) continue;
    const d = `${p.year}-${p.month}-${p.day}`;
    (days.get(d) ?? days.set(d, []).get(d)).push({ min: +p.hour * 60 + +p.minute, t: Number(r.temp_c) });
  }
  const res = {};
  const add = (k, win) => { const x = res[k] ??= { n: 0, w: 0 }; x.n++; if (win) x.w++; };
  for (const [, obs] of days) {
    if (obs.length < 30) continue;                           // incomplete day
    const dayMax = Math.max(...obs.map(o => o.t));
    for (const [label, at] of [['Start', start], ['Mitte', (start + end) / 2], ['Ende', end]]) {
      const seen = obs.filter(o => o.min <= at); if (seen.length < 10) continue;
      const M = Math.max(...seen.map(o => o.t)), cur = seen.at(-1).t, win = M === dayMax;
      const range = M - Math.min(...seen.filter(o => o.min >= 360).map(o => o.t));   // since 06:00
      const flat4h = seen.filter(o => o.min >= at - 240).every(o => o.t === M);
      add(`${label}|alle`, win);
      if (cur <= M - 1) add(`${label}|drop`, win);
      if (range >= 2) add(`${label}|range`, win);
      if (!flat4h) add(`${label}|nichtflach`, win);
      if (flat4h) add(`${label}|flach`, win);
    }
  }
  console.log(`\n${city} (${icao}), Monate ${[...MONTHS]}`);
  for (const label of ['Start', 'Mitte', 'Ende']) {
    const all = res[`${label}|alle`]; if (!all) continue;
    const line = k => { const x = res[`${label}|${k}`] ?? { n: 0, w: 0 }; return `${k} ${x.n}/${all.n} Tage, Treffer ${(100 * x.w / Math.max(1, x.n)).toFixed(1)} %, Ertrag ${(100 * pnl(x.w, x.n - x.w) / Math.max(1, x.n)).toFixed(1)} %/Kauf`; };
    console.log(`  ${label}: ${['alle', 'flach', 'nichtflach', 'drop', 'range'].map(line).join(' | ')}`);
  }
}
await closeDb();
