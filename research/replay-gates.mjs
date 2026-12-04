#!/usr/bin/env node
// Replays the V2 gate chain on recorded ladders (xai_scalper_market_snapshots, day D, ~1 sample/min) for all cities,
// using the same knife / pre-publication code as the live worker. Shows how much each gate adds.
// Variants (first moment per event where all its gates pass → paper buy 5 @ ask rounded up to the cent):
//   V0 band 0.87–0.93 + unique leader + depth ≥ 5           V1 V0 + knife gate
//   V2 V1 + METAR (fresh report, no contradiction)          V3 V2 + hard block (obs → publication)
//   V4 V3 + pre-publication race (= full V2 chain)          V5 V0 + METAR + timing (no knife)
// Entry window: Beijing/Shanghai instance windows; other cities old default = seasonal peak hour ± 2 h.
// Assumption: publication = observation + 5.5 min (measured for ZBAA/ZSPD; not stored historically).
import { sql, closeDb } from '../lib/db.mjs';
import { History } from '../lib/history.mjs';
import { knifeGate, prePublicationRace } from '../lib/knife.mjs';
import { localClock } from '../lib/clock.mjs';

const PUB_DELAY = 5.5 * 60, onlyCity = process.argv[2] ?? null;
const [{ params: p }] = await sql`SELECT params FROM sv2_instances WHERE name = 'beijing-shanghai'`;
const cfg = await sql`SELECT document->>'label' AS city, document->'station'->>'icao' AS icao, document->>'timezone' AS tz,
    coalesce((document->'schedule'->'seasonal_peak_hours'->>'11')::int, (document->'schedule'->>'peak_hour')::int) AS peak
  FROM xai_scalper_config_current WHERE scope = 'city'`;
const WIN = { Beijing: [847, 1020], Shanghai: [690, 840] };
const outcomes = new Map((await sql`SELECT event_slug, winner_temp FROM sv2_research_outcomes WHERE winner_temp IS NOT NULL`).map(o => [o.event_slug, o.winner_temp]));
const VARIANTS = ['V0', 'V1', 'V2', 'V3', 'V4', 'V5'];
const LABEL = { V0: 'nur Band + Führer + Tiefe', V1: '+ Knife-Gate', V2: '+ METAR (aktuell, kein Widerspruch)', V3: '+ harte Sperre Messung→Meldung',
  V4: '+ Vor-Meldung-Prüfung (= volle V2-Kette)', V5: 'Band + METAR + Zeitfenster, ohne Knife' };
const trades = [];

for (const c of cfg) {
  if (onlyCity && c.city !== onlyCity) continue;
  const win = WIN[c.city] ?? [(c.peak - 2) * 60, (c.peak + 2) * 60];
  const metars = (await sql`SELECT obs_time, temp_c FROM sv2_research_metar WHERE icao = ${c.icao} AND temp_c IS NOT NULL ORDER BY obs_time`)
    .map(m => ({ ts: m.obs_time.getTime() / 1000, temp: m.temp_c, ymd: localClock(c.tz, m.obs_time.getTime()).ymd }));
  const routine = metars.filter(m => [0, 20, 30, 50].includes(new Date(m.ts * 1000).getUTCMinutes()));
  const events = await sql`SELECT DISTINCT event_slug, market_date FROM xai_scalper_market_snapshots WHERE city = ${c.city} AND event_slug IS NOT NULL`;
  for (const ev of events) {
    const winner = outcomes.get(ev.event_slug); if (winner == null) continue;
    const ymd = ev.market_date.toISOString().slice(0, 10);
    const snaps = await sql`SELECT captured_at,
        (SELECT jsonb_agg(jsonb_build_object('t', x->'temp_c', 'k', x->'bracket_kind', 'a', x->'best_ask', 'b', x->'best_bid',
           'd', coalesce(x->'ask_depth_window', x->'ask_depth_l1'))) FROM jsonb_array_elements(snapshot->'brackets') x) AS br
      FROM xai_scalper_market_snapshots WHERE event_slug = ${ev.event_slug} AND captured_at >= ${ymd}::date - interval '1 day' ORDER BY captured_at`;
    const hist = new History(), key = `${c.city}/${ymd}`, open = {};
    for (const s of snaps) {
      const ts = s.captured_at.getTime() / 1000, clk = localClock(c.tz, ts * 1000);
      if (clk.ymd !== ymd || !s.br) continue;
      const rows = s.br.filter(x => x.t != null).map(x => ({ token_id: `${ev.event_slug}|${x.t}`, label: `${x.t}°C`, temp: Number(x.t), kind: x.k,
        ask: x.a == null ? null : Number(x.a), bid: x.b == null ? null : Number(x.b), depth: Number(x.d ?? 0) }));
      for (const r of rows) hist.record(r.token_id, r, ts);
      hist.recordFlow(key, rows, ts);
      hist.pending.length = 0; hist.pendingFlow.length = 0;
      // Exit tracking for open variant positions: (a) ask ≤ trigger → bid; (b) published METAR day max above an exact/below bracket → bid.
      const pubMax = Math.max(-99, ...metars.filter(m => m.ymd === ymd && m.ts <= ts - PUB_DELAY).map(m => m.temp));
      for (const v of VARIANTS) {
        const o = open[v]; if (!o) continue;
        const r = rows.find(x => x.temp === o.temp);
        if (o.exit == null && r?.ask != null && r.ask <= p.exit_trigger_price && r.bid != null) o.exit = r.bid;
        if (o.exitMetar == null && (o.kind === 'exact' || o.kind === 'below') && pubMax > o.temp) o.exitMetar = r?.bid ?? 0;
      }
      if (clk.minutes < win[0] || clk.minutes >= win[1]) continue;
      if (VARIANTS.every(v => open[v])) continue;
      // Gates
      const priced = rows.filter(r => r.ask != null); if (!priced.length) continue;
      const top = Math.max(...priced.map(r => r.ask)), leaders = priced.filter(r => Math.abs(r.ask - top) < 1e-12);
      if (leaders.length !== 1) continue;
      const L = leaders[0];
      const g0 = L.ask >= p.ask_min && L.ask <= p.ask_max && L.depth >= p.min_ask_depth;
      if (!g0) continue;
      const kn = knifeGate(L, rows, hist, p, key, clk.hour).pass;
      const day = metars.filter(m => m.ymd === ymd && m.ts <= ts - PUB_DELAY);   // only reports already public
      const last = day.at(-1), maxC = day.length ? Math.max(...day.map(m => m.temp)) : null;
      const metarOk = !!last && ts - last.ts <= p.metar_max_age_min * 60 && !((L.kind === 'exact' || L.kind === 'below') && maxC > L.temp);
      const prev = routine.filter(m => m.ts <= ts).at(-1), next = routine.find(m => m.ts > ts);
      const hard = prev && ts < prev.ts + PUB_DELAY + p.metar_hard_after_receipt_secs;
      const post = prev && !hard && ts < prev.ts + PUB_DELAY + p.metar_hard_after_receipt_secs + p.metar_post_min * 60;
      const pre = !hard && !post && next && next.ts - ts <= p.metar_pre_min * 60;
      const race = pre && prePublicationRace(rows, hist, p).blocked;
      const phase = hard ? 'hard' : post ? 'post' : pre ? 'pre' : 'free';
      const pass = { V0: true, V1: kn, V2: kn && metarOk, V3: kn && metarOk && !hard, V4: kn && metarOk && !hard && !race, V5: metarOk && !hard && !race };
      for (const v of VARIANTS) if (pass[v] && !open[v])
        open[v] = { v, city: c.city, ymd, temp: L.temp, entry: Math.ceil(L.ask * 100 - 1e-9) / 100, win: L.temp === winner, kind: L.kind, phase, exit: null, exitMetar: null, at: ts };
    }
    for (const o of Object.values(open)) trades.push(o);
  }
}

