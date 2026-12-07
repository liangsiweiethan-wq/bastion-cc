import {
  $,
  LAST_SESSION_KEY,
  REFRESH_STATE_EVENTS,
  bindComposerKeydown,
  loadDraftValue,
  removeDraftValue,
  renderDesktopRuntime,
  renderEmptyState,
  renderMetricsPill,
  renderRunState,
  renderSessionGroups,
  renderSessionHeader,
  renderTranscriptChunks,
  resetDeletedSessionView,
  resolveNewSessionParams,
  saveDraftValue,
  saveLastSession,
  setSessionEnabled,
  showError,
  showNotice,
  triggerMarkdownDownload,
} from './renderer-views.js';

const state = {
  session: '',
  generation: 0,
  run: null,
  transcriptCursor: 0,
  lastEventSeq: 0,
  transcriptPending: false,
  transcriptReloadQueued: false,
  search: '',
  sessionsCache: [],
  lastPrompt: '',
  localServerRunning: false,
  localRunnerRunning: false,
  lastCompositionEndAt: null,
};

const saveDraft = () => saveDraftValue(state.session, $('prompt-input').value);
const restoreDraft = (sessionId) => { $('prompt-input').value = loadDraftValue(sessionId); };

const refreshMetrics = async () => {
  try {
    renderMetricsPill(await window.relay.getMetrics());
  } catch {
    // Ignore metrics polling failures before connection.
  }
};

const loadTranscript = async (reset = false) => {
  if (!state.session || !state.run?.runId) {
    if (reset) renderEmptyState('💬 当前会话暂无对话记录');
    return;
  }
  const targetSession = state.session;
  const targetRunId = state.run.runId;
  if (reset) {
    state.transcriptCursor = 0;
    $('transcript').replaceChildren();
  }
  const page = await window.relay.getRunTranscript(targetSession, targetRunId, state.transcriptCursor);
  if (state.session !== targetSession || state.run?.runId !== targetRunId || !page) return;
  state.run = { ...state.run, status: page.status };
  renderRunState(state.run);
  renderTranscriptChunks(state, page);
};

const loadSessions = async () => {
  const filter = state.search ? { query: state.search } : undefined;
  state.sessionsCache = (await window.relay.listSessions(filter)) || [];
  renderSessionGroups(state.sessionsCache, state.session, (id) => selectSession(id).catch(showError));
  await refreshMetrics();
};

const scheduleTranscriptRefresh = () => {
  if (state.transcriptPending) {
    state.transcriptReloadQueued = true;
    return;
  }
  state.transcriptPending = true;
  void loadTranscript(false)
    .catch(showError)
    .finally(() => {
      state.transcriptPending = false;
      if (state.transcriptReloadQueued) {
        state.transcriptReloadQueued = false;
        scheduleTranscriptRefresh();
      }
    });
};

const selectSession = async (sessionId) => {
  showError('');
  showNotice('');
  saveDraft();
  const previousRun = state.run;
  state.session = sessionId;
  state.run = null;
  state.transcriptCursor = 0;
  state.lastEventSeq = 0;
  saveLastSession(sessionId);
  const session = await window.relay.getSession(sessionId);
  renderSessionHeader(state, session, previousRun);
  setSessionEnabled(true);
  restoreDraft(sessionId);
  renderRunState(state.run);
  await Promise.all([loadSessions(), loadTranscript(true)]);
  await window.relay.subscribeSession(sessionId, 0);
};

bindComposerKeydown($('prompt-input'), state, 'start-run', 'run-form', saveDraft);
$('session-search').addEventListener('input', (event) => {
  state.search = event.currentTarget.value.trim();
  loadSessions().catch(showError);
});

$('pick-folder').addEventListener('click', async () => {
  try {
    const picked = await window.relay.pickFolder();
    if (!picked.canceled && picked.path) $('project-input').value = picked.path;
  } catch (error) {
    showError(error);
  }
});

$('toggle-local-server').addEventListener('click', async () => {
  showError('');
  showNotice('');
  try {
    const runtime = await window.relay.toggleLocalServer();
    renderDesktopRuntime(state, runtime);
    if (runtime.localServer?.running) {
      await loadSessions();
      showNotice(`本地服务已就绪: ${runtime.localServer.baseUrl}`);
    } else {
      showNotice('本地服务已停止');
    }
  } catch (error) {
    showError(error);
  }
});

