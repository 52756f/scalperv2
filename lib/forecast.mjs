// Hourly temperature forecast (Open-Meteo, free, no key) for the inversion gate (user 2026-12-07, see migration 009).
// Fetched hourly while a city with sv2_cities.inversion_gate is active; stored in sv2_forecast (local day + hour of the city).
import { sql } from './db.mjs';

export async function fetchForecast(city) {
  if (city.lat == null || city.lon == null) throw new Error(`${city.city}: no lat/lon in sv2_cities`);
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${city.lat}&longitude=${city.lon}&hourly=temperature_2m` +
    `&timezone=${encodeURIComponent(city.timezone)}&past_days=1&forecast_days=2`;
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`open-meteo ${r.status}`);
  const j = await r.json();
  const rows = (j.hourly?.time ?? []).map((t, i) => ({ icao: city.icao, ymd: t.slice(0, 10), hour: +t.slice(11, 13), temp_c: j.hourly.temperature_2m[i] }))
    .filter(x => x.temp_c != null);
  if (rows.length < 24) throw new Error(`open-meteo: only ${rows.length} hours`);
  await sql`INSERT INTO sv2_forecast ${sql(rows)} ON CONFLICT (icao, ymd, hour) DO UPDATE SET temp_c = EXCLUDED.temp_c, fetched_at = now()`;
  return rows.length;
}

// Forecast of one local day: temps[0..23] (null when missing) and the oldest fetch time of those hours.
export async function dayForecast(icao, ymd) {
  const rows = await sql`SELECT hour, temp_c, fetched_at FROM sv2_forecast WHERE icao = ${icao} AND ymd = ${ymd}::date ORDER BY hour`;
  if (rows.length < 24) return null;
  const temps = Array(24).fill(null);
  for (const r of rows) temps[r.hour] = Number(r.temp_c);
  return { temps, fetchedAt: new Date(Math.min(...rows.map(r => r.fetched_at.getTime()))) };
}

// Pure: inversion check at local minute `minutes`.
//   head  = max(forecast of the hours after now .. 23) − forecast now + (newest METAR − day max)   → ≥ 0: the rest of the day is
//           forecast to stay as warm as the max level (no evening cooling); research: such days win far less often
//   range = day max − lowest METAR since 06:00 (inversion / fog day ≈ ≤ 1 °C)
export function inversionCheck({ temps, minutes, maxC, lastC, min6C }) {
  const h = Math.floor(minutes / 60);
  if (h >= 23 || temps[h] == null || temps[h + 1] == null) return { head: null, range: null };
  const now = temps[h] + (temps[h + 1] - temps[h]) * (minutes % 60) / 60;
  const rest = temps.slice(h + 1).filter(v => v != null);
  const head = Math.max(...rest) - now + (lastC - maxC);
  const range = min6C == null ? null : maxC - min6C;
  return { head: Math.round(head * 100) / 100, range, fcNow: Math.round(now * 10) / 10, fcRestMax: Math.max(...rest) };
}
