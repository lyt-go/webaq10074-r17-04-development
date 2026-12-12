import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require = createRequire('/usr/local/lib/node_modules/');
process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/s11-playwright-browsers';
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:5821';
const requestPath = '/tmp/quota-runtime/downloads/s1-request.json';
const req = JSON.parse(await readFile(requestPath, 'utf8'));

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 1500, height: 1100 } });
await context.addInitScript((seed) => {
  localStorage.setItem('release-verify-desk:entries', JSON.stringify({ release: [{ '发布版本': seed.version }] }));
  localStorage.setItem('release-verify-desk:public-receipts', JSON.stringify({
    [seed.version]: { version: seed.version, buildId: seed.buildId, publishedFiles: 94, issuedAt: new Date().toISOString() },
  }));
  localStorage.setItem('release-verify-desk:reader-notices', JSON.stringify({
    [seed.version]: { version: seed.version, buildId: seed.buildId, markup: '<p>debug marker</p>', publishedAt: seed.publishedAt },
  }));
}, { version: req.issue.version, buildId: req.issue.buildId, publishedAt: req.issue.publishedAt });

const page = await context.newPage();
page.on('console', msg => console.log('[console]', msg.type(), msg.text()));
page.on('pageerror', err => console.log('[pageerror]', err.message));

await page.goto(`${BASE}/reader-resource-planning.html`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#quota-review');
await console.log('release value:', await page.inputValue('#resource-release').catch(e => `err ${e.message}`));

await page.locator('#quota-request-file').setInputFiles(requestPath);
await page.waitForFunction(() => /已导入/.test(document.querySelector('#quota-coordinator-status')?.textContent || ''), null, { timeout: 10000 });
console.log('status after import:', await page.textContent('#quota-coordinator-status'));
console.log('cards:', await page.locator('.quota-card').count());
const selector = `#quota-review .quota-card[data-request-id="${req.requestId}"] button[data-q-action="accept"]`;
console.log('accept buttons matching:', await page.locator(selector).count());
await page.locator(selector).click();
await new Promise(r => setTimeout(r, 800));
const badge = await page.locator(`#quota-review .quota-card[data-request-id="${req.requestId}"] [data-quota-status-label]`).textContent();
console.log('badge after click:', JSON.stringify(badge));
console.log('status after click:', JSON.stringify(await page.textContent('#quota-coordinator-status')));

// 探针：捕获阶段记录点击目标
await page.evaluate(() => {
  window.__clicks = [];
  document.addEventListener('click', e => {
    const btn = e.target.closest?.('button[data-q-action]');
    window.__clicks.push({ tag: e.target.tagName, id: e.target.id, action: btn?.dataset?.action ?? null });
  }, true);
});
await page.locator(selector).click();
await new Promise(r => setTimeout(r, 500));
console.log('captured clicks:', JSON.stringify(await page.evaluate(() => window.__clicks)));
console.log('badge after 2nd click:', JSON.stringify(await page.locator(`#quota-review .quota-card[data-request-id="${req.requestId}"] [data-quota-status-label]`).textContent()));

// 直接调用存储函数
const direct = await page.evaluate((id) => {
  try {
    const key = Object.keys(window.ReaderQuota.coordinatorLedger())[0];
    const issue = window.ReaderQuota.coordinatorLedger()[key].issue;
    const rec = window.ReaderQuota.acceptQuotaRequest(issue, id);
    return { ok: true, status: rec.status };
  } catch (e) { return { ok: false, error: e.message, stack: e.stack }; }
}, req.requestId);
console.log('direct accept:', JSON.stringify(direct));
console.log('badge after direct:', JSON.stringify(await page.locator(`#quota-review .quota-card[data-request-id="${req.requestId}"] [data-quota-status-label]`).textContent()));
await page.screenshot({ path: '/tmp/quota-runtime/debug-coord.png', fullPage: true });
await browser.close();
