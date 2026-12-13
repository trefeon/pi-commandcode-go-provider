import { GENERATED_MODELS } from "./generated-catalog.js";
import type { CommandCodeGoModel, ThinkingLevelMap } from "./types.js";
import { cleanModelId, MAX_OUTPUT_TOKENS } from "./upstream-catalog.js";

const DEFAULT_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: "off",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const STANDARD_EFFORTS: readonly string[] = ["off", "low", "medium", "high", "xhigh", "max"];

/**
 * Bundled offline fallback catalog (`src/generated-catalog.ts`).
 * At runtime, `src/dynamic-catalog.ts` auto-fetches the live Go-plan catalog
 * directly from Command Code's public catalog endpoint.
 */
export const COMMAND_CODE_GO_MODELS: CommandCodeGoModel[] = GENERATED_MODELS;

function normalizeModelId(id: string): string {
  return cleanModelId(id);
}

const MODELS_BY_ID = new Map<string, CommandCodeGoModel>();
const MODELS_BY_NORMALIZED = new Map<string, CommandCodeGoModel>();

/**
 * Registers models (bundled, cached, or from a live upstream refresh) into the
 * resolution maps. Newer entries refresh existing metadata (wireId, pricing,
 * context window, efforts) so runtime auto-updates take effect immediately.
 */
export function registerCatalogModels(models: readonly CommandCodeGoModel[]): void {
  const primaryIds = new Set<string>();
  const primaryNormalized = new Set<string>();

  for (const model of models) {
    MODELS_BY_ID.set(model.id, model);
    primaryIds.add(model.id);

    const normId = normalizeModelId(model.id);
    MODELS_BY_NORMALIZED.set(normId, model);
    primaryNormalized.add(normId);

    if (model.wireId) {
      MODELS_BY_ID.set(model.wireId, model);
      primaryIds.add(model.wireId);

      const normWire = normalizeModelId(model.wireId);
      MODELS_BY_NORMALIZED.set(normWire, model);
      primaryNormalized.add(normWire);
    }
  }

  for (const model of models) {
    if (!model.aliases) continue;
    for (const alias of model.aliases) {
      if (!primaryIds.has(alias)) {
        MODELS_BY_ID.set(alias, model);
      }
      const normAlias = normalizeModelId(alias);
      if (!primaryNormalized.has(normAlias)) {
        MODELS_BY_NORMALIZED.set(normAlias, model);
      }
    }
  }
}

/** Restores the in-memory lookup maps to the bundled static catalog (useful in tests). */
export function resetCatalogRegistry(): void {
  MODELS_BY_ID.clear();
  MODELS_BY_NORMALIZED.clear();
  registerCatalogModels(COMMAND_CODE_GO_MODELS);
}

registerCatalogModels(COMMAND_CODE_GO_MODELS);

/** True when a model ID (or vendor-prefixed/alias variant) exists in the loaded catalog. */
export function hasCatalogModel(id: string): boolean {
  return MODELS_BY_ID.has(id) || MODELS_BY_NORMALIZED.has(normalizeModelId(id));
}

/**
 * Resolves a model ID to its CommandCodeGoModel configuration.
 * If the model is not found in the static or refreshed catalog, creates a safe dynamic fallback.
 */
export function resolveModel(id: string): CommandCodeGoModel {
  // 1. Exact match
  const exact = MODELS_BY_ID.get(id);
  if (exact) return exact;

  // 2. Normalized alias match (strips any vendor/ prefix and normalizes :free -> -free)
  const normalized = MODELS_BY_NORMALIZED.get(normalizeModelId(id));
  if (normalized) return normalized;

  // 3. Dynamic fallback for new/uncatalogued models
  return {
    id,
    name: `${id} (Go)`,
    contextWindow: 1_000_000,
    maxTokens: MAX_OUTPUT_TOKENS,
    reasoning: true,
    efforts: STANDARD_EFFORTS,
    thinking: { mode: "effort", efforts: STANDARD_EFFORTS },
    thinkingLevelMap: DEFAULT_THINKING_LEVEL_MAP,
    input: ["text", "image"],
    toolCall: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/**
 * Returns the wire model ID expected by upstream /alpha/generate.
 */
export function toWireModelId(id: string): string {
  const model = resolveModel(id);
  return model.wireId ?? model.id;
}

/** Reference compaction workload: the observed failure compacted a ~478K context into a ~2-8K summary. */
const COMPACT_INPUT_TOKENS = 500_000;
const COMPACT_OUTPUT_TOKENS = 8_000;

/** Effective per-token rate at `tokens`, honoring the model's tier ladder. */
function effectiveRate(model: CommandCodeGoModel, tokens: number, key: "input" | "output"): number {
  let rate = model.cost[key];
  const tiers = model.cost.tiers;
  if (tiers) {
    for (const tier of tiers) {
      if (tokens > tier.inputTokensAbove) rate = tier[key];
    }
  }
  return rate;
}

/** Deterministic compaction cost at the reference workload, in USD. */
function compactionCost(model: CommandCodeGoModel): number {
  const input = effectiveRate(model, COMPACT_INPUT_TOKENS, "input");
  const output = effectiveRate(model, COMPACT_OUTPUT_TOKENS, "output");
  return (COMPACT_INPUT_TOKENS / 1e6) * input + (COMPACT_OUTPUT_TOKENS / 1e6) * output;
}

/**
 * Deterministic compaction/handoff model, priced for the compaction workload
 * (whole context in, small summary out) from the upstream price list:
 *
 * 1. `contextWindow >= 1M` — the candidate must read an oversized context;
 *    that is the failure this fixes (a 256K session model refused a 478K
 *    handoff prompt).
 * 2. Paid rows only — `:free` upstream rows (id ends `-free`) are
 *    capacity-gated stealth previews and refuse under load; a failed
 *    compaction is the bug. Zero input cost on a non-free row means missing
 *    pricing data, not free, so it is excluded too.
 * 3. Cheapest tier-aware cost at the reference workload, then window, then
 *    id. Tiers matter: gpt-6-luna is 0.10/M base but 0.20/M above 272K
 *    (upstream `contextTiers`), and qwen3.7-flash's 0.03 flat rate is its
 *    <=32K tier — 0.20/M above 256K.
 *
 * omp resolves this reference before the session model; a withdrawn upstream
 * id degrades gracefully back to the session model.
 */
export function preferredCompactionModelId(
  models: readonly CommandCodeGoModel[] = COMMAND_CODE_GO_MODELS
): string {
  const bigEnough = models.filter((m) => m.contextWindow >= 1_000_000);
  const paid = bigEnough.filter((m) => !m.id.endsWith("-free") && m.cost.input > 0);
  const pool = paid.length > 0 ? paid : [...bigEnough].sort((a, b) => b.contextWindow - a.contextWindow);
  const sorted = [...pool].sort(
    (a, b) =>
      compactionCost(a) - compactionCost(b) ||
      b.contextWindow - a.contextWindow ||
      a.id.localeCompare(b.id)
  );
  return sorted[0]?.id ?? "deepseek-v4.1-flash";
}
