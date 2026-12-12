import { renderBulletin } from './bulletin.js';
import { siteNotice } from './site-notice-store.js';
import { createStationResourceReader } from './station-resource-reader.js';
import { createSiteQuotaPanel } from './site-quota-panel.js';

const site = new URLSearchParams(location.search).get('site')?.trim() ?? '';
const status = document.querySelector('#site-reader-state');
const article = document.querySelector('#site-reader-notice');
const shuttle = document.querySelector('#site-shuttle-link');
const guideLink = document.querySelector('#site-guide-link');
const fieldGuideLink = document.querySelector('#site-field-guide-link');
const resources = createStationResourceReader(site);
const quotaPanel = createSiteQuotaPanel({ site, reader: resources });

document.querySelector('input[name="site"]').value = site;

function readCurrent() {
  const active = siteNotice(site);
  status.textContent = active ? `${site} 正在使用 ${active.version}。` : '当前没有现行指引。';
  renderBulletin(article, active?.markup ?? '');
  resources.refresh(active);
  quotaPanel.sync(resources.getPlan());
  shuttle.hidden = !active;
  guideLink.hidden = !active;
  fieldGuideLink.hidden = !active;
  if (active) {
    const query = new URLSearchParams({ site, shift: active.activatedAt });
    shuttle.href = `./site-shuttle.html?${query}`;
    guideLink.href = `./reader-guides.html?${new URLSearchParams({ site })}`;
    fieldGuideLink.href = `./field-guide-packet.html?${new URLSearchParams({ site })}`;
  } else {
    shuttle.removeAttribute('href');
    guideLink.removeAttribute('href');
    fieldGuideLink.removeAttribute('href');
  }
}

readCurrent();
window.addEventListener('storage', readCurrent);
