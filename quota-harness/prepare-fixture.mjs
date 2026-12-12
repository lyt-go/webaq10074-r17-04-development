// 准备资源预算夹具：构建前端 → 复制 dist 为公开目录 →
// 放入恰好 48 KiB（49152 字节）的无障碍说明（不压缩、可核对哈希）→ 重写 release-manifest.json。
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { cp, mkdir, rm, writeFile, readdir, stat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const FRONTEND = resolve(process.env.FRONTEND_DIR ?? '/workspace/frontend');
const RUNTIME = resolve(process.env.QUOTA_RUNTIME ?? '/tmp/quota-runtime');
const PUBLIC = join(RUNTIME, 'public');
const VERSION = process.env.FIXTURE_VERSION ?? '3.2.0';
const TARGET_BYTES = 48 * 1024;

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// 生成带唯一验收标记、恰好 49152 字节的 UTF-8 说明正文。
function buildStatement() {
  const marker = 'QUOTA-ACCEPT-48K-MARKER-北岭南站同一期简报-20261212';
  const line = `无障碍候车说明（48 KiB 预载预算夹具）。${marker}。请沿无障碍通道前往西侧候车亭，遇台阶请联系服务台。\n`;
  let text = line;
  while (Buffer.byteLength(text, 'utf8') + 128 < TARGET_BYTES) text += line;
  const base = Buffer.from(text, 'utf8');
  // 用纯 ASCII 填充到精确字节数，避免截断多字节字符。
  const pad = TARGET_BYTES - base.length;
  if (pad < 0) throw new Error('生成的说明超过 48 KiB');
  const padding = Buffer.from(`\n[fixture-padding ${'0123456789ABCDEF'.repeat(64)}]\n`, 'utf8');
  const out = Buffer.concat([base, padding.subarray(0, pad)]);
  if (out.length !== TARGET_BYTES) throw new Error(`说明大小不是 48 KiB：${out.length}`);
  return out;
}

async function walkFiles(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(full, rel));
    else if (entry.isFile()) files.push({ rel, full });
  }
  return files;
}

async function main() {
  console.log('[fixture] 构建前端…');
  execSync('npm run build', { cwd: FRONTEND, stdio: 'inherit', env: process.env });

  await rm(PUBLIC, { recursive: true, force: true });
  await mkdir(PUBLIC, { recursive: true });
  await cp(join(FRONTEND, 'dist'), PUBLIC, { recursive: true });

  const statement = buildStatement();
  const statementPath = join(PUBLIC, 'reader-attachments', 'accessible.txt');
  await mkdir(join(PUBLIC, 'reader-attachments'), { recursive: true });
  await writeFile(statementPath, statement);
  console.log(`[fixture] 48 KiB 说明已写入 ${statementPath}（${statement.length} 字节，sha256=${sha256(statement)}）`);

  const all = await walkFiles(PUBLIC);
  const manifestFiles = [];
  for (const file of all) {
    if (file.rel === 'release-manifest.json') continue;
    const data = await readFile(file.full);
    manifestFiles.push({ path: file.rel, bytes: data.length, sha256: sha256(data) });
  }
  manifestFiles.sort((a, b) => a.path.localeCompare(b.path));
  const buildId = sha256(JSON.stringify(manifestFiles));
  const manifest = { version: VERSION, buildId, files: manifestFiles };
  await writeFile(join(PUBLIC, 'release-manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`[fixture] 清单 ${manifestFiles.length} 个文件，version=${VERSION} buildId=${buildId}`);
  console.log(JSON.stringify({ public: PUBLIC, version: VERSION, buildId, statementSha: sha256(statement), statementBytes: statement.length }));
}

main().catch(error => { console.error(error); process.exit(1); });
