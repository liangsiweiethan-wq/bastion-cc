import {
  REFRESH_STATE_EVENTS,
  apiRequest,
  cancelRunRequest,
  createInitialState,
  createSessionSafe,
  exportSessionMarkdownRequest,
  loadConnectionProfile,
  loadDraftValue,
  loadLastSession,
  openSessionEventStream,
  parseDeviceEnrollFields,
  patchJson,
  postJson,
  redeemPairCodeRequest,
  removeDraftValue,
  resolveNewSessionParams,
  respondApprovalRequest,
  runSessionActionRequest,
  saveConnectionProfile,
  saveDraftValue,
  saveLastSession,
  startRunRequest,
} from './api.js';
import {
  $,
  appendEventItem,
  applyPairedConnectionInputs,
  bindComposerKeydown,
  clearBanners,
  readSessionControlInputs,
  renderDeviceList,
  renderEmptyState,
  renderMetricsPill,
  renderRunState,
  renderSession,
  renderSessionGroups,
  renderTranscriptChunks,
  resetDeletedSessionView,
  setSessionControlsEnabled,
  showCredentialBox,
  showError,
  showNotice,
  triggerMarkdownDownload,
} from './render.js';

const state = createInitialState();
const api = (path, options = {}) => apiRequest(state, path, options);
const saveDraft = () => saveDraftValue(state.session, $('prompt-input').value);
const restoreDraft = (sessionId) => { $('prompt-input').value = loadDraftValue(sessionId); };

const refreshMetrics = async () => {
  try {
    renderMetricsPill((await api('/v1/metrics')).data);
  } catch {
    // Ignore metrics failures prior to connection.
  }
};

const refreshEvents = async () => {
  if (!state.session) return;
  const result = await api(`/v1/sessions/${encodeURIComponent(state.session)}/events?cursor=${state.cursor}`);
  for (const event of result.data || []) appendEventItem(state, event);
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
    $('transcript-view').replaceChildren();
  }
  const result = await api(
    `/v1/sessions/${encodeURIComponent(targetSession)}/runs/${encodeURIComponent(targetRunId)}?cursor=${state.transcriptCursor}`,
  );
  if (state.session !== targetSession || state.run?.runId !== targetRunId || !result.data) return;
  state.run = { ...state.run, status: result.data.status };
  renderRunState(state.run);
  renderTranscriptChunks(state, result.data);
};

const loadSessions = async () => {
  const qs = state.search ? `?q=${encodeURIComponent(state.search)}` : '';
  state.sessionsCache = (await api(`/v1/sessions${qs}`)).data || [];
  renderSessionGroups(state.sessionsCache, state.session, (id) => selectSession(id).catch(showError));
  await refreshMetrics();
};

const loadDevices = async () => {
  const result = await api('/v1/devices');
  renderDeviceList(result.data, async (deviceId) => {
    try {
      await postJson(state, '/v1/devices/revoke', { deviceId });
      await loadDevices();
    } catch (error) {
      showError(error);
    }
  });
};

