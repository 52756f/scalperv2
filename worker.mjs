#!/usr/bin/env node
// scalperv2-worker — weather scalper V2, PAPER MODE ONLY.
// There is deliberately no order code and no key loading in this project yet: it cannot trade.
// Loop: during each city's warm-up + entry window (+2 h after) poll all brackets every poll_secs,
// keep price history, run the gate chain inside the entry window, simulate buys/exits, resolve results.
import { fileURLToPath } from 'node:url';
import { sql, closeDb } from './lib/db.mjs';
import { log, describeError } from './lib/log.mjs';
import { localClock, eventSlug, utcDay, hhmm } from './lib/clock.mjs';
import { fetchLadder, fetchBooks, fetchResult, fetchWinnerLabel } from './lib/polymarket.mjs';
import { fetchMetars, stationStats, metarPhase, dayMax } from './lib/metar.mjs';
import { liveNowcast } from './lib/nowcast.mjs';
import { fetchForecast, dayForecast, inversionCheck } from './lib/forecast.mjs';
import { History } from './lib/history.mjs';
import { knifeGate, prePublicationRace } from './lib/knife.mjs';

const INSTANCE = process.argv[2] ?? 'beijing-shanghai';
const ONCE = process.argv.includes('--once');
let stopping = false;
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { log(`${s}: stopping`); stopping = true; });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const hist = new History();
const ladders = new Map();          // slug → { at, data }
const lastDecision = new Map();     // event slug → { id, reason }
const stats = new Map();            // icao → station stats
let lastMetarAt = 0, lastStatsAt = 0, lastResolveAt = 0, lastPruneAt = 0;
const lastForecastAt = new Map();   // icao → ms of last successful forecast fetch
// Last successful METAR fetch (user decision 2026-12-05): no buy unless it is ≤ METAR_FRESH_MS old, so an outage of
// aviationweather.gov never lets the bot buy without knowing the newest report. Failed fetch → retry after 15 s in a window.
export const metarState = { lastOkAt: 0 };   // exported so test/sim.mjs can set it
const METAR_FRESH_MS = 3 * 60_000, METAR_RETRY_MS = 15_000;

async function loadConfig() {
  const [inst] = await sql`SELECT * FROM sv2_instances WHERE name = ${INSTANCE}`;
  if (!inst) throw new Error(`unknown instance ${INSTANCE}`);
  if (!inst.dry_run) throw new Error('dry_run=false but V2 has no live order code yet — refusing to run');
  const cities = await sql`SELECT * FROM sv2_cities WHERE instance = ${INSTANCE} AND enabled ORDER BY entry_start_min`;
  return { inst, p: inst.params, cities };
}

async function ladder(slug) {
  const c = ladders.get(slug);
  if (c && Date.now() - c.at < 5 * 60_000) return c.data;
  const data = await fetchLadder(slug);
  ladders.set(slug, { at: Date.now(), data });
  return data;
}

// One decision row per run of identical outcomes per event.
async function decide(city, ymd, slug, decision, reason, leader, phase, detail, nowcastP = null) {
  const prev = lastDecision.get(slug);
  const leaderTemp = leader?.label ?? null, leaderAsk = leader?.ask ?? null, ph = phase?.phase ?? null;
  if (prev && prev.reason === reason && prev.decision === decision) {
    await sql`UPDATE sv2_decisions SET last_at = now(), n = n + 1, leader_temp = ${leaderTemp}, leader_ask = ${leaderAsk},
      metar_phase = ${ph}, detail = ${sql.json(detail ?? {})}, nowcast_p = ${nowcastP} WHERE id = ${prev.id}`;
    return;
  }
  const [row] = await sql`INSERT INTO sv2_decisions (instance, city, ymd, event_slug, decision, reason, leader_temp, leader_ask, metar_phase, detail, nowcast_p)
    VALUES (${INSTANCE}, ${city.city}, ${ymd}, ${slug}, ${decision}, ${reason}, ${leaderTemp}, ${leaderAsk}, ${ph}, ${sql.json(detail ?? {})}, ${nowcastP}) RETURNING id`;
  lastDecision.set(slug, { id: row.id, reason, decision });
  if (decision === 'BUY' || !prev) log(`${city.city} ${decision} ${reason}${leader ? ` leader ${leader.label} @${leader.ask}` : ''}${ph ? ` [${ph}]` : ''}`);
}