const pnl = (o, mode) => mode === 'trig' && o.exit != null ? o.exit - o.entry : mode === 'metar' && o.exitMetar != null ? o.exitMetar - o.entry : (o.win ? 1 : 0) - o.entry;
console.log(`Replay: ${new Set(trades.map(t => t.city + t.ymd)).size} Stadt-Tage mit mind. einem Kauf. Gewinn je Share (5 Shares = ×5).`);
console.log('Variante                                   Käufe  gewonnen  Quote   Ø Preis  nötig   Gewinn/Share: halten / Exit 0,55 / Exit METAR');
for (const v of VARIANTS) {
  const t = trades.filter(x => x.v === v); if (!t.length) continue;
  const w = t.filter(x => x.win).length, avg = t.reduce((a, x) => a + x.entry, 0) / t.length;
  const h = t.reduce((a, x) => a + pnl(x, 'hold'), 0) / t.length, e = t.reduce((a, x) => a + pnl(x, 'trig'), 0) / t.length, m = t.reduce((a, x) => a + pnl(x, 'metar'), 0) / t.length;
  console.log(`${v} ${LABEL[v].padEnd(40)} ${String(t.length).padStart(5)}  ${String(w).padStart(7)}  ${(w / t.length * 100).toFixed(1).padStart(5)} %  ${avg.toFixed(3)}  ${(avg * 100).toFixed(1)} %   ${[h, e, m].map(x => (x >= 0 ? '+' : '') + x.toFixed(4)).join(' / ')}`);
}
const full = trades.filter(x => x.v === 'V4');
console.log('\nVolle Kette nach METAR-Phase beim Kauf:');
for (const ph of ['pre', 'post', 'free']) { const t = full.filter(x => x.phase === ph); if (t.length) console.log(`  ${ph}: ${t.length} Käufe, ${(t.filter(x => x.win).length / t.length * 100).toFixed(1)} % gewonnen`); }
console.log('\nVolle Kette – Verluste:'); for (const t of full.filter(x => !x.win)) console.log(`  ${t.city} ${t.ymd} ${t.temp}°C @${t.entry} [${t.phase}]${t.exit != null ? ` exit0.55 @${t.exit}` : ''}${t.exitMetar != null ? ` exitMETAR @${t.exitMetar}` : ''}`);
const wrong = full.filter(x => x.win && x.exitMetar != null); console.log(`METAR-Exit bei Gewinnern (sollte 0 sein): ${wrong.length}`);
const ev = full.filter(x => x.exitMetar != null); console.log(`METAR-Exit ausgelöst: ${ev.length} von ${full.length}`);
console.log('\nVolle Kette je Stadt:');
const byCity = {}; for (const t of full) { const x = byCity[t.city] ??= { n: 0, w: 0 }; x.n++; x.w += t.win ? 1 : 0; }
console.log('  ' + Object.entries(byCity).sort((a, b) => b[1].n - a[1].n).map(([c, x]) => `${c} ${x.w}/${x.n}`).join(' · '));
await closeDb();
