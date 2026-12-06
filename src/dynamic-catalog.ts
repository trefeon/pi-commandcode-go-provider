import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveApiKey } from "./auth.js";
import { COMMAND_CODE_GO_MODELS, registerCatalogModels } from "./catalog.js";
import { getCliVersion } from "./protocol.js";
import type { CommandCodeGoModel } from "./types.js";
import { isRecord } from "./types.js";
import { parseUpstreamGoCatalog, UPSTREAM_CATALOG_URL } from "./upstream-catalog.js";

const TIMEOUT_MS = 20_000;
/**
 * Cache layout marker: bump whenever catalog schema/fields change so older
 * cache files (e.g. v5 without `cost.cacheWrite` or `aliases`) refresh cleanly.
 */
export const CATALOG_CACHE_VERSION = 6;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface CachedCatalogFile {
  version: number;
  models: CommandCodeGoModel[];
}

export interface RefreshCatalogOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
}

export interface RefreshCatalogResult {
  models: CommandCodeGoModel[];
  newCount: number;
  removedCount: number;
  updatedCount: number;
  source: "live" | "cache" | "fallback";
  error?: string;
}

const inFlightByCachePath = new Map<string, Promise<RefreshCatalogResult>>();

function getCachePath(override?: string): string {
  if (override) return override;
  const agentDir = join(homedir(), ".omp", "agent");
  if (!existsSync(agentDir)) {
    try {
      mkdirSync(agentDir, { recursive: true });
    } catch {
      // Ignore directory creation errors (e.g. read-only home)
    }
  }
  return join(agentDir, "commandcode-go-catalog.json");
}

function isModel(value: unknown): value is CommandCodeGoModel {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.contextWindow === "number" &&
    typeof value.maxTokens === "number" &&
    typeof value.reasoning === "boolean" &&
    isRecord(value.cost)
  );
}

function readValidCache(cachePath: string): CommandCodeGoModel[] | undefined {
  try {
    if (!existsSync(cachePath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf-8"));
    if (isRecord(parsed) && parsed.version === CATALOG_CACHE_VERSION && Array.isArray(parsed.models)) {
      const models = parsed.models.filter(isModel);
      if (models.length > 0) return models;
    }
  } catch {
    // Corrupt or unreadable cache: fall back to bundled catalog / refetch
  }
  return undefined;
}

export function loadCachedCatalog(cachePath?: string): CommandCodeGoModel[] {
  return readValidCache(getCachePath(cachePath)) ?? COMMAND_CODE_GO_MODELS;
}

export function saveCachedCatalog(models: CommandCodeGoModel[], cachePath?: string): void {
  const target = getCachePath(cachePath);
  try {
    const payload: CachedCatalogFile = { version: CATALOG_CACHE_VERSION, models };
    writeFileSync(target, JSON.stringify(payload, null, 2), "utf-8");
  } catch {
    // Read-only install/home dir: keep in-memory catalog only
  }
}

/** True when a current-version cache file exists and is within the TTL window. */
function cacheIsFresh(cachePath: string): boolean {
  try {
    const stats = statSync(cachePath);
    if (Date.now() - stats.mtimeMs >= CACHE_TTL_MS) return false;
    return readValidCache(cachePath) !== undefined;
  } catch {
    return false;
  }
}

function diffCatalogs(
  previous: readonly CommandCodeGoModel[],
  liveModels: readonly CommandCodeGoModel[]
): { newCount: number; removedCount: number; updatedCount: number } {
  const previousByKey = new Map<string, CommandCodeGoModel>();
  for (const model of previous) {
    previousByKey.set(model.id.toLowerCase(), model);
  }
  const liveByKey = new Map<string, CommandCodeGoModel>();
  for (const model of liveModels) {
    liveByKey.set(model.id.toLowerCase(), model);
  }

  let newCount = 0;
  let updatedCount = 0;
  for (const [key, live] of liveByKey) {
    const prev = previousByKey.get(key);
    if (!prev) {
      newCount++;
    } else if (JSON.stringify(prev) !== JSON.stringify(live)) {
      updatedCount++;
    }
  }

  let removedCount = 0;
  for (const key of previousByKey.keys()) {
    if (!liveByKey.has(key)) removedCount++;
  }

  return { newCount, removedCount, updatedCount };
}

async function fetchAndStoreCatalog(
  cachePath: string,
  fetchImpl: typeof fetch
): Promise<RefreshCatalogResult> {
  const previous = loadCachedCatalog(cachePath);
  const apiKey = resolveApiKey();

  try {
    const res = await fetchImpl(UPSTREAM_CATALOG_URL, {
      headers: {
        accept: "application/json",
        "x-command-code-version": getCliVersion(),
        "user-agent": "cli",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!res.ok) {
      return {
        models: previous,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: `HTTP ${res.status}`,
      };
    }

    const payload: unknown = await res.json();
    const liveModels = parseUpstreamGoCatalog(payload);
    if (!liveModels) {
      return {
        models: previous,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: "Malformed upstream catalog payload",
      };
    }

    // Never wipe the catalog if upstream returns an unexpectedly empty list.
    if (liveModels.length === 0) {
      return {
        models: previous,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: "Upstream catalog returned no Go-plan models",
      };
    }

    const { newCount, removedCount, updatedCount } = diffCatalogs(previous, liveModels);
    registerCatalogModels(liveModels);
    saveCachedCatalog(liveModels, cachePath);
    return {
      models: liveModels,
      newCount,
      removedCount,
      updatedCount,
      source: "live",
    };
  } catch (err) {
    return {
      models: previous,
      newCount: 0,
      removedCount: 0,
      updatedCount: 0,
      source: "fallback",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fetches the authoritative upstream Go-plan catalog (matching
 * https://commandcode.ai/docs/plans/go) and replaces the cached list so added
 * models appear, updated metadata takes effect, and delisted models are pruned.
 * Network errors or empty/malformed payloads fall back to the existing catalog
 * without overwriting the cache. Concurrent fetches for the same cache path are
 * coalesced into one upstream request. Pass `force` to bypass the 6h TTL.
 */
export async function refreshCatalog(
  force = false,
  options: RefreshCatalogOptions = {}
): Promise<RefreshCatalogResult> {
  const cachePath = getCachePath(options.cachePath);
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!force && cacheIsFresh(cachePath)) {
    const cached = loadCachedCatalog(cachePath);
    registerCatalogModels(cached);
    return {
      models: cached,
      newCount: 0,
      removedCount: 0,
      updatedCount: 0,
      source: "cache",
    };
  }

  const existing = inFlightByCachePath.get(cachePath);
  if (existing) return existing;

  const task = fetchAndStoreCatalog(cachePath, fetchImpl).finally(() => {
    if (inFlightByCachePath.get(cachePath) === task) {
      inFlightByCachePath.delete(cachePath);
    }
  });
  inFlightByCachePath.set(cachePath, task);
  return task;
}
