/**
 * Request ids for the logs. A caller (the eval harness, a gateway) may send
 * `x-trace-id`; every engine log line written while that request runs is then
 * tagged with it, so concurrent requests can be told apart. Without the header
 * nothing changes.
 */
import { AsyncLocalStorage } from "async_hooks";

const store = new AsyncLocalStorage<string>();

/** Run fn with this trace id. */
export function withTraceId<T>(id: string, fn: () => T): T {
  return store.run(id, fn);
}

/** "[id] " for the current request, or "" when it has none. */
export function traceTag(): string {
  const id = store.getStore();
  return id ? `[${id}] ` : "";
}

/** The header value made safe for a log line, or null. */
export function cleanTraceId(raw: unknown): string | null {
  const id = typeof raw === "string" ? raw.replace(/[^\w.:~-]/g, "").slice(0, 64) : "";
  return id || null;
}

/** The id of the request being served, or null outside one. */
export function currentTraceId(): string | null {
  return store.getStore() ?? null;
}
