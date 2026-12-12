// 读者资源计划 · 同一期简报跨站预载额度交接 —— 独立验收脚本（Playwright）。
//
// 覆盖任务书全部情节：
//  A. 北岭请求已开始、正文未到；协调席受理南站承接申请；等待期两站显示各自现行简报；
//     南站冷开不自动下载；空缓存 + 不压缩；读者主动打开前两站实收说明正文合计 ≤ 48 KiB。
//  B. 北岭正文到达前交回（0 正文）；协调席签发承接凭据；南站冷开实际预载 48 KiB 并可打开/下载；
//     北岭重开指引、重选旧计划都不恢复自动预载；主动打开仍可办理。
//  C. 重走一遍：北岭先收完 48 KiB 再交回；额度不恢复；南站只能按需下载；
//     协调席回查同时辨认 已承接 / 等确认 / 额度已用完只能按需阅读 三种申请。
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire('/usr/local/lib/node_modules/');
process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/s11-playwright-browsers';
const { chromium } = require('playwright');

const RUNTIME = process.env.QUOTA_RUNTIME ?? '/tmp/quota-runtime';
const PUBLIC = join(RUNTIME, 'public');
const DOWNLOADS = join(RUNTIME, 'downloads');
const REPORT_DIR = join(new URL('.', import.meta.url).pathname);
const PORT = Number(process.env.QUOTA_PORT ?? 5821);
const BASE = `http://127.0.0.1:${PORT}`;
const VERSION = '3.2.0';
const MARKER = 'QUOTA-ACCEPT-48K-MARKER';
const FORTY_EIGHT = 48 * 1024;

await mkdir(DOWNLOADS, { recursive: true });

const checks = [];
const pageErrors = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: Boolean(cond), detail: detail == null ? '' : String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
function assert(name, cond, detail) {
  check(name, cond, detail);
  if (!cond) throw new Error(`断言失败：${name} ${detail ?? ''}`);
}

async function control(pathname, payload) {
  const response = await fetch(BASE + pathname, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload ?? {}),
  });
  return response.json();
}
async function serverStats() {
  const response = await fetch(`${BASE}/__control/stats`);
  return response.json();
}
async function setMode(mode) {
  return control('/__control/mode', { mode });
}
async function waitFor(predicate, { timeout = 20000, interval = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

async function waitAuditVerified(page, timeout = 40000) {
  await page.waitForFunction(() => /已核对\s*\d+\s*个公开文件/.test(document.querySelector('#public-result')?.textContent || ''),
    null, { timeout });
}
async function waitForText(page, selector, pattern, timeout = 15000) {
  await page.waitForFunction(({ sel, src }) => {
    const el = document.querySelector(sel);
    return Boolean(el && new RegExp(src).test(el.textContent || ''));
  }, { sel: selector, src: pattern.source }, { timeout });
}
async function waitQuotaText(page, pattern, timeout = 15000) {
  await page.waitForFunction(src => {
    const root = document.querySelector('#site-quota-plan');
    return Boolean(root && !root.hidden && new RegExp(src).test(root.textContent || ''));
  }, pattern.source, { timeout });
}
async function waitCardStatus(page, requestId, label, timeout = 15000) {
  await page.waitForFunction(({ id, wanted }) => {
    const card = document.querySelector(`#quota-review .quota-card[data-request-id="${id}"]`);
    const badge = card?.querySelector('[data-quota-status-label]');
    return Boolean(badge && badge.textContent.trim() === wanted);
  }, { id: requestId, wanted: label }, { timeout });
}

async function withDownload(page, action, savePath) {
  const downloadPromise = page.waitForEvent('download', { timeout: 20000 });
  await action();
  const download = await downloadPromise;
  await download.saveAs(savePath);
  return { path: savePath, filename: download.suggestedFilename() };
}
async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

// ---- 网络字节计量（CDP，按页面/设备上下文） ----
async function attachMeter(page) {
  const meter = { requests: [], byRequest: new Map(), cdp: null };
  page.on('request', request => {
    if (request.url().includes('/reader-attachments/accessible.txt')) {
      meter.requests.push({ at: Date.now(), url: request.url() });
    }
  });
  try {
    const cdp = await page.context().newCDPSession(page);
    meter.cdp = cdp;
    await cdp.send('Network.enable');
    await cdp.send('Network.clearBrowserCache').catch(() => {});
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.url.includes('/reader-attachments/accessible.txt')) {
        meter.byRequest.set(requestId, { bytes: 0, encoded: 0, failed: null, finished: false });
      }
    });
    cdp.on('Network.dataReceived', ({ requestId, dataLength, encodedDataLength }) => {
      const rec = meter.byRequest.get(requestId);
      if (rec) { rec.bytes += dataLength; rec.encoded = Math.max(rec.encoded, encodedDataLength || 0); }
    });
    cdp.on('Network.loadingFailed', ({ requestId, errorText }) => {
      const rec = meter.byRequest.get(requestId);
      if (rec) rec.failed = errorText;
    });
    cdp.on('Network.loadingFinished', ({ requestId }) => {
      const rec = meter.byRequest.get(requestId);
      if (rec) rec.finished = true;
    });
  } catch (error) {
    console.warn('CDP 计量不可用：', error.message);
  }
  return meter;
}
function meterBytes(meter) {
  let sum = 0;
  for (const rec of meter.byRequest.values()) sum += rec.bytes;
  return sum;
}
function meterEncoded(meter) {
  let sum = 0;
  for (const rec of meter.byRequest.values()) sum += rec.encoded;
  return sum;
}