const stopStream = () => {
  if (!state.streamController) return;
  state.streamController.abort();
  state.streamController = null;
  $('toggle-stream').textContent = 'SSE 实时';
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

const startStream = async () => {
  if (!state.session || state.streamController) return;
  const controller = new AbortController();
  state.streamController = controller;
  $('toggle-stream').textContent = '停止 SSE';
  await openSessionEventStream(state, controller, {
    onEvent: async (parsed) => {
      appendEventItem(state, parsed);
      if (parsed.type === 'OutputChunk') {
        scheduleTranscriptRefresh();
      } else if (REFRESH_STATE_EVENTS.has(parsed.type)) {
        try {
          const detail = await api(`/v1/sessions/${encodeURIComponent(state.session)}`);
          if (detail?.data) renderSession(state, detail.data);
        } catch {
          // Ignore transient detail fetch failures while streaming.
        }
        scheduleTranscriptRefresh();
        void loadSessions().catch(() => {});
      }
    },
    onError: showError,
    onClose: () => { if (state.streamController === controller) stopStream(); },
  });
};

const selectSession = async (sessionId) => {
  stopStream();
  clearBanners();
  saveDraft();
  state.session = sessionId;
  state.cursor = 0;
  state.transcriptCursor = 0;
  state.run = null;
  saveLastSession(sessionId);
  $('events').replaceChildren();
  $('transcript-view').replaceChildren();
  const detail = await api(`/v1/sessions/${encodeURIComponent(sessionId)}`);
  setSessionControlsEnabled(true);
  renderSession(state, detail.data);
  restoreDraft(sessionId);
  await Promise.all([loadSessions(), refreshEvents(), loadTranscript(true)]);
  if (state.autoStream) void startStream();
};

const connectAndLoad = async () => {
  saveConnectionProfile(state.base, $('project-input').value.trim());
  await api('/health');
  await Promise.all([loadSessions(), loadDevices()]);
};

const submitPrompt = async (promptText) => {
  clearBanners();
  state.lastPrompt = promptText;
  $('retry-last').hidden = true;
  const execute = $('run-form').elements.execute.checked;
  const { approvalMode, reasoningEffort } = readSessionControlInputs();
  try {
    state.run = await startRunRequest(state, promptText, { execute, approvalMode, reasoningEffort });
    state.transcriptCursor = 0;
    $('prompt-input').value = '';
    saveDraft();
    renderRunState(state.run);
    await loadTranscript(true);
    if (state.autoStream && !state.streamController) void startStream();
    if (!execute) await Promise.all([refreshEvents(), loadSessions()]);
  } catch (error) {
    $('retry-last').hidden = false;
    showError(error);
  }
};

bindComposerKeydown($('prompt-input'), state, 'start-run-btn', 'run-form', saveDraft);
$('session-search').addEventListener('input', (event) => {
  state.search = event.currentTarget.value.trim();
  loadSessions().catch(showError);
});

$('connect-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearBanners();
  const form = new FormData(event.currentTarget);
  state.base = String(form.get('base') || location.origin).replace(/\/$/, '');
  state.token = String(form.get('token') || '');
  state.totp = String(form.get('totp') || '').trim();
  try {
    await connectAndLoad();
    showNotice('已连接控制服务器');
  } catch (error) {
    showError(error);
  }
});

$('pair-login-toggle').addEventListener('click', () => {
  const form = $('pair-login-form');
  form.hidden = !form.hidden;
  if (!form.hidden) $('pair-code-input').focus();
});

$('pair-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearBanners();
  const base = ($('connect-base').value.trim() || state.base || location.origin).replace(/\/$/, '');
  const code = $('pair-code-input').value.trim();
  if (!code) return;
  try {
    const data = await redeemPairCodeRequest(base, code);
    applyPairedConnectionInputs(state, base, data);
    await connectAndLoad();
    showNotice(`已通过6位配对码绑定设备: ${data.device?.deviceId || 'device'}`);
  } catch (error) {
    showError(error);
  }
});

$('reload-sessions').addEventListener('click', () => loadSessions().catch(showError));

