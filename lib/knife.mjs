// Knife gate — 1:1 port of the old XaiScalper::KnifeGate (evaluate, _market_gates, _next_bracket_failure,
// _upward_spike_failure, _rising_depth_ok, filter_event). Thresholds come from the instance params.
const fail = (reason, detail = {}) => ({ pass: false, reason, detail });

function risingDepthOk(samples, minDepth) {
  if (samples.length < 4) return false;
  const [a, b, c, d] = samples.slice(-4);
  if ([a, b, c, d].some(s => s.depth == null)) return false;
  return b.depth > a.depth && c.depth > b.depth && d.depth > c.depth && d.depth >= minDepth;
}

function upwardSpike(samples, p) {
  if (samples.length < 2) return null;
  const riseMin = p.knife_upward_spike_rise ?? 0.02, confirm = p.knife_upward_spike_confirm_secs ?? 120, eps = p.knife_flat_eps ?? 0.005;
  const cur = samples.at(-1).ask, now = samples.at(-1).ts;
  for (let i = samples.length - 1; i >= 1; i--) {
    const from = samples[i - 1].ask, to = samples[i].ask;
    const rise = to - from;
    if (rise + 1e-12 < riseMin) continue;
    if (cur + eps < to) continue;                    // fully reverted spike is no threat
    const age = Math.max(0, now - samples[i].ts);
    if (age < confirm) return fail('upward_spike', { from, to, rise, age_secs: age });
  }
  return null;
}

function marketGates(cand, hist, peers, p, ask) {
  const lookback = p.knife_lookback_secs, gapMin = p.knife_leader_gap, riseMin = p.knife_challenger_rise, relMin = p.knife_challenger_rel_rise;
  const ranked = peers.filter(x => x.ask != null).sort((a, b) => b.ask - a.ask);
  if (!ranked.length) return fail('leader_unstable', { rule: 'no_peers' });
  const top = ranked[0];
  if (top.token_id !== cand.token_id) return fail('leader_unstable', { rule: 'not_top', top_ask: top.ask, self_ask: ask });
  const runner = ranked[1];
  if (runner && top.ask - runner.ask + 1e-9 < gapMin) return fail('leader_unstable', { rule: 'gap', gap: +(top.ask - runner.ask).toFixed(4), need: gapMin, runner_ask: runner.ask });
  let chalAbs = 0, chalRel = 0;
  for (const peer of ranked) {
    if (peer.token_id === cand.token_id) continue;
    const w = hist.window(peer.token_id, lookback);
    if (w.length < 2) continue;
    const first = w[0].ask, last = w.at(-1).ask, rise = last - first;
    if (rise > chalAbs) chalAbs = rise;
    if (rise >= riseMin && ask - peer.ask <= gapMin) return fail('challenger_rising', { challenger: peer.label, rise: +rise.toFixed(4), challenger_ask: peer.ask });
    if (first < 0.005) continue;
    const rel = (last - first) / first;
    if (rel > chalRel) chalRel = rel;
    if (rel >= relMin) return fail('challenger_rel_rising', { challenger: peer.label, old_ask: first, new_ask: last, rel_rise: +rel.toFixed(3) });
  }
  return { pass: true, top, runner, chalAbs, chalRel };
}

function nextBracket(cand, hist, peers, p, localHour) {
  const thresh = p.knife_next_bracket_threshold, strict = p.knife_next_bracket_strict_threshold;
  const strictUntil = p.knife_next_bracket_strict_until_hour, disableFrom = p.knife_next_bracket_disable_from_hour, fallPct = p.knife_next_bracket_fall_pct;
  if (!(thresh > 0) || cand.temp == null) return null;
  for (const dir of [+1, -1]) {
    const peer = peers.find(x => x.temp === cand.temp + dir && x.ask != null);
    if (!peer) continue;
    let eff = thresh, band = 'base';
    if (dir === 1 && localHour != null) {
      if (localHour >= disableFrom) continue;
      if (localHour < strictUntil) { eff = strict; band = 'early_strict'; }
    }
    if (peer.ask + 1e-12 < eff) continue;
    const w = hist.window(peer.token_id, p.knife_lookback_secs);
    let relFall = null, fell = false;
    if (w.length >= 2 && w[0].ask > 1e-9) { relFall = (w[0].ask - w.at(-1).ask) / w[0].ask; fell = relFall >= fallPct; }
    if (dir === -1 && fell) continue;                // a fallen lower neighbour is no threat; an upper one still is
    return fail(dir === 1 ? 'next_bracket_high' : 'next_bracket_low', { neighbour: peer.label, peer_ask: peer.ask, threshold: eff, time_band: band, local_hour: localHour, rel_fall: relFall });
  }
  return null;
}

