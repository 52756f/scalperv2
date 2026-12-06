// Public Polymarket reads only (Gamma events, CLOB books, CLOB market result). No keys, no orders.
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';

async function getJson(url, init) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
  return r.json();
}

// "11°C or below" → {temp: 11, kind: 'below'}; "13°C or higher" → above; "9°C" → exact.
export function parseLabel(label) {
  const m = /^(-?\d+)\s*°\s*C(?:\s+or\s+(below|higher))?$/i.exec(String(label ?? '').trim());
  if (!m) return null;
  return { temp: Number(m[1]), kind: m[2] ? (m[2].toLowerCase() === 'below' ? 'below' : 'above') : 'exact' };
}

// Whole temperature ladder of one event, validated (fail closed: any odd market → throw).
export async function fetchLadder(slug) {
  const e = await getJson(`${GAMMA}/events/slug/${slug}`);
  if (!e) return { found: false };
  if (e.slug !== slug) throw new Error(`event identity mismatch ${e.slug}`);
  const brackets = [];
  for (const m of e.markets ?? []) {
    const lab = parseLabel(m.groupItemTitle);
    const toks = JSON.parse(m.clobTokenIds ?? '[]');
    const outs = JSON.parse(m.outcomes ?? '[]');
    if (!lab || toks.length !== 2 || outs[0] !== 'Yes') throw new Error(`unparsable bracket "${m.groupItemTitle}" in ${slug}`);
    brackets.push({ label: m.groupItemTitle, temp: lab.temp, kind: lab.kind, token_id: toks[0], condition_id: m.conditionId,
      market_slug: m.slug, closed: !!m.closed, accepting: m.acceptingOrders !== false });
  }
  if (brackets.length < 3) throw new Error(`ladder too short (${brackets.length}) in ${slug}`);
  brackets.sort((a, b) => a.temp - b.temp);
  for (let i = 1; i < brackets.length; i++) if (brackets[i].temp === brackets[i - 1].temp) throw new Error(`duplicate bracket ${brackets[i].temp} in ${slug}`);
  return { found: true, active: !!e.active, closed: !!e.closed, brackets };
}

// Books for many tokens in one call → Map token_id → { ask, bid, depth (ask size within ask+slippage), bidDepth }.
export async function fetchBooks(tokenIds, slippage = 0.02) {
  const out = new Map();
  for (let i = 0; i < tokenIds.length; i += 50) {
    const chunk = tokenIds.slice(i, i + 50);
    const books = await getJson(`${CLOB}/books`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map(token_id => ({ token_id }))) });
    for (const b of books ?? []) {
      const lv = a => (a ?? []).map(x => ({ p: Number(x.price), s: Number(x.size) })).filter(x => x.p > 0 && x.s > 0);
      const asks = lv(b.asks).sort((x, y) => x.p - y.p), bids = lv(b.bids).sort((x, y) => y.p - x.p);
      const ask = asks[0]?.p ?? null, bid = bids[0]?.p ?? null;
      let depth = 0;
      if (ask != null) for (const l of asks) { if (l.p > ask + slippage + 1e-12) break; depth += l.s; }
      let bidDepth = 0;
      if (bid != null) for (const l of bids) { if (Math.abs(l.p - bid) > 1e-12) break; bidDepth += l.s; }
      out.set(b.asset_id, { ask, bid, depth, bidDepth });
    }
  }
  return out;
}

// Market result via CLOB: { closed, winnerToken } (winnerToken null while unresolved).
export async function fetchResult(conditionId) {
  const m = await getJson(`${CLOB}/markets/${conditionId}`);
  if (!m) return { closed: false, winnerToken: null };
  const w = (m.tokens ?? []).find(t => t.winner);
  return { closed: !!m.closed, winnerToken: w?.token_id ?? null, yesToken: m.tokens?.[0]?.token_id };
}

// Winning bracket label of an event (e.g. "5°C"), via Gamma: the closed market whose Yes price is "1". null while unresolved.
export async function fetchWinnerLabel(eventSlug) {
  const e = await getJson(`${GAMMA}/events/slug/${eventSlug}`);
  const w = (e?.markets ?? []).find(m => { try { return m.closed && JSON.parse(m.outcomePrices)[0] === '1'; } catch { return false; } });
  return w?.groupItemTitle ?? null;
}