$('new-session-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearBanners();
  const { sessionId, title } = resolveNewSessionParams($('session-input').value.trim());
  const project = $('project-input').value.trim();
  const { approvalMode, reasoningEffort, accountProfile } = readSessionControlInputs();
  try {
    await createSessionSafe(state, {
      sessionId,
      title,
      ...(project ? { project } : {}),
      approvalMode,
      reasoningEffort,
      ...(accountProfile ? { accountProfile } : {}),
    });
    saveConnectionProfile(state.base, project);
    $('session-input').value = '';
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
    await patchJson(state, `/v1/sessions/${encodeURIComponent(state.session)}`, {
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
      await patchJson(state, `/v1/sessions/${encodeURIComponent(state.session)}`, readSessionControlInputs());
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
    await postJson(state, `/v1/sessions/${encodeURIComponent(state.session)}/fork`, { newSessionId });
    await selectSession(newSessionId);
    showNotice(`已从 ${state.session} 分叉出 ${newSessionId}`);
  } catch (error) {
    showError(error);
  }
});

$('export-session').addEventListener('click', async () => {
  if (!state.session) return;
  showError('');
  try {
    triggerMarkdownDownload(`${state.session}.md`, await exportSessionMarkdownRequest(state));
    showNotice(`已导出 ${state.session}.md`);
  } catch (error) {
    showError(error);
  }
});

$('delete-session').addEventListener('click', async () => {
  if (!state.session) return;
  try {
    stopStream();
    await api(`/v1/sessions/${encodeURIComponent(state.session)}`, { method: 'DELETE' });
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
    const res = await postJson(state, '/v1/sessions/compact', { keepLatestRunsPerSession: 5 });
    showNotice(`历史压缩完成，清理分片 ${res.data?.prunedChunks ?? 0} 条`);
  } catch (error) {
    showError(error);
  }
});

$('enroll-device-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('');
  const payload = parseDeviceEnrollFields(new FormData(event.currentTarget), false);
  try {
    const res = await postJson(state, '/v1/devices/enroll', payload);
    showCredentialBox(`设备 ${payload.deviceId} 凭据: ${res.data.credential}`);
    await loadDevices();
  } catch (error) {
    showError(error);
  }
});

$('pair-code-btn').addEventListener('click', async () => {
  showError('');
  const payload = parseDeviceEnrollFields(new FormData($('enroll-device-form')), true);
  try {
    const res = await postJson(state, '/v1/devices/pair-code', payload);
    showCredentialBox(`6位配对码 (${payload.deviceId}): ${res.data.code}（5分钟内单次有效）`);
  } catch (error) {
    showError(error);
  }
});

$('run-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const prompt = $('prompt-input').value;
  if (prompt.trim()) await submitPrompt(prompt);
});
$('retry-last').addEventListener('click', async () => {
  if (state.lastPrompt && state.session) await submitPrompt(state.lastPrompt);
});
$('load-transcript').addEventListener('click', () => loadTranscript(false).catch(showError));

$('cancel').addEventListener('click', async () => {
  if (!state.run?.leaseId) return;
  try {
    state.run = await cancelRunRequest(state);
    renderRunState(state.run);
    await refreshEvents();
  } catch (error) {
    showError(error);
  }
});

for (const [id, approved] of [['approve-yes', true], ['approve-no', false]]) {
  $(id).addEventListener('click', async () => {
    if (!state.run?.leaseId) return;
    try {
      state.run = await respondApprovalRequest(state, approved);
      renderRunState(state.run);
      await refreshEvents();
    } catch (error) {
      showError(error);
    }
  });
}

for (const [id, action] of [['disconnect', 'disconnect'], ['reconnect', 'reconnect']]) {
  $(id).addEventListener('click', async () => {
    try {
      renderSession(state, (await runSessionActionRequest(state, action)).data);
      await Promise.all([refreshEvents(), loadSessions()]);
    } catch (error) {
      showError(error);
    }
  });
}

$('refresh').addEventListener('click', () => Promise.all([refreshEvents(), loadTranscript(false)]).catch(showError));
$('toggle-stream').addEventListener('click', () => {
  if (state.streamController) {
    state.autoStream = false;
    stopStream();
    return;
  }
  state.autoStream = true;
  void startStream();
});

window.addEventListener('DOMContentLoaded', async () => {
  try {
    const saved = loadConnectionProfile();
    if (typeof saved.base === 'string') {
      state.base = saved.base;
      $('connect-base').value = saved.base;
    } else if (location.origin && location.origin !== 'null') {
      state.base = location.origin;
    }
    if (typeof saved.lastProject === 'string') $('project-input').value = saved.lastProject;
    await connectAndLoad();
    const lastSession = loadLastSession();
    if (lastSession && state.sessionsCache.some((s) => s.sessionId === lastSession)) {
      await selectSession(lastSession);
    }
  } catch {
    // Wait for explicit credentials if token is required.
  }
});
