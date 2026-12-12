import { createRequire } from 'node:module';
const require = createRequire('/usr/local/lib/node_modules/');
process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/s11-playwright-browsers';
const { chromium } = require('playwright');
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox','--disable-dev-shm-usage'] });
const ctx = await browser.newContext();
const page = await ctx.newPage();
await page.setContent('<!doctype html><input id="d" type="file" webkitdirectory><pre id="out"></pre>');
const dir = '/workspace/frontend/public';
await page.locator('#d').setInputFiles(dir);
const info = await page.evaluate(() => {
  const f = document.querySelector('#d').files[0];
  return { count: document.querySelector('#d').files.length, rel: f?.webkitRelativePath, name: f?.name };
});
console.log('DIRECTORY_UPLOAD', JSON.stringify(info));
const version = await page.evaluate(() => navigator.userAgent);
console.log('UA', version.slice(0, 80));
await browser.close();
