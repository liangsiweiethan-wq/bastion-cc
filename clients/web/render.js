export const $ = (id) => document.getElementById(id);

const SESSION_CONTROL_IDS = [
  'delete-session', 'disconnect', 'reconnect', 'refresh', 'toggle-stream',
  'start-run-btn', 'load-transcript', 'rename-toggle', 'fork-session', 'export-session',
];

export function showError(error) {
  $('error').textContent = error instanceof Error ? error.message : String(error || '');
}

export function showNotice(message) {
  const box = $('notice');
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.hidden = false;
  box.textContent = message;
}

export function showCredentialBox(text) {
  const box = $('enrolled-credential');
  box.hidden = false;
  box.textContent = text;
}

export function setSessionControlsEnabled(enabled) {
  for (const id of SESSION_CONTROL_IDS) {
    $(id).disabled = !enabled;
  }
}

export function renderMetricsPill(metrics) {
  if (!metrics) return;
  $('metrics-pill').textContent = `📊 会话 ${metrics.totalSessions} · 轮次 ${metrics.totalRuns} · ~${metrics.estimatedTokens} Tokens · 缓存命中 ${metrics.cacheHitRate ?? 0}%`;
}

export function renderRunState(run) {
  $('run-id').textContent = run ? `${run.runId} (${run.status})` : '无';
  $('cancel').disabled = !run?.leaseId || ['completed', 'failed', 'cancelled', 'unknown'].includes(run.status);
  $('approval-banner').hidden = !(run && run.status === 'awaiting_approval' && run.leaseId);
}

export function renderSession(state, session) {
  $('active-session').textContent = session.title ? `${session.title} (${session.sessionId})` : session.sessionId;
  $('active-project-tag').textContent = session.project ? `📁 ${session.project}` : '';
  $('active-claude-tag').textContent = [
    session.accountProfile ? `🏠 ${session.accountProfile}` : '',
    session.providerSessionId ? `🔗 Claude续接:${session.providerSessionId.slice(0, 8)}` : '',
  ].filter(Boolean).join(' ');
  $('session-status').textContent = session.status;
  $('generation').textContent = String(session.generation);
  $('rename-title-input').value = session.title || '';
  $('rename-project-input').value = session.project || '';
  if (session.approvalMode) $('approval-mode').value = session.approvalMode;
  if (session.reasoningEffort) $('reasoning-effort').value = session.reasoningEffort;
  $('account-profile').value = session.accountProfile || '';
  state.generation = session.generation;
  if (session.currentRunId) {
    state.run = {
      runId: session.currentRunId,
      status: session.currentRunStatus || state.run?.status || 'unknown',
      leaseId: state.run?.runId === session.currentRunId ? state.run?.leaseId : undefined,
    };
  }
  renderRunState(state.run);
}

export function appendEventItem(state, event) {
  const item = document.createElement('li');
  item.textContent = `${event.sequence}: ${event.type} (${event.createdAt})`;
  $('events').append(item);
  state.cursor = Math.max(state.cursor, event.sequence);
}

export function renderEmptyState(title = '🚀 欢迎使用 BastionCC（棱堡）网页控制台') {
  const box = document.createElement('div');
  box.id = 'empty-state';
  box.className = 'empty-guide';
  const heading = document.createElement('h3');
  heading.textContent = title;
  const list = document.createElement('ol');
  for (const step of [
    '右上角填入服务器地址与访问令牌点击 连接（本机同源访问自动连入）。',
    '左侧填写项目并点击 + 新建，或展开多设备授权签发 6位配对码。',
    '下方输入框支持 Enter 发送（中文输入法选词按 Enter 防误触）与 Shift+Enter 换行。',
  ]) {
    const li = document.createElement('li');
    li.textContent = step;
    list.append(li);
  }
  box.append(heading, list);
  $('transcript-view').replaceChildren(box);
}

