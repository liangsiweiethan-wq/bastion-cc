import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { formatEventMetadata, parseCursor, writeJson, type ControlRequestOptions } from "./validation.ts";

const WEB_ROOT = fileURLToPath(new URL("../../../clients/web/", import.meta.url));

const STATIC_WEB_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/web": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/web/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/web/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/style.css": { file: "style.css", contentType: "text/css; charset=utf-8" },
  "/web/style.css": { file: "style.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/web/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/render.js": { file: "render.js", contentType: "text/javascript; charset=utf-8" },
  "/web/render.js": { file: "render.js", contentType: "text/javascript; charset=utf-8" },
  "/api.js": { file: "api.js", contentType: "text/javascript; charset=utf-8" },
  "/web/api.js": { file: "api.js", contentType: "text/javascript; charset=utf-8" },
};

export async function serveStaticWebAsset(pathname: string, response: ServerResponse): Promise<boolean> {
  const staticAsset = STATIC_WEB_ASSETS[pathname];
  if (!staticAsset) return false;
  const file = join(WEB_ROOT, staticAsset.file);
  try {
    const body = await readFile(file);
    response.statusCode = 200;
    response.setHeader("Content-Type", staticAsset.contentType);
    response.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.end(body);
  } catch {
    writeJson(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "Asset not found" } });
  }
  return true;
}

export function streamSessionEvents(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  sessionId: string,
  options: ControlRequestOptions,
): void {
  options.plane.getSession(sessionId);
  const headerCursor = typeof request.headers["last-event-id"] === "string" ? request.headers["last-event-id"] : null;
  const cursor = parseCursor(url.searchParams.get("cursor") ?? headerCursor);
  const once = url.searchParams.get("once") === "1";
  request.setTimeout?.(0);
  response.setTimeout?.(0);
  response.statusCode = 200;
  response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  response.setHeader("Cache-Control", "no-cache");
  response.setHeader("X-Content-Type-Options", "nosniff");
  let lastSequence = cursor;
  const renderBatch = () => {
    const batch = options.plane.resume(sessionId, lastSequence);
    let payload = "";
    for (const event of batch) {
      lastSequence = Math.max(lastSequence, event.sequence);
      payload += `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(formatEventMetadata(event))}\n\n`;
    }
    return payload;
  };
  const initial = `${renderBatch()}: ping\n\n`;
  if (once) {
    response.end(initial);
    return;
  }
  response.write(initial);
  let ticks = 0;
  let cleanedUp = false;
  const timer = setInterval(() => {
    if (response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    ticks += 1;
    const chunk = renderBatch();
    if (chunk) response.write(chunk);
    else if (ticks % 30 === 0) response.write(": ping\n\n");
  }, 250);
  timer.unref?.();
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(timer);
    options.sseCleanups?.delete(cleanup);
    if (!response.destroyed && !response.writableEnded && typeof response.end === "function") {
      response.end();
    }
  };
  options.sseCleanups?.add(cleanup);
  request.on?.("close", cleanup);
  response.on?.("close", cleanup);
}