async function openGuidance(device, site) {
  const page = await device.context.newPage();
  page.on('pageerror', error => pageErrors.push({ url: page.url(), message: String(error?.message ?? error) }));
  const meter = await attachMeter(page);
  device.meters.push(meter);
  await page.goto(`${BASE}/site-notice.html?site=${encodeURIComponent(site)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#site-quota-plan', { timeout: 15000 });
  return { page, meter };
}

const SEED_ENTRIES = `localStorage.setItem('release-verify-desk:entries', JSON.stringify({release:[{id:1,status:'已确认','发布版本':'${VERSION}'}]}));`;

async function newDevice(browser, tag) {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(SEED_ENTRIES);
  return { tag, context, meters: [] };
}

// 完整接班：公开目录验收签发 → 选入计划核对启用 → 交件领取 → 启用现行指引。
async function provisionStation(device, { site, planPath, tag }) {
  const { context } = device;
  let page = await context.newPage();
  await page.goto(`${BASE}/release-audit.html`, { waitUntil: 'domcontentloaded' });
  await page.locator('#public-directory').setInputFiles(PUBLIC);
  await waitAuditVerified(page);
  await page.click('#approve');
  await page.waitForFunction(() => document.querySelector('#receipt-result')?.textContent.includes('公开验收已签发'), null, { timeout: 15000 });
  await page.close();

  page = await context.newPage();
  await page.goto(`${BASE}/reader-resource-planning.html`, { waitUntil: 'domcontentloaded' });
  await page.locator('#resource-public').setInputFiles(PUBLIC);
  await page.waitForFunction(() => document.querySelector('#resource-directory-status')?.textContent.includes('已核对 3.2.0'), null, { timeout: 40000 });
  await page.fill('#resource-site', site);
  await page.locator('#resource-plan-file').setInputFiles(planPath);
  await page.click('#resource-plan-confirm button');
  await page.waitForFunction((wanted) => document.querySelector('#resource-plan-status')?.textContent.includes(wanted),
    `已核对并启用本站资源计划`, { timeout: 15000 });
  const deliveryPath = join(DOWNLOADS, `${tag}-delivery.json`);
  await withDownload(page, () => page.click('#resource-delivery-download'), deliveryPath);
  await page.close();

  page = await context.newPage();
  await page.goto(`${BASE}/release-handover.html`, { waitUntil: 'domcontentloaded' });
  await page.fill('#receiver', site);
  await page.locator('#delivery').setInputFiles(deliveryPath);
  await page.waitForFunction(() => document.querySelector('#receive-result')?.textContent.includes('请核对'), null, { timeout: 15000 });
  await page.click('#accept-delivery');
  await page.waitForFunction(() => document.querySelector('#receive-result')?.textContent.includes('已确认领取'), null, { timeout: 15000 });
  await page.click('#start-notice');
  await page.waitForFunction((wanted) => document.querySelector('#site-notice-status')?.textContent.includes(wanted),
    `正在使用 ${VERSION}`, { timeout: 15000 });
  await page.close();
  return deliveryPath;
}

// ---- 启动夹具服务器 ----
const serverProc = spawn('node', [join(REPORT_DIR, 'quota-fixture-server.mjs'), PUBLIC, String(PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
serverProc.stdout.on('data', chunk => process.stdout.write(`[fixture] ${chunk}`));
serverProc.stderr.on('data', chunk => process.stderr.write(`[fixture-err] ${chunk}`));

let browser;
const screenshots = [];
try {
  await waitFor(async () => {
    try { await serverStats(); return true; } catch { return false; }
  }, { timeout: 15000, label: '夹具服务器启动' });
  await control('/__control/reset', {});

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  // ============ 协调席：验收、发布同一期简报、编制两份计划、登记 48 KiB 上限 ============
  const coord = await browser.newContext({ acceptDownloads: true, viewport: { width: 1500, height: 1100 } });
  await coord.addInitScript(SEED_ENTRIES);
  const coordPage = await coord.newPage();
  coordPage.on('pageerror', error => pageErrors.push({ url: coordPage.url(), message: String(error?.message ?? error) }));
  await coordPage.goto(`${BASE}/release-audit.html`, { waitUntil: 'domcontentloaded' });
  await coordPage.locator('#public-directory').setInputFiles(PUBLIC);
  await waitAuditVerified(coordPage);
  await coordPage.click('#approve');
  await coordPage.waitForFunction(() => document.querySelector('#receipt-result')?.textContent.includes('公开验收已签发'), null, { timeout: 15000 });

  await coordPage.goto(`${BASE}/desk.html`, { waitUntil: 'domcontentloaded' });
  await coordPage.fill('#draft', `<p>${MARKER} 同一期正式简报正文：北岭与南站共用本期（3.2.0）无障碍说明预载额度。验收时间 2026-12-12。</p>`);
  await coordPage.click('#save');
  await coordPage.selectOption('#receipt-version', VERSION);
  await coordPage.click('#publish-notice');
  await waitForText(coordPage, '#notice-result', /3\.2\.0 读者简报已发布/);

  await coordPage.goto(`${BASE}/reader-resource-planning.html`, { waitUntil: 'domcontentloaded' });
  await coordPage.locator('#resource-public').setInputFiles(PUBLIC);
  await waitForText(coordPage, '#resource-directory-status', /已核对 3\.2\.0/);
  await coordPage.selectOption('#resource-release', VERSION);

  async function createPlan({ site, initial, filename }) {
    await coordPage.fill('#resource-target', site);
    await coordPage.selectOption('#resource-primary', 'accessible');
    await coordPage.selectOption('#resource-fallback', 'directions');
    await coordPage.selectOption('#resource-preload', 'accessible');
    await coordPage.fill('#resource-budget', String(FORTY_EIGHT));
    await coordPage.check('#resource-plan-quota-shared');
    await coordPage.fill('#resource-plan-quota-cap', String(FORTY_EIGHT));
    if (initial) await coordPage.check('#resource-plan-quota-initial');
    else await coordPage.uncheck('#resource-plan-quota-initial');
    const path = join(DOWNLOADS, filename);
    await withDownload(coordPage, () => coordPage.click('#resource-plan-download'), path);
    await waitForText(coordPage, '#resource-create-status', new RegExp(`已为 ${site} 下载`));
    return readJson(path);
  }
  const northPlan = await createPlan({ site: '北岭', initial: true, filename: 'plan-north.json' });
  const southPlan = await createPlan({ site: '南站', initial: false, filename: 'plan-south.json' });
  assert('两份计划均携带 48 KiB 共享额度且预载 48KiB 说明',
    northPlan.quota?.capBytes === FORTY_EIGHT && northPlan.quota.initial === true
    && southPlan.quota?.capBytes === FORTY_EIGHT && southPlan.quota.initial === false
    && northPlan.preload === 'accessible' && southPlan.preload === 'accessible'
    && northPlan.files.find(f => f.name === 'accessible').bytes === FORTY_EIGHT,
    `north=${JSON.stringify(northPlan.quota)} south=${JSON.stringify(southPlan.quota)}`);

  await coordPage.fill('#quota-cap-input', String(FORTY_EIGHT));
  await coordPage.click('#quota-cap-save');
  await waitForText(coordPage, '#quota-coordinator-status', /登记为 49152 字节/);
  check('协调席把这期自动预载上限设为 48 KiB', true);

  // ============ 两台独立接班设备完成核签、领取、启用 ============
  const n1 = await newDevice(browser, 'N1-北岭');
  const s1 = await newDevice(browser, 'S1-南站');
  await provisionStation(n1, { site: '北岭', planPath: join(DOWNLOADS, 'plan-north.json'), tag: 'n1' });
  await provisionStation(s1, { site: '南站', planPath: join(DOWNLOADS, 'plan-south.json'), tag: 's1' });
  check('两台独立接班设备均完成验收/核签/领取/启用', true);

  // ============ 情节 A：北岭请求在途、正文未到；协调席受理南站申请 ============
  await control('/__control/reset', {});
  await setMode('hold');

  const n1g = await openGuidance(n1, '北岭');
  await waitFor(async () => (await serverStats()).fixtureRequests >= 1, { label: '北岭说明请求已到达夹具' });
  await sleep(250);
  const n1PhaseHeld = (await n1g.page.locator('[data-quota-phase]').textContent()).trim();
  check('A1 北岭的说明请求已经开始、还没收到正文', /请求已开始，正在等待正文/.test(n1PhaseHeld), n1PhaseHeld);
  const heldStats = await serverStats();
  const northHeldRec = heldStats.requests.find(r => r.url.endsWith('/reader-attachments/accessible.txt') && r.state === 'started');
  check('A2 夹具尚未向北岭写出说明正文', Boolean(northHeldRec) && northHeldRec.bodyBytesWritten === 0,
    JSON.stringify(northHeldRec));

  const s1g = await openGuidance(s1, '南站');
  await waitQuotaText(s1g.page, /在收到协调席承接凭据前，冷开指引不会自动下载/);
  await sleep(400);
  check('A3 等待期间南站冷开不自动下载另一份说明', s1g.meter.requests.length === 0,
    `south accessible requests=${s1g.meter.requests.length}`);

  const s1RequestPath = join(DOWNLOADS, 's1-request.json');
  await withDownload(s1g.page, () => s1g.page.click('#site-quota-request'), s1RequestPath);
  const s1Request = await readJson(s1RequestPath);
  check('A4 南站承接申请指向同一期与 48KiB 说明',
    s1Request.type === 'reader-resource-quota-request' && s1Request.site === '南站'
    && s1Request.issue.version === VERSION && s1Request.issue.buildId === northPlan.delivery.buildId
    && s1Request.preload.bytes === FORTY_EIGHT && s1Request.planId === southPlan.id,
    `${s1Request.requestId}`);

  await coordPage.locator('#quota-request-file').setInputFiles(s1RequestPath);
  await waitForText(coordPage, '#quota-coordinator-status', /已导入 南站 的承接申请/);
  await coordPage.click(`#quota-review .quota-card[data-request-id="${s1Request.requestId}"] button[data-q-action="accept"]`);
  await waitCardStatus(coordPage, s1Request.requestId, '等确认');
  const summaryAfterAccept = await coordPage.locator('#quota-summary').textContent();
  check('A5 协调席受理后该申请在回查中显示“等确认”', /等确认 1/.test(summaryAfterAccept), summaryAfterAccept.replace(/\s+/g, ' ').trim());

  const n1State = await n1g.page.locator('#site-reader-state').textContent();
  const n1Article = await n1g.page.locator('#site-reader-notice').textContent();
  const s1State = await s1g.page.locator('#site-reader-state').textContent();
  const s1Article = await s1g.page.locator('#site-reader-notice').textContent();
  check('A6 等待期北岭现行指引仍显示实际启用的本站简报', /北岭 正在使用 3\.2\.0/.test(n1State) && n1Article.includes(MARKER), n1State.trim());
  check('A7 等待期南站现行指引仍显示实际启用的本站简报', /南站 正在使用 3\.2\.0/.test(s1State) && s1Article.includes(MARKER), s1State.trim());

  // 读者按需打开的能力（先打开小的备用说明验证阅读通道；48KiB 核准说明的按需打开在交回后专门核对）
  await s1g.page.selectOption('#site-resource-choice', 'directions');
  await s1g.page.click('#site-resource-open');
  await s1g.page.waitForFunction(() => !document.querySelector('#site-resource-text')?.hidden
    && document.querySelector('#site-resource-text')?.textContent.includes('北岭现场步行说明'), null, { timeout: 10000 });
  check('A8 等待期间读者可按需打开本站已核准说明（备用件通道）', true);

  await sleep(400);
  const checkpointStats = await serverStats();
  const bytesN1Held = meterBytes(n1g.meter);
  const bytesS1Waiting = meterBytes(s1g.meter);
  check('A9 读者主动打开 48KiB 说明之前，两台设备实收说明正文合计 ≤ 48 KiB',
    bytesN1Held + bytesS1Waiting <= FORTY_EIGHT,
    `CDP n1=${bytesN1Held}(encoded ${meterEncoded(n1g.meter)}) s1=${bytesS1Waiting}; serverBody=${checkpointStats.fixtureBodyBytesWritten}`);
  check('A10 空缓存/不压缩口径下等待期 48KiB 正文传出量为 0', checkpointStats.fixtureBodyBytesWritten === 0,
    `serverBody=${checkpointStats.fixtureBodyBytesWritten}`);

  // ============ 情节 B：北岭正文到达前交回 → 南站承接 → 冷开预载 48KiB ============
  const n1ReturnPath = join(DOWNLOADS, 'n1-return.json');
  await withDownload(n1g.page, () => n1g.page.click('#site-quota-return'), n1ReturnPath);
  const n1Return = await readJson(n1ReturnPath);
  check('B1 北岭交回凭据确认正文到达前交回、实际正文 0 字节',
    n1Return.type === 'reader-resource-quota-return' && n1Return.completed === false
    && n1Return.committedBytes === 0 && n1Return.abortedInFlight === true
    && n1Return.planId === northPlan.id, JSON.stringify({ c: n1Return.completed, b: n1Return.committedBytes, a: n1Return.abortedInFlight }));

  await waitFor(async () => (await serverStats()).fixtureAborted >= 1, { label: '北岭在途请求被中止' });
  await sleep(300);
  const n1PhaseReturned = (await n1g.page.locator('[data-quota-phase]').textContent()).trim();
  const n1QuotaStatus = (await n1g.page.locator('#site-quota-status').textContent()).trim();
  check('B2 北岭页面显示请求已中止且没有取得正文', /已中止|交回/.test(n1PhaseReturned) && /正文到达前完成交回/.test(n1QuotaStatus),
    `${n1PhaseReturned} | ${n1QuotaStatus}`);
  const statsAfterAbort = await serverStats();
  const n1AbortRec = statsAfterAbort.requests.find(r => r.returnId === undefined && r.state === 'aborted');
  check('B3 夹具侧北岭连接中止前写出正文为 0', Boolean(n1AbortRec) && n1AbortRec.bodyBytesWritten === 0,
    JSON.stringify(n1AbortRec));

  await coordPage.locator('#quota-return-file').setInputFiles(n1ReturnPath);
  await waitForText(coordPage, '#quota-coordinator-status', /已导入 北岭 的交回凭据/);

  const grantPath = join(DOWNLOADS, 's1-grant.json');
  const grantDl = coordPage.waitForEvent('download', { timeout: 20000 });
  await coordPage.click(`#quota-review .quota-card[data-request-id="${s1Request.requestId}"] button[data-q-action="handover"]`);
  const grantDownload = await grantDl;
  await grantDownload.saveAs(grantPath);
  const grant = await readJson(grantPath);
  check('B4 协调席凭 0 字节交回签发全额 48KiB 承接凭据给南站',
    grant.type === 'reader-resource-quota-grant' && grant.grantedBytes === FORTY_EIGHT
    && grant.capBytes === FORTY_EIGHT && grant.toSite === '南站' && grant.planId === southPlan.id
    && grant.requestId === s1Request.requestId && grant.returnId === n1Return.returnId,
    `granted=${grant.grantedBytes}`);
  await waitCardStatus(coordPage, s1Request.requestId, '等确认');
  await waitForText(coordPage, '#quota-coordinator-status', /签发承接凭据/);

  await setMode('fast');
  await s1g.page.close();
  const s1cold = await openGuidance(s1, '南站');
  await waitQuotaText(s1cold.page, /在收到协调席承接凭据前，冷开指引不会自动下载/);
  await sleep(300);
  check('B5 南站新冷开页面在导入凭据前仍不自动下载', s1cold.meter.requests.length === 0, `requests=${s1cold.meter.requests.length}`);

  await s1cold.page.locator('#site-quota-grant-file').setInputFiles(grantPath);
  await waitQuotaText(s1cold.page, /说明正文已完整收齐（49152 字节）/, 25000);
  await s1cold.page.waitForSelector('#site-quota-ack-download:not([disabled])', { timeout: 10000 });
  check('B6 南站导入承接凭据后实际预载完核准的 48 KiB 说明', meterBytes(s1cold.meter) === FORTY_EIGHT,
    `cdpBytes=${meterBytes(s1cold.meter)} encoded=${meterEncoded(s1cold.meter)}`);

  const s1AckPath = join(DOWNLOADS, 's1-ack.json');
  await withDownload(s1cold.page, () => s1cold.page.click('#site-quota-ack-download'), s1AckPath);
  const ack = await readJson(s1AckPath);
  check('B7 南站自动生成并下载承接完成确认（实收 48KiB）',
    ack.type === 'reader-resource-quota-ack' && ack.receivedBytes === FORTY_EIGHT && ack.site === '南站'
    && ack.grantId === grant.grantId, `received=${ack.receivedBytes}`);

  await s1cold.page.click('#site-resource-open');
  await s1cold.page.waitForFunction(marker => {
    const el = document.querySelector('#site-resource-text');
    return el && !el.hidden && el.textContent.includes(marker);
  }, MARKER, { timeout: 10000 });
  check('B8 南站打开已预载说明时复用当前加载、不产生第二个请求', s1cold.meter.requests.length === 1,
    `requests=${s1cold.meter.requests.length}`);
  const s1StatementPath = join(DOWNLOADS, 's1-statement.txt');
  await withDownload(s1cold.page, () => s1cold.page.click('#site-resource-download'), s1StatementPath);
  const s1Statement = await readFile(s1StatementPath);
  check('B9 南站可下载核准的 48 KiB 说明且内容为夹具正文', s1Statement.length === FORTY_EIGHT && s1Statement.includes(MARKER),
    `bytes=${s1Statement.length}`);

  await coordPage.locator('#quota-ack-file').setInputFiles(s1AckPath);
  await waitForText(coordPage, '#quota-coordinator-status', /承接完成确认/);
  await waitCardStatus(coordPage, s1Request.requestId, '已承接');
  check('B10 协调席回查把第一次申请辨认作“已承接”', true);

  // 第一次流程的总口径：北岭 0 + 南站 48KiB
  await sleep(300);
  const statsB = await serverStats();
  const run1AutoBytes = meterBytes(n1g.meter) + meterBytes(s1cold.meter);
  check('B11 第一次交接两台设备自动预载正文合计 = 48 KiB（无 96 KiB）',
    run1AutoBytes === FORTY_EIGHT && statsB.fixtureBodyBytesWritten === FORTY_EIGHT,
    `cdpSum=${run1AutoBytes} server=${statsB.fixtureBodyBytesWritten}`);

  // 北岭重开指引：不恢复自动预载
  await n1g.page.close();
  const n1Reopen = await openGuidance(n1, '北岭');
  await waitQuotaText(n1Reopen.page, /本期自动预载已注销|不会恢复/);
  await sleep(500);
  check('B12 北岭交回后重开现行指引不恢复本期自动预载', n1Reopen.meter.requests.length === 0,
    `requests=${n1Reopen.meter.requests.length}`);

  // 北岭重新选入以前下载的正式计划并核对启用
  const n1ReplanPage = await n1.context.newPage();
  await n1ReplanPage.goto(`${BASE}/reader-resource-planning.html`, { waitUntil: 'domcontentloaded' });
  await n1ReplanPage.locator('#resource-public').setInputFiles(PUBLIC);
  await waitForText(n1ReplanPage, '#resource-directory-status', /已核对 3\.2\.0/);
  await n1ReplanPage.fill('#resource-site', '北岭');
  await n1ReplanPage.locator('#resource-plan-file').setInputFiles(join(DOWNLOADS, 'plan-north.json'));
  await n1ReplanPage.click('#resource-plan-confirm button');
  await waitForText(n1ReplanPage, '#resource-plan-status', /已核对并启用本站资源计划/);
  await n1ReplanPage.close();

  const n1Reopen2 = await openGuidance(n1, '北岭');
  await waitQuotaText(n1Reopen2.page, /本期自动预载已注销|不会恢复/);
  await sleep(500);
  check('B13 北岭重新选入旧正式计划后仍不恢复本期自动预载', n1Reopen2.meter.requests.length === 0,
    `requests=${n1Reopen2.meter.requests.length}`);
  await n1Reopen2.page.click('#site-resource-open');
  await n1Reopen2.page.waitForFunction(marker => {
    const el = document.querySelector('#site-resource-text');
    return el && !el.hidden && el.textContent.includes(marker);
  }, MARKER, { timeout: 20000 });
  check('B14 北岭交回后读者主动打开说明仍可办理（按需 48KiB）', meterBytes(n1Reopen2.meter) === FORTY_EIGHT,
    `manualCdpBytes=${meterBytes(n1Reopen2.meter)}`);

  // ============ 情节 C：从头再走一遍——北岭先收满 48KiB，交回不恢复额度 ============
  await control('/__control/reset', {});
  await setMode('fast');
  const n2 = await newDevice(browser, 'N2-北岭2');
  const s2 = await newDevice(browser, 'S2-南站2');
  await provisionStation(n2, { site: '北岭', planPath: join(DOWNLOADS, 'plan-north.json'), tag: 'n2' });
  await provisionStation(s2, { site: '南站', planPath: join(DOWNLOADS, 'plan-south.json'), tag: 's2' });

  const n2g = await openGuidance(n2, '北岭');
  await waitQuotaText(n2g.page, /说明正文已完整收齐（49152 字节）/, 25000);
  check('C1 第二轮北岭真的收完 48 KiB', meterBytes(n2g.meter) === FORTY_EIGHT, `bytes=${meterBytes(n2g.meter)}`);

  // 关闭窗口后重新打开（消费记录留在设备台账），再办理交回
  await n2g.page.close();
  const n2g2 = await openGuidance(n2, '北岭');
  await waitQuotaText(n2g2.page, /说明正文已完整收齐（49152 字节）/, 25000);
  const n2ReturnPath = join(DOWNLOADS, 'n2-return.json');
  await withDownload(n2g2.page, () => n2g2.page.click('#site-quota-return'), n2ReturnPath);
  const n2Return = await readJson(n2ReturnPath);
  check('C2 北岭收完后交回凭据如实记录已用 48 KiB',
    n2Return.completed === true && n2Return.committedBytes === FORTY_EIGHT,
    `completed=${n2Return.completed} bytes=${n2Return.committedBytes}`);
  const n2AfterReturn = await openGuidance(n2, '北岭');
  await waitQuotaText(n2AfterReturn.page, /本期自动预载已注销|不会恢复/);
  await sleep(400);
  check('C3 交回后北岭重开不再自动预载（关闭窗口没有把已收字节变回额度）',
    n2AfterReturn.meter.requests.length === 0, `requests=${n2AfterReturn.meter.requests.length}`);

  const s2g = await openGuidance(s2, '南站');
  await waitQuotaText(s2g.page, /在收到协调席承接凭据前，冷开指引不会自动下载/);
  const s2RequestPath = join(DOWNLOADS, 's2-request.json');
  await withDownload(s2g.page, () => s2g.page.click('#site-quota-request'), s2RequestPath);
  const s2Request = await readJson(s2RequestPath);

  await coordPage.locator('#quota-request-file').setInputFiles(s2RequestPath);
  await waitForText(coordPage, '#quota-coordinator-status', /已导入 南站 的承接申请/);
  await coordPage.click(`#quota-review .quota-card[data-request-id="${s2Request.requestId}"] button[data-q-action="accept"]`);
  await waitCardStatus(coordPage, s2Request.requestId, '等确认');
  await coordPage.locator('#quota-return-file').setInputFiles(n2ReturnPath);
  await waitForText(coordPage, '#quota-coordinator-status', /已导入 北岭 的交回凭据/);

  const exhaustedPath = join(DOWNLOADS, 's2-exhausted.json');
  const exhaustedDl = coordPage.waitForEvent('download', { timeout: 20000 });
  await coordPage.click(`#quota-review .quota-card[data-request-id="${s2Request.requestId}"] button[data-q-action="handover"]`);
  const exhaustedDownload = await exhaustedDl;
  await exhaustedDownload.saveAs(exhaustedPath);
  const exhausted = await readJson(exhaustedPath);
  check('C4 额度已用完时协调席出具“额度用完通知”而非承接凭据',
    exhausted.type === 'reader-resource-quota-exhausted' && exhausted.usedBytes === FORTY_EIGHT
    && exhausted.grantedBytes === 0 && exhausted.requestId === s2Request.requestId,
    `used=${exhausted.usedBytes}`);
  await waitCardStatus(coordPage, s2Request.requestId, '额度已用完，只能按需阅读');
  check('C5 协调席把第二轮申请辨认作“额度已用完，只能按需阅读”', true);

  await s2g.page.locator('#site-quota-exhausted-file').setInputFiles(exhaustedPath);
  await waitQuotaText(s2g.page, /本期额度已用完，本站不再自动预载/);
  await sleep(400);
  check('C6 南站收到用完通知后不发生自动下载', s2g.meter.requests.length === 0, `requests=${s2g.meter.requests.length}`);

  await s2g.page.click('#site-resource-open');
  await s2g.page.waitForFunction(marker => {
    const el = document.querySelector('#site-resource-text');
    return el && !el.hidden && el.textContent.includes(marker);
  }, MARKER, { timeout: 20000 });
  const s2StatementPath = join(DOWNLOADS, 's2-statement.txt');
  await withDownload(s2g.page, () => s2g.page.click('#site-resource-download'), s2StatementPath);
  const s2Statement = await readFile(s2StatementPath);
  check('C7 额度用完后南站仍可按需打开并下载本来核准的 48 KiB 说明',
    s2Statement.length === FORTY_EIGHT && s2Statement.includes(MARKER), `bytes=${s2Statement.length}`);
  const s2Reopen = await openGuidance(s2, '南站');
  await waitQuotaText(s2Reopen.page, /额度已用完|仅可按需/);
  await sleep(400);
  check('C8 南站重开指引仍维持按需阅读、不自动预载', s2Reopen.meter.requests.length === 0,
    `requests=${s2Reopen.meter.requests.length}`);

  // ============ 第三份申请留在“等确认”，凑齐协调席回查的三类辨认 ============
  const s3 = await newDevice(browser, 'S3-南站-待确认');
  await provisionStation(s3, { site: '南站', planPath: join(DOWNLOADS, 'plan-south.json'), tag: 's3' });
  const s3g = await openGuidance(s3, '南站');
  await waitQuotaText(s3g.page, /在收到协调席承接凭据前/);
  const s3RequestPath = join(DOWNLOADS, 's3-request.json');
  await withDownload(s3g.page, () => s3g.page.click('#site-quota-request'), s3RequestPath);
  const s3Request = await readJson(s3RequestPath);
  await coordPage.locator('#quota-request-file').setInputFiles(s3RequestPath);
  await waitForText(coordPage, '#quota-coordinator-status', /已导入 南站 的承接申请/);
  await coordPage.click(`#quota-review .quota-card[data-request-id="${s3Request.requestId}"] button[data-q-action="accept"]`);
  await waitCardStatus(coordPage, s3Request.requestId, '等确认');

  const finalReview = (await coordPage.locator('#quota-review').textContent()).replace(/\s+/g, ' ');
  const finalSummary = (await coordPage.locator('#quota-summary').textContent()).replace(/\s+/g, ' ');
  check('D1 回查同一期可辨认“已承接”申请', /已承接/.test(finalReview) && /已承接 1/.test(finalSummary), finalSummary.trim());
  check('D2 回查同一期可辨认“等确认”申请', /等确认/.test(finalReview) && /等确认 1/.test(finalSummary), finalSummary.trim());
  check('D3 回查同一期可辨认“额度已用完，只能按需阅读”申请',
    finalReview.includes('额度已用完，只能按需阅读') && /额度用完·按需阅读 1/.test(finalSummary), finalSummary.trim());

  const ledgerPath = join(DOWNLOADS, 'coord-ledger.json');
  await withDownload(coordPage, () => coordPage.click('#quota-export'), ledgerPath);
  const ledgerFile = await readJson(ledgerPath);
  const statuses = Object.values(ledgerFile.ledger.requests).map(r => r.status);
  check('D4 台账导出含三份申请且状态分别为 taken-over / exhausted / accepted',
    statuses.includes('taken-over') && statuses.includes('exhausted') && statuses.includes('accepted'),
    statuses.join(','));

  // 直接从两个站点现行指引做最终核对（DOM 层面）
  const finalNorth = await openGuidance(n1, '北岭');
  const finalSouth = await openGuidance(s1, '南站');
  const fnState = await finalNorth.page.locator('#site-reader-state').textContent();
  const fsState = await finalSouth.page.locator('#site-reader-state').textContent();
  const fnQuota = await finalNorth.page.locator('#site-quota-summary').textContent();
  const fsQuota = await finalSouth.page.locator('#site-quota-summary').textContent();
  check('E1 最终核对：北岭现行指引仍是北岭实际启用的 3.2.0 且额度已交回注销',
    /北岭 正在使用 3\.2\.0/.test(fnState) && /交回/.test(fnQuota), fnState.trim());
  check('E2 最终核对：南站现行指引仍是南站实际启用的 3.2.0 且已凭承接凭据获得额度',
    /南站 正在使用 3\.2\.0/.test(fsState) && /承接凭据获得 49152 字节/.test(fsQuota), fsState.trim());
} catch (error) {
  console.error('\n[验收脚本异常]', error);
  try {
    const pages = browser ? browser.contexts().flatMap(c => c.pages()) : [];
    for (const [i, page] of pages.entries()) {
      const shot = join(RUNTIME, `error-${i}.png`);
      await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
      screenshots.push(shot);
      console.error(`截图：${shot} url=${page.url()}`);
    }
  } catch {}
  checks.push({ name: '脚本执行', ok: false, detail: String(error?.stack ?? error) });
} finally {
  const failed = checks.filter(c => !c.ok);
  const report = { generatedAt: new Date().toISOString(), total: checks.length, passed: checks.length - failed.length, failed: failed.length, checks, pageErrors, screenshots };
  await writeFile(join(REPORT_DIR, 'acceptance-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n===== 验收结果：${report.passed}/${report.total} 通过，${failed.length} 失败 =====`);
  for (const item of failed) console.log(`FAILED: ${item.name} — ${item.detail}`);
  if (pageErrors.length) {
    console.log('页面脚本错误：');
    for (const item of pageErrors) console.log(`  [pageerror] ${item.url} — ${item.message}`);
  }
  try { await browser?.close(); } catch {}
  serverProc.kill('SIGTERM');
  setTimeout(() => process.exit(failed.length ? 1 : 0), 500);
}