$('toggle-local-runner').addEventListener('click', async () => {
  showError('');
  try {
    const runtime = await window.relay.toggleLocalRunner();
    renderDesktopRuntime(state, runtime);
    showNotice(runtime.localRunner?.running ? '本机执行器已启动，等待队列任务' : '本机执行器已停止');
  } catch (error) {
    showError(error);
  }
});

$('connect-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('');
  const form = new FormData(event.currentTarget);
  try {
    await window.relay.configure({
      baseUrl: String(form.get('baseUrl') || 'http://127.0.0.1:8787'),
      authToken: String(form.get('authToken') || ''),
      totp: String(form.get('totp') || '').trim() || undefined,
    });
    await loadSessions();
    if ($('connect-drawer')) $('connect-drawer').open = false;
    showNotice('已连接到控制服务器');
  } catch (error) {
    showError(error);
  }
});

$('pair-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('');
  showNotice('');
  const baseUrl = String($('base-url-input').value || 'http://127.0.0.1:8787').trim();
  const code = String($('pair-code-input').value || '').trim();
  if (!code) return;
  try {
    await window.relay.configure({ baseUrl, authToken: '' });
    const redeemed = await window.relay.redeemPairingCode(code);
    await window.relay.configure({ baseUrl, authToken: redeemed.credential });
    $('auth-token-input').value = redeemed.credential;
    $('pair-code-input').value = '';
    await loadSessions();
    if ($('connect-drawer')) $('connect-drawer').open = false;
    showNotice(`已通过6位配对码绑定设备: ${redeemed.device?.deviceId || 'device'}`);
  } catch (error) {
    showError(error);
  }
});

$('oauth-login').addEventListener('click', () => {
  window.relay.openExternal('https://claude.ai/login').catch(showError);
});

$('pair-code-btn').addEventListener('click', async () => {
  showError('');
  try {
    const challenge = await window.relay.createPairingCode({
      deviceId: `dev-${Date.now().toString(36)}`,
      label: 'Remote CLI / Mobile',
      scopes: ['control', 'read'],
    });
    showNotice(`一次性6位配对码（5分钟内有效，仅限单次兑换）: ${challenge.code}`);
  } catch (error) {
    showError(error);
  }
});

$('reload-sessions').addEventListener('click', () => loadSessions().catch(showError));

$('create-session-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('');
  const { sessionId, title } = resolveNewSessionParams($('new-session-input').value.trim());
  const project = $('project-input').value.trim();
  try {
    await window.relay.createSession(sessionId, {
      title,
      ...(project ? { project } : {}),
      approvalMode: $('approval-mode').value,
      reasoningEffort: $('reasoning-effort').value,
      ...($('account-profile').value ? { accountProfile: $('account-profile').value } : {}),
    });
    if (project) await window.relay.saveConfig({ lastProject: project });
    $('new-session-input').value = '';
    await selectSession(sessionId);
  } catch (error) {
    showError(error);
  }
});

$('rename-toggle').addEventListener('click', () => { $('rename-bar').hidden = !$('rename-bar').hidden; });
$('rename-cancel').addEventListener('click', () => { $('rename-bar').hidden = true; });
$('rename-bar').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.session) return;
  try {
    await window.relay.updateSession(state.session, {
      title: $('rename-title-input').value.trim(),
      project: $('rename-project-input').value.trim(),
    });
    $('rename-bar').hidden = true;
    await selectSession(state.session);
  } catch (error) {
    showError(error);
  }
});

for (const id of ['approval-mode', 'reasoning-effort', 'account-profile']) {
  $(id).addEventListener('change', async () => {
    if (!state.session) return;
    try {
      await window.relay.updateSession(state.session, {
        approvalMode: $('approval-mode').value,
        reasoningEffort: $('reasoning-effort').value,
        accountProfile: $('account-profile').value,
      });
      await selectSession(state.session);
    } catch (error) {
      showError(error);
    }
  });
}

$('fork-session').addEventListener('click', async () => {
  if (!state.session) return;
  showError('');
  const newSessionId = `${state.session}-fork-${Date.now().toString(36)}`.slice(0, 180);
  try {
    await window.relay.forkSession(state.session, { newSessionId });
    await selectSession(newSessionId);
    showNotice(`已从 ${state.session} 分叉出新会话 ${newSessionId}`);
  } catch (error) {
    showError(error);
  }
});

