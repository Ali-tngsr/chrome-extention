/**
 * Storage abstraction.
 *
 * Inside a Chrome Extension the store lives in `chrome.storage.local`
 * (10 MB quota, no per-item limit, no write throttling). Earlier versions
 * used `chrome.storage.sync`, which caps a single item at 8,192 bytes
 * (QUOTA_BYTES_PER_ITEM) and throttles writes to 120/minute — once the
 * dashboard grew past ~8 KB every write failed silently (the callbacks
 * below never checked `chrome.runtime.lastError`), which is why shortcut
 * changes were never saved and the original seed data kept coming back.
 *
 * The first read transparently migrates any legacy `chrome.storage.sync`
 * copy to `local` and removes it from sync.
 *
 * Outside the extension (the live web preview) it falls back to
 * localStorage.
 *
 * NOTE: The adapter below is a *raw string* StateStorage. Zustand's
 * `createJSONStorage` handles JSON serialization on top of it, so the
 * adapter must NOT JSON-encode/decode values itself. The single exception
 * is `normalizeLegacyValue`, which unwraps the double-encoded string
 * written by the pre-1.0.0 adapter so zustand receives clean JSON.
 */

// Minimal structural types for the Chrome APIs used here. Declared locally
// (instead of relying on @types/chrome) so this module type-checks in both
// the extension project and the web-preview project.
interface StorageArea {
  get(
    keys: string[],
    callback: (items: Record<string, unknown>) => void
  ): void;
  set(items: Record<string, unknown>, callback?: () => void): void;
  remove(keys: string[], callback?: () => void): void;
}

interface ChromeApi {
  runtime?: { lastError?: { message?: string } | null };
  storage?: { local?: StorageArea; sync?: StorageArea };
}

const chromeApi: ChromeApi | undefined =
  typeof globalThis === "object" && "chrome" in globalThis
    ? ((globalThis as unknown as { chrome?: ChromeApi }).chrome ?? undefined)
    : undefined;

const localArea: StorageArea | undefined = chromeApi?.storage?.local;
const syncArea: StorageArea | undefined = chromeApi?.storage?.sync;

const hasChromeStorage = !!localArea;

export function isExtension(): boolean {
  return hasChromeStorage;
}

/** Report chrome.storage callback errors instead of swallowing them. */
function checkLastError(op: string): void {
  const e = chromeApi?.runtime?.lastError;
  if (e) {
    console.warn(`[storage] ${op} failed: ${e.message ?? String(e)}`);
  }
}

function readValue(
  result: Record<string, unknown>,
  key: string
): string | null {
  const value = result[key];
  if (value === undefined) return null;
  // Very old builds stored objects; current builds store strings.
  return typeof value === "string" ? value : JSON.stringify(value);
}

function localGetRaw(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!localArea) return resolve(null);
    localArea.get([key], (result) => {
      checkLastError(`local.get(${key})`);
      resolve(readValue(result, key));
    });
  });
}

function localSetRaw(key: string, value: string): Promise<void> {
  return new Promise((resolve) => {
    if (!localArea) return resolve();
    localArea.set({ [key]: value }, () => {
      // Never swallow quota / serialization errors again.
      checkLastError(`local.set(${key})`);
      resolve();
    });
  });
}

function localRemove(key: string): Promise<void> {
  return new Promise((resolve) => {
    if (!localArea) return resolve();
    localArea.remove([key], () => {
      checkLastError(`local.remove(${key})`);
      resolve();
    });
  });
}

/** Legacy read from chrome.storage.sync (written by <= 1.0.0 builds). */
function syncGetRaw(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!syncArea) return resolve(null);
    syncArea.get([key], (result) => {
      checkLastError(`sync.get(${key})`);
      resolve(readValue(result, key));
    });
  });
}

function syncRemove(key: string): Promise<void> {
  return new Promise((resolve) => {
    if (!syncArea) return resolve();
    syncArea.remove([key], () => {
      checkLastError(`sync.remove(${key})`);
      resolve();
    });
  });
}

/**
 * Undo the double-encoding written by the pre-1.0.0 adapter (the raw
 * value on disk was JSON.stringify(jsonString)). Returns clean JSON so
 * `createJSONStorage` parses a real `{ state, version }` object and the
 * store's `migrate()` hook can actually run. Without this, zustand saw
 * a plain string, `migrate` was never invoked and the whole persisted
 * state was silently discarded in favour of the seed data.
 */
function normalizeLegacyValue(raw: string | null): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return trimmed;
  if (trimmed.startsWith('"')) {
    try {
      const inner: unknown = JSON.parse(trimmed);
      if (typeof inner === "string") return inner;
      return JSON.stringify(inner);
    } catch {
      return null;
    }
  }
  return trimmed;
}

/** Reads a raw string value (no JSON parsing). */
export async function storageGetRaw(key: string): Promise<string | null> {
  if (hasChromeStorage) {
    const local = normalizeLegacyValue(await localGetRaw(key));
    if (local != null) return local;

    // One-time migration: copy the legacy sync value to local, then drop
    // the sync copy (sync is not suitable for this payload size).
    const legacy = normalizeLegacyValue(await syncGetRaw(key));
    if (legacy != null) {
      await localSetRaw(key, legacy);
      await syncRemove(key);
    }
    return legacy;
  }
  try {
    return normalizeLegacyValue(localStorage.getItem(key));
  } catch {
    return null;
  }
}

/** Writes a raw string value (no JSON encoding). */
export async function storageSetRaw(
  key: string,
  value: string
): Promise<void> {
  if (hasChromeStorage) {
    await localSetRaw(key, value);
    return;
  }
  try {
    localStorage.setItem(key, value);
  } catch (e) {
    // quota or serialization error — report, never swallow silently
    console.warn(`[storage] localStorage.setItem(${key}) failed`, e);
  }
}

export async function storageRemove(key: string): Promise<void> {
  if (hasChromeStorage) {
    await localRemove(key);
    await syncRemove(key); // also clear any legacy copy
    return;
  }
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/**
 * Typed helpers for arbitrary JSON values (used outside zustand persist,
 * e.g. by feature modules that store their own JSON blobs).
 */
export async function storageGet<T>(key: string): Promise<T | null> {
  const raw = await storageGetRaw(key);
  if (raw == null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function storageSet<T>(key: string, value: T): Promise<void> {
  await storageSetRaw(key, JSON.stringify(value));
}

/**
 * Adapter for zustand/middleware persist. Operates on raw strings;
 * `createJSONStorage` does the JSON (de)serialization.
 */
export const chromeStorageAdapter = {
  getItem: async (name: string): Promise<string | null> => {
    return await storageGetRaw(name);
  },
  setItem: async (name: string, value: string): Promise<void> => {
    await storageSetRaw(name, value);
  },
  removeItem: async (name: string): Promise<void> => {
    await storageRemove(name);
  },
};
