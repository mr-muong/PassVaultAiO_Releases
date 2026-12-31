// node --test server/
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from './app.mjs';
import { createMockGitHub } from './mock_github.mjs';

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'aud-of-this-app';
const ORIGIN = 'https://vault.example.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function jwt(claims = {}, { key = privateKey, alg = 'RS256', kid = 'k1' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg, kid })}.${b64({ iss: `https://${TEAM}`, aud: [AUD], email: 'A@example.com', iat: now, nbf: now, exp: now + 600, ...claims })}`;
  return `${body}.${alg === 'none' ? '' : sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}
const vault = (n = 300, fill = 1) => Buffer.concat([Buffer.from('PVLT\x01\x01', 'latin1'), Buffer.alloc(n, fill)]);
const sha = (b) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

let app; let gh; let base; const repos = {};
before(async () => {
  Object.assign(repos, {
    'me/a': { token: 'ta', file: vault() }, 'me/b': { token: 'tb' },
    'me/public': { token: 'tp', private: false }, 'me/badtoken': { token: 'right' },
  });
  gh = createMockGitHub(repos); await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  const dir = await mkdtemp(join(tmpdir(), 'pvweb-'));
  await writeFile(join(dir, 'index.html'), '<!DOCTYPE html>ok');
  await writeFile(`${dir}-outside.txt`, 'secret');
  const users = [
    { email: 'a@example.com', repo: 'me/a', token: 'ta' }, { email: 'b@example.com', repo: 'me/b', token: 'tb' },
    { email: 'p@example.com', repo: 'me/public', token: 'tp' }, { email: 't@example.com', repo: 'me/badtoken', token: 'wrong' },
  ];
  app = createApp({
    config: async () => ({ teamDomain: TEAM, audience: AUD, origin: ORIGIN, users }),
    webDir: dir, githubBase: `http://127.0.0.1:${gh.address().port}`,
    fetch: (url, init) => (String(url) === `https://${TEAM}/cdn-cgi/access/certs`
      ? Promise.resolve(Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] }))
      : fetch(url, init)),
  });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => { app.close(); gh.close(); });

const get = (path, token) => fetch(base + path, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
const put = (token, body, headers = {}) => fetch(`${base}/api/vault`, {
  method: 'PUT', body: JSON.stringify(body),
  headers: { 'Cf-Access-Jwt-Assertion': token, 'X-Requested-With': 'XMLHttpRequest', Origin: ORIGIN, ...headers },
});

test('only a valid Cloudflare Access token is accepted', async () => {
  const ok = await get('/api/me', jwt());
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { email: 'a@example.com', signOutUrl: '/cdn-cgi/access/logout' });
  const past = Math.floor(Date.now() / 1000) - 10;
  const bad = {
    none: undefined, garbage: 'a.b.c', expired: jwt({ exp: past }), 'other app': jwt({ aud: ['x'] }),
    'other team': jwt({ iss: 'https://evil.cloudflareaccess.com' }), 'other key': jwt({}, { key: other.privateKey }),
    'unknown key id': jwt({}, { kid: 'k2' }), 'alg none': jwt({}, { alg: 'none' }), 'no e-mail': jwt({ email: undefined }),
  };
  for (const [name, token] of Object.entries(bad)) {
    for (const path of ['/api/me', '/api/vault']) assert.equal((await get(path, token)).status, 401, name);
  }
});

test('an e-mail header without a token is ignored', async () => {
  const r = await fetch(`${base}/api/me`, { headers: { 'Cf-Access-Authenticated-User-Email': 'a@example.com' } });
  assert.equal(r.status, 401);
});

test('an e-mail that is not set up gets nothing', async () => {
  const r = await get('/api/vault', jwt({ email: 'stranger@example.com' }));
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error: 'no_vault_for_email' });
});

test('each e-mail reaches only its own vault', async () => {
  const a = await (await get('/api/vault', jwt())).json();
  assert.equal(a.sha, sha(vault()));
  assert.deepEqual(Buffer.from(a.content, 'base64'), vault());
  const b = jwt({ email: 'b@example.com' });
  assert.deepEqual(await (await get('/api/vault', b)).json(), { sha: null, content: null });
  assert.equal((await put(b, { sha: null, content: vault(300, 2).toString('base64') })).status, 200);
  assert.deepEqual(repos['me/b'].file, vault(300, 2));
  assert.deepEqual(repos['me/a'].file, vault());
});

test('a stale or missing sha is a conflict and changes nothing', async () => {
  const before = repos['me/a'].file;
  const content = vault(300, 3).toString('base64');
  assert.equal((await put(jwt(), { sha: null, content })).status, 409);
  assert.equal((await put(jwt(), { sha: 'a'.repeat(40), content })).status, 409);
  assert.equal(repos['me/a'].file, before);
  const r = await put(jwt(), { sha: sha(before), content });
  assert.deepEqual(await r.json(), { sha: sha(vault(300, 3)) });
});

test('writes from another site are refused', async () => {
  const body = { sha: null, content: vault().toString('base64') };
  const b = jwt({ email: 'b@example.com' }); const commits = repos['me/b'].commits;
  assert.equal((await put(b, body, { 'X-Requested-With': '' })).status, 403);
  assert.equal((await put(b, body, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await put(b, body, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(repos['me/b'].commits, commits);
});

test('only vault files are written', async () => {
  for (const content of ['', 'not base64!', Buffer.alloc(400).toString('base64'), Buffer.from('PVLT').toString('base64'), 5, undefined]) {
    assert.equal((await put(jwt(), { sha: null, content })).status, 400);
  }
  assert.equal((await put(jwt(), { sha: '../x', content: vault().toString('base64') })).status, 400);
});

test('a public repository is refused, a bad GitHub token is reported', async () => {
  const p = await put(jwt({ email: 'p@example.com' }), { sha: null, content: vault().toString('base64') });
  assert.deepEqual(await p.json(), { error: 'repo_public' });
  assert.equal(repos['me/public'].file, undefined);
  const t = await get('/api/vault', jwt({ email: 't@example.com' }));
  assert.deepEqual([t.status, await t.json()], [502, { error: 'github_auth' }]);
});

test('a vault over 1 MB can be read', async () => {
  const big = vault(1_500_000, 7); repos['me/a'].file = big;
  const r = await (await get('/api/vault', jwt())).json();
  assert.deepEqual(Buffer.from(r.content, 'base64'), big);
});

test('static files: security headers, no way out of the folder', async () => {
  const r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal((await fetch(`${base}/`, { headers: { 'If-None-Match': r.headers.get('etag') } })).status, 304);
  for (const p of ['/..%2f..%2fconfig.json', '/%2e%2e/x', '/..%5c..%5cx', '/missing', '/%']) {
    assert.ok([400, 404].includes((await get(p)).status), p);
  }
});
