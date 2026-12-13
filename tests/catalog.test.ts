import { afterEach, describe, expect, test } from "bun:test";
import {
  COMMAND_CODE_GO_MODELS,
  hasCatalogModel,
  preferredCompactionModelId,
  registerCatalogModels,
  resetCatalogRegistry,
  resolveModel,
  toWireModelId,
} from "../src/catalog.js";
import type { CommandCodeGoModel } from "../src/types.js";

afterEach(() => {
  resetCatalogRegistry();
});

describe("catalog", () => {
  test("contains only Go-tier models with zero duplicates", () => {
    expect(COMMAND_CODE_GO_MODELS.length).toBeGreaterThanOrEqual(20);
    const ids = COMMAND_CODE_GO_MODELS.map((m) => m.id);
    const uniqueIds = new Set(ids);
    expect(uniqueIds.size).toBe(ids.length);
    for (const unavailable of [
      "gpt-5.4",
      "gpt-5.5",
      "claude-sonnet-5",
      "claude-opus-4-7",
      "claude-haiku-4-5-20251001",
    ]) {
      expect(ids).not.toContain(unavailable);
    }
  });

  test("round-trips every bundled model id, wireId casing, and alias", () => {
    for (const model of COMMAND_CODE_GO_MODELS) {
      expect(hasCatalogModel(model.id)).toBe(true);
      const expectedWire = model.wireId ?? model.id;
      expect(toWireModelId(model.id)).toBe(expectedWire);
      expect(toWireModelId(expectedWire.toUpperCase())).toBe(expectedWire);
      for (const alias of model.aliases ?? []) {
        expect(hasCatalogModel(alias)).toBe(true);
        expect(toWireModelId(alias)).toBe(expectedWire);
      }
    }
  });

  test("normalizes any vendor prefix, :free casing, and upstream aliases to wire model IDs", () => {
    registerCatalogModels([
      {
        id: "alpha-preview-free",
        wireId: "stealth/alpha-preview:free",
        name: "Alpha Preview",
        contextWindow: 1_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text", "image"],
        toolCall: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "savant-1.4",
        wireId: "subquadratic/savant-1.4",
        aliases: ["subquadratic/savant-1.4-preview"],
        name: "Savant 1.4",
        contextWindow: 4_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text", "image"],
        toolCall: true,
        cost: { input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0.25 },
      },
    ]);

    expect(toWireModelId("alpha-preview-free")).toBe("stealth/alpha-preview:free");
    expect(toWireModelId("Stealth/Alpha-Preview:Free")).toBe("stealth/alpha-preview:free");
    expect(toWireModelId("SUBQUADRATIC/Savant-1.4")).toBe("subquadratic/savant-1.4");
    expect(toWireModelId("subquadratic/savant-1.4-preview")).toBe("subquadratic/savant-1.4");
    expect(toWireModelId("savant-1.4-preview")).toBe("subquadratic/savant-1.4");
    expect(resolveModel("savant-1.4").cost.cacheWrite).toBe(0.25);
  });

  test("registerCatalogModels refreshes metadata for existing static entries and new vendors", () => {
    const first = COMMAND_CODE_GO_MODELS[0]!;
    registerCatalogModels([
      {
        id: first.id,
        wireId: first.wireId ?? first.id,
        name: `${first.name} Updated`,
        contextWindow: 2_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text", "image"],
        toolCall: true,
        cost: { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0.06 },
      },
      {
        id: "nova-9-free",
        wireId: "newvendor/Nova-9:free",
        aliases: ["newvendor/nova-9-preview"],
        name: "Nova 9",
        contextWindow: 1_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text"],
        toolCall: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);

    const updated = resolveModel(first.id);
    expect(updated.contextWindow).toBe(2_000_000);
    expect(updated.cost.input).toBe(0.05);
    expect(updated.cost.cacheWrite).toBe(0.06);
    expect(hasCatalogModel("nova-9-free")).toBe(true);
    expect(toWireModelId("newvendor/nova-9:free")).toBe("newvendor/Nova-9:free");
    expect(toWireModelId("nova-9-preview")).toBe("newvendor/Nova-9:free");
  });

  test("provides dynamic fallback for uncatalogued models", () => {
    expect(hasCatalogModel("future-model-99")).toBe(false);
    const fallback = resolveModel("future-model-99");
    expect(fallback.id).toBe("future-model-99");
    expect(fallback.contextWindow).toBe(1_000_000);
    expect(fallback.maxTokens).toBe(200_000);
  });

  test("all bundled models have valid context window, output cap, pricing, and modalities", () => {
    for (const model of COMMAND_CODE_GO_MODELS) {
      expect(model.contextWindow).toBeGreaterThan(0);
      expect(model.maxTokens).toBeGreaterThan(0);
      expect(model.maxTokens).toBeLessThanOrEqual(200_000);
      expect(model.name).toBeTruthy();
      expect(model.cost.input).toBeGreaterThanOrEqual(0);
      expect(model.cost.output).toBeGreaterThanOrEqual(0);
      expect(model.cost.cacheRead).toBeGreaterThanOrEqual(0);
      expect(model.cost.cacheWrite).toBeGreaterThanOrEqual(0);
      expect(model.input?.length).toBeGreaterThan(0);
    }
  });

  test("preferredCompactionModelId picks cheapest tier-aware paid 1M+ model", () => {
    const pickedId = preferredCompactionModelId();
    const picked = COMMAND_CODE_GO_MODELS.find((m) => m.id === pickedId)!;
    expect(picked).toBeDefined();
    expect(picked.contextWindow).toBeGreaterThanOrEqual(1_000_000);
    expect(picked.id.endsWith("-free")).toBe(false);
    expect(picked.cost.input).toBeGreaterThan(0);

    // Tiered rows price out worse at 500K compaction context than flat base rates suggest,
    // and free/small-window models are excluded.
    const fixture: CommandCodeGoModel[] = [
      {
        id: "free-1m-free",
        wireId: "vendor/free-1m:free",
        name: "Free 1M",
        contextWindow: 1_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text"],
        toolCall: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "small-cheap",
        wireId: "vendor/small-cheap",
        name: "Small Cheap",
        contextWindow: 256_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text"],
        toolCall: true,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "tiered-trap",
        wireId: "vendor/tiered-trap",
        name: "Tiered Trap",
        contextWindow: 1_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text"],
        toolCall: true,
        cost: {
          input: 0.03,
          output: 0.1,
          cacheRead: 0.005,
          cacheWrite: 0,
          tiers: [{ inputTokensAbove: 256_000, input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0 }],
        },
      },
      {
        id: "flat-winner",
        wireId: "vendor/flat-winner",
        name: "Flat Winner",
        contextWindow: 1_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text"],
        toolCall: true,
        cost: { input: 0.07, output: 0.28, cacheRead: 0.01, cacheWrite: 0 },
      },
    ];

    expect(preferredCompactionModelId(fixture)).toBe("flat-winner");
  });
});
