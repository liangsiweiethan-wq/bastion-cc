export const CONFIG_KEY = 'ccrf:web-config';
export const DRAFT_PREFIX = 'ccrf:web-draft:';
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

export function createInitialState() {
  return {
    base: '',
    token: '',
    totp: '',
    session: '',
    search: '',
    sessionsCache: [],
    lastPrompt: '',
    cursor: 0,
    transcriptCursor: 0,
    generation: 0,
    run: null,
    streamController: null,
    autoStream: true,
    transcriptPending: false,
    transcriptReloadQueued: false,
    lastCompositionEndAt: null,
  };
}

export async function apiRequest(state, path, options = {}) {
  const headers = {
    ...(options.body ? { 'content-type': 'application/json' } : {}),
    ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
    ...(state.totp ? { 'x-ccrf-totp': state.totp } : {}),
  };
  const response = await fetch(`${state.base}${path}`, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    throw new Error(body.error?.message || `HTTP ${response.status}`);
  }
  return body;
}

export const postJson = (state, path, payload) => apiRequest(state, path, {
  method: 'POST',
  body: JSON.stringify(payload),
});

export const patchJson = (state, path, payload) => apiRequest(state, path, {
  method: 'PATCH',
  body: JSON.stringify(payload),
});

export async function redeemPairCodeRequest(base, code) {
  const response = await fetch(`${base}/v1/devices/redeem-pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false || !body.data?.credential) {
    throw new Error(body.error?.message || `HTTP ${response.status}`);
  }
  return body.data;
}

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

export function saveConnectionProfile(base, lastProject) {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ base, lastProject }));
  } catch {
    // Ignore storage issues.
  }
}

export function loadConnectionProfile() {
  try {
    return JSON.parse(localStorage.getItem(CONFIG_KEY) || '{}');
  } catch {
    return {};
  }
}

export function saveLastSession(sessionId) {
  try {
    localStorage.setItem(LAST_SESSION_KEY, sessionId);
  } catch {
    // Ignore storage issues.
  }
}

export function loadLastSession() {
  try {
    return localStorage.getItem(LAST_SESSION_KEY);
  } catch {
    return null;
  }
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

export async function createSessionSafe(state, payload) {
  try {
    await postJson(state, '/v1/sessions/create', payload);
  } catch (error) {
    if (!String(error.message).includes('conflicts')) throw error;
  }
}

export async function startRunRequest(state, promptText, options) {
  const result = await postJson(state, `/v1/sessions/${encodeURIComponent(state.session)}/runs`, {
    requestId: crypto.randomUUID(),
    generation: state.generation,
    idempotencyKey: crypto.randomUUID(),
    prompt: promptText,
    execute: options.execute,
    ...(options.execute ? { async: true } : {}),
    approvalMode: options.approvalMode,
    reasoningEffort: options.reasoningEffort,
  });
  return result.data;
}

export function parseDeviceEnrollFields(formData, fallbackPrefix = false) {
  const rawDeviceId = String(formData.get('deviceId') || '').trim();
  const rawLabel = String(formData.get('label') || '').trim();
  const rawScopes = String(formData.get('scopes') || (fallbackPrefix ? 'control,read' : ''));
  return {
    deviceId: rawDeviceId || (fallbackPrefix ? `dev-${Date.now().toString(36)}` : ''),
    label: rawLabel || (fallbackPrefix ? 'Mobile / CLI' : ''),
    scopes: rawScopes.split(',').map((s) => s.trim()).filter(Boolean),
  };
}

export async function runSessionActionRequest(state, action) {
  return apiRequest(state, `/v1/sessions/${encodeURIComponent(state.session)}/${action}`, { method: 'POST' });
}

export async function exportSessionMarkdownRequest(state) {
  const res = await apiRequest(state, `/v1/sessions/${encodeURIComponent(state.session)}/export?format=markdown`);
  return res.data?.markdown || JSON.stringify(res.data, null, 2);
}

export async function respondApprovalRequest(state, approved) {
  const res = await postJson(state, `/v1/sessions/${encodeURIComponent(state.session)}/runs/approve`, {
    runId: state.run.runId,
    leaseId: state.run.leaseId,
    approved,
  });
  return res.data;
}

export async function cancelRunRequest(state) {
  const res = await postJson(state, `/v1/sessions/${encodeURIComponent(state.session)}/runs/cancel`, {
    runId: state.run.runId,
    leaseId: state.run.leaseId,
  });
  return res.data;
}

export async function openSessionEventStream(state, controller, { onEvent, onError, onClose }) {
  try {
    const headers = {
      accept: 'text/event-stream',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(state.totp ? { 'x-ccrf-totp': state.totp } : {}),
    };
    const response = await fetch(
      `${state.base}/v1/sessions/${encodeURIComponent(state.session)}/stream?cursor=${state.cursor}`,
      { headers, signal: controller.signal },
    );
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
        if (!dataLine) continue;
        await onEvent(JSON.parse(dataLine.slice(6)));
      }
    }
  } catch (error) {
    if (error.name !== 'AbortError') onError(error);
  } finally {
    onClose();
  }
}