export function evaluate(cand, hist, peers, p, localHour) {
  const ask = cand.ask;
  if (ask == null) return fail('no_ask');
  const need = p.knife_lookback_samples, lookback = p.knife_lookback_secs, eps = p.knife_flat_eps ?? 0.005;
  const samples = hist.samples(cand.token_id);
  if (samples.length < need) return fail('history_cold', { samples: samples.length, need });
  const win = hist.window(cand.token_id, lookback);
  if (win.length < need) return fail('history_cold', { window_samples: win.length, need });
  if (p.knife_depth_stable > 0 && !hist.sustainedDepth(cand.token_id, p.min_ask_depth, p.knife_depth_stable) && !risingDepthOk(samples, p.min_ask_depth))
    return fail('thin_depth', { recent: samples.slice(-p.knife_depth_stable).map(s => s.depth) });
  const spike = upwardSpike(samples, p); if (spike) return spike;
  const first = win[0].ask, last = win.at(-1).ask, pathDrop = first - last;
  if (pathDrop >= p.knife_drop_max) return fail('falling_knife', { rule: 'path_drop', first, last, drop: +pathDrop.toFixed(4) });
  if (samples.length >= 2) {
    const prev = samples.at(-2).ask, cur = samples.at(-1).ask, od = prev - cur;
    if (od >= p.knife_oneshot_drop) return fail('falling_knife', { rule: 'oneshot', prev, cur });
    if (cur + eps < prev && od < p.knife_oneshot_drop && pathDrop > 0) return fail('falling_knife', { rule: 'momentum_down', prev, cur });
  }
  const mk = marketGates(cand, hist, peers, p, ask);
  if (!mk.pass) return mk;
  const nb = nextBracket(cand, hist, peers, p, localHour);
  if (nb) return nb;
  return { pass: true, reason: null, detail: { first, last, path_drop: +pathDrop.toFixed(4),
    leader_gap: mk.runner ? +(mk.top.ask - mk.runner.ask).toFixed(4) : null, history_n: samples.length, window_n: win.length,
    chal_max_abs: +mk.chalAbs.toFixed(4), chal_max_rel: +mk.chalRel.toFixed(3) } };
}

// Distribution/flow drift + evaluate for the one candidate row (the unique market leader in band).
export function knifeGate(cand, rows, hist, p, eventKey, localHour) {
  const peers = rows.filter(r => r.ask != null).map(r => ({ token_id: r.token_id, ask: r.ask, temp: r.temp, label: r.label }));
  const dw = hist.flowWindow(eventKey, p.knife_lookback_secs);
  if (dw.length >= p.knife_dist_min_snaps && cand.temp != null) {
    const mu = dw.at(-1).mu, drift = mu - dw[0].mu;
    if (p.knife_dist_drift > 0 && drift <= -p.knife_dist_drift && cand.temp > mu) return fail('dist_drift', { drift: +drift.toFixed(3), mu: +mu.toFixed(2), rule: 'center_down' });
    if (p.knife_dist_drift > 0 && drift >= p.knife_dist_drift && cand.temp < mu) return fail('dist_drift', { drift: +drift.toFixed(3), mu: +mu.toFixed(2), rule: 'center_up' });
    const cum = dw.reduce((a, s) => a + s.net_flow, 0), mid = cand.temp + 0.5;
    if (p.knife_flow_drift > 0 && cum <= -p.knife_flow_drift && mid > mu) return fail('flow_drift', { cum_flow: +cum.toFixed(3), mu: +mu.toFixed(2), rule: 'flow_down' });
    if (p.knife_flow_drift > 0 && cum >= p.knife_flow_drift && mid < mu) return fail('flow_drift', { cum_flow: +cum.toFixed(3), mu: +mu.toFixed(2), rule: 'flow_up' });
  }
  return evaluate(cand, hist, peers, p, localHour);
}

// Pre-publication guard (fixed: compares ALL brackets of the event, not only queued rows).
// Blocks if the leader wobbles (ask falling / gap narrow / leader changed in the window) AND another bracket rises.
export function prePublicationRace(rows, hist, p) {
  const priced = rows.filter(r => r.ask != null).sort((a, b) => b.ask - a.ask);
  if (priced.length < 2) return { blocked: false };
  const lookback = p.knife_lookback_secs, [leader, runner] = priced;
  let why = null;
  const lw = hist.window(leader.token_id, lookback);
  if (lw.length >= 2 && lw[0].ask - lw.at(-1).ask >= p.pub_leader_drop_min) why = 'ask_falling';
  if (!why && leader.ask - runner.ask <= p.pub_leader_gap_max) why = 'leader_gap_narrow';
  if (!why) {
    const starts = priced.map(r => ({ r, w: hist.window(r.token_id, lookback) })).filter(x => x.w.length).sort((a, b) => b.w[0].ask - a.w[0].ask);
    if (starts.length && starts[0].r.token_id !== leader.token_id) why = 'leader_changed';
  }
  if (!why) return { blocked: false };
  for (const r of priced.slice(1)) {
    const w = hist.window(r.token_id, lookback);
    if (w.length >= 2 && w.at(-1).ask - w[0].ask >= p.pub_peer_rise_min)
      return { blocked: true, why, rising: r.label, rise: +(w.at(-1).ask - w[0].ask).toFixed(4) };
  }
  return { blocked: false, why };
}
