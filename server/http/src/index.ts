import { createServer } from "node:http";
import { ControlPlane } from "../../control/src/index.ts";
import { SqliteEventStore } from "../../storage/src/index.ts";
import { DeviceRegistry } from "../../auth/src/index.ts";
import { createProviderAdapterFromEnvironment } from "../../adapters/src/index.ts";
import { handleControlRequest } from "./routes.ts";
import type {
  ActiveExecutionHandle,
  ControlRequestOptions,
  HttpControlServer,
  HttpControlServerOptions,
} from "./validation.ts";

export { handleControlRequest };
export type {
  ActiveExecutionHandle,
  ControlRequestOptions,
  HttpControlServer,
  HttpControlServerOptions,
};

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function createHttpControlServer(options: HttpControlServerOptions = {}): HttpControlServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const authToken = options.authToken;

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("port must be an integer from 0 to 65535");
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new Error("maxBodyBytes must be at least 1024");
  }
  if (!LOOPBACK_HOSTS.has(host) && !authToken) {
    throw new Error("public binding requires authToken");
  }

  const ownedStore = !options.plane && process.env.CCRF_EVENT_DB
    ? new SqliteEventStore(process.env.CCRF_EVENT_DB)
    : undefined;
  const plane = options.plane ?? new ControlPlane(ownedStore);
  const persistentDeviceStore = plane.store.saveDevice && plane.store.listDevices
    ? {
        saveDevice: plane.store.saveDevice.bind(plane.store),
        listDevices: plane.store.listDevices.bind(plane.store),
      }
    : undefined;
  const deviceRegistry = options.deviceRegistry ?? new DeviceRegistry(
    persistentDeviceStore ? { store: persistentDeviceStore } : {},
  );
  const provider = options.provider ?? (process.env.CCRF_PROVIDER ? createProviderAdapterFromEnvironment() : undefined);
  const activeExecutions = new Map<string, ActiveExecutionHandle>();
  const sseCleanups = new Set<() => void>();
  let bound = false;
  let storeClosed = false;

  const server = createServer((request, response) => {
    void handleControlRequest(request, response, {
      plane,
      authToken,
      totpSecret: options.totpSecret,
      deviceRegistry,
      ...(provider === undefined ? {} : { provider }),
      activeExecutions,
      sseCleanups,
      maxBodyBytes,
      version: options.version ?? "0.1.0",
    });
  });
  // Long-running SSE streams and provider executions outlive header/body framing;
  // request body reads enforce their own bounded timeout in readJson().
  server.requestTimeout = 0;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  return {
    server,
    async start() {
      if (bound) return;
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          bound = true;
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    async close() {
      for (const handle of activeExecutions.values()) {
        handle.abort();
      }
      activeExecutions.clear();
      for (const cleanup of [...sseCleanups]) {
        cleanup();
      }
      sseCleanups.clear();
      if (bound) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeIdleConnections?.();
        });
        bound = false;
      }
      if (ownedStore && !storeClosed) {
        storeClosed = true;
        ownedStore.close();
      }
    },
    address() {
      const value = server.address();
      if (!value || typeof value === "string") return undefined;
      return { host: value.address, port: value.port };
    },
  };
}