// Risk numbers (paper positions of this instance). Daily P&L counts by settlement day (exit or resolution, UTC) —
// fixes the old bot, which only counted a loss when the market date equalled today's UTC date.
async function riskState(p) {
  const today = utcDay();
  const [r] = await sql`SELECT
      coalesce(sum(cost) FILTER (WHERE status = 'open'), 0)::float AS exposure,
      count(*) FILTER (WHERE status = 'open')::int AS open_n,
      coalesce(sum(cost) FILTER (WHERE (opened_at AT TIME ZONE 'UTC')::date = ${today}::date), 0)::float AS notional_today,
      coalesce(sum(pnl) FILTER (WHERE (coalesce(exit_at, resolved_at) AT TIME ZONE 'UTC')::date = ${today}::date AND pnl IS NOT NULL), 0)::float AS pnl_today
    FROM sv2_positions WHERE instance = ${INSTANCE} AND dry_run`;
  const stopped = r.pnl_today <= p.daily_loss_cap + 1e-9;
  const room = p.balance_cap_usd + Math.min(r.pnl_today, 0) - r.exposure;
  return { ...r, stopped, room };
}

async function processCity(city, rows, clk, p, slug, ts) {
  const ymd = clk.ymd, eventKey = `${city.city}/${ymd}`;
  const inWindow = clk.minutes >= city.entry_start_min && clk.minutes < city.entry_end_min;
  const st = stats.get(city.icao) ?? { obsMinutes: [0, 30], median: 6, p90: 7 };
  const phase = await metarPhase(city.icao, st, p, ts * 1000);
  const priced = rows.filter(r => r.ask != null);
  const top = priced.length ? Math.max(...priced.map(r => r.ask)) : null;
  const leaders = priced.filter(r => Math.abs(r.ask - top) <= 1e-12);
  const leader = leaders.length === 1 ? leaders[0] : null;

  // Collapse log: a bracket that was ≥ collapse_from_min inside 15 min and is now ≥ collapse_drop lower.
  for (const r of priced) {
    const w = hist.window(r.token_id, p.knife_lookback_secs, ts);
    if (w.length < 2) continue;
    const iMax = w.reduce((bi, s, i) => (s.ask > w[bi].ask ? i : bi), 0), max = w[iMax].ask;
    if (max < p.collapse_from_min || max - r.ask < p.collapse_drop) continue;
    const fallStart = w.slice(iMax + 1).find(s => s.ask <= max - 0.03)?.ts ?? ts;
    const ph = await metarPhase(city.icao, st, p, fallStart * 1000);
    const res = await sql`INSERT INTO sv2_collapses (instance, city, ymd, token_id, temp_label, from_ask, to_ask, started_at, metar_phase, min_from_obs)
      VALUES (${INSTANCE}, ${city.city}, ${ymd}, ${r.token_id}, ${r.label}, ${max}, ${r.ask}, ${new Date(w[iMax].ts * 1000)}, ${ph.phase}, ${ph.minFromObs})
      ON CONFLICT (token_id, started_at) DO UPDATE SET to_ask = LEAST(sv2_collapses.to_ask, EXCLUDED.to_ask)`;
    if (res.count) log(`${city.city} collapse ${r.label} ${max} → ${r.ask} [${ph.phase}, ${ph.minFromObs} min after obs]`);
  }

  // Nowcast (shadow only, user decision 2026-12-04): P(leader wins) from history table + published METARs. Logged, never gates.
  const nc = leader ? await liveNowcast(city.icao, city.timezone, ymd, leader, ts * 1000).catch(() => null) : null;
  const status = { city: city.city, local: hhmm(clk.minutes), ymd, inWindow, window: `${hhmm(city.entry_start_min)}–${hhmm(city.entry_end_min)}`,
    phase: phase.phase, phaseWhy: phase.why ?? null, minFromObs: phase.minFromObs, nextObs: phase.nextObs, station: { icao: city.icao, ...st },
    leader: leader ? { label: leader.label, ask: leader.ask, depth: leader.depth, nowcast: nc } : null, slug };
  if (!inWindow) return { ...status, decision: null };

  const skip = async (reason, detail) => { await decide(city, ymd, slug, 'SKIP', reason, leader, phase, detail, nc?.p ?? null); return { ...status, decision: `SKIP ${reason}` }; };

  // Gate chain (order as in PLAN.md).
  const [done] = await sql`SELECT id FROM sv2_positions WHERE instance = ${INSTANCE} AND city = ${city.city} AND ymd = ${ymd}`;
  if (done) return skip('city_day_done', { position: done.id });
  if (!priced.length) return skip('no_ask');
  if (!leader) return skip('leader_tie', { asks: leaders.map(l => l.label) });
  const askMin = Number(city.ask_min ?? p.ask_min), askMax = Number(city.ask_max ?? p.ask_max);
  if (leader.ask < askMin || leader.ask > askMax) return skip('ask_band', { ask: leader.ask, band: [askMin, askMax] });
  if (!(leader.depth >= p.min_ask_depth)) return skip('thin_book', { depth: leader.depth });
  const kn = knifeGate(leader, rows, hist, p, eventKey, clk.hour);
  if (!kn.pass) return skip(kn.reason, kn.detail);

  if (Date.now() - metarState.lastOkAt > METAR_FRESH_MS)
    return skip('metar_fetch_stale', { last_ok: metarState.lastOkAt ? new Date(metarState.lastOkAt) : null, max_age_s: METAR_FRESH_MS / 1000 });
  const dm = await dayMax(city.icao, city.timezone, ymd);
  if (!dm.lastObs || ts * 1000 - dm.lastObs.getTime() > p.metar_max_age_min * 60_000) return skip('metar_unavailable', { last_obs: dm.lastObs });
  if ((leader.kind === 'exact' || leader.kind === 'below') && dm.maxC != null && dm.maxC > leader.temp)
    return skip('metar_contradiction', { observed_max_c: dm.maxC, bracket: leader.label });
  // "Gefallen" gate (user 2026-12-06 after Munich −3°C lost to a single −2 at 17:50 on a flat, overcast day): buy an exact /
  // "or below" bracket only when the newest report is already ≥ metar_min_drop_c below the day max — the peak is then
  // almost surely over. METAR 2018–2026, Nov–Feb, buy at window end: Munich 93.7 → 97.3 %, Paris 92.5 → 98.0 %,
  // Shanghai 94.0 → 99.6 % hits (research/flat-day.mjs). 0 = off.
  const minDrop = Number(p.metar_min_drop_c ?? 0);
  if (minDrop > 0 && leader.kind !== 'above' && dm.maxC != null && dm.lastC != null && dm.lastC > dm.maxC - minDrop)
    return skip('metar_not_falling', { day_max_c: dm.maxC, last_c: dm.lastC, min_drop_c: minDrop });
  // Inversion gate (user 2026-12-07; Munich −3°C lost 2026-12-06 on a fog/inversion day, −4..−3 all day, one −2 at 17:50):
  // per city (sv2_cities.inversion_gate). No buy when the forecast keeps the rest of the day at the max level (head ≥ 0) and the
  // day range since 06:00 is ≤ inversion_max_range_c. Munich winters 2022–26: such days won only ~70 % (break-even ≈ 92 %);
  // in the Nov 2026 in-band ladders it blocked 1 of 9 wins (research/forecast-gate.mjs, research/forecast-band.mjs).
  if (city.inversion_gate && leader.kind !== 'above') {
    const fc = await dayForecast(city.icao, ymd);
    const maxAgeMin = Number(p.forecast_max_age_min ?? 180);
    if (!fc || Date.now() - fc.fetchedAt.getTime() > maxAgeMin * 60_000)
      return skip('forecast_unavailable', { fetched_at: fc?.fetchedAt ?? null, max_age_min: maxAgeMin });
    const inv = inversionCheck({ temps: fc.temps, minutes: clk.minutes, maxC: dm.maxC, lastC: dm.lastC, min6C: dm.min6C });
    if (inv.head == null) return skip('forecast_unavailable', { why: 'no forecast for the rest of the day' });
    if (inv.head >= 0 && inv.range != null && inv.range <= Number(p.inversion_max_range_c ?? 1))
      return skip('inversion_flat', { ...inv, day_max_c: dm.maxC, last_c: dm.lastC, min6_c: dm.min6C, max_range_c: p.inversion_max_range_c });
  }
  if (phase.phase === 'hard') return skip('metar_hard_block', { why: phase.why, min_from_obs: phase.minFromObs });
  if (phase.phase === 'pre') {
    const race = prePublicationRace(rows, hist, p);
    if (race.blocked) return skip('metar_publication_race', race);
  }

  const risk = await riskState(p);
  const price = Math.ceil(leader.ask * 100 - 1e-9) / 100, shares = p.size_shares, cost = +(price * shares).toFixed(4);
  if (risk.stopped) return skip('risk_stopped', { pnl_today: risk.pnl_today, cap: p.daily_loss_cap });
  if (risk.open_n >= p.max_open_total) return skip('risk_max_open', { open: risk.open_n, cap: p.max_open_total });
  if (risk.notional_today + cost > p.daily_notional_cap + 1e-9) return skip('risk_daily_notional', { notional: risk.notional_today, cost });
  if (cost > risk.room + 1e-9) return skip('risk_balance_cap', { room: risk.room, cost });

  // Paper BUY: FOK at best ask rounded up to the cent, fixed size.
  const gates = { knife: kn.detail, metar: { phase: phase.phase, min_from_obs: phase.minFromObs, day_max_c: dm.maxC, last_c: dm.lastC, min6_c: dm.min6C, published: phase.published ?? null },
    risk, book: { ask: leader.ask, depth: leader.depth, bid: leader.bid } };
  const ins = await sql`INSERT INTO sv2_positions (instance, dry_run, city, ymd, event_slug, market_slug, condition_id, token_id, temp_label, temp_c,
      bracket_kind, entry_price, shares, cost, metar_phase, min_from_obs, gates, nowcast_p, nowcast)
    VALUES (${INSTANCE}, true, ${city.city}, ${ymd}, ${slug}, ${leader.market_slug}, ${leader.condition_id}, ${leader.token_id}, ${leader.label}, ${leader.temp},
      ${leader.kind}, ${price}, ${shares}, ${cost}, ${phase.phase}, ${phase.minFromObs}, ${sql.json(gates)}, ${nc?.p ?? null}, ${nc ? sql.json(nc) : null})
    ON CONFLICT (instance, city, ymd) DO NOTHING RETURNING id`;
  if (!ins.length) return skip('city_day_done');
  await decide(city, ymd, slug, 'BUY', 'paper_buy', leader, phase, { position: ins[0].id, price, shares, cost }, nc?.p ?? null);
  return { ...status, decision: `BUY ${leader.label} @${price}` };
}

