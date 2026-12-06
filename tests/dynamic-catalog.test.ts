import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCatalogRegistry, resolveModel, toWireModelId } from "../src/catalog.js";
import {
  CATALOG_CACHE_VERSION,
  loadCachedCatalog,
  refreshCatalog,
  saveCachedCatalog,
} from "../src/dynamic-catalog.js";
import type { CommandCodeGoModel } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempCachePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-go-catalog-"));
  tempDirs.push(dir);
  return join(dir, "commandcode-go-catalog.json");
}

function makeModel(id: string, wireId = `vendor/${id}`): CommandCodeGoModel {
  return {
    id,
    wireId,
    name: id,
    contextWindow: 1_000_000,
    maxTokens: 200_000,
    reasoning: true,
    input: ["text"],
    toolCall: true,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  resetCatalogRegistry();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dynamic catalog", () => {
  test("prunes delisted models, tracks metadata updates, and parses cacheWrite, tiers, and aliases", async () => {
    const cachePath = makeTempCachePath();
    saveCachedCatalog([makeModel("kept-model"), makeModel("removed-ghost")], cachePath);

    const fetchImpl = (async () =>
      jsonResponse({
        data: [
          {
            id: "vendor/kept-model",
            name: "Kept Model",
            minimumPlan: "individual-go",
            aliases: ["vendor/kept-model-preview"],
            context_length: 1_000_000,
            maxOutputTokens: 262_144,
            inputModalities: ["text", "image"],
            reasoningEfforts: ["low", "high"],
            pricing: {
              inputCost: 0.1,
              outputCost: 0.3,
              cacheReadCost: 0.02,
              cacheWriteCost: 0.125,
              contextTiers: [
                {
                  maxContext: 256_000,
                  rates: { inputCost: 0.1, outputCost: 0.3, cacheReadCost: 0.02, cacheWriteCost: 0.125 },
                },
                {
                  rates: { inputCost: 0.2, outputCost: 0.6, cacheReadCost: 0.04, cacheWriteCost: 0.25 },
                },
              ],
            },
          },
          {
            id: "amazon/ergo-1.0",
            name: "Ergo 1.0",
            minimumPlan: "individual-go",
            context_length: 1_048_576,
            maxOutputTokens: 131_072,
            inputModalities: ["text"],
            reasoningEfforts: ["low", "max"],
            pricing: { inputCost: 1, outputCost: 3, cacheReadCost: 0.03 },
          },
          {
            id: "vendor/hidden-model",
            hidden: true,
            minimumPlan: "individual-go",
          },
          {
            id: "anthropic/claude-pro-only",
            minimumPlan: "individual-pro",
          },
        ],
      })) as unknown as typeof fetch;

    const result = await refreshCatalog(true, { cachePath, fetchImpl });

    expect(result.source).toBe("live");
    expect(result.models.map((m) => m.id)).toEqual(["kept-model", "ergo-1.0"]);
    expect(result.newCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(result.updatedCount).toBe(1);
    expect(result.models[0]?.maxTokens).toBe(200_000);
    expect(result.models[0]?.cost.cacheWrite).toBe(0.125);
    expect(result.models[0]?.aliases).toEqual(["vendor/kept-model-preview"]);
    expect(result.models[0]?.cost.tiers).toEqual([
      { inputTokensAbove: 256_000, input: 0.2, output: 0.6, cacheRead: 0.04, cacheWrite: 0.25 },
    ]);

    // In-memory catalog resolver picked up both updated pricing and aliases.
    expect(resolveModel("kept-model").cost.cacheWrite).toBe(0.125);
    expect(toWireModelId("kept-model-preview")).toBe("vendor/kept-model");

    const reloaded = loadCachedCatalog(cachePath);
    expect(reloaded.map((m) => m.id)).toEqual(["kept-model", "ergo-1.0"]);
  });

  test("preserves existing cache and reports fallback error when upstream fails or returns no Go models", async () => {
    const cachePath = makeTempCachePath();
    saveCachedCatalog([makeModel("existing-model")], cachePath);

    const errFetch = (async () => jsonResponse({ error: "down" }, 503)) as unknown as typeof fetch;
    const errRes = await refreshCatalog(true, { cachePath, fetchImpl: errFetch });
    expect(errRes.source).toBe("fallback");
    expect(errRes.error).toContain("503");
    expect(errRes.models.map((m) => m.id)).toEqual(["existing-model"]);
    expect(errRes.newCount).toBe(0);
    expect(errRes.removedCount).toBe(0);
    expect(errRes.updatedCount).toBe(0);

    const emptyFetch = (async () =>
      jsonResponse({ data: [{ id: "anthropic/pro-only", minimumPlan: "individual-pro" }] })) as unknown as typeof fetch;
    const emptyRes = await refreshCatalog(true, { cachePath, fetchImpl: emptyFetch });
    expect(emptyRes.source).toBe("fallback");
    expect(emptyRes.error).toBeTruthy();
    expect(emptyRes.models.map((m) => m.id)).toEqual(["existing-model"]);
    expect(loadCachedCatalog(cachePath).map((m) => m.id)).toEqual(["existing-model"]);
  });

  test("refetches when cache file has an outdated schema version even if mtime is fresh", async () => {
    const cachePath = makeTempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({ version: CATALOG_CACHE_VERSION - 1, models: [makeModel("stale-prev-ghost")] }),
      "utf-8"
    );

    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls++;
      return jsonResponse({
        data: [
          {
            id: "amazon/ergo-1.0",
            name: "Ergo 1.0",
            minimumPlan: "individual-go",
            context_length: 1_048_576,
            maxOutputTokens: 131_072,
          },
        ],
      });
    }) as unknown as typeof fetch;

    const result = await refreshCatalog(false, { cachePath, fetchImpl });
    expect(fetchCalls).toBe(1);
    expect(result.source).toBe("live");
    expect(result.models.map((m) => m.id)).toEqual(["ergo-1.0"]);

    const persisted = JSON.parse(readFileSync(cachePath, "utf-8")) as {
      version: number;
      models: CommandCodeGoModel[];
    };
    expect(persisted.version).toBe(CATALOG_CACHE_VERSION);
    expect(persisted.models.map((m) => m.id)).toEqual(["ergo-1.0"]);

    // Subsequent non-forced call hits the fresh cache without fetching again.
    const second = await refreshCatalog(false, { cachePath, fetchImpl });
    expect(fetchCalls).toBe(1);
    expect(second.source).toBe("cache");
    expect(second.models.map((m) => m.id)).toEqual(["ergo-1.0"]);
  });

  test("coalesces concurrent refreshes for the same cache path into one upstream fetch", async () => {
    const cachePath = makeTempCachePath();
    let fetchCalls = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchImpl = (async () => {
      fetchCalls++;
      await gate;
      return jsonResponse({
        data: [
          {
            id: "stealth/tinsel-alpha:free",
            name: "Tinsel Alpha",
            minimumPlan: "individual-go",
            context_length: 1_048_576,
            maxOutputTokens: 200_000,
          },
        ],
      });
    }) as unknown as typeof fetch;

    const first = refreshCatalog(true, { cachePath, fetchImpl });
    const second = refreshCatalog(false, { cachePath, fetchImpl });
    releaseFetch();

    const [r1, r2] = await Promise.all([first, second]);
    expect(fetchCalls).toBe(1);
    expect(r1.source).toBe("live");
    expect(r2.source).toBe("live");
    expect(r1.models.map((m) => m.id)).toEqual(["tinsel-alpha-free"]);
    expect(r2.models.map((m) => m.id)).toEqual(["tinsel-alpha-free"]);
  });
});
