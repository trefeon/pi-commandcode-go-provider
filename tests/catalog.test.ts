import { afterEach, describe, expect, test } from "bun:test";
import {
  COMMAND_CODE_GO_MODELS,
  preferredCompactionModelId,
  registerCatalogModels,
  resetCatalogRegistry,
  resolveModel,
  toWireModelId,
} from "../src/catalog.js";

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

  test("contains key flagship Go models without duplicate prefixes", () => {
    const ids = COMMAND_CODE_GO_MODELS.map((m) => m.id);
    expect(ids).toContain("tinsel-alpha-free");
    expect(ids).toContain("minimax-m4");
    expect(ids).toContain("subq-savant-1.4");
    expect(ids).toContain("qwen4-max");
    expect(ids).toContain("kimi-k3.1-pro");
    expect(ids).toContain("inkling-2-mini");
    expect(ids).toContain("glyph-cluster-free");
    expect(ids).toContain("deepseek-v4.1-flash");
    expect(ids).toContain("deepseek-v4-pro");
    expect(ids).toContain("kimi-k2.7-code");
    expect(ids).toContain("minimax-m3");
    expect(ids).toContain("qwen3.7-plus");
    expect(ids).toContain("gpt-6-luna");
    expect(ids).toContain("muse-ember");
  });

  test("preserves upstream cacheWrite pricing on models that declare it", () => {
    const gpt6 = COMMAND_CODE_GO_MODELS.find((m) => m.id === "gpt-6-luna")!;
    const qwen4 = COMMAND_CODE_GO_MODELS.find((m) => m.id === "qwen4-max")!;
    expect(gpt6.cost.cacheWrite).toBe(0.125);
    expect(qwen4.cost.cacheWrite).toBe(1.875);
  });

  test("normalizes any vendor prefix, :free casing, and upstream aliases to wire model IDs", () => {
    expect(toWireModelId("deepseek-v4.1-flash")).toBe("deepseek/deepseek-v4.1-flash");
    expect(toWireModelId("deepseek-v4-flash")).toBe("deepseek/deepseek-v4-flash");
    expect(toWireModelId("kimi-k2.7-code")).toBe("moonshotai/Kimi-K2.7-Code");
    expect(toWireModelId("minimax-m3")).toBe("MiniMaxAI/MiniMax-M3");
    expect(toWireModelId("qwen3.7-plus")).toBe("Qwen/Qwen3.7-Plus");
    expect(toWireModelId("inkling-2-mini")).toBe("thinkingmachines/inkling-2-mini");
    expect(toWireModelId("glyph-cluster-free")).toBe("stealth/glyph-cluster:free");
    expect(toWireModelId("Stealth/Tinsel-Alpha:Free")).toBe("stealth/tinsel-alpha:free");
    expect(toWireModelId("SUBQUADRATIC/SubQ-Savant-1.4")).toBe("subquadratic/subq-savant-1.4");
    expect(toWireModelId("recursive/Flint-V1.1:Free")).toBe("recursive/flint-v1.1:free");
    expect(toWireModelId("reflection/Beam-Contributor:Free")).toBe("reflection/beam-contributor:free");
    expect(toWireModelId("minimax/minimax-m3.1-flash-preview")).toBe("minimax/minimax-m3.1-flash");
    expect(toWireModelId("minimax-m3.1-flash-preview")).toBe("minimax/minimax-m3.1-flash");
  });

  test("registerCatalogModels refreshes metadata for existing static entries and new vendors", () => {
    registerCatalogModels([
      {
        id: "gpt-6-luna",
        wireId: "gpt-6-luna",
        name: "GPT-6 Luna Updated",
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

    const updated = resolveModel("gpt-6-luna");
    expect(updated.contextWindow).toBe(2_000_000);
    expect(updated.cost.input).toBe(0.05);
    expect(toWireModelId("newvendor/nova-9:free")).toBe("newvendor/Nova-9:free");
    expect(toWireModelId("nova-9-preview")).toBe("newvendor/Nova-9:free");
  });

  test("provides dynamic fallback for uncatalogued models", () => {
    const fallback = resolveModel("future-model-99");
    expect(fallback.id).toBe("future-model-99");
    expect(fallback.contextWindow).toBe(1_000_000);
    expect(fallback.maxTokens).toBe(200_000);
  });

  test("all models have valid context window and maxTokens", () => {
    for (const model of COMMAND_CODE_GO_MODELS) {
      expect(model.contextWindow).toBeGreaterThan(0);
      expect(model.maxTokens).toBeGreaterThan(0);
      expect(model.name).toBeTruthy();
    }
  });

  test("preferredCompactionModelId picks cheapest tier-aware paid 1M+ model", () => {
    expect(preferredCompactionModelId()).toBe("hy4-flash");
    const picked = COMMAND_CODE_GO_MODELS.find((m) => m.id === preferredCompactionModelId())!;
    expect(picked.contextWindow).toBeGreaterThanOrEqual(1_000_000);
    expect(picked.id.endsWith("-free")).toBe(false);
    expect(picked.cost.input).toBeGreaterThan(0);
    // Tiered rows price out worse at compaction sizes than their flat base rates suggest.
    const qwen = COMMAND_CODE_GO_MODELS.find((m) => m.id === "qwen3.7-flash")!;
    expect(qwen.cost.input).toBeLessThan(picked.cost.input);
    expect(qwen.cost.tiers?.some((t) => t.input > picked.cost.input)).toBe(true);

    // Works against a dynamically refreshed catalog slice too.
    expect(
      preferredCompactionModelId([
        {
          id: "cheap-live-1m",
          wireId: "vendor/cheap-live-1m",
          name: "Cheap Live",
          contextWindow: 1_000_000,
          maxTokens: 200_000,
          reasoning: true,
          input: ["text"],
          toolCall: true,
          cost: { input: 0.02, output: 0.08, cacheRead: 0.001, cacheWrite: 0 },
        },
        {
          id: "pricey-live-1m",
          wireId: "vendor/pricey-live-1m",
          name: "Pricey Live",
          contextWindow: 1_000_000,
          maxTokens: 200_000,
          reasoning: true,
          input: ["text"],
          toolCall: true,
          cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0 },
        },
      ])
    ).toBe("cheap-live-1m");
  });
});
