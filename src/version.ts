import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentCacheDir } from "./cache-dir.js";

/** Bundled offline fallback for `command-code` CLI version; live versions auto-refresh from npm at runtime. */
export const FALLBACK_CLI_VERSION = "1.96.1";

export const NPM_LATEST_URL = "https://registry.npmjs.org/command-code/latest";
const TTL_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const SEMVER = /^\d+\.\d+\.\d+$/;

const LEGACY_CACHE_PATH = join(
  fileURLToPath(new URL("..", import.meta.url)),
  ".cli-version-cache.json"
);

export interface RefreshCliVersionOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface VersionCache {
  version: string;
  fetchedAt: number;
}

const memoByCachePath = new Map<string, VersionCache>();
const inFlightByCachePath = new Map<string, Promise<string>>();

function getDefaultCachePath(): string {
  return join(resolveAgentCacheDir(), "commandcode-go-cli-version.json");
}

function resolveCachePath(override?: string): string {
  return override ?? getDefaultCachePath();
}

function readCacheFile(filePath: string): VersionCache | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = JSON.parse(readFileSync(filePath, "utf-8")) as Partial<VersionCache>;
    if (typeof raw.version === "string" && SEMVER.test(raw.version) && typeof raw.fetchedAt === "number") {
      return { version: raw.version, fetchedAt: raw.fetchedAt };
    }
  } catch {
    // corrupt cache: ignore
  }
  return undefined;
}

function readCache(cachePath?: string): VersionCache | undefined {
  const target = resolveCachePath(cachePath);
  const memoized = memoByCachePath.get(target);
  if (memoized) return memoized;

  const direct = readCacheFile(target);
  if (direct) {
    memoByCachePath.set(target, direct);
    return direct;
  }

  // Migrate smoothly from older plugin-local cache file when using default cache path.
  if (cachePath === undefined || target === getDefaultCachePath()) {
    const legacy = readCacheFile(LEGACY_CACHE_PATH);
    if (legacy) {
      memoByCachePath.set(target, legacy);
      return legacy;
    }
  }

  return undefined;
}

function compare(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** True when any valid cached CLI version exists in memory or on disk. */
export function hasCliVersionCache(cachePath?: string): boolean {
  return readCache(cachePath) !== undefined;
}

/** True when a valid cached CLI version exists and is within the 6h TTL window. */
export function hasFreshCliVersionCache(cachePath?: string): boolean {
  const cached = readCache(cachePath);
  return cached !== undefined && Date.now() - cached.fetchedAt < TTL_MS;
}

/** Sync: newest known version (cache or bundled fallback), never older than the fallback. */
export function getCliVersion(cachePath?: string): string {
  const cached = readCache(cachePath)?.version;
  return cached && compare(cached, FALLBACK_CLI_VERSION) > 0 ? cached : FALLBACK_CLI_VERSION;
}

async function fetchAndStoreCliVersion(
  target: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<string> {
  try {
    const res = await fetchImpl(NPM_LATEST_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return getCliVersion(target);
    const body = (await res.json()) as { version?: unknown };
    if (typeof body.version === "string" && SEMVER.test(body.version)) {
      const entry: VersionCache = { version: body.version, fetchedAt: Date.now() };
      memoByCachePath.set(target, entry);
      try {
        writeFileSync(target, JSON.stringify(entry), "utf-8");
      } catch {
        // read-only dir: memory cache only
      }
    }
  } catch {
    // offline: keep current
  }
  return getCliVersion(target);
}

/**
 * Fetches the latest published CLI version from npm (6h TTL unless forced).
 * Concurrent calls for the same cache path coalesce into one request.
 */
export async function refreshCliVersion(
  force = false,
  options: RefreshCliVersionOptions = {}
): Promise<string> {
  const target = resolveCachePath(options.cachePath);
  if (!force && hasFreshCliVersionCache(target)) return getCliVersion(target);

  const existing = inFlightByCachePath.get(target);
  if (existing) return existing;

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const task = fetchAndStoreCliVersion(target, fetchImpl, timeoutMs).finally(() => {
    if (inFlightByCachePath.get(target) === task) {
      inFlightByCachePath.delete(target);
    }
  });
  inFlightByCachePath.set(target, task);
  return task;
}
