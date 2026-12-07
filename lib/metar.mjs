// METAR (aviationweather.gov): stores reports with receipt time, measures publication delay per station,
// and gives the METAR phase for the timing gate (user decision 2026-12-04):
//   hard = from observation time until public receipt + 60 s → never buy (the value is already known to some)
//   post = the minutes right after publication → preferred buy time
//   pre  = the 15 min before the next observation → block only if the leader wobbles and another bracket rises
//   free = otherwise
import { sql } from './db.mjs';

export async function fetchMetars(icaos) {
  const r = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icaos.join(',')}&format=json&hours=6`,
    { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`aviationweather ${r.status}`);
  const rows = (await r.json()).filter(m => m.obsTime && m.icaoId);
  for (const m of rows) {
    await sql`INSERT INTO sv2_metar (icao, obs_time, receipt_time, report_type, temp_c, raw)
      VALUES (${m.icaoId}, ${new Date(m.obsTime * 1000)}, ${m.receiptTime ? new Date(m.receiptTime) : null}, ${m.metarType ?? null},
              ${m.temp ?? null}, ${m.rawOb ?? null})
      ON CONFLICT (icao, obs_time) DO UPDATE SET receipt_time = COALESCE(sv2_metar.receipt_time, EXCLUDED.receipt_time),
        temp_c = EXCLUDED.temp_c, raw = EXCLUDED.raw, report_type = EXCLUDED.report_type`;
  }
  return rows.length;
}

// Per station: observation minutes and publication delay (minutes) from the last 2 days of routine METARs.
export async function stationStats(icao) {
  const rows = await sql`SELECT obs_time, receipt_time FROM sv2_metar
    WHERE icao = ${icao} AND obs_time > now() - interval '2 days' AND report_type = 'METAR' AND receipt_time IS NOT NULL`;
  const delays = rows.map(r => (r.receipt_time - r.obs_time) / 60000).filter(d => d >= 0 && d < 180).sort((a, b) => a - b);
  const mins = [...new Set(rows.map(r => r.obs_time.getUTCMinutes()))].sort((a, b) => a - b);
  const q = p => delays.length ? delays[Math.floor(p * (delays.length - 1))] : null;
  return { icao, obsMinutes: mins.length ? mins : [0, 30], n: delays.length, median: q(0.5) ?? 6, p90: q(0.9) ?? 7 };
}

// Phase at time `now` for one station. Needs the routine report of the latest observation slot (from the DB).
export async function metarPhase(icao, stats, p, now = Date.now()) {
  const slotsAround = [];
  const h0 = Math.floor(now / 3600_000) * 3600_000;
  for (const h of [h0 - 3600_000, h0, h0 + 3600_000]) for (const m of stats.obsMinutes) slotsAround.push(h + m * 60_000);
  slotsAround.sort((a, b) => a - b);
  const prev = slotsAround.filter(t => t <= now).at(-1);
  const next = slotsAround.find(t => t > now);
  const [rep] = await sql`SELECT receipt_time FROM sv2_metar WHERE icao = ${icao} AND obs_time = ${new Date(prev)}`;
  const minFromObs = (now - prev) / 60000;
  const base = { prevObs: new Date(prev), nextObs: new Date(next), minFromObs: Math.round(minFromObs * 10) / 10 };
  if (!rep?.receipt_time) {
    // Not public yet (or we have not seen it): hard block, but give up waiting after metar_max_wait_min.
    if (minFromObs < p.metar_max_wait_min) return { phase: 'hard', why: 'awaiting_publication', ...base };
  } else {
    const hardEnd = rep.receipt_time.getTime() + p.metar_hard_after_receipt_secs * 1000;
    base.published = rep.receipt_time;
    if (now < hardEnd) return { phase: 'hard', why: 'just_published', ...base };
    if (now < hardEnd + p.metar_post_min * 60_000) return { phase: 'post', ...base };
  }
  if (next - now <= p.metar_pre_min * 60_000) return { phase: 'pre', ...base };
  return { phase: 'free', ...base };
}

// Highest reported temperature (whole °C as in the METAR) of the local day, and age of the newest report.
export async function dayMax(icao, tz, ymd) {
  const [r] = await sql`SELECT max(temp_c) AS max_c, max(obs_time) AS last_obs,
      (array_agg(temp_c ORDER BY obs_time DESC))[1] AS last_c,
      min(temp_c) FILTER (WHERE extract(hour FROM obs_time AT TIME ZONE ${tz}) >= 6) AS min6_c FROM sv2_metar
    WHERE icao = ${icao} AND temp_c IS NOT NULL AND (obs_time AT TIME ZONE ${tz})::date = ${ymd}::date`;
  const n = v => (v == null ? null : Number(v));
  // lastC = newest report, min6C = lowest since 06:00 local (inversion gate)
  return { maxC: n(r?.max_c), lastObs: r?.last_obs ?? null, lastC: n(r?.last_c), min6C: n(r?.min6_c) };
}
