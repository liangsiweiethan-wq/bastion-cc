export const $ = (id) => document.getElementById(id);

export const DRAFT_PREFIX = 'ccrf:draft:';
export const LAST_SESSION_KEY = 'ccrf:last-session';

export const REFRESH_STATE_EVENTS = new Set([
  'RunStarted',
  'ApprovalRequested',
  'ApprovalResponded',
  'RunCompleted',
  'RunFailed',
  'RunCancelled',
  'RunUnknown',
  'SessionUpdated',
]);

const SESSION_BUTTON_IDS = [
  'delete-session', 'disconnect', 'reconnect', 'start-run', 'rename-toggle', 'fork-session', 'export-session',
];

export const draftKey = (sessionId) => `${DRAFT_PREFIX}${sessionId}`;

export function saveDraftValue(sessionId, value) {
  if (!sessionId) return;
  try {
    if (value) localStorage.setItem(draftKey(sessionId), value);
    else localStorage.removeItem(draftKey(sessionId));
  } catch {
    // Ignore storage quota issues.
  }
}

export function loadDraftValue(sessionId) {
  try {
    return sessionId ? (localStorage.getItem(draftKey(sessionId)) || '') : '';
  } catch {
    return '';
  }
}

export function removeDraftValue(sessionId) {
  try {
    localStorage.removeItem(draftKey(sessionId));
  } catch {
    // Ignore storage issues.
  }
}

export function saveLastSession(sessionId) {
  try {
    localStorage.setItem(LAST_SESSION_KEY, sessionId);
  } catch {
    // Ignore storage failures.
  }
}

export function showError(error) {
  const text = error instanceof Error ? error.message : String(error || '');
  $('error').textContent = text;
  if (text && $('connect-drawer')) $('connect-drawer').open = true;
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

export function renderEmptyState(title = '🚀 欢迎使用 BastionCC（棱堡）桌面工作台') {
  const box = document.createElement('div');
  box.id = 'empty-state';
  box.className = 'empty-guide';
  const heading = document.createElement('h3');
  heading.textContent = title;
  const list = document.createElement('ol');
  for (const step of [
    '点击上方 ⚡ 一键本地服务 快速体验，或展开 远程 VPS 连接设置 连入服务器。',
    '左侧选择项目目录并点击 + 新建 创建会话（自动保留服务器原生 claude --resume 上下文）。',
    '在下方输入指令，按 Enter 发送（支持中文输入法防误触），Shift + Enter 换行。',
  ]) {
    const li = document.createElement('li');
    li.textContent = step;
    list.append(li);
  }
  box.append(heading, list);
  $('transcript').replaceChildren(box);
}

export function renderDesktopRuntime(state, runtime) {
  if (!runtime) return;
  state.localServerRunning = Boolean(runtime.localServer?.running);
  state.localRunnerRunning = Boolean(runtime.localRunner?.running);
  const serverBtn = $('toggle-local-server');
  serverBtn.textContent = state.localServerRunning ? '⚡ 本地服务运行中' : '⚡ 一键本地服务';
  serverBtn.className = state.localServerRunning ? 'active-toggle compact' : 'secondary compact';
  const runnerBtn = $('toggle-local-runner');
  runnerBtn.textContent = state.localRunnerRunning ? '🏃 本机执行器运行中' : '🏃 本机执行器';
  runnerBtn.className = state.localRunnerRunning ? 'active-toggle compact' : 'secondary compact';
  if (runtime.config?.baseUrl) $('base-url-input').value = runtime.config.baseUrl;
  if (runtime.config?.authToken) $('auth-token-input').value = runtime.config.authToken;
  if (runtime.config?.lastProject && !$('project-input').value) $('project-input').value = runtime.config.lastProject;
}

export function renderMetricsPill(metrics) {
  if (!metrics) return;
  $('metrics-pill').textContent = `📊 会话 ${metrics.totalSessions} · 轮次 ${metrics.totalRuns} · ~${metrics.estimatedTokens} Tokens · 缓存命中 ${metrics.cacheHitRate ?? 0}%`;
}

export function renderRunState(run) {
  const awaiting = Boolean(run?.leaseId && run.status === 'awaiting_approval');
  $('approval-banner').hidden = !awaiting;
  $('approve-yes').disabled = !awaiting;
  $('approve-no').disabled = !awaiting;
  $('cancel').disabled = !run?.leaseId || ['completed', 'failed', 'cancelled', 'unknown'].includes(run.status);
}

export function setSessionEnabled(enabled) {
  for (const id of SESSION_BUTTON_IDS) {
    $(id).disabled = !enabled;
  }
}

export function renderTranscriptChunks(state, page) {
  const chunks = page.chunks || [];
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
    $('transcript').append(box);
    state.transcriptCursor = Math.max(state.transcriptCursor, chunk.chunkIndex + 1);
  }
  if ($('transcript').children.length === 0) {
    renderEmptyState('💬 当前会话暂无对话记录');
  }
  $('transcript').scrollTop = $('transcript').scrollHeight;
  if (typeof page.nextCursor === 'number') state.transcriptCursor = Math.max(state.transcriptCursor, page.nextCursor);
}

