// The web version's small server: static files plus three API calls that map a
// signed-in e-mail to one private GitHub repository.
//
// It only ever handles the ENCRYPTED vault file. The master password and the
// recovery key never leave the browser.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

const FILE = 'vault.enc';
const MAX_VAULT = 8 * 1024 * 1024;
const MAX_BODY = Math.ceil((MAX_VAULT * 4) / 3) + 1024;
const GITHUB_TIMEOUT = 20_000;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm', '.png': 'image/png', '.otf': 'font/otf', '.ttf': 'font/ttf',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.frag': 'application/octet-stream',
};

// Nothing may load from, or talk to, another site.
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self'",
    "connect-src 'self'", "manifest-src 'self'", "base-uri 'self'", "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

/** Checks the token Cloudflare Access adds to every request it lets through. */
export class AccessVerifier {
  constructor({ fetch = globalThis.fetch, now = Date.now } = {}) {
    this.fetch = fetch; this.now = now; this.keys = new Map(); this.loadedAt = -Infinity; this.team = null;
  }

  async #key(team, kid) {
    if (this.team !== team) { this.keys.clear(); this.loadedAt = -Infinity; this.team = team; }
    const age = this.now() - this.loadedAt;
    // Refresh hourly; an unknown key id may refresh sooner, but not on every request.
    if (age > 3_600_000 || (!this.keys.has(kid) && age > 60_000)) {
      const r = await this.fetch(`https://${team}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error('certs');
      const { keys } = await r.json();
      this.keys = new Map(keys.map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
      this.loadedAt = this.now();
    }
    return this.keys.get(kid);
  }

  /** The verified e-mail in lower case, or null. */
  async email(token, { teamDomain, audience }) {
    if (typeof token !== 'string' || !teamDomain || !audience) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      const json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
      const head = json(parts[0]);
      if (head.alg !== 'RS256' || typeof head.kid !== 'string') return null;
      const key = await this.#key(teamDomain, head.kid);
      if (!key) return null;
      const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
      if (!verify('RSA-SHA256', signed, key, Buffer.from(parts[2], 'base64url'))) return null;
      const c = json(parts[1]);
      const now = this.now() / 1000;
      const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
      if (c.iss !== `https://${teamDomain}` || !aud.includes(audience)) return null;
      if (typeof c.exp !== 'number' || c.exp <= now) return null;
      if (typeof c.nbf === 'number' && c.nbf > now + 60) return null;
      return typeof c.email === 'string' && c.email ? c.email.toLowerCase() : null;
    } catch { return null; }
  }
}

/** The one file in one repository, with that repository's own token. */
class GitHub {
  constructor(base, fetch) { this.base = base; this.fetch = fetch; this.privateUntil = new Map(); }

  async #call(user, path, init = {}) {
    let r;
    try {
      r = await this.fetch(`${this.base}/repos/${user.repo}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(GITHUB_TIMEOUT),
        headers: {
          Authorization: `Bearer ${user.token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'passvault-aio-web',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      });
    } catch { throw new ApiError(503, 'github_offline'); }
    if (r.status === 401 || r.status === 403) throw new ApiError(502, 'github_auth');
    return r;
  }

  /** Refuses a repository that anyone can read. */
  async requirePrivate(user) {
    if ((this.privateUntil.get(user.repo) ?? 0) > Date.now()) return;
    const r = await this.#call(user, '');
    if (r.status === 404) throw new ApiError(502, 'repo_not_found');
    if (!r.ok) throw new ApiError(502, 'github_failed');
    if ((await r.json()).private !== true) throw new ApiError(502, 'repo_public');
    this.privateUntil.set(user.repo, Date.now() + 600_000);
  }

  async read(user) {
    const r = await this.#call(user, `/contents/${FILE}`);
    if (r.status === 404) { await this.requirePrivate(user); return { sha: null, content: null }; }
    if (!r.ok) throw new ApiError(502, 'github_failed');
    const j = await r.json();
    let content = j.content;
    if (!content) {
      // Over 1 MB GitHub leaves the content out here; the blob call has it.
      const b = await this.#call(user, `/git/blobs/${encodeURIComponent(j.sha)}`);
      if (!b.ok) throw new ApiError(502, 'github_failed');
      content = (await b.json()).content;
    }
    return { sha: j.sha, content: content.replace(/\s/g, '') };
  }

  async write(user, sha, content) {
    await this.requirePrivate(user);
    const r = await this.#call(user, `/contents/${FILE}`, {
      method: 'PUT',
      body: JSON.stringify({ message: 'Vault backup (web)', content, ...(sha ? { sha } : {}) }),
    });
    if (r.status === 409 || r.status === 422) throw new ApiError(409, 'conflict');
    if (r.status === 404) throw new ApiError(502, 'repo_not_found');
    if (!r.ok) throw new ApiError(502, 'github_failed');
    return { sha: (await r.json()).content.sha };
  }
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new ApiError(413, 'too_large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ApiError(400, 'bad_request'); }
}

