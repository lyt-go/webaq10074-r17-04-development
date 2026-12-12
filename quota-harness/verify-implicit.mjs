// 验证稳健性兜底：协调席先在交接控制台登记 48KiB 上限与首个预载站（北岭），
// 编制两份计划时不勾选表单里的共享开关，计划仍应自动携带共享额度且角色按首站判定。
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire('/usr/local/lib/node_modules/');
process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/s11-playwright-browsers';
const { chromium } = require('playwright');

const RUNTIME = '/tmp/quota-runtime';
const PUBLIC = join(RUNTIME, 'public');
const DL = join(RUNTIME, 'implicit-downloads');
const PORT = 5822;
const BASE = `http://127.0.0.1:${PORT}`;
const VERSION = '3.2.0';
await mkdir(DL, { recursive: true });

const server = spawn('node', [join('/workspace/quota-harness', 'quota-fixture-server.mjs'), PUBLIC, String(PORT)], { stdio: 'ignore' });
const results = [];
const check = (name, cond, detail = '') => { results.push({ name, ok: !!cond }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

let browser;
try {
  for (let i = 0; i < 40; i++) {
    try { await fetch(`${BASE}/__control/stats`); break; } catch { await sleep(250); }
  }
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ acceptDownloads: true });
  await context.addInitScript(`localStorage.setItem('release-verify-desk:entries', JSON.stringify({release:[{'发布版本':'${VERSION}'}]}));`);
  const page = await context.newPage();
  page.on('pageerror', e => console.log('[pageerror]', e.message));

  await page.goto(`${BASE}/release-audit.html`);
  await page.locator('#public-directory').setInputFiles(PUBLIC);
  await page.waitForFunction(() => /已核对\s*\d+\s*个公开文件/.test(document.querySelector('#public-result')?.textContent || ''));
  await page.click('#approve');
  await page.waitForFunction(() => document.querySelector('#receipt-result')?.textContent.includes('公开验收已签发'));

  await page.goto(`${BASE}/desk.html`);
  await page.fill('#draft', '<p>implicit quota fallback marker</p>');
  await page.click('#save');
  await page.selectOption('#receipt-version', VERSION);
  await page.click('#publish-notice');
  await page.waitForFunction(() => /读者简报已发布/.test(document.querySelector('#notice-result')?.textContent || ''));

  await page.goto(`${BASE}/reader-resource-planning.html`);
  await page.locator('#resource-public').setInputFiles(PUBLIC);
  await page.waitForFunction(() => /已核对 3\.2\.0/.test(document.querySelector('#resource-directory-status')?.textContent || ''));
  await page.selectOption('#resource-release', VERSION);

  // 先在控制台登记上限与首个预载站（默认就是北岭）
  await page.fill('#quota-cap-input', '49152');
  await page.fill('#quota-initial-site', '北岭');
  await page.click('#quota-cap-save');
  await page.waitForFunction(() => /首个预载站：北岭/.test(document.querySelector('#quota-coordinator-status')?.textContent || ''));

  async function makePlan(site, file) {
    await page.fill('#resource-target', site);
    await page.selectOption('#resource-primary', 'accessible');
    await page.selectOption('#resource-fallback', 'directions');
    await page.selectOption('#resource-preload', 'accessible');
    await page.fill('#resource-budget', '49152');
    // 故意不勾选 #resource-plan-quota-shared
    const dp = page.waitForEvent('download');
    await page.click('#resource-plan-download');
    const dl = await dp;
    const path = join(DL, file);
    await dl.saveAs(path);
    return JSON.parse(await readFile(path, 'utf8'));
  }
  const north = await makePlan('北岭', 'implicit-north.json');
  const south = await makePlan('南站', 'implicit-south.json');
  check('隐式兜底：北岭计划携带共享额度且角色为首站', north.quota?.mode === 'shared-issue-preload'
    && north.quota.capBytes === 49152 && north.quota.initial === true, JSON.stringify(north.quota));
  check('隐式兜底：南站计划携带同一额度且角色为承接站', south.quota?.mode === 'shared-issue-preload'
    && south.quota.capBytes === 49152 && south.quota.initial === false, JSON.stringify(south.quota));
  check('两份计划期标识一致', north.delivery.version === south.delivery.version
    && north.delivery.buildId === south.delivery.buildId && north.delivery.publishedAt === south.delivery.publishedAt);
} catch (error) {
  console.error(error);
  check('脚本执行', false, error.message);
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n隐式兜底验证：${results.length - failed}/${results.length} 通过`);
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
}
