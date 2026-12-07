import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { ProtocolError, PROTOCOL_MAJOR, PROTOCOL_MINOR } from "../../../core/protocol/src/index.ts";
import { authorize, type DeviceScope } from "../../auth/src/index.ts";
import { RUNNER_ACTIONS, handleRunAction, handleRunStart } from "./run-routes.ts";
import { serveStaticWebAsset, streamSessionEvents } from "./sse.ts";
import {
  boundedString,
  formatEventMetadata,
  nonNegativeInteger,
  optionalBoundedString,
  parseCursor,
  parseSessionMetadata,
  positiveInteger,
  readJson,
  requiredId,
  runMetadata,
  writeControlError,
  writeJson,
  type ControlRequestOptions,
} from "./validation.ts";

function requiredScopeForRoute(method: string, segments: readonly string[]): DeviceScope {
  if (segments[0] === "v1" && segments[1] === "runners") return "runner";
  if (method === "POST" && segments[0] === "v1" && segments[1] === "sessions" && segments[3] === "runs" && RUNNER_ACTIONS.has(segments[4] ?? "")) {
    return "runner";
  }
  if (method === "GET") return "read";
  return "control";
}

function parseDeviceScopes(raw: unknown): DeviceScope[] {
  if (!Array.isArray(raw) || raw.some((s: unknown) => s !== "control" && s !== "read" && s !== "runner")) {
    throw new ProtocolError("INVALID_ENVELOPE", "scopes must be an array of control, read, or runner");
  }
  return raw as DeviceScope[];
}

