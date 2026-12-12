// 同一期正式简报的跨站预载额度交接。
//
// 设计要点：
// - 额度以“同一期简报”（version + buildId + publishedAt）为共享边界，而不是按站点各算一份。
// - 协调席浏览器保存期台账；两台接班设备的浏览器各自保存本站额度状态。
//   设备之间不共享 localStorage，因此交接完全沿用本系统既有的“下载 JSON 材料 / 选入核对”
//   方式：承接申请、交回凭据、承接凭据（或额度用完通知）、承接确认。
// - 只有“自动预载”消耗额度；读者主动打开或下载说明始终走原路径，不受额度闸门限制。
// - 预载说明只有在正文完整收齐且字节/哈希核对通过后才记为已用额度；
//   请求在正文到达前被交回中止的，不计已用额度。
import { readRecords } from './release-evidence.js';
import { PLAN_ATTACHMENTS, resourcePlanPath } from './reader-resource-plan-store.js';

export const QUOTA_DEVICE_KEY = 'release-verify-desk:resource-quota-device';
export const QUOTA_COORDINATOR_KEY = 'release-verify-desk:resource-quota-coordinator';

export const QUOTA_FORMAT_VERSION = 1;
export const QUOTA_MODE = 'shared-issue-preload';
export const KIB = 1024;
export const FORTY_EIGHT_KIB = 48 * KIB;

export const ARTIFACT = {
  policy: 'reader-resource-quota-policy',
  request: 'reader-resource-quota-request',
  returned: 'reader-resource-quota-return',
  grant: 'reader-resource-quota-grant',
  exhausted: 'reader-resource-quota-exhausted',
  ack: 'reader-resource-quota-ack',
};

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][\da-z.-]+)?$/i;
const MAX_CAP = 10 * 1024 * 1024;

