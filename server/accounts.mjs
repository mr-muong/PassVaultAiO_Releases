// Sets up who may use the web version. Run it on the computer that hosts it, in
// an administrator PowerShell:
//   node C:\PassVaultAiO\app\server\accounts.mjs add | list | remove <e-mail> | cloudflare
// Tokens are typed here, checked with GitHub and stored only in the settings
// file. They are never shown again.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));

/** A mistake the person can correct; shown without a stack trace. */
class Problem extends Error {}

async function load(file) {
  try {
    const cfg = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    return { ...cfg, users: cfg.users ?? [] };
  } catch (e) {
    if (e.code === 'ENOENT') throw new Problem(`Không thấy file cài đặt ${file}. Hãy chạy install.ps1 trước.`);
    if (e.code === 'EACCES' || e.code === 'EPERM') throw new Problem('Hãy mở PowerShell bằng "Run as administrator" rồi chạy lại.');
    throw new Problem(`File cài đặt ${file} bị hỏng: ${e.message}`);
  }
}

// Written next to the old file and swapped in, so the server never reads half a file.
async function save(file, cfg) {
  await writeFile(`${file}.new`, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  await rename(`${file}.new`, file);
}

/** Checks repository and token before anything is stored. */
export async function checkRepo({ repo, token }, { fetch = globalThis.fetch, github = 'https://api.github.com' } = {}) {
  const call = async (path, init = {}) => {
    try {
      return await fetch(`${github}/repos/${repo}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'passvault-aio-web' },
      });
    } catch { throw new Problem('Không kết nối được GitHub. Kiểm tra mạng rồi thử lại.'); }
  };
  const r = await call('');
  if (r.status === 401) throw new Problem('GitHub không nhận token này (sai hoặc đã hết hạn).');
  if (r.status === 403 || r.status === 404) throw new Problem(`Token không mở được kho ${repo}. Kiểm tra tên kho và kho mà token được phép dùng.`);
  if (!r.ok) throw new Problem(`GitHub báo lỗi ${r.status}. Hãy thử lại sau.`);
  if ((await r.json()).private !== true) throw new Problem(`Kho ${repo} đang công khai. Hãy chuyển sang Private trước.`);
  // Storing a loose blob needs the same right as a backup but adds no file and
  // no commit. An empty repository answers 409, after the right was checked.
  const w = await call('/git/blobs', { method: 'POST', body: JSON.stringify({ content: 'PassVaultAiO', encoding: 'utf-8' }) });
  if (w.status !== 201 && w.status !== 409) throw new Problem('Token chỉ đọc được. Hãy cấp quyền Contents: Read and write.');
  const f = await call('/contents/vault.enc');
  if (!f.ok && f.status !== 404) throw new Problem('Token chưa có quyền Contents: Read and write.');
  return { hasVault: f.ok, expires: r.headers.get('github-authentication-token-expiration') };
}

export async function run([command, arg], { file, ask, print, ...net }) {
  const cfg = await load(file);
  const same = (email) => (u) => u.email.toLowerCase() === email.toLowerCase();

  if (command === 'list') {
    print(cfg.teamDomain && cfg.audience ? `Cloudflare: ${cfg.origin} (${cfg.teamDomain})` : 'Cloudflare: chưa cài (chạy lệnh cloudflare)');
    if (!cfg.users.length) print('Chưa có email nào.');
    for (const u of cfg.users) print(`${u.email}  ->  ${u.repo}`);
    return;
  }

  if (command === 'add') {
    const email = (await ask('Email đăng nhập: ')).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Problem('Email không hợp lệ.');
    const old = cfg.users.find(same(email));
    if (old) print(`Email này đang dùng kho ${old.repo}. Thông tin nhập tiếp theo sẽ thay thế.`);
    const repo = (await ask('Kho GitHub riêng tư chứa két (chủ/tên-kho): ')).trim()
      .replace(/^https:\/\/github\.com\//i, '').replace(/(\.git)?\/?$/, '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Problem('Tên kho phải có dạng chủ/tên-kho.');
    const shared = cfg.users.find((u) => !same(email)(u) && u.repo.toLowerCase() === repo.toLowerCase());
    if (shared) throw new Problem(`Kho này đã thuộc về ${shared.email}. Mỗi người cần một kho riêng.`);
    const token = (await ask('Token GitHub của kho này (không hiện khi gõ hoặc dán): ', true)).trim();
    if (!token) throw new Problem('Chưa nhập token.');
    print('Đang kiểm tra với GitHub ...');
    const { hasVault, expires } = await checkRepo({ repo, token }, net);
    cfg.users = [...cfg.users.filter((u) => !same(email)(u)), { email, repo, token }];
    await save(file, cfg);
    print(`Đã lưu: ${email}  ->  ${repo}`);
    print(hasVault ? 'Kho đã có két: mở bằng mật khẩu chính của két đó.' : 'Kho chưa có két: lần đầu mở trang sẽ được mời tạo két mới.');
    if (expires) print(`Token hết hạn: ${expires}. Trước ngày đó hãy tạo token mới và chạy lại lệnh add.`);
    return;
  }

  if (command === 'remove') {
    if (!arg) throw new Problem('Thiếu email: remove <email>');
    if (!cfg.users.some(same(arg))) throw new Problem(`Không có email ${arg}.`);
    cfg.users = cfg.users.filter((u) => !same(arg)(u));
    await save(file, cfg);
    print(`Đã bỏ ${arg}. Két trên GitHub vẫn còn nguyên.`);
    return;
  }

  if (command === 'cloudflare') {
    let team = (await ask('Team domain (vd: ten-nhom.cloudflareaccess.com): ')).trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/.*$/, '');
    if (/^[a-z0-9-]+$/.test(team)) team += '.cloudflareaccess.com';
    if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team)) throw new Problem('Team domain phải có dạng ten-nhom.cloudflareaccess.com.');
    const audience = (await ask('Application Audience (AUD) Tag: ')).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(audience)) throw new Problem('AUD Tag là chuỗi 64 ký tự gồm 0-9 và a-f.');
    let origin;
    try { origin = new URL((await ask('Địa chỉ trang (vd: https://vault.example.com): ')).trim()); } catch { throw new Problem('Địa chỉ trang không hợp lệ.'); }
    if (origin.protocol !== 'https:') throw new Problem('Địa chỉ trang phải bắt đầu bằng https://');
    let ok = false;
    try { ok = (await (net.fetch ?? fetch)(`https://${team}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(20_000) })).ok; } catch { /* reported below */ }
    if (!ok) throw new Problem(`Không tìm thấy ${team} trên Cloudflare. Kiểm tra lại tên nhóm và mạng.`);
    await save(file, { ...cfg, teamDomain: team, audience, origin: origin.origin });
    print('Đã lưu cài đặt Cloudflare. Không cần khởi động lại.');
    return;
  }

  throw new Problem('Dùng: node accounts.mjs add | list | remove <email> | cloudflare');
}

async function askTerminal(question, hidden = false) {
  process.stdout.write(question);
  const nowhere = new Writable({ write(_c, _e, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: hidden ? nowhere : process.stdout, terminal: hidden || undefined });
  try { return await rl.question(''); } finally { rl.close(); if (hidden) process.stdout.write('\n'); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { config: { type: 'string', default: join(here, '..', '..', 'data', 'config.json') }, github: { type: 'string' } },
    });
    await run(positionals, { file: values.config, ask: askTerminal, print: console.log, ...(values.github ? { github: values.github } : {}) });
  } catch (e) {
    if (!(e instanceof Problem)) throw e;
    console.error(`\n!!  ${e.message}`);
    process.exitCode = 1;
  }
}
