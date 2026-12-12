import { readReleaseDirectory } from './release-package.js';
import { readableNotices } from './notices.js';
import { downloadJSON } from './json-download.js';
import { PLAN_ATTACHMENTS, activateResourcePlan, createResourcePlan, readResourcePlan, resourcePlanFor, resourcePlanPath } from './reader-resource-plan-store.js';
import { mountQuotaConsole } from './resource-quota-coordinator.js';
import { coordinatorEntry, issueOf, rememberCreatedPlan } from './resource-quota.js';

const element = name => document.querySelector('#resource-' + name);
const directory = element('public');
const release = element('release');
const primary = element('primary');
const fallback = element('fallback');
const preload = element('preload');
const site = element('site');
const file = element('plan-file');
const create = element('plan-download');
const confirmation = element('confirmation-download');
const delivery = element('delivery-download');
const quotaShared = document.querySelector('#resource-plan-quota-shared');
const quotaCap = document.querySelector('#resource-plan-quota-cap');
const quotaInitial = document.querySelector('#resource-plan-quota-initial');
let verified;
let directoryAttempt = 0;
let confirmed;

function syncQuotaFields() {
  quotaCap.disabled = !quotaShared.checked;
  quotaInitial.disabled = !quotaShared.checked;
}
quotaShared.addEventListener('change', syncQuotaFields);
syncQuotaFields();
document.querySelector('#quota-cap-save').addEventListener('click', () => {
  const consoleCap = document.querySelector('#quota-cap-input');
  if (consoleCap && Number(consoleCap.value) > 0) quotaCap.value = consoleCap.value;
});

const quotaConsole = mountQuotaConsole({
  getIssue: () => {
    const notice = readableNotices().find(item => item.version === release.value);
    return notice ? issueOf(notice) : null;
  },
});

function refreshReleases() {
  const current = release.value;
  release.replaceChildren(...readableNotices().map(notice => new Option(notice.version, notice.version)));
  if (Array.from(release.options).some(option => option.value === current)) release.value = current;
  create.disabled = !verified || !release.value;
}

function resetConfirmation() {
  confirmed = undefined;
  confirmation.disabled = true;
  delivery.disabled = true;
  element('plan-status').textContent = '';
}

function refreshChoices() {
  for (const select of [primary, fallback, preload]) {
    const previous = select.value;
    const options = Object.entries(PLAN_ATTACHMENTS).map(([key, item]) => {
      const match = verified?.files.find(file => file.path === resourcePlanPath(key));
      const option = new Option(match ? `${item.title} · ${match.bytes} 字节` : item.title, key);
      option.disabled = Boolean(verified && !match);
      return option;
    });
    if (select === preload) options.unshift(new Option('按需打开', ''));
    select.replaceChildren(...options);
    if (options.some(option => option.value === previous && !option.disabled)) select.value = previous;
  }
}

refreshChoices();
fallback.value = 'accessible';

directory.addEventListener('change', async () => {
  const attempt = ++directoryAttempt;
  verified = undefined;
  resetConfirmation();
  refreshChoices();
  refreshReleases();
  const status = element('directory-status');
  status.textContent = '';
  if (!directory.files.length) return;
  try {
    const selected = await readReleaseDirectory(directory.files, 'public');
    if (attempt !== directoryAttempt) return;
    verified = selected.manifest;
    refreshChoices();
    status.textContent = `已核对 ${verified.version} 的 ${verified.files.length} 个公开文件。`;
    refreshReleases();
    quotaConsole.refresh();
  } catch (error) {
    if (attempt === directoryAttempt) status.textContent = error.message;
  }
});

element('plan-create').addEventListener('submit', event => {
  event.preventDefault();
  const notice = readableNotices().find(item => item.version === release.value);
  if (!notice || !verified) return;
  const status = element('create-status');
  try {
    let quota;
    if (quotaShared.checked) {
      quota = { enabled: true, capBytes: quotaCap.valueAsNumber, initial: quotaInitial.checked };
    } else {
      // 即使没有展开编制表单里的共享开关，只要协调席已在交接控制台登记本期上限与首个预载站，
      // 编制出的两份计划也自动携带同一期共享额度安排，角色按指定首站判定。
      const registered = coordinatorEntry(issueOf(notice), false).entry;
      if (registered?.capBytes) {
        const targetSite = element('target').value.trim();
        quota = { enabled: true, capBytes: registered.capBytes,
          initial: Boolean(registered.initialSite) && targetSite === registered.initialSite };
      }
    }
    const plan = createResourcePlan(notice, verified, element('target').value,
      [primary.value, fallback.value], preload.value, element('budget').valueAsNumber, quota);
    rememberCreatedPlan(plan);
    downloadJSON(plan, `resource-plan-${plan.id}.json`);
    status.textContent = `已为 ${plan.site} 下载本次读者资源计划${plan.quota ? '（含同一期共享预载额度安排）' : ''}。`;
    quotaConsole.refresh();
  } catch (error) {
    status.textContent = error.message;
  }
});

file.addEventListener('change', resetConfirmation);
site.addEventListener('input', resetConfirmation);
element('plan-confirm').addEventListener('submit', async event => {
  event.preventDefault();
  resetConfirmation();
  const selected = file.files[0];
  const target = site.value;
  const manifest = verified;
  const status = element('plan-status');
  if (!selected || !manifest) {
    status.textContent = '请选入资源计划和验收过的公开目录。';
    return;
  }
  try {
    const plan = readResourcePlan(await selected.text());
    if (file.files[0] !== selected || site.value !== target || verified !== manifest) return;
    confirmed = activateResourcePlan(plan, manifest, target);
    confirmation.disabled = false;
    delivery.disabled = false;
    status.textContent = `${confirmed.site} 已核对并启用本站资源计划。`;
  } catch (error) {
    if (file.files[0] === selected && site.value === target && verified === manifest) status.textContent = error.message;
  }
});

function selectedConfirmation() {
  if (confirmed && resourcePlanFor(confirmed.delivery, confirmed.site)?.id === confirmed.id) return confirmed;
}

confirmation.addEventListener('click', () => {
  const plan = selectedConfirmation();
  if (!plan) return;
  const { id, site: receiver, delivery: { version, buildId, publishedAt }, confirmedAt } = plan;
  downloadJSON({ type: 'reader-resource-plan-confirmation', formatVersion: 1, planId: id,
    site: receiver, version, buildId, publishedAt, confirmedAt }, `resource-plan-confirmation-${id}.json`);
});
delivery.addEventListener('click', () => {
  const plan = selectedConfirmation();
  if (!plan) return;
  downloadJSON({ type: 'reader-resource-delivery', formatVersion: 1, site: plan.site,
    planId: plan.id, delivery: plan.delivery }, `resource-delivery-${plan.id}.json`);
});
window.addEventListener('storage', () => {
  refreshReleases();
  quotaConsole.refresh();
});
refreshReleases();
quotaConsole.refresh();
