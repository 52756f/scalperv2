#!/usr/bin/env node
// Backtest of two strategy ideas on recorded Polymarket temperature ladders (xai_scalper_market_snapshots, Nov 2026,
// 27 cities) with resolved winners from sv2_research_outcomes.
//  A) Calibration: for cheap / edge brackets — how often does a bracket bought at ask X actually win (by phase)?
//  B) Buy on the day before (D-1, from 12:00 local) and place a take-profit sell; else hold to resolution.
// Read-only. Prices: buy at best ask, take-profit filled when a later best bid reaches the target (fees ignored).
import { sql, closeDb } from '../lib/db.mjs';

const TZ = { Wuhan: 'Asia/Shanghai', Chengdu: 'Asia/Shanghai', Chongqing: 'Asia/Shanghai', Shenzhen: 'Asia/Shanghai', Beijing: 'Asia/Shanghai',
  Shanghai: 'Asia/Shanghai', Taipei: 'Asia/Taipei', Ankara: 'Europe/Istanbul', Istanbul: 'Europe/Istanbul', 'Tel Aviv': 'Asia/Jerusalem',
  Tokyo: 'Asia/Tokyo', Warsaw: 'Europe/Warsaw', Amsterdam: 'Europe/Amsterdam', 'Buenos Aires': 'America/Argentina/Buenos_Aires',
  Busan: 'Asia/Seoul', Seoul: 'Asia/Seoul', Jeddah: 'Asia/Riyadh', Karachi: 'Asia/Karachi', London: 'Europe/London', Lucknow: 'Asia/Kolkata',
  Madrid: 'Europe/Madrid', Manila: 'Asia/Manila', Milan: 'Europe/Rome', Singapore: 'Asia/Singapore', Paris: 'Europe/Paris',
  Munich: 'Europe/Berlin', Helsinki: 'Europe/Helsinki' };
const localParts = (tz, d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
};
const phaseOf = (dayOff, h) => dayOff === -1 ? (h < 13 ? 'D-1 09–13' : 'D-1 13–19') : dayOff === 0 ? (h < 12 ? 'D 09–12' : h < 15 ? 'D 12–15' : 'D 15–19') : null;
const PHASES = ['D-1 09–13', 'D-1 13–19', 'D 09–12', 'D 12–15', 'D 15–19'];
const BANDS = [[0.005, 0.02], [0.02, 0.05], [0.05, 0.10], [0.10, 0.20], [0.20, 0.35], [0.35, 0.50], [0.50, 0.70], [0.70, 0.87], [0.87, 1.0]];
const band = a => BANDS.find(([lo, hi]) => a >= lo && a < hi);
const bl = b => `${Math.round(b[0] * 100)}–${Math.round(b[1] * 100)} ¢`;

const outcomes = new Map((await sql`SELECT event_slug, winner_temp, winner_kind FROM sv2_research_outcomes WHERE winner_temp IS NOT NULL`).map(o => [o.event_slug, o]));
const cities = Object.keys(TZ);
const events = new Map();   // slug → { city, date, samples: [{ts, phase, day, h, br:[{t,k,a,b,bd,ad}]}] }
for (const city of cities) {
  const rows = await sql`SELECT DISTINCT ON (event_slug, floor(extract(epoch FROM captured_at) / 1800)) event_slug, market_date, captured_at,
      (SELECT jsonb_agg(jsonb_build_object('t', x->'temp_c', 'k', x->'bracket_kind', 'a', x->'best_ask', 'b', x->'best_bid', 'bd', x->'bid_depth_l1', 'ad', x->'ask_depth_l1'))
         FROM jsonb_array_elements(snapshot->'brackets') x) AS br
    FROM xai_scalper_market_snapshots WHERE city = ${city} AND event_slug IS NOT NULL
    ORDER BY event_slug, floor(extract(epoch FROM captured_at) / 1800), captured_at DESC`;
  for (const r of rows) {
    if (!outcomes.has(r.event_slug) || !r.br) continue;
    const md = r.market_date.toISOString().slice(0, 10), lp = localParts(TZ[city], r.captured_at);
    const dayOff = Math.round((Date.parse(lp.ymd) - Date.parse(md)) / 86400000), phase = phaseOf(dayOff, lp.hour);
    if (!phase) continue;
    const ev = events.get(r.event_slug) ?? { city, date: md, samples: [] };
    ev.samples.push({ ts: r.captured_at.getTime(), phase, dayOff, h: lp.hour, br: r.br.filter(x => x.t != null) });
    events.set(r.event_slug, ev);
  }
}
for (const ev of events.values()) ev.samples.sort((a, b) => a.ts - b.ts);
const won = (slug, br) => outcomes.get(slug).winner_temp === br.t;
console.log(`events with outcome and samples: ${events.size}`);

