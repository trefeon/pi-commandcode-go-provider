import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveApiKey } from "./auth.js";
import { COMMAND_CODE_GO_MODELS, registerCatalogModels } from "./catalog.js";
import { clampMaxTokens, getCliVersion, MAX_OUTPUT_TOKENS } from "./protocol.js";
import type { CommandCodeGoModel, ModelCost } from "./types.js";
import { isRecord } from "./types.js";

const DEFAULT_MODELS_URL = "https://api.commandcode.ai/provider/v1/models?view=client";
const TIMEOUT_MS = 20_000;
/** Catalog tier whose rows the $1/mo Go plan may actually run. */
const GO_PLAN = "individual-go";
/** Cache layout marker: older versions held stale/unpruned rows, so they are discarded. */
const CACHE_VERSION = 5;

const KNOWN_EFFORTS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

interface CachedCatalogFile {
  version: number;
  models: CommandCodeGoModel[];
}

interface RawCatalogModel {
  id: string;
  name?: string;
  hidden?: boolean;
  minimumPlan?: string;
  context_length?: number;
  maxOutputTokens?: number | null;
  inputModalities?: string[];
  reasoningEfforts?: string[] | null;
  pricing?: {
    inputCost?: number;
    outputCost?: number;
    cacheReadCost?: number;
    contextTiers?: Array<{ maxContext?: unknown; rates?: Record<string, unknown> }>;
  };
  display?: { label?: string };
}

export interface RefreshCatalogOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
}

