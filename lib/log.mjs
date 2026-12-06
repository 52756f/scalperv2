import fs from 'node:fs';
// SV2_LOG_FILE overrides the target (test/sim.mjs logs to scalperv2-sim.log, not the worker log).
const FILE = '/mnt/abf24/logs/vps-debian13/scalperv2-worker.log';
export function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(process.env.SV2_LOG_FILE || FILE, line + '\n'); } catch { /* logging never stops the bot */ }
}

// One-line error description for the log. Network errors often carry no message: an AggregateError (connect to several
// addresses failed) holds the attempts in .errors, a fetch TypeError ("fetch failed") the real reason in .cause. Shows
// codes and addresses of those, plus the first stack frame in our own code, so the failing host/call is visible.
export function describeError(e, depth = 0) {
  if (!e || typeof e !== 'object') return String(e);
  const parts = [`${e.name ?? 'Error'}: ${String(e.message ?? '').slice(0, 200)}`];
  const info = [e.code, e.syscall, e.address && `${e.address}${e.port ? ':' + e.port : ''}`, e.hostname].filter(Boolean);
  if (info.length) parts.push(`(${info.join(' ')})`);
  if (depth < 2 && Array.isArray(e.errors) && e.errors.length) parts.push(`[${e.errors.slice(0, 4).map(x => describeError(x, depth + 1)).join('; ')}]`);
  if (depth < 2 && e.cause) parts.push(`cause: ${describeError(e.cause, depth + 1)}`);
  if (depth === 0) {
    const frame = String(e.stack ?? '').split('\n').find(l => /scalperv2\/(?!node_modules)/.test(l));
    if (frame) parts.push(`at ${frame.trim().replace(/^at /, '').replace(/file:\/\/\/root\/scalperv2\//g, '')}`);
  }
  return parts.join(' ').slice(0, 700);
}