$('export-session').addEventListener('click', async () => {
  if (!state.session) return;
  showError('');
  try {
    const exported = await window.relay.exportSession(state.session, 'markdown');
    triggerMarkdownDownload(`${state.session}.md`, exported.markdown || JSON.stringify(exported, null, 2));
    showNotice(`已导出 ${state.session}.md`);
  } catch (error) {
    showError(error);
  }
});

$('delete-session').addEventListener('click', async () => {
  if (!state.session) return;
  try {
    await window.relay.unsubscribeSession();
    await window.relay.deleteSession(state.session);
    removeDraftValue(state.session);
    state.session = '';
    state.run = null;
    resetDeletedSessionView();
    await loadSessions();
  } catch (error) {
    showError(error);
  }
});

$('compact-sessions').addEventListener('click', async () => {
  try {
    const res = await window.relay.compactSessions(5);
    showNotice(`历史压缩完成，清理分片 ${res?.prunedChunks ?? 0} 条`);
  } catch (error) {
    showError(error);
  }
});

const submitPrompt = async (promptText) => {
  showError('');
  showNotice('');
  state.lastPrompt = promptText;
  $('retry-last').hidden = true;
  const execute = $('run-form').elements.execute.checked;
  try {
    state.run = await window.relay.startRun(state.session, {
      requestId: crypto.randomUUID(),
      generation: state.generation,
      idempotencyKey: crypto.randomUUID(),
      prompt: promptText,
      execute,
      ...(execute ? { async: true } : {}),
      approvalMode: $('approval-mode').value,
      reasoningEffort: $('reasoning-effort').value,
    });
    state.transcriptCursor = 0;
    $('prompt-input').value = '';
    saveDraft();
    renderRunState(state.run);
    await loadTranscript(true);
    await window.relay.subscribeSession(state.session, state.lastEventSeq);
    if (!execute) await loadSessions();
  } catch (error) {
    $('retry-last').hidden = false;
    showError(error);
  }
};

$('run-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const prompt = $('prompt-input').value;
  if (prompt.trim()) await submitPrompt(prompt);
});

$('retry-last').addEventListener('click', async () => {
  if (state.lastPrompt && state.session) await submitPrompt(state.lastPrompt);
});

$('cancel').addEventListener('click', async () => {
  if (!state.run?.leaseId) return;
  try {
    state.run = await window.relay.cancelRun(state.session, { runId: state.run.runId, leaseId: state.run.leaseId });
    renderRunState(state.run);
  } catch (error) {
    showError(error);
  }
});

for (const [id, approved] of [['approve-yes', true], ['approve-no', false]]) {
  $(id).addEventListener('click', async () => {
    if (!state.run?.leaseId) return;
    try {
      state.run = await window.relay.respondApproval(state.session, { runId: state.run.runId, leaseId: state.run.leaseId, approved });
      renderRunState(state.run);
    } catch (error) {
      showError(error);
    }
  });
}

for (const [id, fn] of [['disconnect', 'disconnect'], ['reconnect', 'reconnect']]) {
  $(id).addEventListener('click', async () => {
    try {
      const updated = await window.relay[fn](state.session);
      $('session-status').textContent = updated.status;
      $('generation').textContent = String(updated.generation);
      state.generation = updated.generation;
    } catch (error) {
      showError(error);
    }
  });
}

window.relay.onSessionEvent((event) => {
  if (!event || event.aggregateId !== state.session) return;
  if (typeof event.sequence === 'number') state.lastEventSeq = Math.max(state.lastEventSeq, event.sequence);
  if (event.type === 'OutputChunk') {
    scheduleTranscriptRefresh();
  } else if (REFRESH_STATE_EVENTS.has(event.type)) {
    void (async () => {
      try {
        const previousRun = state.run;
        const session = await window.relay.getSession(state.session);
        renderSessionHeader(state, session, previousRun);
        renderRunState(state.run);
      } catch {
        // Ignore transient fetch errors while streaming.
      }
      scheduleTranscriptRefresh();
      await loadSessions().catch(() => {});
    })();
  }
});

window.addEventListener('DOMContentLoaded', async () => {
  try {
    const runtime = await window.relay.getDesktopState();
    renderDesktopRuntime(state, runtime);
    await loadSessions();
    const lastSession = localStorage.getItem(LAST_SESSION_KEY);
    if (lastSession && state.sessionsCache.some((s) => s.sessionId === lastSession)) {
      await selectSession(lastSession);
    }
  } catch {
    if ($('connect-drawer')) $('connect-drawer').open = true;
  }
});