export function uuid() {
  return globalThis.crypto?.randomUUID?.() ?? `q-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function nowISO() {
  return new Date().toISOString();
}

export function fortyEightKiB() {
  return FORTY_EIGHT_KIB;
}

// ---- 期标识 ----

export function issueOf(deliveryOrNotice) {
  if (!deliveryOrNotice || typeof deliveryOrNotice !== 'object') {
    throw new Error('缺少同一期简报的版本、构建或发布时刻。');
  }
  const issue = {
    version: deliveryOrNotice.version,
    buildId: deliveryOrNotice.buildId,
    publishedAt: deliveryOrNotice.publishedAt,
  };
  readIssue(issue);
  return issue;
}

export function readIssue(value) {
  if (!value || typeof value !== 'object' || !VERSION.test(value.version ?? '')
      || !HASH.test(value.buildId ?? '')
      || typeof value.publishedAt !== 'string'
      || !Number.isFinite(Date.parse(value.publishedAt))) {
    throw new Error('交接材料没有可核对的同一期正式简报。');
  }
  return { version: value.version, buildId: value.buildId, publishedAt: value.publishedAt };
}

export function issueKey(issue) {
  const normalized = readIssue(issue);
  return JSON.stringify([normalized.version, normalized.buildId, normalized.publishedAt]);
}

export function sameIssue(a, b) {
  return Boolean(a && b && issueKey(a) === issueKey(b));
}

export function issueLabel(issue) {
  const normalized = readIssue(issue);
  return `${normalized.version}（构建 ${normalized.buildId.slice(0, 12)}…，发布 ${normalized.publishedAt}）`;
}

// ---- 说明文件引用（与资源计划 files 同构，额外带公开路径） ----

export function readFileRef(value) {
  if (!value || typeof value !== 'object') throw new Error('交接材料缺少说明文件信息。');
  const name = value.name;
  if (!Object.hasOwn(PLAN_ATTACHMENTS, name)) {
    throw new Error('交接材料中的说明不是资源计划安排的现场说明。');
  }
  if (!Number.isSafeInteger(value.bytes) || value.bytes <= 0) {
    throw new Error('交接材料中的说明大小无效。');
  }
  if (!HASH.test(value.sha256 ?? '')) throw new Error('交接材料中的说明缺少校验值。');
  const path = resourcePlanPath(name);
  if (value.path !== undefined && value.path !== path) {
    throw new Error('交接材料中的说明路径与公开清单不一致。');
  }
  return { name, path, bytes: value.bytes, sha256: value.sha256 };
}

export function planPreloadFile(plan) {
  const file = plan?.files?.find(entry => entry.name === plan.preload);
  if (!file) throw new Error('这份资源计划没有安排预载说明。');
  return readFileRef({ ...file, path: resourcePlanPath(file.name) });
}

export function readQuotaPolicy(value, issue) {
  if (!value || typeof value !== 'object' || value.mode !== QUOTA_MODE
      || value.formatVersion !== QUOTA_FORMAT_VERSION) {
    throw new Error('资源计划没有携带同一期共享预载额度安排。');
  }
  const policyIssue = readIssue(value.issue ?? issue);
  if (issue && issueKey(policyIssue) !== issueKey(readIssue(issue))) {
    throw new Error('资源计划的共享额度与本次正式简报不是同一期。');
  }
  if (!Number.isSafeInteger(value.capBytes) || value.capBytes <= 0 || value.capBytes > MAX_CAP) {
    throw new Error('同期自动预载上限必须是 1 到 10 MiB 之间的字节数。');
  }
  return {
    mode: QUOTA_MODE,
    formatVersion: QUOTA_FORMAT_VERSION,
    issue: policyIssue,
    capBytes: value.capBytes,
    initial: value.initial === true,
  };
}

// ---- 状态文案（协调席回查与站点面板共用同一套词汇） ----

export const APPLICATION_STATUS = {
  received: { label: '待受理', detail: '承接申请已导入协调席，尚未受理。', tone: 'muted' },
  accepted: { label: '等确认', detail: '协调席已受理，等待原预载站交回额度。', tone: 'warn' },
  'grant-issued': { label: '等确认', detail: '承接凭据已签发，等待承接站导入并完成承接确认。', tone: 'warn' },
  'taken-over': { label: '已承接', detail: '承接站已凭凭据完成本期自动预载。', tone: 'ok' },
  exhausted: { label: '额度已用完，只能按需阅读', detail: '原预载站已收满上限，交回不恢复额度；该站说明仅可按需打开或下载。', tone: 'bad' },
};

export function statusLabel(status) {
  return APPLICATION_STATUS[status]?.label ?? status;
}

// ---- 材料构造（站点侧） ----

function baseArtifact(type, idField, id) {
  return { type, formatVersion: QUOTA_FORMAT_VERSION, [idField]: id, createdAt: nowISO() };
}

export function buildQuotaRequest(plan) {
  const quota = readQuotaPolicy(plan.quota, plan.delivery);
  const preload = planPreloadFile(plan);
  const requestId = uuid();
  return {
    ...baseArtifact(ARTIFACT.request, 'requestId', requestId),
    issue: issueOf(plan.delivery),
    site: plan.site,
    planId: plan.id,
    preload,
    capBytes: quota.capBytes,
    initialHolder: quota.initial === true ? plan.site : null,
    purpose: '申请承接同一期简报的自动预载额度',
  };
}

export function readQuotaRequest(text) {
  const value = JSON.parse(text);
  if (value?.type !== ARTIFACT.request || value.formatVersion !== QUOTA_FORMAT_VERSION
      || !UUID.test(value.requestId ?? '')) {
    throw new Error('请选择南站下载的承接申请材料。');
  }
  const issue = readIssue(value.issue);
  if (typeof value.site !== 'string' || !value.site.trim() || value.site !== value.site.trim() || value.site.length > 80) {
    throw new Error('承接申请缺少有效站点。');
  }
  if (!UUID.test(value.planId ?? '')) throw new Error('承接申请缺少正式资源计划编号。');
  const preload = readFileRef(value.preload);
  if (!Number.isSafeInteger(value.capBytes) || value.capBytes <= 0 || value.capBytes > MAX_CAP) {
    throw new Error('承接申请的额度上限无效。');
  }
  return {
    type: ARTIFACT.request, formatVersion: QUOTA_FORMAT_VERSION, requestId: value.requestId,
    issue, site: value.site, planId: value.planId, preload, capBytes: value.capBytes,
    initialHolder: typeof value.initialHolder === 'string' ? value.initialHolder : null,
    purpose: value.purpose ?? '', createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowISO(),
  };
}

export function buildQuotaReturn(plan, outcome = {}) {
  const quota = readQuotaPolicy(plan.quota, plan.delivery);
  const preload = planPreloadFile(plan);
  const completed = outcome.completed === true;
  const committedBytes = completed ? preload.bytes : 0;
  const returnId = uuid();
  return {
    ...baseArtifact(ARTIFACT.returned, 'returnId', returnId),
    issue: issueOf(plan.delivery),
    site: plan.site,
    planId: plan.id,
    preload,
    capBytes: quota.capBytes,
    completed,
    committedBytes,
    preloadState: typeof outcome.state === 'string' ? outcome.state : (completed ? 'complete' : 'not-started'),
    abortedInFlight: outcome.aborted === true,
    note: completed
      ? '说明正文已完整收齐并核对，交回时额度按实际接收字节计。'
      : '说明正文到达前办理交回，预载请求已中止，没有取得正文。',
  };
}

export function readQuotaReturn(text) {
  const value = JSON.parse(text);
  if (value?.type !== ARTIFACT.returned || value.formatVersion !== QUOTA_FORMAT_VERSION
      || !UUID.test(value.returnId ?? '')) {
    throw new Error('请选择原预载站下载的额度交回凭据。');
  }
  const issue = readIssue(value.issue);
  if (typeof value.site !== 'string' || !value.site.trim() || value.site.length > 80) {
    throw new Error('交回凭据缺少有效站点。');
  }
  if (!UUID.test(value.planId ?? '')) throw new Error('交回凭据缺少正式资源计划编号。');
  const preload = readFileRef(value.preload);
  if (!Number.isSafeInteger(value.capBytes) || value.capBytes <= 0) throw new Error('交回凭据的额度上限无效。');
  if (typeof value.completed !== 'boolean' || !Number.isSafeInteger(value.committedBytes)
      || value.committedBytes < 0 || value.committedBytes > value.capBytes) {
    throw new Error('交回凭据缺少可信的实际接收字节。');
  }
  if (value.completed && value.committedBytes !== preload.bytes) {
    throw new Error('交回凭据记录的已收字节与核准说明大小不符。');
  }
  return {
    type: ARTIFACT.returned, formatVersion: QUOTA_FORMAT_VERSION, returnId: value.returnId,
    issue, site: value.site, planId: value.planId, preload, capBytes: value.capBytes,
    completed: value.completed, committedBytes: value.committedBytes,
    preloadState: typeof value.preloadState === 'string' ? value.preloadState : 'unknown',
    abortedInFlight: value.abortedInFlight === true, note: value.note ?? '',
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowISO(),
  };
}

export function buildQuotaGrant({ request, returnRecord, capBytes, grantedBytes, fromSite }) {
  const grantId = uuid();
  return {
    ...baseArtifact(ARTIFACT.grant, 'grantId', grantId),
    requestId: request.requestId,
    returnId: returnRecord?.returnId ?? null,
    issue: request.issue,
    fromSite: fromSite ?? returnRecord?.site ?? request.initialHolder ?? null,
    toSite: request.site,
    planId: request.planId,
    preload: request.preload,
    capBytes,
    grantedBytes,
    transferredBytes: grantedBytes,
    note: grantedBytes > 0
      ? `协调席将同一期简报尚未使用的 ${grantedBytes} 字节自动预载额度交给 ${request.site}。`
      : '本期额度已用完，本凭据不授予自动预载。',
  };
}

export function readQuotaGrant(text) {
  const value = JSON.parse(text);
  if (value?.type !== ARTIFACT.grant || value.formatVersion !== QUOTA_FORMAT_VERSION
      || !UUID.test(value.grantId ?? '') || !UUID.test(value.requestId ?? '')) {
    throw new Error('请选择协调席签发的承接凭据。');
  }
  const issue = readIssue(value.issue);
  for (const field of ['toSite', 'fromSite']) {
    if (value[field] !== null && (typeof value[field] !== 'string' || !value[field].trim() || value[field].length > 80)) {
      throw new Error('承接凭据的站点无效。');
    }
  }
  if (typeof value.toSite !== 'string' || !value.toSite.trim()) throw new Error('承接凭据缺少承接站。');
  if (!UUID.test(value.planId ?? '')) throw new Error('承接凭据缺少计划编号。');
  const preload = readFileRef(value.preload);
  if (!Number.isSafeInteger(value.capBytes) || value.capBytes <= 0
      || !Number.isSafeInteger(value.grantedBytes) || value.grantedBytes < 0 || value.grantedBytes > value.capBytes) {
    throw new Error('承接凭据的额度字节无效。');
  }
  return {
    type: ARTIFACT.grant, formatVersion: QUOTA_FORMAT_VERSION, grantId: value.grantId,
    requestId: value.requestId, returnId: value.returnId ?? null, issue,
    fromSite: value.fromSite ?? null, toSite: value.toSite, planId: value.planId,
    preload, capBytes: value.capBytes, grantedBytes: value.grantedBytes,
    transferredBytes: value.transferredBytes ?? value.grantedBytes, note: value.note ?? '',
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowISO(),
  };
}

export function buildQuotaExhausted({ request, returnRecord, capBytes, usedBytes }) {
  const exhaustedId = uuid();
  return {
    ...baseArtifact(ARTIFACT.exhausted, 'exhaustedId', exhaustedId),
    requestId: request.requestId,
    returnId: returnRecord?.returnId ?? null,
    issue: request.issue,
    fromSite: returnRecord?.site ?? request.initialHolder ?? null,
    toSite: request.site,
    planId: request.planId,
    preload: request.preload,
    capBytes,
    usedBytes,
    grantedBytes: 0,
    note: '原预载站已经收满本期上限；关闭窗口或办理交回都不会把已收字节变回可用额度。本站说明仍可按需打开或下载。',
  };
}

export function readQuotaExhausted(text) {
  const value = JSON.parse(text);
  if (value?.type !== ARTIFACT.exhausted || value.formatVersion !== QUOTA_FORMAT_VERSION
      || !UUID.test(value.exhaustedId ?? '') || !UUID.test(value.requestId ?? '')) {
    throw new Error('请选择协调席发出的额度用完通知。');
  }
  const issue = readIssue(value.issue);
  if (typeof value.toSite !== 'string' || !value.toSite.trim()) throw new Error('额度用完通知缺少站点。');
  if (!UUID.test(value.planId ?? '')) throw new Error('额度用完通知缺少计划编号。');
  const preload = readFileRef(value.preload);
  if (!Number.isSafeInteger(value.capBytes) || value.capBytes <= 0
      || !Number.isSafeInteger(value.usedBytes) || value.usedBytes < 0) {
    throw new Error('额度用完通知的额度记录无效。');
  }
  return {
    type: ARTIFACT.exhausted, formatVersion: QUOTA_FORMAT_VERSION, exhaustedId: value.exhaustedId,
    requestId: value.requestId, returnId: value.returnId ?? null, issue,
    fromSite: value.fromSite ?? null, toSite: value.toSite, planId: value.planId,
    preload, capBytes: value.capBytes, usedBytes: value.usedBytes, grantedBytes: 0,
    note: value.note ?? '', createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowISO(),
  };
}

export function buildQuotaAck({ grant, receivedBytes }) {
  return {
    type: ARTIFACT.ack, formatVersion: QUOTA_FORMAT_VERSION, ackId: uuid(),
    grantId: grant.grantId, requestId: grant.requestId, issue: grant.issue,
    site: grant.toSite, planId: grant.planId, preload: grant.preload,
    grantedBytes: grant.grantedBytes, receivedBytes: Number.isSafeInteger(receivedBytes) ? receivedBytes : grant.grantedBytes,
    completedAt: nowISO(),
  };
}

export function readQuotaAck(text) {
  const value = JSON.parse(text);
  if (value?.type !== ARTIFACT.ack || value.formatVersion !== QUOTA_FORMAT_VERSION
      || !UUID.test(value.ackId ?? '') || !UUID.test(value.grantId ?? '') || !UUID.test(value.requestId ?? '')) {
    throw new Error('请选择承接站下载的承接完成确认。');
  }
  const issue = readIssue(value.issue);
  if (typeof value.site !== 'string' || !value.site.trim()) throw new Error('承接确认缺少站点。');
  if (!UUID.test(value.planId ?? '')) throw new Error('承接确认缺少计划编号。');
  const preload = readFileRef(value.preload);
  if (!Number.isSafeInteger(value.receivedBytes) || value.receivedBytes <= 0) {
    throw new Error('承接确认缺少实际接收字节。');
  }
  return {
    type: ARTIFACT.ack, formatVersion: QUOTA_FORMAT_VERSION, ackId: value.ackId,
    grantId: value.grantId, requestId: value.requestId, issue, site: value.site,
    planId: value.planId, preload, grantedBytes: value.grantedBytes,
    receivedBytes: value.receivedBytes, completedAt: typeof value.completedAt === 'string' ? value.completedAt : nowISO(),
  };
}

// ---- 协调席期台账 ----

export function coordinatorLedger() {
  return readRecords(QUOTA_COORDINATOR_KEY);
}

export function saveCoordinatorLedger(ledger) {
  localStorage.setItem(QUOTA_COORDINATOR_KEY, JSON.stringify(ledger));
  return ledger;
}

export function coordinatorEntry(issue, create = false) {
  const key = issueKey(issue);
  const ledger = coordinatorLedger();
  if (!ledger[key] && create) {
    ledger[key] = {
      issue: readIssue(issue), capBytes: null, initialSite: null, updatedAt: null,
      plans: {}, requests: {}, returns: {}, grants: {}, exhausted: {}, acks: {},
    };
    saveCoordinatorLedger(ledger);
  }
  return { key, entry: ledger[key] ?? null, ledger };
}

function mutateEntry(issue, mutator) {
  const { key, entry, ledger } = coordinatorEntry(issue, true);
  const next = mutator(entry) ?? entry;
  ledger[key] = next;
  saveCoordinatorLedger(ledger);
  return next;
}

export function saveQuotaCap(issue, capBytes, initialSite = null) {
  if (!Number.isSafeInteger(capBytes) || capBytes <= 0 || capBytes > MAX_CAP) {
    throw new Error('请输入 1 到 10485760 之间的预载上限字节数。');
  }
  const site = typeof initialSite === 'string' && initialSite.trim()
    ? initialSite.trim().slice(0, 80) : null;
  return mutateEntry(issue, entry => ({ ...entry, capBytes, initialSite: site, updatedAt: nowISO() }));
}

// 协调席编制计划时留一份正式计划索引，便于回查同一期的两份计划。
export function rememberCreatedPlan(plan) {
  const quota = plan.quota ? readQuotaPolicy(plan.quota, plan.delivery) : null;
  const preload = plan.preload ? planPreloadFile(plan) : null;
  return mutateEntry(plan.delivery, entry => {
    const plans = { ...entry.plans };
    plans[plan.id] = {
      planId: plan.id, site: plan.site,
      preloadName: plan.preload || '',
      preload: preload || null,
      budget: plan.budget,
      capBytes: quota?.capBytes ?? entry.capBytes ?? null,
      initial: quota?.initial === true,
      rememberedAt: nowISO(),
    };
    const capBytes = entry.capBytes ?? quota?.capBytes ?? null;
    return { ...entry, plans, capBytes, updatedAt: entry.updatedAt ?? nowISO() };
  });
}

function appendHistory(record, action, detail = '') {
  record.history = Array.isArray(record.history) ? record.history : [];
  record.history.push({ at: nowISO(), action, detail });
  return record;
}

export function importQuotaRequest(text) {
  const request = readQuotaRequest(text);
  return mutateEntry(request.issue, entry => {
    const existing = entry.requests[request.requestId];
    if (existing) return entry;
    const record = { ...request, status: 'received', importedAt: nowISO(), history: [] };
    appendHistory(record, '导入承接申请', `${request.site} 请求承接 ${request.preload.bytes} 字节。`);
    return { ...entry, requests: { ...entry.requests, [request.requestId]: record } };
  }).requests[request.requestId];
}

export function acceptQuotaRequest(issue, requestId) {
  return mutateEntry(issue, entry => {
    const record = entry.requests[requestId];
    if (!record) throw new Error('没有这份承接申请，请先选入申请材料。');
    if (record.status !== 'received' && record.status !== 'accepted') {
      throw new Error('这份申请已经办理过受理。');
    }
    const next = { ...record, status: 'accepted' };
    appendHistory(next, '协调席受理', '申请进入等确认，等待原预载站交回。');
    return { ...entry, requests: { ...entry.requests, [requestId]: next } };
  }).requests[requestId];
}

export function importQuotaReturn(text) {
  const returned = readQuotaReturn(text);
  return mutateEntry(returned.issue, entry => {
    const existing = entry.returns[returned.returnId];
    if (existing) return entry;
    const record = { ...returned, importedAt: nowISO(), history: [] };
    appendHistory(record, '导入交回凭据',
      returned.completed
        ? `${returned.site} 已收完 ${returned.committedBytes} 字节后交回。`
        : `${returned.site} 在正文到达前交回，实际正文 0 字节。`);
    return { ...entry, returns: { ...entry.returns, [returned.returnId]: record } };
  }).returns[returned.returnId];
}

export function importQuotaAck(text) {
  const ack = readQuotaAck(text);
  return mutateEntry(ack.issue, entry => {
    const existing = entry.acks[ack.ackId];
    if (existing) return entry;
    const acks = { ...entry.acks, [ack.ackId]: { ...ack, importedAt: nowISO() } };
    const requests = { ...entry.requests };
    const requestId = ack.requestId;
    if (requests[requestId]) {
      const record = { ...requests[requestId], status: 'taken-over', ackId: ack.ackId, completedAt: ack.completedAt };
      appendHistory(record, '承接完成确认', `${ack.site} 已实际预载 ${ack.receivedBytes} 字节。`);
      requests[requestId] = record;
    }
    return { ...entry, acks, requests };
  }).acks[ack.ackId];
}

// 为某份已受理申请匹配同一期、来自另一站点（原预载站）的最新交回凭据。
export function matchingReturn(entry, request) {
  const candidates = Object.values(entry.returns)
    .filter(ret => sameIssue(ret.issue, request.issue)
      && ret.planId !== request.planId
      && ret.site !== request.site
      && ret.preload.name === request.preload.name)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return candidates[0] ?? null;
}

// 协调席办理交接：有交回且仍有剩余额度 → 签发承接凭据；
// 原站已收满上限 → 签发“额度用完”通知，申请转为按需阅读。
export function issueQuotaHandover(issue, requestId, returnId = null) {
  const key = issueKey(issue);
  const ledger = coordinatorLedger();
  const entry = ledger[key];
  if (!entry) throw new Error('请先在协调席登记本期额度上限或导入申请材料。');
  const request = entry.requests[requestId];
  if (!request) throw new Error('没有这份承接申请。');
  if (request.status !== 'accepted' && request.status !== 'grant-issued') {
    throw new Error('请先受理这份承接申请。');
  }
  const returnRecord = returnId ? entry.returns[returnId] : matchingReturn(entry, request);
  if (!returnRecord) {
    throw new Error('尚未收到原预载站的交回凭据；请先导入原站的交回材料。');
  }
  const capBytes = entry.capBytes ?? request.capBytes;
  const usedBytes = returnRecord.committedBytes;
  const remaining = Math.max(0, capBytes - usedBytes);
  const requests = { ...entry.requests };

  if (remaining <= 0) {
    const artifact = buildQuotaExhausted({ request, returnRecord, capBytes, usedBytes });
    const exhaustedRecord = { ...artifact, issuedAt: nowISO() };
    const record = { ...request, status: 'exhausted', returnId: returnRecord.returnId,
      exhaustedId: artifact.exhaustedId, capBytes, usedBytes };
    appendHistory(record, '额度核对', `原站已用 ${usedBytes}/${capBytes}，无剩余自动预载额度，转按需阅读。`);
    requests[requestId] = record;
    ledger[key] = {
      ...entry, requests,
      exhausted: { ...entry.exhausted, [artifact.exhaustedId]: exhaustedRecord },
    };
    saveCoordinatorLedger(ledger);
    return { kind: ARTIFACT.exhausted, artifact: exhaustedRecord, requestRecord: record };
  }

  const artifact = buildQuotaGrant({ request, returnRecord, capBytes, grantedBytes: remaining });
  const grantRecord = { ...artifact, issuedAt: nowISO() };
  const record = { ...request, status: 'grant-issued', returnId: returnRecord.returnId,
    grantId: artifact.grantId, grantedBytes: remaining };
  appendHistory(record, '签发承接凭据', `把 ${remaining} 字节剩余额度交给 ${request.site}。`);
  requests[requestId] = record;
  ledger[key] = {
    ...entry, requests,
    grants: { ...entry.grants, [artifact.grantId]: grantRecord },
  };
  saveCoordinatorLedger(ledger);
  return { kind: ARTIFACT.grant, artifact: grantRecord, requestRecord: record };
}

// ---- 设备（接班设备浏览器）额度状态 ----

export function deviceScope(site, plan) {
  const issue = issueOf(plan.delivery);
  return { issue, issueKey: issueKey(issue), site: site.trim(), planId: plan.id,
    key: `${issueKey(issue)}::${site.trim()}::${plan.id}` };
}

export function deviceLedger() {
  return readRecords(QUOTA_DEVICE_KEY);
}

export function saveDeviceLedger(ledger) {
  localStorage.setItem(QUOTA_DEVICE_KEY, JSON.stringify(ledger));
  return ledger;
}

function defaultDeviceState(scope) {
  return {
    scope: { key: scope.key, issueKey: scope.issueKey, issue: scope.issue, site: scope.site, planId: scope.planId },
    request: null, grant: null, exhausted: null, handback: null, ack: null,
    auto: { phase: 'idle', completedBytes: 0, updatedAt: null },
    updatedAt: null,
  };
}

export function getDeviceState(scope) {
  return deviceLedger()[scope.key] ?? null;
}

export function updateDeviceState(scope, mutator) {
  const ledger = deviceLedger();
  const current = ledger[scope.key] ?? defaultDeviceState(scope);
  const next = mutator({ ...current }) ?? current;
  next.updatedAt = nowISO();
  ledger[scope.key] = next;
  saveDeviceLedger(ledger);
  return next;
}

export function saveDeviceRequest(scope, request) {
  return updateDeviceState(scope, state => ({ ...state, request }));
}

export function applyDeviceGrant(scope, grant, plan) {
  const quota = readQuotaPolicy(plan.quota, plan.delivery);
  if (!sameIssue(grant.issue, scope.issue)) throw new Error('承接凭据与本站计划不是同一期简报。');
  if (grant.toSite !== scope.site) throw new Error('承接凭据指定的承接站不是本站。');
  if (grant.planId !== scope.planId) throw new Error('承接凭据对应的不是本站这份正式计划。');
  if (grant.preload.sha256 !== planPreloadFile(plan).sha256 || grant.preload.bytes !== planPreloadFile(plan).bytes) {
    throw new Error('承接凭据的说明与本站核准说明不一致。');
  }
  if (grant.capBytes !== quota.capBytes) throw new Error('承接凭据的期上限与计划安排不一致。');
  return updateDeviceState(scope, state => ({ ...state, grant, exhausted: null }));
}

export function applyDeviceExhausted(scope, notice, plan) {
  const quota = readQuotaPolicy(plan.quota, plan.delivery);
  if (!sameIssue(notice.issue, scope.issue)) throw new Error('额度用完通知与本站计划不是同一期简报。');
  if (notice.toSite !== scope.site) throw new Error('额度用完通知指定的不是本站。');
  if (notice.planId !== scope.planId) throw new Error('额度用完通知对应的不是本站这份计划。');
  if (notice.capBytes !== quota.capBytes) throw new Error('额度用完通知的期上限与计划安排不一致。');
  return updateDeviceState(scope, state => ({ ...state, exhausted: notice, grant: null }));
}

export function saveDeviceHandback(scope, returned) {
  return updateDeviceState(scope, state => ({ ...state, handback: returned }));
}

// 自动预载闸门。返回 { allowed, reason }；reason 用于面板提示与自动化核对。
export function autoPreloadDecision(plan, state) {
  let quota;
  try {
    quota = readQuotaPolicy(plan.quota, plan.delivery);
  } catch {
    return { allowed: true, reason: 'legacy-plan' };
  }
  const preload = planPreloadFile(plan);
  if (preload.bytes > quota.capBytes) {
    return { allowed: false, reason: 'cap-too-small' };
  }
  if (state?.handback) return { allowed: false, reason: 'returned' };
  if (state?.exhausted) return { allowed: false, reason: 'exhausted' };
  if (state?.grant) {
    if (state.grant.grantedBytes > 0
        && state.grant.preload.sha256 === preload.sha256
        && state.grant.grantedBytes >= preload.bytes) {
      return { allowed: true, reason: 'grant' };
    }
    return { allowed: false, reason: 'grant-zero' };
  }
  if (quota.initial === true) return { allowed: true, reason: 'initial-holder' };
  return { allowed: false, reason: 'waiting-grant' };
}

// 预载落定后记账：完整收到才计额度；若承接凭据下收齐，则自动生成承接确认。
export function notePreloadSettled(scope, outcome) {
  return updateDeviceState(scope, state => {
    const auto = {
      phase: outcome.phase,
      completedBytes: outcome.phase === 'complete' ? Number(outcome.completedBytes ?? 0) : 0,
      updatedAt: nowISO(),
    };
    let ack = state.ack ?? null;
    if (outcome.phase === 'complete' && state.grant && state.grant.grantedBytes > 0 && !ack) {
      ack = buildQuotaAck({ grant: state.grant, receivedBytes: auto.completedBytes || state.grant.grantedBytes });
    }
    return { ...state, auto, ack };
  });
}

// 供自动化/验收脚本使用的确定性入口。
if (typeof window !== 'undefined') {
  window.ReaderQuota = {
    ARTIFACT, FORTY_EIGHT_KIB,
    issueOf, issueKey, sameIssue, issueLabel,
    readQuotaPolicy, planPreloadFile,
    buildQuotaRequest, readQuotaRequest,
    buildQuotaReturn, readQuotaReturn,
    buildQuotaGrant, readQuotaGrant,
    buildQuotaExhausted, readQuotaExhausted,
    buildQuotaAck, readQuotaAck,
    coordinatorLedger, coordinatorEntry, saveQuotaCap, rememberCreatedPlan,
    importQuotaRequest, acceptQuotaRequest, importQuotaReturn, importQuotaAck,
    issueQuotaHandover, matchingReturn, APPLICATION_STATUS, statusLabel,
    deviceScope, getDeviceState, updateDeviceState, saveDeviceRequest,
    applyDeviceGrant, applyDeviceExhausted, saveDeviceHandback,
    autoPreloadDecision, notePreloadSettled,
  };
}