/** A browser on another site can not send these; a page of ours always does. */
function requireOwnPage(req, origin) {
  const site = req.headers['sec-fetch-site'];
  const from = req.headers.origin;
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') throw new ApiError(403, 'forbidden');
  if (site && site !== 'same-origin') throw new ApiError(403, 'forbidden');
  if (origin && from && from !== origin) throw new ApiError(403, 'forbidden');
}

function checkVault(content) {
  if (typeof content !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) throw new ApiError(400, 'not_a_vault');
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length > MAX_VAULT) throw new ApiError(413, 'too_large');
  // Same magic and smallest size as VaultFileFormat in the app.
  if (bytes.length < 222 || bytes.subarray(0, 4).toString('latin1') !== 'PVLT') throw new ApiError(400, 'not_a_vault');
}

/**
 * @param {object} o
 * @param {() => Promise<object>} o.config  { teamDomain, audience, origin, users: [{ email, repo, token }] }
 * @param {string} o.webDir   the output of `flutter build web`
 * @param {string} [o.devEmail]  local testing only: skip Cloudflare Access and act as this e-mail
 * @param {string} [o.githubBase]
 */
export function createApp({ config, webDir, devEmail = null, githubBase = 'https://api.github.com', fetch = globalThis.fetch, now = Date.now, log = () => {} }) {
  const access = new AccessVerifier({ fetch, now });
  const github = new GitHub(githubBase, fetch);
  const root = normalize(webDir);

  async function api(req, path) {
    const cfg = await config();
    const email = devEmail?.toLowerCase() ?? await access.email(req.headers['cf-access-jwt-assertion'], cfg);
    if (!email) throw new ApiError(401, 'sign_in');
    const user = (cfg.users ?? []).find((u) => u.email.toLowerCase() === email);
    if (!user) throw new ApiError(403, 'no_vault_for_email');

    if (req.method === 'GET' && path === '/api/me') {
      return { email, signOutUrl: devEmail ? '/' : '/cdn-cgi/access/logout' };
    }
    if (path === '/api/vault' && req.method === 'GET') return github.read(user);
    if (path === '/api/vault' && req.method === 'PUT') {
      requireOwnPage(req, cfg.origin);
      const body = await readBody(req);
      if (body?.sha != null && !/^[0-9a-f]{40,64}$/.test(body.sha)) throw new ApiError(400, 'bad_request');
      checkVault(body?.content);
      return github.write(user, body.sha, body.content);
    }
    throw new ApiError(404, 'not_found');
  }

  async function file(req, res, path) {
    const full = normalize(join(root, path === '/' ? 'index.html' : path));
    if (!full.startsWith(root + sep)) return res.writeHead(404).end();
    try {
      const s = await stat(full);
      if (!s.isFile()) return res.writeHead(404).end();
      const etag = `"${createHash('sha1').update(`${s.mtimeMs}-${s.size}`).digest('hex')}"`;
      // Always ask again, so a new version is used at the next opening.
      const headers = { ETag: etag, 'Cache-Control': 'no-cache' };
      if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
      const data = await readFile(full);
      res.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(full)] ?? 'application/octet-stream', 'Content-Length': data.length });
      return res.end(req.method === 'HEAD' ? undefined : data);
    } catch { return res.writeHead(404).end(); }
  }

  return createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let path;
    try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
      await file(req, res, path);
      return;
    }
    let status = 200; let body;
    try { body = await api(req, path); } catch (e) {
      status = e instanceof ApiError ? e.status : 500;
      body = { error: e instanceof ApiError ? e.code : 'failed' };
    }
    // Never log e-mails, tokens or bodies.
    log(`${new Date(now()).toISOString()} ${req.method} ${path} ${status}${body.error ? ` ${body.error}` : ''}`);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    if (status === 413) req.destroy();
  });
}
