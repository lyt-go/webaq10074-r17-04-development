import { createRequire } from 'node:module';
const require = createRequire('/usr/local/lib/node_modules/');
process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/s11-playwright-browsers';
const { chromium } = require('playwright');
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message)));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto('http://127.0.0.1:5173/reader-resource-planning.html', { waitUntil: 'networkidle' });
const consoleVisible = await page.locator('#quota-console').isVisible();
const capInput = await page.inputValue('#quota-cap-input');
const sharedExists = await page.locator('#resource-plan-quota-shared').count();
console.log('planning quota console visible:', consoleVisible, 'cap default:', capInput, 'shared checkbox:', sharedExists);

await page.goto('http://127.0.0.1:5173/site-notice.html?site=%E5%8C%97%E5%B2%AD', { waitUntil: 'networkidle' });
await new Promise(r => setTimeout(r, 800));
const quotaSectionHidden = await page.locator('#site-quota-plan').isHidden();
const resourceSectionHidden = await page.locator('#site-resource-plan').isHidden();
const stateText = await page.textContent('#site-reader-state');
console.log('site-notice no-active: quota hidden =', quotaSectionHidden, 'resource hidden =', resourceSectionHidden, '| state:', stateText.trim());

// 直接加载新模块，确认 dev 下 ESM 图可编译
const mod = await page.evaluate(async () => {
  const m = await import('/resource-quota.js');
  return { hasApi: typeof m.issueKey === 'function', kib: m.FORTY_EIGHT_KIB };
});
console.log('resource-quota module in dev:', JSON.stringify(mod));

console.log('errors:', errors.length ? JSON.stringify(errors, null, 2) : 'none');
await browser.close();
process.exit(errors.length ? 1 : 0);
