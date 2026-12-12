// 协调席在「读者资源计划」页办理同一期简报的跨站预载额度交接：
// 登记 48 KiB 期上限、导入承接申请/交回凭据/承接确认、受理、签发承接凭据或
// 额度用完通知，并按申请回查“已承接 / 等确认 / 额度已用完只能按需阅读”。
import { downloadJSON } from './json-download.js';
import {
  APPLICATION_STATUS,
  ARTIFACT,
  FORTY_EIGHT_KIB,
  acceptQuotaRequest,
  coordinatorEntry,
  importQuotaAck,
  importQuotaReturn,
  importQuotaRequest,
  issueQuotaHandover,
  saveQuotaCap,
  statusLabel,
} from './resource-quota.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

function formatTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : String(value ?? '');
}

function shortId(id) {
  return String(id ?? '').slice(0, 8);
}

export function mountQuotaConsole({ getIssue }) {
  const capInput = document.querySelector('#quota-cap-input');
  const initialSiteInput = document.querySelector('#quota-initial-site');
  const capSave = document.querySelector('#quota-cap-save');
  const cap48 = document.querySelector('#quota-cap-48k');
  const context = document.querySelector('#quota-issue-context');
  const status = document.querySelector('#quota-coordinator-status');
  const review = document.querySelector('#quota-review');
  const summary = document.querySelector('#quota-summary');
  const requestFile = document.querySelector('#quota-request-file');
  const returnFile = document.querySelector('#quota-return-file');
  const ackFile = document.querySelector('#quota-ack-file');
  const exportButton = document.querySelector('#quota-export');
  const releaseSelect = document.querySelector('#resource-release');

  let issue = null;
  let busy = false;

  function setStatus(message, tone = '') {
    status.textContent = message;
    status.dataset.tone = tone;
  }

  function currentEntry() {
    if (!issue) return null;
    return coordinatorEntry(issue).entry;
  }

  function renderSummary(entry) {
    const requests = Object.values(entry?.requests ?? {});
    const counts = {
      takenOver: requests.filter(r => r.status === 'taken-over').length,
      waiting: requests.filter(r => ['received', 'accepted', 'grant-issued'].includes(r.status)).length,
      exhausted: requests.filter(r => r.status === 'exhausted').length,
    };
    summary.innerHTML = issue
      ? `<span class="quota-count quota-count-ok">已承接 ${counts.takenOver}</span>`
         + `<span class="quota-count quota-count-warn">等确认 ${counts.waiting}</span>`
         + `<span class="quota-count quota-count-bad">额度用完·按需阅读 ${counts.exhausted}</span>`
         + `<span class="quota-count">交回凭据 ${Object.keys(entry?.returns ?? {}).length} 份</span>`
         + `<span class="quota-count">承接确认 ${Object.keys(entry?.acks ?? {}).length} 份</span>`
      : '<span class="quota-count">请先在上方选择本期正式简报。</span>';
  }

  function renderCard(record, entry) {
    const meta = APPLICATION_STATUS[record.status] ?? { label: record.status, detail: '', tone: 'muted' };
    const toneClass = `quota-badge quota-badge-${meta.tone}`;
    const preload = record.preload ?? {};
    const linkedReturn = record.returnId ? entry.returns[record.returnId] : null;
    const grant = record.grantId ? entry.grants[record.grantId] : null;
    const exhausted = record.exhaustedId ? entry.exhausted[record.exhaustedId] : null;
    const ack = record.ackId ? entry.acks[record.ackId] : null;

    let actions = '';
    if (record.status === 'received') {
      actions = `<button type="button" class="quota-action" data-q-action="accept" data-id="${esc(record.requestId)}">受理承接申请</button>`;
    } else if (record.status === 'accepted') {
      const canHandover = Object.values(entry.returns)
        .some(ret => ret.planId !== record.planId && ret.site !== record.site && ret.preload?.name === preload.name);
      actions = `<button type="button" class="quota-action quota-action-primary" data-q-action="handover" data-id="${esc(record.requestId)}">`
        + (canHandover ? '核对交回并签发承接凭据' : '办理交接（等待交回凭据）') + '</button>';
    } else if (record.status === 'grant-issued' && grant) {
      actions = `<button type="button" class="quota-action" data-q-action="download-grant" data-id="${esc(record.requestId)}">下载承接凭据</button>`
        + '<span class="quota-hint">请把凭据交给承接站导入；收到承接确认后本申请转为“已承接”。</span>';
    } else if (record.status === 'exhausted' && exhausted) {
      actions = `<button type="button" class="quota-action" data-q-action="download-exhausted" data-id="${esc(record.requestId)}">下载额度用完通知</button>`;
    } else if (record.status === 'taken-over') {
      actions = `<span class="quota-hint">承接完成于 ${esc(formatTime(record.completedAt ?? ack?.completedAt))}。</span>`;
    }

    const timeline = Array.isArray(record.history)
      ? record.history.map(item => `<li><time>${esc(formatTime(item.at))}</time> ${esc(item.action)}${item.detail ? ` — ${esc(item.detail)}` : ''}</li>`).join('')
      : '';

    return `
      <article class="quota-card" data-request-id="${esc(record.requestId)}" data-status="${esc(record.status)}">
        <header class="quota-card-head">
          <h3>承接申请 ${esc(shortId(record.requestId))}</h3>
          <span class="${toneClass}" data-quota-status-label>${esc(meta.label)}</span>
        </header>
        <dl class="quota-fields">
          <div><dt>申请站</dt><dd>${esc(record.site)}</dd></div>
          <div><dt>正式计划</dt><dd>${esc(shortId(record.planId))}</dd></div>
          <div><dt>核准说明</dt><dd>${esc(preload.name ?? '')} · ${esc(preload.bytes ?? '?')} 字节 · ${esc(shortId(preload.sha256))}</dd></div>
          <div><dt>期上限</dt><dd>${esc(record.capBytes ?? entry.capBytes ?? '未登记')} 字节</dd></div>
          <div><dt>受理时间</dt><dd>${esc(formatTime(record.importedAt))}</dd></div>
        </dl>
        <p class="quota-detail">${esc(meta.detail)}</p>
        ${linkedReturn ? `<p class="quota-linked">关联交回：${esc(linkedReturn.site)} · ${linkedReturn.completed ? `已收完 ${linkedReturn.committedBytes} 字节` : '正文到达前交回（0 字节正文）'} · ${esc(formatTime(linkedReturn.importedAt))}</p>` : ''}
        ${grant ? `<p class="quota-linked">承接凭据 ${esc(shortId(grant.grantId))}：交给 ${esc(grant.toSite)} 的自动预载额度 ${esc(grant.grantedBytes)} 字节（${esc(formatTime(grant.issuedAt))}）。</p>` : ''}
        ${exhausted ? `<p class="quota-linked">额度用完通知 ${esc(shortId(exhausted.exhaustedId))}：原站已用 ${esc(exhausted.usedBytes)}/${esc(exhausted.capBytes)} 字节。</p>` : ''}
        ${ack ? `<p class="quota-linked">承接确认 ${esc(shortId(ack.ackId))}：${esc(ack.site)} 实际接收 ${esc(ack.receivedBytes)} 字节（${esc(formatTime(ack.completedAt))}）。</p>` : ''}
        <div class="quota-card-actions">${actions}</div>
        <details class="quota-history"><summary>办理记录</summary><ul>${timeline}</ul></details>
      </article>`;
  }

  function renderLists(entry) {
    const plans = Object.values(entry.plans ?? {});
    const returns = Object.values(entry.returns ?? {});
    const acks = Object.values(entry.acks ?? {});
    return `
      <section class="quota-subsection">
        <h3>本期两份正式计划</h3>
        ${plans.length ? `<ul class="quota-record-list">${plans.map(plan => `<li><strong>${esc(plan.site)}</strong> · 计划 ${esc(shortId(plan.planId))} · 预载 ${esc(plan.preloadName || '按需')}${plan.preload ? `（${plan.preload.bytes} 字节）` : ''} · 共享上限 ${esc(plan.capBytes ?? '—')} 字节 · ${plan.initial ? '本期首个预载站' : '等待承接'}</li>`).join('')}</ul>`
          : '<p class="quota-hint">在上方“编制计划”勾选共享额度后，两份计划会登记到这里。</p>'}
      </section>
      <section class="quota-subsection">
        <h3>已导入的交回凭据（${returns.length}）</h3>
        ${returns.length ? `<ul class="quota-record-list">${returns.map(ret => `<li>${esc(ret.site)} · ${esc(shortId(ret.returnId))} · ${ret.completed ? `已收完 ${ret.committedBytes} 字节` : '正文到达前交回，0 字节正文'} · ${esc(formatTime(ret.importedAt))}</li>`).join('')}</ul>`
          : '<p class="quota-hint">尚未导入交回凭据。</p>'}
      </section>
      <section class="quota-subsection">
        <h3>已导入的承接确认（${acks.length}）</h3>
        ${acks.length ? `<ul class="quota-record-list">${acks.map(ack => `<li>${esc(ack.site)} · ${esc(shortId(ack.ackId))} · 实收 ${ack.receivedBytes} 字节 · ${esc(formatTime(ack.completedAt))}</li>`).join('')}</ul>`
          : '<p class="quota-hint">承接站完成预载并下载确认后，在这里导入。</p>'}
      </section>`;
  }

  function render() {
    issue = getIssue();
    if (!issue) {
      context.textContent = '请先在上方选择本期正式简报。';
      summary.innerHTML = '';
      review.innerHTML = '<p class="quota-hint">选择正式简报后，这里回查同一期的全部承接办理。</p>';
      return;
    }
    context.textContent = `当前期：${issue.version} · 构建 ${issue.buildId.slice(0, 12)}… · 发布时刻 ${issue.publishedAt}`;
    const { entry } = coordinatorEntry(issue, false);
    if (document.activeElement !== capInput) {
      capInput.value = entry?.capBytes ?? FORTY_EIGHT_KIB;
    }
    if (initialSiteInput && document.activeElement !== initialSiteInput) {
      initialSiteInput.value = entry?.initialSite ?? '北岭';
    }
    renderSummary(entry ?? { requests: {}, returns: {}, acks: {}, grants: {}, exhausted: {}, plans: {} });
    const requests = Object.values(entry?.requests ?? {}).sort((a, b) => String(b.importedAt).localeCompare(String(a.importedAt)));
    review.innerHTML = requests.length
      ? requests.map(record => renderCard(record, entry)).join('') + renderLists(entry)
      : `<p class="quota-hint">本期还没有承接申请。请南站在站点现行指引页发起“申请承接本期额度”，下载材料后在这里选入。</p>${renderLists(entry ?? {})}`;
  }

  cap48.addEventListener('click', () => {
    capInput.value = FORTY_EIGHT_KIB;
    setStatus('已填入 48 KiB = 49152 字节，点击“登记本期上限”生效。');
  });

  capSave.addEventListener('click', () => {
    if (!issue) { setStatus('请先选择本期正式简报。', 'bad'); return; }
    try {
      const initialSite = initialSiteInput?.value?.trim() || '北岭';
      if (initialSiteInput) initialSiteInput.value = initialSite;
      const entry = saveQuotaCap(issue, capInput.valueAsNumber, initialSite);
      setStatus(`已把 ${issue.version} 这期的自动预载上限登记为 ${entry.capBytes} 字节（${(entry.capBytes / 1024).toLocaleString('zh-CN')} KiB），首个预载站：${entry.initialSite}。`, 'ok');
      render();
    } catch (error) {
      setStatus(error.message, 'bad');
    }
  });

  async function handleFile(input, importer, okMessage) {
    const file = input.files[0];
    if (!file || busy) return;
    busy = true;
    try {
      const record = importer(await file.text());
      input.value = '';
      setStatus(okMessage(record), 'ok');
      render();
    } catch (error) {
      setStatus(error.message, 'bad');
    } finally {
      busy = false;
    }
  }

  requestFile.addEventListener('change', () => handleFile(requestFile, importQuotaRequest,
    record => `已导入 ${record.site} 的承接申请 ${shortId(record.requestId)}，可在下方受理。`));
  returnFile.addEventListener('change', () => handleFile(returnFile, importQuotaReturn,
    record => `已导入 ${record.site} 的交回凭据 ${shortId(record.returnId)}（${record.completed ? `已收 ${record.committedBytes} 字节` : '正文未传出'}）。`));
  ackFile.addEventListener('change', () => handleFile(ackFile, importQuotaAck,
    record => `已导入 ${record.site} 的承接完成确认 ${shortId(record.ackId)}，该申请已标记“已承接”。`));

  review.addEventListener('click', event => {
    const button = event.target.closest('button[data-q-action]');
    if (!button || !issue) return;
    const action = button.dataset.qAction;
    const id = button.dataset.id;
    try {
      if (action === 'accept') {
        const record = acceptQuotaRequest(issue, id);
        setStatus(`已受理 ${record.site} 的承接申请，状态转为“等确认”。`, 'ok');
        render();
      } else if (action === 'handover') {
        const outcome = issueQuotaHandover(issue, id);
        if (outcome.kind === ARTIFACT.grant) {
          downloadJSON(outcome.artifact, `resource-quota-grant-${outcome.artifact.grantId.slice(0, 8)}.json`);
          setStatus(`已核对交回并签发承接凭据：${outcome.artifact.grantedBytes} 字节交给 ${outcome.artifact.toSite}，凭据已下载。`, 'ok');
        } else {
          downloadJSON(outcome.artifact, `resource-quota-exhausted-${outcome.artifact.exhaustedId.slice(0, 8)}.json`);
          setStatus('原站已收满 48 KiB，无剩余额度；已出具“额度用完通知”并下载，该申请转为按需阅读。', 'warn');
        }
        render();
      } else if (action === 'download-grant') {
        const entry = currentEntry();
        const record = entry.requests[id];
        const grant = entry.grants[record.grantId];
        if (grant) downloadJSON(grant, `resource-quota-grant-${grant.grantId.slice(0, 8)}.json`);
      } else if (action === 'download-exhausted') {
        const entry = currentEntry();
        const record = entry.requests[id];
        const notice = entry.exhausted[record.exhaustedId];
        if (notice) downloadJSON(notice, `resource-quota-exhausted-${notice.exhaustedId.slice(0, 8)}.json`);
      }
    } catch (error) {
      setStatus(error.message, 'bad');
    }
  });

  exportButton.addEventListener('click', () => {
    if (!issue) { setStatus('请先选择本期正式简报。', 'bad'); return; }
    const entry = currentEntry();
    downloadJSON({ type: 'reader-resource-quota-ledger', formatVersion: 1, issue, exportedAt: new Date().toISOString(), ledger: entry },
      `resource-quota-ledger-${issue.version}.json`);
    setStatus('已下载本期额度交接台账。', 'ok');
  });

  releaseSelect?.addEventListener('change', render);
  render();
  return { refresh: render };
}

export { statusLabel };