function getCachePath(override?: string): string {
  if (override) return override;
  const agentDir = join(homedir(), ".omp", "agent");
  if (!existsSync(agentDir)) {
    try {
      mkdirSync(agentDir, { recursive: true });
    } catch {
      // Ignore directory creation errors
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
    if (isRecord(parsed) && parsed.version === CACHE_VERSION && Array.isArray(parsed.models)) {
      const models = parsed.models.filter(isModel);
      if (models.length > 0) return models;
    }
  } catch {
    // Ignore cache read errors
  }
  return undefined;
}

export function loadCachedCatalog(cachePath?: string): CommandCodeGoModel[] {
  return readValidCache(getCachePath(cachePath)) ?? COMMAND_CODE_GO_MODELS;
}

export function saveCachedCatalog(models: CommandCodeGoModel[], cachePath?: string): void {
  const target = getCachePath(cachePath);
  try {
    const payload: CachedCatalogFile = { version: CACHE_VERSION, models };
    writeFileSync(target, JSON.stringify(payload, null, 2), "utf-8");
  } catch {
    // Ignore cache write errors
  }
}

/** Bare, CLI-friendly alias for an exact upstream id (`vendor/model` → `model`). */
function cleanModelId(rawId: string): string {
  const id = rawId.trim();
  const bare = id.includes("/") ? id.split("/").slice(1).join("/") : id;
  // Lowercase and `:free` → `-free`: CLI-friendly, filesystem-safe aliases.
  return bare.toLowerCase().replace(/:/g, "-");
}

function toEfforts(raw: RawCatalogModel): string[] {
  if (!Array.isArray(raw.reasoningEfforts)) return [];
  const seen = new Set<string>();
  for (const level of raw.reasoningEfforts) {
    if (typeof level !== "string") continue;
    const normalized = level.trim().toLowerCase();
    if (KNOWN_EFFORTS.includes(normalized)) seen.add(normalized);
  }
  return [...seen];
}

function rate(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function toTiers(pricing: RawCatalogModel["pricing"]): ModelCost["tiers"] {
  const upstream = pricing?.contextTiers;
  if (!Array.isArray(upstream)) return undefined;
  const tiers: NonNullable<ModelCost["tiers"]>[number][] = [];
  for (let i = 0; i < upstream.length; i++) {
    const step = upstream[i];
    if (typeof step?.maxContext !== "number") continue;
    const above = upstream[i + 1]?.rates ?? step.rates;
    if (!above) continue;
    tiers.push({
      inputTokensAbove: step.maxContext,
      input: rate(above.inputCost),
      output: rate(above.outputCost),
      cacheRead: rate(above.cacheReadCost),
      cacheWrite: rate(above.cacheWriteCost),
    });
  }
  return tiers.length > 0 ? tiers : undefined;
}

function toCost(raw: RawCatalogModel): ModelCost {
  const pricing = raw.pricing ?? {};
  const tiers = toTiers(pricing);
  return {
    input: rate(pricing.inputCost),
    output: rate(pricing.outputCost),
    cacheRead: rate(pricing.cacheReadCost),
    cacheWrite: 0,
    ...(tiers ? { tiers } : {}),
  };
}

function toDynamicModel(raw: RawCatalogModel): CommandCodeGoModel | undefined {
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return undefined;
  if (raw.hidden === true) return undefined;
  if (raw.minimumPlan !== GO_PLAN) return undefined;

  const wireId = raw.id.trim();
  const id = cleanModelId(wireId);
  if (!id) return undefined;

  const efforts = toEfforts(raw);
  const contextWindow =
    typeof raw.context_length === "number" && Number.isFinite(raw.context_length) && raw.context_length > 0
      ? raw.context_length
      : 1_000_000;
  const declaredMax =
    typeof raw.maxOutputTokens === "number" && Number.isFinite(raw.maxOutputTokens) && raw.maxOutputTokens > 0
      ? raw.maxOutputTokens
      : MAX_OUTPUT_TOKENS;
  const modalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities.filter((m) => m === "text" || m === "image")
    : [];

  return {
    id,
    wireId,
    name: raw.display?.label ?? raw.name ?? `${id} (Go)`,
    contextWindow,
    maxTokens: clampMaxTokens(declaredMax),
    reasoning: true,
    ...(efforts.length > 0
      ? { efforts, thinking: { mode: "effort" as const, efforts } }
      : {}),
    input: modalities.length > 0 ? modalities : ["text"],
    toolCall: true,
    cost: toCost(raw),
  };
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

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

/**
 * Fetches the authoritative upstream Go-plan catalog and replaces the cached
 * list so added models appear and delisted models are pruned. Network errors or
 * empty/malformed payloads fall back to the existing cache without overwriting
 * it. Pass `force` to bypass the TTL.
 */
export async function refreshCatalog(
  force = false,
  options: RefreshCatalogOptions = {},
): Promise<{
  models: CommandCodeGoModel[];
  newCount: number;
  removedCount: number;
}> {
  const cachePath = getCachePath(options.cachePath);
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = resolveApiKey();

  if (!force && cacheIsFresh(cachePath)) {
    const cached = loadCachedCatalog(cachePath);
    registerCatalogModels(cached);
    return { models: cached, newCount: 0, removedCount: 0 };
  }

  const previous = loadCachedCatalog(cachePath);

  try {
    const res = await fetchImpl(DEFAULT_MODELS_URL, {
      headers: {
        accept: "application/json",
        "x-command-code-version": getCliVersion(),
        "user-agent": "cli",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!res.ok) {
      return { models: previous, newCount: 0, removedCount: 0 };
    }

    const payload: unknown = await res.json();
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      return { models: previous, newCount: 0, removedCount: 0 };
    }

    const liveModels: CommandCodeGoModel[] = [];
    const liveIds = new Set<string>();
    for (const entry of payload.data) {
      if (!isRecord(entry)) continue;
      const model = toDynamicModel(entry as unknown as RawCatalogModel);
      if (!model) continue;
      const key = model.id.toLowerCase();
      if (liveIds.has(key)) continue;
      liveIds.add(key);
      liveModels.push(model);
    }

    // Never wipe the catalog if upstream returns an unexpectedly empty list.
    if (liveModels.length === 0) {
      return { models: previous, newCount: 0, removedCount: 0 };
    }

    const previousIds = new Set(previous.map((m) => m.id.toLowerCase()));
    let newCount = 0;
    for (const key of liveIds) {
      if (!previousIds.has(key)) newCount++;
    }
    let removedCount = 0;
    for (const key of previousIds) {
      if (!liveIds.has(key)) removedCount++;
    }

    registerCatalogModels(liveModels);
    saveCachedCatalog(liveModels, cachePath);
    return { models: liveModels, newCount, removedCount };
  } catch {
    return { models: previous, newCount: 0, removedCount: 0 };
  }
}