// A) calibration: first sample per (event, bracket, phase) with an ask.
const cal = new Map();   // key phase|kindGroup|band → {n, wins, sumAsk}
const add = (k, w, a) => { const c = cal.get(k) ?? { n: 0, wins: 0, sumAsk: 0 }; c.n++; c.wins += w; c.sumAsk += a; cal.set(k, c); };
for (const [slug, ev] of events) for (const ph of PHASES) {
  const s = ev.samples.find(x => x.phase === ph); if (!s) continue;
  for (const b of s.br) {
    const a = Number(b.a); if (!(a > 0) || !band(a)) continue;
    const g = b.k === 'exact' ? 'innen' : 'Rand';
    add(`${ph}|${g}|${bl(band(a))}`, won(slug, b) ? 1 : 0, a);
    add(`${ph}|alle|${bl(band(a))}`, won(slug, b) ? 1 : 0, a);
  }
}
console.log('\n=== A) Kalibrierung: Kauf zum Ask — Trefferquote vs. Preis (EV je Share = Treffer − Ø Ask) ===');
for (const g of ['alle', 'Rand', 'innen']) {
  console.log(`\n-- ${g === 'Rand' ? 'Randstufen (oder darunter / oder höher)' : g === 'innen' ? 'innere Stufen' : 'alle Stufen'} --`);
  console.log('Phase        Band       n     Treffer  Ø Ask   Quote   EV/Share  ROI');
  for (const ph of PHASES) for (const b of BANDS) {
    const c = cal.get(`${ph}|${g}|${bl(b)}`); if (!c || c.n < 10) continue;
    const hit = c.wins / c.n, avg = c.sumAsk / c.n;
    console.log(`${ph.padEnd(12)} ${bl(b).padEnd(9)} ${String(c.n).padStart(5)} ${String(c.wins).padStart(6)}   ${avg.toFixed(3)}  ${(hit * 100).toFixed(1).padStart(5)} %  ${(hit - avg >= 0 ? '+' : '') + (hit - avg).toFixed(3)}   ${((hit / avg - 1) * 100).toFixed(0).padStart(5)} %`);
  }
}

// B) buy D-1 from 12:00 local, take profit; else hold.
const TARGETS = [['+5 ¢', e => e + 0.05], ['+10 ¢', e => e + 0.10], ['×1,5', e => e * 1.5], ['×2', e => e * 2], ['halten', () => Infinity]];
const ENTRY = [[0.02, 0.05], [0.05, 0.10], [0.10, 0.20], [0.20, 0.35], [0.35, 0.50], [0.50, 0.70]];
console.log('\n=== B) Kauf am Vortag ab 12:00 Ortszeit, Take-Profit-Verkauf (sonst halten bis Auflösung), Gewinn je Share ===');
console.log('Einstieg    Ziel     n    TP erreicht  dann gew.  Ø Gewinn/Share  ROI    (Rand-Anteil)');
for (const eb of ENTRY) for (const [name, tgt] of TARGETS) {
  let n = 0, tp = 0, pnl = 0, cost = 0, winsHeld = 0, edge = 0;
  for (const [slug, ev] of events) {
    const iEntry = ev.samples.findIndex(x => x.dayOff === -1 && x.h >= 12); if (iEntry < 0) continue;
    for (const b of ev.samples[iEntry].br) {
      const e = Number(b.a); if (!(e >= eb[0] && e < eb[1]) || Number(b.ad ?? 0) < 5) continue;
      n++; cost += e; if (b.k !== 'exact') edge++;
      const target = Math.min(tgt(e), 0.99);
      const hit = ev.samples.slice(iEntry + 1).some(s => { const x = s.br.find(y => y.t === b.t); return x && Number(x.b) >= target - 1e-9; });
      if (hit) { tp++; pnl += target - e; } else { const w = won(slug, b); winsHeld += w ? 1 : 0; pnl += (w ? 1 : 0) - e; }
    }
  }
  if (n < 10) continue;
  console.log(`${bl(eb).padEnd(10)} ${name.padEnd(7)} ${String(n).padStart(4)}   ${(tp / n * 100).toFixed(0).padStart(4)} %       ${String(winsHeld).padStart(4)}      ${(pnl / n >= 0 ? '+' : '') + (pnl / n).toFixed(3)}        ${((pnl / cost) * 100).toFixed(0).padStart(4)} %   ${(edge / n * 100).toFixed(0)} %`);
}
await closeDb();