export function renderTranscriptChunks(state, data) {
  const chunks = data.chunks || [];
  if (chunks.length > 0) $('empty-state')?.remove();
  for (const chunk of chunks) {
    if (chunk.chunkIndex < state.transcriptCursor) continue;
    const box = document.createElement('div');
    box.className = `chunk ${chunk.role === 'prompt' ? 'prompt' : 'output'}`;
    const head = document.createElement('div');
    head.className = 'chunk-head';
    head.textContent = chunk.role === 'prompt' ? `👤 指令 #${chunk.chunkIndex}` : `🤖 输出 #${chunk.chunkIndex}`;
    const body = document.createElement('div');
    body.className = 'chunk-body';
    body.textContent = chunk.text;
    box.append(head, body);
    $('transcript-view').append(box);
    state.transcriptCursor = Math.max(state.transcriptCursor, chunk.chunkIndex + 1);
  }
  if ($('transcript-view').children.length === 0) {
    renderEmptyState('💬 当前会话暂无对话记录');
  }
  $('transcript-view').scrollTop = $('transcript-view').scrollHeight;
  if (typeof data.nextCursor === 'number') {
    state.transcriptCursor = Math.max(state.transcriptCursor, data.nextCursor);
  }
}

export function renderSessionGroups(sessions, activeSessionId, onSelect) {
  const container = $('session-groups');
  container.replaceChildren();
  const grouped = new Map();
  for (const session of sessions || []) {
    const groupName = session.project || '默认项目 (未分类)';
    if (!grouped.has(groupName)) grouped.set(groupName, []);
    grouped.get(groupName).push(session);
  }
  for (const [groupName, items] of grouped.entries()) {
    const group = document.createElement('div');
    group.className = 'project-group';
    const heading = document.createElement('div');
    heading.className = 'project-title';
    heading.textContent = `📁 ${groupName} (${items.length})`;
    group.append(heading);
    const list = document.createElement('ul');
    list.className = 'session-list';
    for (const session of items) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = session.sessionId === activeSessionId ? 'active' : '';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = session.title || session.sessionId;
      const badge = document.createElement('span');
      badge.className = 'session-badge';
      badge.textContent = `${session.status} · ${session.runCount ?? 0}`;
      btn.append(nameSpan, badge);
      btn.addEventListener('click', () => onSelect(session.sessionId));
      li.append(btn);
      list.append(li);
    }
    group.append(list);
    container.append(group);
  }
}

export function renderDeviceList(devices, onRevoke) {
  const list = $('device-list');
  list.replaceChildren();
  for (const device of devices || []) {
    const li = document.createElement('li');
    li.className = 'device-item';
    const label = document.createElement('span');
    label.textContent = `${device.deviceId} (${device.scopes.join(',')})${device.revokedAt ? ' [已吊销]' : ''}`;
    li.append(label);
    if (!device.revokedAt) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'danger';
      btn.textContent = '吊销';
      btn.addEventListener('click', () => onRevoke(device.deviceId));
      li.append(btn);
    }
    list.append(li);
  }
}

export function resetDeletedSessionView() {
  setSessionControlsEnabled(false);
  $('active-session').textContent = '未选择';
  $('active-project-tag').textContent = '';
  $('active-claude-tag').textContent = '';
  $('session-status').textContent = '未连接';
  $('generation').textContent = '-';
  $('prompt-input').value = '';
  $('events').replaceChildren();
  renderEmptyState();
  renderRunState(null);
}

export function bindComposerKeydown(promptInput, state, submitButtonId, formId, onInput) {
  promptInput.addEventListener('input', onInput);
  promptInput.addEventListener('compositionend', (event) => {
    state.lastCompositionEndAt = event.timeStamp;
  });
  promptInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (
        event.isComposing
        || event.keyCode === 229
        || (state.lastCompositionEndAt !== null && Math.abs(event.timeStamp - state.lastCompositionEndAt) < 50)
      ) {
        return;
      }
      if (!$(submitButtonId).disabled) {
        $(formId).requestSubmit();
      }
    }
  });
}

export function triggerMarkdownDownload(filename, content) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function readSessionControlInputs() {
  return {
    approvalMode: $('approval-mode').value,
    reasoningEffort: $('reasoning-effort').value,
    accountProfile: $('account-profile').value,
  };
}

export function clearBanners() {
  showError('');
  showNotice('');
}

export function applyPairedConnectionInputs(state, base, data) {
  const issued = data.credential;
  state.base = base;
  state.token = issued;
  $('connect-base').value = base === location.origin ? '' : base;
  $('connect-token').value = issued;
  $('pair-code-input').value = '';
  $('pair-login-form').hidden = true;
}
