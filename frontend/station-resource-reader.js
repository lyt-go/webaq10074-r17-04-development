import { PLAN_ATTACHMENTS, resourcePlanFor, resourcePlanPath } from './reader-resource-plan-store.js';
import {
  autoPreloadDecision, deviceScope, getDeviceState, notePreloadSettled,
} from './resource-quota.js';

async function readResource(file, signal) {
  const response = await fetch(import.meta.env.BASE_URL + resourcePlanPath(file.name), { signal });
  if (!response.ok) throw new Error('本次说明暂时无法打开。');
  const bytes = await response.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  if (bytes.byteLength !== file.bytes || hash !== file.sha256) throw new Error('说明内容与本站核对的公开文件不符。');
  return new TextDecoder().decode(bytes);
}

export function createStationResourceReader(site) {
  const get = id => document.querySelector('#site-resource-' + id);
  const section = get('plan');
  const choice = get('choice');
  const open = get('open');
  const status = get('status');
  const output = get('text');
  const download = get('download');
  const loaded = new Map();
  const stateListeners = new Set();
  let plan;
  let controller;
  let preloadController;
  let shown;
  let request = 0;
  let preloadState = { phase: 'idle', reason: '', completedBytes: 0 };

  function emitPreloadState() {
    for (const listener of stateListeners) {
      try { listener(preloadState, plan); } catch { /* 面板监听异常不影响阅读 */ }
    }
  }

  function setPreloadState(patch) {
    preloadState = { ...preloadState, ...patch };
    emitPreloadState();
  }

  function resetResult() {
    request++;
    shown = undefined;
    status.textContent = '';
    output.hidden = true;
    output.textContent = '';
    download.disabled = true;
  }

  function load(file, signal) {
    const previous = loaded.get(file.name);
    if (previous) return previous;
    const result = readResource(file, signal ?? controller?.signal);
    loaded.set(file.name, result);
    result.catch(() => {
      if (loaded.get(file.name) === result) loaded.delete(file.name);
    });
    return result;
  }

  async function show() {
    if (!plan) return;
    resetResult();
    const attempt = request;
    const file = plan.files.find(entry => entry.name === choice.value);
    if (!file) return;
    status.textContent = '正在打开现场说明。';
    try {
      const text = await load(file);
      if (request !== attempt) return;
      shown = { title: PLAN_ATTACHMENTS[file.name].title, text };
      output.textContent = text;
      output.hidden = false;
      download.disabled = false;
      status.textContent = `已打开${shown.title}。`;
    } catch (error) {
      if (request === attempt) status.textContent = error.message;
    }
  }

  choice.addEventListener('change', resetResult);
  open.addEventListener('click', show);
  download.addEventListener('click', () => {
    if (!shown) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([shown.text], { type: 'text/plain;charset=utf-8' }));
    link.download = shown.title + '.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });

  function scopeFor(nextPlan = plan) {
    return nextPlan ? deviceScope(site, nextPlan) : null;
  }

  // 按跨站共享额度闸门决定是否启动自动预载。
  function startGatedPreload() {
    if (!plan?.preload) {
      setPreloadState({ phase: 'idle', reason: 'no-preload' });
      return;
    }
    const file = plan.files.find(entry => entry.name === plan.preload);
    if (!file) {
      setPreloadState({ phase: 'blocked', reason: 'missing-file' });
      return;
    }
    const scope = scopeFor();
    const deviceState = getDeviceState(scope);
    const decision = autoPreloadDecision(plan, deviceState);
    if (!decision.allowed) {
      setPreloadState({ phase: 'blocked', reason: decision.reason, completedBytes: 0 });
      return;
    }
    if (preloadState.phase === 'complete' || preloadState.phase === 'in-flight' || preloadState.phase === 'starting') {
      return;
    }
    preloadController?.abort();
    preloadController = new AbortController();
    setPreloadState({ phase: 'starting', reason: decision.reason, completedBytes: 0 });
    const result = load(file, preloadController.signal);
    setPreloadState({ phase: 'in-flight', reason: decision.reason });
    result.then(() => {
      // 先落账（承接凭据下会自动生成承接确认），再发出完成事件，
      // 这样面板收到状态变化时读到的设备台账已经包含 ack。
      notePreloadSettled(scope, { phase: 'complete', completedBytes: file.bytes });
      setPreloadState({ phase: 'complete', reason: decision.reason, completedBytes: file.bytes });
    }).catch(error => {
      if (preloadController.signal.aborted) {
        setPreloadState({ phase: 'aborted', reason: 'handback' });
      } else {
        setPreloadState({ phase: 'failed', reason: String(error?.message ?? error) });
      }
    });
  }

  // 交回时调用：只中止自动预载这一条请求，不影响读者之后主动打开。
  function abortPreload() {
    if (preloadController) preloadController.abort();
    if (preloadState.phase === 'starting' || preloadState.phase === 'in-flight') {
      setPreloadState({ phase: 'aborted', reason: 'handback' });
    }
  }

  // 导入承接凭据后，若闸门放开则立即补一次预载（冷开时 refresh 也会走同一入口）。
  function ensurePreload() {
    if (!plan?.preload) return;
    if (['in-flight', 'starting', 'complete'].includes(preloadState.phase)) return;
    const scope = scopeFor();
    const decision = autoPreloadDecision(plan, getDeviceState(scope));
    if (decision.allowed) startGatedPreload();
  }

  function onPreloadState(listener) {
    stateListeners.add(listener);
    return () => stateListeners.delete(listener);
  }

  function refresh(notice) {
    const resourcePlan = resourcePlanFor(notice, site);
    const next = resourcePlan?.id === notice?.resourcePlan?.id ? resourcePlan : undefined;
    if (next?.id === plan?.id) return;
    controller?.abort();
    preloadController?.abort();
    loaded.clear();
    resetResult();
    plan = next;
    preloadState = { phase: 'idle', reason: '', completedBytes: 0 };
    section.hidden = !next;
    if (!next) {
      emitPreloadState();
      return;
    }
    controller = new AbortController();
    choice.replaceChildren(...plan.files.map(file => new Option(PLAN_ATTACHMENTS[file.name].title, file.name)));
    if (plan.preload) startGatedPreload();
    else emitPreloadState();
  }

  return {
    refresh,
    getPlan: () => plan,
    getPreloadState: () => ({ ...preloadState }),
    abortPreload,
    ensurePreload,
    onPreloadState,
  };
}