export function renderSessionGroups(sessions, activeSessionId, onSelect) {
  const container = $('session-groups');
  container.replaceChildren();
  const grouped = new Map();
  for (const item of sessions || []) {
    const groupName = item.project || '默认项目 (未分类)';
    if (!grouped.has(groupName)) grouped.set(groupName, []);
    grouped.get(groupName).push(item);
  }
  for (const [groupName, items] of grouped.entries()) {
    const group = document.createElement('div');
    group.className = 'project-group';
    const heading = document.createElement('div');
    heading.className = 'project-title';
    heading.textContent = `📁 ${groupName} (${items.length})`;
    group.append(heading);
    const list = document.createElement('ul');
    for (const item of items) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = item.sessionId === activeSessionId ? 'session-btn selected' : 'session-btn secondary';
      const label = document.createElement('span');
      label.textContent = item.title || item.sessionId;
      const badge = document.createElement('span');
      badge.className = 'session-badge';
      badge.textContent = `${item.status} · ${item.runCount ?? 0}`;
      btn.append(label, badge);
      btn.addEventListener('click', () => onSelect(item.sessionId));
      li.append(btn);
      list.append(li);
    }
    group.append(list);
    container.append(group);
  }
}

export function updateTagChip(id, text) {
  const el = $(id);
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = text;
}

export function renderSessionHeader(state, session, previousRun) {
  $('active-session').textContent = session.title ? `${session.title} (${session.sessionId})` : session.sessionId;
  updateTagChip('active-project-tag', session.project ? `📁 ${session.project}` : '');
  updateTagChip('active-claude-tag', [
    session.accountProfile ? `🏠 ${session.accountProfile}` : '',
    session.providerSessionId ? `🔗 Claude续接:${session.providerSessionId.slice(0, 8)}` : '',
  ].filter(Boolean).join(' · '));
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
      status: session.currentRunStatus || (previousRun?.runId === session.currentRunId ? previousRun.status : 'unknown'),
      ...(previousRun?.runId === session.currentRunId && previousRun.leaseId ? { leaseId: previousRun.leaseId } : {}),
    };
  }
}

export function resetDeletedSessionView() {
  setSessionEnabled(false);
  $('active-session').textContent = '未选择会话';
  updateTagChip('active-project-tag', '');
  updateTagChip('active-claude-tag', '');
  $('session-status').textContent = '未连接';
  $('generation').textContent = '-';
  $('prompt-input').value = '';
  renderEmptyState();
  renderRunState(null);
}

export function generateSessionId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `session-${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function resolveNewSessionParams(rawInput) {
  const looksLikeId = /^[A-Za-z0-9._-]+$/.test(rawInput);
  const sessionId = rawInput && looksLikeId ? rawInput : generateSessionId();
  const title = rawInput && !looksLikeId
    ? rawInput
    : (rawInput || `对话 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
  return { sessionId, title };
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
