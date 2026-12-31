// Starts the web version on this computer only (127.0.0.1); Cloudflare Tunnel
// brings the outside world to it.
//   node server/server.mjs --config C:\path\config.json --web build\web --port 8095
// Local test without Cloudflare: add --dev-email me@example.com --github http://127.0.0.1:8096
import { appendFileSync, renameSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createApp } from './app.mjs';

const { values: a } = parseArgs({
  options: {
    config: { type: 'string' }, web: { type: 'string' }, port: { type: 'string', default: '8095' },
    'dev-email': { type: 'string' }, github: { type: 'string' }, log: { type: 'string' },
  },
});
if (!a.config || !a.web) { console.error('Needs --config <file> and --web <folder>'); process.exit(2); }

// As a scheduled task there is no console: --log <file> keeps the last 1-2 MB.
function log(line) {
  console.log(line);
  if (!a.log) return;
  try {
    if ((statSync(a.log, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) renameSync(a.log, `${a.log}.old`);
    appendFileSync(a.log, `${line}\n`);
  } catch { /* a full disk must not stop the server */ }
}
process.on('uncaughtException', (e) => { log(`${new Date().toISOString()} stopped: ${e.code ?? ''} ${e.message}`); process.exit(1); });

// Read again when the file changes: adding a person needs no restart.
let cached; let stamp = 0;
async function config() {
  const { mtimeMs } = await stat(a.config);
  if (!cached || mtimeMs !== stamp) {
    cached = JSON.parse((await readFile(a.config, 'utf8')).replace(/^\uFEFF/, ''));
    stamp = mtimeMs;
  }
  return cached;
}

await config();
createApp({
  config, webDir: a.web, devEmail: a['dev-email'], githubBase: a.github, log,
}).listen(Number(a.port), '127.0.0.1', () => log(`${new Date().toISOString()} PassVaultAiO web: http://localhost:${a.port}${a['dev-email'] ? ' (TEST: no sign-in)' : ''}`));
