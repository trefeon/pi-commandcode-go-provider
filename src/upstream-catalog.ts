import type { CommandCodeGoModel, ModelCost } from "./types.js";
import { isRecord } from "./types.js";

/**
 * Structured catalog backing https://commandcode.ai/docs/plans/go.
 * Visible rows with `minimumPlan === "individual-go"` match the Go-plan page 1:1.
 */
export const UPSTREAM_CATALOG_URL = "https://api.commandcode.ai/provider/v1/models?view=client";

/** Catalog tier whose rows the $1/mo Go plan may actually run. */
export const GO_PLAN = "individual-go";

/** Hard upstream ceiling: `/alpha/generate` rejects params.max_tokens above this. */
export const MAX_OUTPUT_TOKENS = 200_000;

export const KNOWN_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface RawPricing {
  inputCost?: unknown;
  outputCost?: unknown;
  cacheReadCost?: unknown;
  cacheWriteCost?: unknown;
  contextTiers?: unknown;
}

interface RawCatalogModel {
  id?: unknown;
  name?: unknown;
  hidden?: unknown;
  minimumPlan?: unknown;
  aliases?: unknown;
  context_length?: unknown;
  maxOutputTokens?: unknown;
  inputModalities?: unknown;
  reasoningEfforts?: unknown;
  pricing?: RawPricing;
  display?: { label?: unknown };
}

/** Bare, CLI-friendly alias for an exact upstream id (`vendor/model:free` -> `model-free`). */
export function cleanModelId(rawId: string): string {
  const id = rawId.trim();
  const bare = id.includes("/") ? id.split("/").slice(1).join("/") : id;
  return bare.toLowerCase().replace(/:/g, "-");
}

function positiveNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clampToGatewayCeiling(tokens: number): number {
  const floored = Math.floor(tokens);
  if (floored < 1) return 1;
  return Math.min(floored, MAX_OUTPUT_TOKENS);
}

function rate(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Maps upstream `contextTiers` (ordered; each row rates context up to its
 * `maxContext`, the last row has none) to the host `cost.tiers` convention
 * (`inputTokensAbove`: the higher rates apply above this threshold).
 */
function toTiers(pricing: RawPricing | undefined): ModelCost["tiers"] {
  const upstream = pricing?.contextTiers;
  if (!Array.isArray(upstream)) return undefined;
  const tiers: NonNullable<ModelCost["tiers"]>[number][] = [];
  for (let i = 0; i < upstream.length; i++) {
    const step = upstream[i];
    if (!isRecord(step) || typeof step.maxContext !== "number") continue;
    const next = upstream[i + 1];
    const above = isRecord(next) && isRecord(next.rates) ? next.rates : isRecord(step.rates) ? step.rates : undefined;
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
  const pricing = isRecord(raw.pricing) ? (raw.pricing as RawPricing) : undefined;
  const tiers = toTiers(pricing);
  return {
    input: rate(pricing?.inputCost),
    output: rate(pricing?.outputCost),
    cacheRead: rate(pricing?.cacheReadCost),
    cacheWrite: rate(pricing?.cacheWriteCost),
    ...(tiers ? { tiers } : {}),
  };
}

function toEfforts(raw: RawCatalogModel): string[] {
  if (!Array.isArray(raw.reasoningEfforts)) return [];
  const seen = new Set<string>();
  for (const level of raw.reasoningEfforts) {
    if (typeof level !== "string") continue;
    const normalized = level.trim().toLowerCase();
    if ((KNOWN_EFFORTS as readonly string[]).includes(normalized)) seen.add(normalized);
  }
  return [...seen];
}

function toAliases(raw: RawCatalogModel, id: string, wireId: string): string[] {
  if (!Array.isArray(raw.aliases)) return [];
  const seen = new Set<string>();
  for (const entry of raw.aliases) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed === id || trimmed === wireId) continue;
    seen.add(trimmed);
  }
  return [...seen];
}

/** Parses one upstream catalog row into a Go-plan model, or undefined if excluded/invalid. */
export function parseUpstreamGoModel(entry: unknown): CommandCodeGoModel | undefined {
  if (!isRecord(entry)) return undefined;
  const raw = entry as RawCatalogModel;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return undefined;
  if (raw.hidden === true || raw.minimumPlan !== GO_PLAN) return undefined;

  const wireId = raw.id.trim();
  const id = cleanModelId(wireId);
  if (!id) return undefined;

  const efforts = toEfforts(raw);
  const aliases = toAliases(raw, id, wireId);
  const modalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities.filter((m): m is string => m === "text" || m === "image")
    : [];
  const declaredMax = positiveNumberOr(raw.maxOutputTokens, MAX_OUTPUT_TOKENS);
  const label =
    isRecord(raw.display) && typeof raw.display.label === "string" && raw.display.label.trim().length > 0
      ? raw.display.label.trim()
      : typeof raw.name === "string" && raw.name.trim().length > 0
        ? raw.name.trim()
        : id;

  return {
    id,
    wireId,
    ...(aliases.length > 0 ? { aliases } : {}),
    name: label,
    contextWindow: positiveNumberOr(raw.context_length, 1_000_000),
    maxTokens: clampToGatewayCeiling(declaredMax),
    reasoning: true,
    ...(efforts.length > 0 ? { efforts, thinking: { mode: "effort" as const, efforts } } : {}),
    input: modalities.length > 0 ? modalities : ["text"],
    toolCall: true,
    cost: toCost(raw),
  };
}

/**
 * Extracts visible Go-plan models from an upstream `/provider/v1/models?view=client` payload.
 * Returns `undefined` when the payload envelope itself is malformed (no `data` array).
 */
export function parseUpstreamGoCatalog(payload: unknown): CommandCodeGoModel[] | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined;
  const models: CommandCodeGoModel[] = [];
  const seen = new Set<string>();
  for (const entry of payload.data) {
    const model = parseUpstreamGoModel(entry);
    if (!model) continue;
    const key = model.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  return models;
}
