// A stand-in for api.github.com with one repository per name, in memory.
// Used by the tests and for trying the web version locally with made-up vaults.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const blobSha = (b) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

export function createMockGitHub(repos) {
  const server = createServer(async (req, res) => {
    const send = (s, j) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(req.url);
    const repo = m && repos[m[1]];
    if (!repo) return send(404, {});
    if (req.headers.authorization !== `Bearer ${repo.token}`) return send(401, {});
    const path = m[2] ?? '';
    if (path === '') return send(200, { private: repo.private !== false });
    if (path === '/git/blobs' && req.method === 'POST') return send(repo.readOnly ? 403 : repo.file ? 201 : 409, {});
    if (path.startsWith('/git/blobs/')) return send(200, { content: repo.file.toString('base64') });
    if (path !== '/contents/vault.enc') return send(404, {});
    if (req.method === 'GET') {
      if (!repo.file) return send(404, {});
      const big = repo.file.length > 1_000_000;
      return send(200, { sha: blobSha(repo.file), content: big ? '' : repo.file.toString('base64').replace(/(.{60})/g, '$1\n') });
    }
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (repo.file && !body.sha) return send(422, {});
    if (repo.file && body.sha !== blobSha(repo.file)) return send(409, {});
    repo.file = Buffer.from(body.content, 'base64');
    repo.commits = (repo.commits ?? 0) + 1;
    return send(200, { content: { sha: blobSha(repo.file) } });
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repos = { 'test/vault-a': { token: 'test-token-a' }, 'test/vault-b': { token: 'test-token-b' } };
  createMockGitHub(repos).listen(8096, '127.0.0.1', () => console.log('Mock GitHub: http://127.0.0.1:8096'));
}
