// 站点现行指引页上的“同一期预载额度交接”面板。
// 站点侧只处理本站材料：发起承接申请、办理交回、导入协调席凭据/用完通知、下载承接确认。
import { downloadJSON } from './json-download.js';
import {
  APPLICATION_STATUS,
  applyDeviceExhausted,
  applyDeviceGrant,
  autoPreloadDecision,
  buildQuotaRequest,
  buildQuotaReturn,
  deviceScope,
  getDeviceState,
  readQuotaExhausted,
  readQuotaGrant,
  saveDeviceHandback,
  saveDeviceRequest,
} from './resource-quota.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

export function createSiteQuotaPanel({ site, reader }) {
  const root = document.querySelector('#site-quota-plan');
  const summary = document.querySelector('#site-quota-summary');
  const status = document.querySelector('#site-quota-status');
  const requestButton = document.querySelector('#site-quota-request');
  const returnButton = document.querySelector('#site-quota-return');
  const grantFile = document.querySelector('#site-quota-grant-file');
  const exhaustedFile = document.querySelector('#site-quota-exhausted-file');
  const ackButton = document.querySelector('#site-quota-ack-download');

  let plan;
  let busy = false;

  const scope = () => (plan ? deviceScope(site, plan) : null);
  const state = () => {
    const current = scope();
    return current ? getDeviceState(current) : null;
  };

  function setStatus(message, tone = '') {
    status.textContent = message;
    status.dataset.tone = tone;
  }

  function render() {
    if (!plan?.quota) {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    const sc = scope();
    const current = state();
    const decision = autoPreloadDecision(plan, current);
    const preload = plan.files.find(file => file.name === plan.preload);
    const cap = plan.quota.capBytes;
    const kib = (cap / 1024).toLocaleString('zh-CN');

    const phaseText = {
      idle: '尚未启动自动预载',
      starting: '预载请求正在发出',
      'in-flight': '说明请求已开始，正在等待正文',
      complete: `说明正文已完整收齐（${preload?.bytes ?? 0} 字节）`,
      aborted: '预载请求已中止，未取得正文',
      blocked: `自动预载未放行（${decision.reason}）`,
      failed: '预载请求失败，可改用“打开选中说明”按需读取',
    }[reader.getPreloadState().phase] ?? reader.getPreloadState().phase;

    let entitlement;
    if (current?.handback) {
      entitlement = current.handback.completed
        ? `本站已交回本期额度：交回时实际已收 ${current.handback.committedBytes} 字节，额度按已用计，重开指引也不会恢复自动预载。`
        : '本站已在正文到达前完成交回并中止请求，本期自动预载已注销；重开指引或重新选入旧计划都不会恢复。';
    } else if (current?.exhausted) {
      entitlement = APPLICATION_STATUS.exhausted.detail;
    } else if (current?.grant) {
      entitlement = current.grant.grantedBytes > 0
        ? `已凭协调席承接凭据获得 ${current.grant.grantedBytes} 字节额度（来自 ${current.grant.fromSite ?? '原预载站'}）。`
        : '承接凭据显示本期已无剩余额度。';
    } else if (plan.quota.initial) {
      entitlement = `本站是本期首个自动预载站，共享上限 ${cap} 字节（约 ${kib} KiB）。`;
    } else {
      entitlement = `本站计划安排了预载，但在收到协调席承接凭据前，冷开指引不会自动下载；上限 ${cap} 字节（约 ${kib} KiB）。`;
    }

    summary.innerHTML = [
      `<p class="quota-line"><strong>同一期：</strong>${esc(plan.delivery.version)} · ${esc(plan.delivery.buildId.slice(0, 12))}…</p>`,
      `<p class="quota-line"><strong>核准说明：</strong>${esc(preload ? `${preload.name} · ${preload.bytes} 字节` : '未安排')}；<strong>期上限：</strong>${cap} 字节</p>`,
      `<p class="quota-line" data-quota-phase>${esc(phaseText)}</p>`,
      `<p class="quota-line quota-entitlement">${esc(entitlement)}</p>`,
    ].join('');

    requestButton.disabled = busy || Boolean(current?.grant) || Boolean(current?.handback);
    returnButton.disabled = busy || Boolean(current?.handback) || !(plan.quota.initial || current?.grant);
    ackButton.disabled = !current?.ack;
    ackButton.dataset.ackId = current?.ack?.ackId ?? '';
  }

  function sync(nextPlan) {
    plan = nextPlan;
    render();
  }

  requestButton.addEventListener('click', () => {
    if (!plan || busy) return;
    try {
      const request = buildQuotaRequest(plan);
      saveDeviceRequest(scope(), request);
      downloadJSON(request, `resource-quota-request-${request.requestId.slice(0, 8)}.json`);
      setStatus(`已下载南站承接申请（${request.requestId.slice(0, 8)}），请把材料交给协调席受理。`, 'ok');
      render();
    } catch (error) {
      setStatus(error.message, 'bad');
    }
  });

  returnButton.addEventListener('click', () => {
    if (!plan || busy) return;
    const observed = reader.getPreloadState();
    const completed = observed.phase === 'complete';
    try {
      // 先中止在途请求，再据中止前观察到的状态出具交回凭据。
      reader.abortPreload();
      const returned = buildQuotaReturn(plan, {
        completed,
        state: observed.phase,
        aborted: observed.phase === 'starting' || observed.phase === 'in-flight',
      });
      saveDeviceHandback(scope(), returned);
      downloadJSON(returned, `resource-quota-return-${returned.returnId.slice(0, 8)}.json`);
      if (completed) {
        setStatus(`已办理交回并下载交回凭据：说明已收完 ${returned.committedBytes} 字节，已用额度不会因关闭窗口而恢复。`, 'warn');
      } else {
        setStatus('已在说明正文到达前完成交回：预载请求已中止，核实没有传出正文；交回凭据已下载，请交协调席办理承接。', 'ok');
      }
      render();
    } catch (error) {
      setStatus(error.message, 'bad');
    }
  });

  async function importGrantFile(file) {
    if (!file || !plan) return;
    busy = true;
    render();
    try {
      const grant = readQuotaGrant(await file.text());
      applyDeviceGrant(scope(), grant, plan);
      grantFile.value = '';
      setStatus(`承接凭据已核对：本站获得 ${grant.grantedBytes} 字节自动预载额度，正在按闸门预载。`, 'ok');
      reader.ensurePreload();
    } catch (error) {
      setStatus(error.message, 'bad');
    } finally {
      busy = false;
      render();
    }
  }

  async function importExhaustedFile(file) {
    if (!file || !plan) return;
    busy = true;
    render();
    try {
      const notice = readQuotaExhausted(await file.text());
      applyDeviceExhausted(scope(), notice, plan);
      exhaustedFile.value = '';
      setStatus('协调席通知：本期额度已用完，本站不再自动预载；仍可在上方“现场说明”主动打开并下载核准说明。', 'warn');
    } catch (error) {
      setStatus(error.message, 'bad');
    } finally {
      busy = false;
      render();
    }
  }

  grantFile.addEventListener('change', event => importGrantFile(event.target.files[0]));
  exhaustedFile.addEventListener('change', event => importExhaustedFile(event.target.files[0]));

  ackButton.addEventListener('click', () => {
    const current = state();
    if (!current?.ack) return;
    downloadJSON(current.ack, `resource-quota-ack-${current.ack.ackId.slice(0, 8)}.json`);
    setStatus('已下载承接完成确认，请交协调席导入回查。', 'ok');
  });

  reader.onPreloadState(() => render());

  return { sync, render };
}
