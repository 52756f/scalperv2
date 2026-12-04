// Empirical nowcast of the remaining rise of the daily max temperature (see research/build-nowcast.mjs).
import { sql } from './db.mjs';

// Per local day: list of routine observations {min, temp, M (max so far), gap, trend}.
export function dayStates(obs, tzOffsetMin) {
  const days = new Map();
  for (const o of obs) {
    const t = o.ts * 1000 + tzOffsetMin * 60000, d = new Date(t), ymd = d.toISOString().slice(0, 10);
    const min = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (min % 30) continue;
    (days.get(ymd) ?? days.set(ymd, []).get(ymd)).push({ min, temp: o.temp });
  }
  const out = new Map();
  for (const [ymd, list] of days) {
    list.sort((a, b) => a.min - b.min);
    let M = -99; const byMin = new Map(list.map(x => [x.min, x.temp]));
    for (const x of list) { M = Math.max(M, x.temp); x.M = M; x.gap = Math.min(4, M - x.temp);
      const ago = byMin.get(x.min - 60); x.trend = ago == null ? 0 : Math.max(-1, Math.min(1, x.temp - ago)); }
    out.set(ymd, { list, finalMax: M, complete: list.length >= 40 });
  }
  return out;
}

export const riseBucket = r => Math.min(3, r);

// Lookup with fallback (needs n ≥ 40): exact → without trend → without gap.
export function lookup(table, slot, gap, trend) {
  for (const k of [`${slot}|${gap}|${trend}`, `${slot}|${gap}|-9`, `${slot}|-1|-9`]) { const r = table.get(k); if (r && r.n >= 40) return r; }
  return null;
}
export async function loadTable(icao, month) {
  const rows = await sql`SELECT slot, gap, trend, n, p0::float, p1::float, p2::float, p3::float FROM sv2_nowcast WHERE icao = ${icao} AND month = ${month}`;
  return new Map(rows.map(r => [`${r.slot}|${r.gap}|${r.trend}`, r]));
}
// P(bracket wins) given max so far M and rise distribution r.
export function bracketProb(r, M, temp, kind) {
  const p = [r.p0, r.p1, r.p2, r.p3], k = temp - M;
  if (kind === 'exact') return k < 0 ? 0 : k >= 3 ? p[3] * 0.5 : p[k];       // ≥3 lumped: crude
  if (kind === 'below') return k < 0 ? 0 : p.slice(0, Math.min(3, k) + 1).reduce((a, b) => a + b, 0);
  if (kind === 'higher') return k <= 0 ? 1 : p.slice(Math.min(3, k)).reduce((a, b) => a + b, 0);
  return null;
}

// ── Live use (worker, shadow only) ──
const tables = new Map();   // icao|month → { table, at }
const tzOffsetMin = (tz, ms) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric' }).formatToParts(ms).map(x => [x.type, x.value]));
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000) / 60000);
};
// P(bracket wins) now, from published routine METARs of the local day. null if no table / no data.
export async function liveNowcast(icao, tz, ymd, bracket, now = Date.now()) {
  const month = Number(ymd.slice(5, 7)), key = `${icao}|${month}`;
  let t = tables.get(key);
  if (!t || now - t.at > 3600_000) { t = { table: await loadTable(icao, month), at: now }; tables.set(key, t); }
  if (!t.table.size) return null;
  const off = tzOffsetMin(tz, now);
  const rows = await sql`SELECT extract(epoch FROM obs_time)::float AS ts, temp_c AS temp FROM sv2_metar
    WHERE icao = ${icao} AND temp_c IS NOT NULL AND receipt_time IS NOT NULL AND receipt_time <= ${new Date(now)}
      AND obs_time > ${new Date(now - 30 * 3600_000)} ORDER BY obs_time`;
  const st = dayStates(rows.map(r => ({ ts: r.ts, temp: Number(r.temp) })), off).get(ymd);
  const last = st?.list.at(-1); if (!last) return null;
  const r = lookup(t.table, last.min, last.gap, last.trend); if (!r) return null;
  const p = bracketProb(r, last.M, bracket.temp, bracket.kind);
  return p == null ? null : { p: Math.round(p * 1000) / 1000, max_so_far: last.M, temp: last.temp, gap: last.gap, trend: last.trend,
    slot: last.min, n: r.n, rise: [r.p0, r.p1, r.p2, r.p3].map(x => Math.round(x * 1000) / 1000) };
}
