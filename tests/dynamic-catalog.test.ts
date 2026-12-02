import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCachedCatalog, refreshCatalog, saveCachedCatalog } from "../src/dynamic-catalog.js";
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dynamic catalog", () => {
  test("prunes delisted models and adds new upstream models with contextTiers", async () => {
    const cachePath = makeTempCachePath();
    saveCachedCatalog([makeModel("kept-model"), makeModel("removed-ghost")], cachePath);

    const fetchImpl = (async () =>
      jsonResponse({
        data: [
          {
            id: "vendor/kept-model",
            name: "Kept Model",
            minimumPlan: "individual-go",
            context_length: 1_000_000,
            maxOutputTokens: 262_144,
            inputModalities: ["text", "image"],
            reasoningEfforts: ["low", "high"],
            pricing: {
              inputCost: 0.1,
              outputCost: 0.3,
              cacheReadCost: 0.02,
              contextTiers: [
                { maxContext: 256_000, rates: { inputCost: 0.1, outputCost: 0.3, cacheReadCost: 0.02 } },
                { rates: { inputCost: 0.2, outputCost: 0.6, cacheReadCost: 0.04 } },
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

    expect(result.models.map((m) => m.id)).toEqual(["kept-model", "ergo-1.0"]);
    expect(result.newCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(result.models[0]?.maxTokens).toBe(200_000);
    expect(result.models[0]?.cost.tiers).toEqual([
      { inputTokensAbove: 256_000, input: 0.2, output: 0.6, cacheRead: 0.04, cacheWrite: 0 },
    ]);

    const reloaded = loadCachedCatalog(cachePath);
    expect(reloaded.map((m) => m.id)).toEqual(["kept-model", "ergo-1.0"]);
  });

  test("preserves existing cache when upstream fails or returns no Go models", async () => {
    const cachePath = makeTempCachePath();
    saveCachedCatalog([makeModel("existing-model")], cachePath);

    const errFetch = (async () => jsonResponse({ error: "down" }, 503)) as unknown as typeof fetch;
    const errRes = await refreshCatalog(true, { cachePath, fetchImpl: errFetch });
    expect(errRes.models.map((m) => m.id)).toEqual(["existing-model"]);
    expect(errRes.newCount).toBe(0);
    expect(errRes.removedCount).toBe(0);

    const emptyFetch = (async () =>
      jsonResponse({ data: [{ id: "anthropic/pro-only", minimumPlan: "individual-pro" }] })) as unknown as typeof fetch;
    const emptyRes = await refreshCatalog(true, { cachePath, fetchImpl: emptyFetch });
    expect(emptyRes.models.map((m) => m.id)).toEqual(["existing-model"]);
    expect(loadCachedCatalog(cachePath).map((m) => m.id)).toEqual(["existing-model"]);
  });

  test("refetches when cache file has an outdated schema version even if mtime is fresh", async () => {
    const cachePath = makeTempCachePath();
    writeFileSync(
      cachePath,
      JSON.stringify({ version: 4, models: [makeModel("stale-v4-ghost")] }),
      "utf-8",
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
    expect(result.models.map((m) => m.id)).toEqual(["ergo-1.0"]);

    const persisted = JSON.parse(readFileSync(cachePath, "utf-8")) as { version: number; models: CommandCodeGoModel[] };
    expect(persisted.version).toBe(5);
    expect(persisted.models.map((m) => m.id)).toEqual(["ergo-1.0"]);

    // Subsequent non-forced call hits the fresh v5 cache without fetching again.
    const second = await refreshCatalog(false, { cachePath, fetchImpl });
    expect(fetchCalls).toBe(1);
    expect(second.models.map((m) => m.id)).toEqual(["ergo-1.0"]);
  });
});
