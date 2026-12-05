import fs from 'node:fs';
// SV2_LOG_FILE overrides the target (test/sim.mjs logs to scalperv2-sim.log, not the worker log).
const FILE = '/mnt/abf24/logs/vps-debian13/scalperv2-worker.log';
export function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(process.env.SV2_LOG_FILE || FILE, line + '\n'); } catch { /* logging never stops the bot */ }
}
