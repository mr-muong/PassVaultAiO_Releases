// Is the web version up and closed to strangers? Exit code 0 = yes.
//   node server/health.mjs --port 8095
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8095' } } });
const get = (path) => fetch(`http://127.0.0.1:${values.port}${path}`, { signal: AbortSignal.timeout(3000) });
let problem;
for (let i = 0; i < 10; i++) {
  if (i) await new Promise((r) => setTimeout(r, 1000));
  try {
    const page = await get('/');
    const app = await get('/main.dart.js');
    const me = await get('/api/me');
    problem = page.status !== 200 || !(await page.text()).includes('flutter_bootstrap.js') ? 'page'
      : app.status !== 200 ? 'app' : me.status !== 401 ? `sign-in check answered ${me.status}` : null;
    await app.body?.cancel();
  } catch (e) { problem = e.cause?.code ?? e.message; }
  if (!problem) break;
}
if (problem) { console.error(`Not healthy: ${problem}`); process.exitCode = 1; } else console.log('OK');
