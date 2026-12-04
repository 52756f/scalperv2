// Price history for the knife gate: in memory (ring per token, max 64 samples like the old bot),
// every sample is also written to the DB and reloaded on start, so a restart does not make the gates cold.
import { sql } from './db.mjs';

const MAX = 64;
export class History {
  constructor() { this.rings = new Map(); this.flow = new Map(); this.pending = []; this.pendingFlow = []; }

  async load(minutes = 40) {
    for (const r of await sql`SELECT token_id, ts, ask, depth FROM sv2_samples WHERE ts > now() - make_interval(mins => ${minutes}) ORDER BY ts`)
      this._push(r.token_id, { ts: r.ts.getTime() / 1000, ask: Number(r.ask), depth: Number(r.depth) });
    for (const r of await sql`SELECT event_key, ts, mu, sigma, net_flow FROM sv2_event_flow WHERE ts > now() - make_interval(mins => ${minutes}) ORDER BY ts`)
      this._pushFlow(r.event_key, { ts: r.ts.getTime() / 1000, mu: Number(r.mu), sigma: Number(r.sigma), net_flow: Number(r.net_flow) });
  }
  _push(tid, s) { const ring = this.rings.get(tid) ?? []; ring.push(s); while (ring.length > MAX) ring.shift(); this.rings.set(tid, ring); }
  _pushFlow(k, s) { const ring = this.flow.get(k) ?? []; ring.push(s); while (ring.length > MAX) ring.shift(); this.flow.set(k, ring); }

  record(tid, { ask, bid, depth }, ts) {
    if (ask == null) return;
    this._push(tid, { ts, ask, depth });
    this.pending.push({ token_id: tid, ts: new Date(ts * 1000), ask, bid, depth });
  }
  samples(tid) { return this.rings.get(tid) ?? []; }
  window(tid, lookback, now) {
    const ring = this.samples(tid); if (!ring.length) return [];
    const ref = now ?? ring.at(-1).ts;
    return ring.filter(s => s.ts >= ref - lookback);
  }
  sustainedDepth(tid, minDepth, n) {
    if (n <= 0) return true;
    const ring = this.samples(tid); if (ring.length < n) return false;
    return ring.slice(-n).every(s => s.depth != null && s.depth >= minDepth);
  }

  // Distribution centre and capital flow of one event (port of Cycle::_record_distribution_flow).
  recordFlow(eventKey, rows, ts) {
    const priced = rows.filter(r => r.ask > 0 && r.temp != null);
    const w = priced.reduce((a, r) => a + r.ask, 0);
    if (!(w > 0)) return;
    const mu = priced.reduce((a, r) => a + r.ask * (r.temp + 0.5) / w, 0);
    const sigma = Math.sqrt(priced.reduce((a, r) => a + r.ask * (r.temp + 0.5 - mu) ** 2 / w, 0));
    let net = 0;
    for (const r of priced) { const s = this.samples(r.token_id); if (s.length >= 2) net += (s.at(-1).ask - s.at(-2).ask) * (r.temp + 0.5); }
    this._pushFlow(eventKey, { ts, mu, sigma, net_flow: net });
    this.pendingFlow.push({ event_key: eventKey, ts: new Date(ts * 1000), mu, sigma, net_flow: net });
  }
  flowWindow(eventKey, lookback) {
    const ring = this.flow.get(eventKey) ?? []; if (!ring.length) return [];
    const ref = ring.at(-1).ts; return ring.filter(s => s.ts >= ref - lookback);
  }

  async flush() {
    const s = this.pending.splice(0), f = this.pendingFlow.splice(0);
    if (s.length) await sql`INSERT INTO sv2_samples ${sql(s)} ON CONFLICT DO NOTHING`;
    if (f.length) await sql`INSERT INTO sv2_event_flow ${sql(f)} ON CONFLICT DO NOTHING`;
  }
}
