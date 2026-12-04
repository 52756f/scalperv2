#!/usr/bin/env node
// Fetches the resolved winner bracket of every event in xai_scalper_market_snapshots (public Gamma API, ~3 calls/s).
import { sql, closeDb } from '../lib/db.mjs';
import { parseLabel } from '../lib/polymarket.mjs';
const events = await sql`SELECT DISTINCT s.event_slug, s.city, s.market_date FROM xai_scalper_market_snapshots s
  LEFT JOIN sv2_research_outcomes o ON o.event_slug = s.event_slug WHERE o.event_slug IS NULL AND s.event_slug IS NOT NULL`;
let n = 0, found = 0;
for (const e of events) {
  const r = await fetch(`https://gamma-api.polymarket.com/events/slug/${e.event_slug}`, { signal: AbortSignal.timeout(15000) }).catch(() => null);
  let label = null;
  if (r?.ok) {
    const ev = await r.json();
    const w = (ev.markets ?? []).find(m => { try { return JSON.parse(m.outcomePrices)[0] === '1' && m.closed; } catch { return false; } });
    label = w?.groupItemTitle ?? null;
  }
  const lab = label ? parseLabel(label) : null;
  await sql`INSERT INTO sv2_research_outcomes (event_slug, city, market_date, winner_label, winner_temp, winner_kind)
    VALUES (${e.event_slug}, ${e.city}, ${e.market_date}, ${label}, ${lab?.temp ?? null}, ${lab?.kind ?? null}) ON CONFLICT DO NOTHING`;
  n++; if (label) found++;
  await new Promise(res => setTimeout(res, 350));
}
console.log(`events ${n}, resolved ${found}`);
await closeDb();