// No exit (user decision 2026-12-04): positions are held until resolution. When a leader collapses the price falls faster
// than anyone can sell (replay: exits filled at bids of 0.01–0.37 and made every variant worse) — protection is the entry gates.

async function resolvePositions() {
  for (const pos of await sql`SELECT * FROM sv2_positions WHERE instance = ${INSTANCE} AND resolved_at IS NULL`) {
    const r = await fetchResult(pos.condition_id).catch(() => null);
    if (!r?.winnerToken) continue;
    const win = r.winnerToken === pos.token_id;
    const pnl = pos.status === 'open' ? +((win ? Number(pos.shares) : 0) - Number(pos.cost)).toFixed(4) : pos.pnl;
    // Winning bracket: our own on a win; on a loss read it from the event (filled in later below if not yet resolved there).
    const winner = win ? pos.temp_label : await fetchWinnerLabel(pos.event_slug).catch(() => null);
    await sql`UPDATE sv2_positions SET result = ${win ? 'win' : 'loss'}, resolved_at = now(), pnl = ${pnl}, winner_label = ${winner},
      status = CASE WHEN status = 'open' THEN 'resolved' ELSE status END WHERE id = ${pos.id}`;
    log(`${pos.city} ${pos.ymd.toISOString().slice(0, 10)} ${pos.temp_label}: ${win ? 'WIN' : `LOSS (Sieger ${winner ?? '?'})`} pnl ${pnl}`);
  }
  // Losses whose event winner was not known yet at resolution (last 7 days).
  for (const pos of await sql`SELECT id, event_slug FROM sv2_positions WHERE instance = ${INSTANCE} AND result = 'loss'
      AND winner_label IS NULL AND resolved_at > now() - interval '7 days'`) {
    const winner = await fetchWinnerLabel(pos.event_slug).catch(() => null);
    if (winner) await sql`UPDATE sv2_positions SET winner_label = ${winner} WHERE id = ${pos.id}`;
  }
}

