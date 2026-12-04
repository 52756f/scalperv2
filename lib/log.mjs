import fs from 'node:fs';
const FILE = '/mnt/abf24/logs/vps-debian13/scalperv2-worker.log';
export function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(FILE, line + '\n'); } catch { /* logging never stops the bot */ }
}