async function handleDeviceRoute(
  method: string,
  segments: readonly string[],
  request: IncomingMessage,
  response: ServerResponse,
  options: ControlRequestOptions,
): Promise<boolean> {
  if (segments[1] !== "devices") return false;
  if (!options.deviceRegistry) throw new ProtocolError("UNKNOWN", "Device registry is unavailable");
  if (method === "GET" && segments.length === 2) {
    writeJson(response, 200, { ok: true, data: options.deviceRegistry.list() });
    return true;
  }
  if (method === "POST" && segments.length === 3 && segments[2] === "enroll") {
    const body = await readJson(request, options.maxBodyBytes);
    const deviceId = requiredId(body.deviceId, "deviceId");
    const label = boundedString(body.label, "label", 200);
    const scopes = parseDeviceScopes(body.scopes);
    const ttlMs = body.ttlMs === undefined ? undefined : positiveInteger(body.ttlMs, "ttlMs");
    const enrolled = options.deviceRegistry.enroll({
      deviceId,
      label,
      scopes,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
    writeJson(response, 201, { ok: true, data: enrolled });
    return true;
  }
  if (method === "POST" && segments.length === 3 && segments[2] === "revoke") {
    const body = await readJson(request, options.maxBodyBytes);
    const deviceId = requiredId(body.deviceId, "deviceId");
    writeJson(response, 200, { ok: true, data: options.deviceRegistry.revoke(deviceId) });
    return true;
  }
  if (method === "POST" && segments.length === 3 && segments[2] === "pair-code") {
    const body = await readJson(request, options.maxBodyBytes);
    const deviceId = requiredId(body.deviceId, "deviceId");
    const label = boundedString(body.label, "label", 200);
    const scopes = parseDeviceScopes(body.scopes);
    const ttlMs = body.ttlMs === undefined ? undefined : positiveInteger(body.ttlMs, "ttlMs");
    const challenge = options.deviceRegistry.createPairingCode({
      deviceId,
      label,
      scopes,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
    writeJson(response, 201, { ok: true, data: challenge });
    return true;
  }
  writeJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Route not found" } });
  return true;
}

async function handleSessionRoute(
  method: string,
  url: URL,
  segments: readonly string[],
  request: IncomingMessage,
  response: ServerResponse,
  options: ControlRequestOptions,
): Promise<boolean> {
  const sessionId = requiredId(segments[2], "sessionId");

  if (method === "GET" && segments.length === 3) {
    writeJson(response, 200, { ok: true, data: options.plane.getSession(sessionId) });
    return true;
  }
  if (method === "DELETE" && segments.length === 3) {
    writeJson(response, 200, { ok: true, data: options.plane.deleteSession(sessionId) });
    return true;
  }
  if (
    (method === "PATCH" && segments.length === 3)
    || (method === "POST" && segments.length === 4 && segments[3] === "update")
  ) {
    const body = await readJson(request, options.maxBodyBytes);
    const patch = parseSessionMetadata(body);
    writeJson(response, 200, { ok: true, data: options.plane.updateSession(sessionId, patch) });
    return true;
  }
  if (method === "POST" && segments.length === 4 && segments[3] === "fork") {
    const body = await readJson(request, options.maxBodyBytes);
    const newSessionId = requiredId(body.newSessionId, "newSessionId");
    const title = optionalBoundedString(body.title, "title", 200);
    const project = optionalBoundedString(body.project, "project", 200);
    writeJson(response, 201, {
      ok: true,
      data: options.plane.forkSession(sessionId, newSessionId, {
        ...(title !== undefined ? { title } : {}),
        ...(project !== undefined ? { project } : {}),
      }),
    });
    return true;
  }
  if (method === "GET" && segments.length === 4 && segments[3] === "export") {
    const rawFormat = url.searchParams.get("format") ?? "json";
    if (rawFormat !== "json" && rawFormat !== "markdown") {
      throw new ProtocolError("INVALID_ENVELOPE", "format must be json or markdown");
    }
    writeJson(response, 200, { ok: true, data: options.plane.exportSession(sessionId, rawFormat) });
    return true;
  }
  if (method === "GET" && segments.length === 4 && segments[3] === "events") {
    const cursor = parseCursor(url.searchParams.get("cursor"));
    const events = options.plane.resume(sessionId, cursor).map(formatEventMetadata);
    writeJson(response, 200, { ok: true, data: events, nextCursor: events.at(-1)?.sequence ?? cursor });
    return true;
  }
  if (method === "GET" && segments.length === 4 && segments[3] === "stream") {
    streamSessionEvents(request, response, url, sessionId, options);
    return true;
  }
  if (method === "GET" && segments.length === 5 && segments[3] === "runs") {
    const runId = requiredId(segments[4], "runId");
    const cursor = parseCursor(url.searchParams.get("cursor"));
    const rawMaxBytes = url.searchParams.get("maxBytes");
    const maxBytes = rawMaxBytes === null || rawMaxBytes === "" ? 32 * 1024 : positiveInteger(Number(rawMaxBytes), "maxBytes");
    writeJson(response, 200, { ok: true, data: options.plane.getRunTranscript(sessionId, runId, cursor, maxBytes) });
    return true;
  }
  const action = segments[3];
  if (method === "POST" && segments.length === 4 && (action === "disconnect" || action === "reconnect")) {
    const data = action === "disconnect" ? options.plane.disconnect(sessionId) : options.plane.reconnect(sessionId);
    writeJson(response, 200, { ok: true, data });
    return true;
  }
  if (method === "POST" && segments.length === 4 && segments[3] === "runs") {
    await handleRunStart(sessionId, request, response, options);
    return true;
  }
  if (method === "POST" && segments.length === 5 && segments[3] === "runs") {
    return handleRunAction(sessionId, segments[4]!, request, response, options);
  }
  return false;
}

export async function handleControlRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: ControlRequestOptions,
): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://bastion-cc.invalid");
  const segments = url.pathname.split("/").filter(Boolean);
  const authHeaders = {
    ...(typeof request.headers.authorization === "string" ? { authorization: request.headers.authorization } : {}),
    ...(typeof request.headers["x-ccrf-totp"] === "string" ? { totp: request.headers["x-ccrf-totp"] } : {}),
  };

  try {
    if (method === "GET" && url.pathname === "/favicon.ico") {
      response.statusCode = 204;
      response.end();
      return;
    }

    if (method === "GET" && await serveStaticWebAsset(url.pathname, response)) {
      return;
    }

    if (method === "POST" && segments.length === 3 && segments[0] === "v1" && segments[1] === "devices" && segments[2] === "redeem-pair") {
      if (!options.deviceRegistry) throw new ProtocolError("UNKNOWN", "Device registry is unavailable");
      const body = await readJson(request, options.maxBodyBytes);
      const code = boundedString(body.code, "code", 32);
      const redeemed = options.deviceRegistry.redeemPairingCode(code);
      writeJson(response, 200, { ok: true, data: redeemed });
      return;
    }

    const scope = requiredScopeForRoute(method, segments);
    const isDeviceAdminMutation = method === "POST" && segments[0] === "v1" && segments[1] === "devices";
    const authorized = isDeviceAdminMutation && options.authToken
      ? authorize(authHeaders, {
          bearerToken: options.authToken,
          ...(options.totpSecret === undefined ? {} : { totpSecret: options.totpSecret }),
        })
      : authorize(authHeaders, {
          ...(options.authToken === undefined ? {} : { bearerToken: options.authToken }),
          ...(options.totpSecret === undefined ? {} : { totpSecret: options.totpSecret }),
          ...(options.deviceRegistry === undefined ? {} : { deviceRegistry: options.deviceRegistry }),
          requiredScope: scope,
        });
    if (!authorized) {
      writeJson(response, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "Authentication required" } });
      return;
    }

    if (method === "GET" && url.pathname === "/health") {
      writeJson(response, 200, { ok: true, protocolMajor: PROTOCOL_MAJOR, protocolMinor: PROTOCOL_MINOR, version: options.version });
      return;
    }

    if (segments[0] !== "v1") {
      writeJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Route not found" } });
      return;
    }

    if (await handleDeviceRoute(method, segments, request, response, options)) return;

    if (method === "GET" && segments.length === 3 && segments[1] === "cage" && segments[2] === "status") {
      writeJson(response, 200, {
        ok: true,
        data: {
          provider: options.provider?.name ?? "unconfigured",
          sessionResumeSupported: true,
          fingerprintIsolation: {
            timezone: "America/Los_Angeles",
            locale: "en_US.UTF-8",
            dnsFailClosed: true,
          },
          accountsRootConfigured: Boolean(process.env.CCRF_ACCOUNTS_ROOT),
        },
      });
      return;
    }

    if (method === "POST" && segments.length === 3 && segments[1] === "runners" && segments[2] === "lease") {
      const body = await readJson(request, options.maxBodyBytes);
      const runnerId = requiredId(body.runnerId, "runnerId");
      const leaseId = requiredId(body.leaseId, "leaseId");
      const ttlMs = body.ttlMs === undefined ? 30_000 : positiveInteger(body.ttlMs, "ttlMs");
      const targetSessionId = body.sessionId === undefined ? undefined : requiredId(body.sessionId, "sessionId");
      const leased = options.plane.leaseNextQueuedRun(runnerId, leaseId, ttlMs, targetSessionId);
      if (!leased) {
        writeJson(response, 200, { ok: true, data: null });
        return;
      }
      const prompt = leased.prompt
        || options.plane.getRunTranscript(leased.sessionId, leased.runId, 0).chunks.find((chunk) => chunk.role === "prompt")?.text
        || "";
      writeJson(response, 200, { ok: true, data: { ...runMetadata(leased), prompt } });
      return;
    }

    if (method === "GET" && segments.length === 2 && segments[1] === "metrics") {
      writeJson(response, 200, { ok: true, data: options.plane.getUsageMetrics() });
      return;
    }

    if (method === "GET" && segments.length === 2 && segments[1] === "sessions") {
      const query = url.searchParams.get("q")?.trim() || undefined;
      const project = url.searchParams.get("project")?.trim() || undefined;
      writeJson(response, 200, { ok: true, data: options.plane.listSessions({ query, project }) });
      return;
    }

    if (method === "POST" && segments.length === 3 && segments[1] === "sessions" && segments[2] === "create") {
      const body = await readJson(request, options.maxBodyBytes);
      const sessionId = requiredId(body.sessionId, "sessionId");
      const metadata = parseSessionMetadata(body);
      writeJson(response, 201, { ok: true, data: options.plane.createSession(sessionId, metadata) });
      return;
    }

    if (method === "POST" && segments.length === 3 && segments[1] === "sessions" && segments[2] === "compact") {
      const body = await readJson(request, options.maxBodyBytes);
      const keep = body.keepLatestRunsPerSession === undefined
        ? 5
        : nonNegativeInteger(body.keepLatestRunsPerSession, "keepLatestRunsPerSession");
      writeJson(response, 200, { ok: true, data: options.plane.compactSessions(keep) });
      return;
    }

    if (segments.length >= 3 && segments[1] === "sessions") {
      if (await handleSessionRoute(method, url, segments, request, response, options)) return;
    }

    writeJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Route not found" } });
  } catch (error) {
    writeControlError(response, error, segments);
  }
}