async function cycle() {
  const { inst, p, cities } = await loadConfig();
  const now = Date.now(), ts = now / 1000;
  // Test only: shift the local clock (entry windows / event day) — real time is used for METAR and history.
  const shift = Number(process.env.SV2_CLOCK_SHIFT_MIN ?? 0) * 60_000;
  const view = cities.map(c => ({ c, clk: localClock(c.timezone, now + shift) }));
  const active = view.filter(({ c, clk }) => clk.minutes >= c.entry_start_min - p.warmup_min && clk.minutes < c.entry_end_min + 120);
  const openPos = await sql`SELECT token_id FROM sv2_positions WHERE instance = ${INSTANCE} AND status = 'open'`;

  if (now - lastMetarAt > (active.length ? 60_000 : 600_000)) {
    try { await fetchMetars([...new Set(cities.map(c => c.icao))]); metarState.lastOkAt = Date.now(); lastMetarAt = now; }
    catch (e) {
      log(`metar fetch failed: ${describeError(e)}`);
      // retry soon while a city is active (next attempt after METAR_RETRY_MS instead of a full interval)
      lastMetarAt = active.length ? now - 60_000 + METAR_RETRY_MS : now;
    }
  }
  // Forecast for cities with the inversion gate: hourly while active; a failed fetch is retried after 5 min (gate blocks when stale).
  for (const { c } of active) if (c.inversion_gate && now - (lastForecastAt.get(c.icao) ?? 0) > 3600_000) {
    try { await fetchForecast(c); lastForecastAt.set(c.icao, now); }
    catch (e) { log(`forecast fetch failed ${c.city}: ${describeError(e)}`); lastForecastAt.set(c.icao, now - 3600_000 + 300_000); }
  }
  if (now - lastStatsAt > 600_000) { for (const c of cities) stats.set(c.icao, await stationStats(c.icao)); lastStatsAt = now; }

  const cityStatus = [];
  if (active.length || openPos.length) {
    const events = [];
    for (const { c, clk } of active) {
      const slug = eventSlug(c.slug_key, clk);
      try {
        const lad = await ladder(slug);
        if (!lad.found || !lad.active || lad.closed) { cityStatus.push({ city: c.city, slug, error: lad.found ? 'event_closed' : 'event_not_found' }); continue; }
        events.push({ c, clk, slug, lad });
      } catch (e) {
        cityStatus.push({ city: c.city, slug, error: `ladder: ${e.message}` });
        if (clk.minutes >= c.entry_start_min && clk.minutes < c.entry_end_min) await decide(c, clk.ymd, slug, 'SKIP', 'ladder_error', null, null, { error: e.message });
      }
    }
    const tokens = [...new Set([...events.flatMap(e => e.lad.brackets.map(b => b.token_id)), ...openPos.map(o => o.token_id)])];
    const books = tokens.length ? await fetchBooks(tokens, p.max_slippage) : new Map();
    // Mark open positions with the current book (dashboard shows value = shares × bid).
    for (const o of openPos) {
      const b = books.get(o.token_id);
      if (b) await sql`UPDATE sv2_positions SET last_bid = ${b.bid}, last_ask = ${b.ask}, last_price_at = now()
        WHERE instance = ${INSTANCE} AND status = 'open' AND token_id = ${o.token_id}`;
    }
    for (const e of events) {
      const rows = e.lad.brackets.map(b => ({ ...b, ...(books.get(b.token_id) ?? { ask: null, bid: null, depth: 0 }) }));
      for (const r of rows) hist.record(r.token_id, r, ts);
      hist.recordFlow(`${e.c.city}/${e.clk.ymd}`, rows, ts);
      cityStatus.push(await processCity(e.c, rows, e.clk, p, e.slug, ts));
    }
    await hist.flush();
  }
  for (const { c, clk } of view) if (!cityStatus.some(s => s.city === c.city)) {
    const st = stats.get(c.icao);
    cityStatus.push({ city: c.city, local: hhmm(clk.minutes), ymd: clk.ymd, inWindow: false, window: `${hhmm(c.entry_start_min)}–${hhmm(c.entry_end_min)}`,
      idle: true, station: { icao: c.icao, ...st } });
  }

  if (now - lastResolveAt > 5 * 60_000) { await resolvePositions(); lastResolveAt = now; }
  if (now - lastPruneAt > 3600_000) {
    await sql`DELETE FROM sv2_samples WHERE ts < now() - interval '3 days'`;
    await sql`DELETE FROM sv2_event_flow WHERE ts < now() - interval '3 days'`;
    lastPruneAt = now;
  }
  const risk = await riskState(p);
  await sql`INSERT INTO sv2_status (instance, status) VALUES (${INSTANCE}, ${sql.json({ dry_run: inst.dry_run, label: inst.label, active: active.length > 0,
      poll_secs: active.length ? p.poll_secs : 60, cities: cityStatus, risk })})
    ON CONFLICT (instance) DO UPDATE SET status = EXCLUDED.status, updated_at = now()`;
  return active.length ? p.poll_secs : 60;
}

export { processCity, hist, stats, lastDecision, loadConfig };
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
await hist.load();
log(`scalperv2 worker started: instance ${INSTANCE}, PAPER MODE (no order code)`);
while (!stopping) {
  let wait = 60;
  try { wait = await cycle(); } catch (e) { log(`cycle error: ${describeError(e)}`); wait = 30; }
  if (ONCE) break;
  for (let i = 0; i < wait && !stopping; i++) await sleep(1000);
}
await closeDb();
log('stopped');
}
