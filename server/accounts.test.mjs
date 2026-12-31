// node --test server/
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { run } from './accounts.mjs';
import { createMockGitHub } from './mock_github.mjs';

let gh; let file; let out;
before(async () => {
  gh = createMockGitHub({
    'me/a': { token: 'secret-a', file: Buffer.alloc(300) }, 'me/b': { token: 'secret-b' },
    'me/public': { token: 'secret-p', private: false }, 'me/read': { token: 'secret-r', readOnly: true },
  });
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
});
after(() => gh.close());
beforeEach(async () => {
  file = join(await mkdtemp(join(tmpdir(), 'pvacc-')), 'config.json');
  await writeFile(file, '\uFEFF{ "users": [] }');
  out = [];
});
const cfg = async () => JSON.parse(await readFile(file, 'utf8'));
const go = (args, answers = [], more = {}) => run(args, {
  file, print: (s) => out.push(s), ask: async () => answers.shift(), github: `http://127.0.0.1:${gh.address().port}`, ...more,
});

test('adding a person checks GitHub, stores the token and never prints it', async () => {
  await go(['add'], ['A@Example.com ', 'https://github.com/me/a.git', ' secret-a ']);
  assert.deepEqual((await cfg()).users, [{ email: 'a@example.com', repo: 'me/a', token: 'secret-a' }]);
  await go(['add'], ['b@example.com', 'me/b', 'secret-b']);
  await go(['list']);
  assert.match(out.join('\n'), /a@example\.com {2}-> {2}me\/a/);
  assert.doesNotMatch(out.join('\n'), /secret/);
});

test('wrong token, public, read-only or shared repositories are refused and nothing changes', async () => {
  await go(['add'], ['a@example.com', 'me/a', 'secret-a']);
  const before = await readFile(file, 'utf8');
  for (const [repo, token, why] of [
    ['me/b', 'nope', /không nhận token/], ['me/none', 'x', /không mở được kho/], ['me/public', 'secret-p', /công khai/],
    ['me/read', 'secret-r', /chỉ đọc/], ['ME/A', 'secret-a', /đã thuộc về/], ['no-slash', 'x', /dạng/],
  ]) await assert.rejects(go(['add'], ['b@example.com', repo, token]), why, repo);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('adding the same e-mail again replaces it; remove takes only that person away', async () => {
  await go(['add'], ['a@example.com', 'me/a', 'secret-a']);
  await go(['add'], ['a@example.com', 'me/b', 'secret-b']);
  await go(['add'], ['b@example.com', 'me/a', 'secret-a']);
  await go(['remove', 'A@example.com']);
  assert.deepEqual((await cfg()).users.map((u) => u.email), ['b@example.com']);
  await assert.rejects(go(['remove', 'x@example.com']), /Không có email/);
});

test('Cloudflare settings are checked and keep the people', async () => {
  await go(['add'], ['a@example.com', 'me/a', 'secret-a']);
  const aud = 'ab'.repeat(32);
  const known = { fetch: async (u) => new Response('{}', { status: String(u).startsWith('https://team.') ? 200 : 404 }) };
  await go(['cloudflare'], ['https://Team.cloudflareaccess.com/', aud, 'https://vault.example.com/x'], known);
  const c = await cfg();
  assert.deepEqual([c.teamDomain, c.audience, c.origin, c.users.length], ['team.cloudflareaccess.com', aud, 'https://vault.example.com', 1]);
  await assert.rejects(go(['cloudflare'], ['other', aud, 'https://vault.example.com'], known), /Không tìm thấy/);
  await assert.rejects(go(['cloudflare'], ['team', 'short', 'https://vault.example.com'], known), /64/);
  await assert.rejects(go(['cloudflare'], ['team', aud, 'http://vault.example.com'], known), /https/);
});
