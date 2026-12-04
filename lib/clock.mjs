// Local time helpers (IANA time zones via Intl).
const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];

export function localClock(tz, ms = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const hour = Number(p.hour) % 24, minute = Number(p.minute), second = Number(p.second);
  return { ymd: `${p.year}-${p.month}-${p.day}`, year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour, minute, second, minutes: hour * 60 + minute + second / 60 };
}
// Polymarket slug date part, e.g. "december-5-2026".
export const dateSfx = c => `${MONTHS[c.month - 1]}-${c.day}-${c.year}`;
export const eventSlug = (slugKey, c) => `highest-temperature-in-${slugKey}-on-${dateSfx(c)}`;
export const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
export const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.floor(m % 60)).padStart(2, '0')}`;
