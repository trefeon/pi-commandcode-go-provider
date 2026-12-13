import { afterEach, describe, expect, test } from "bun:test";
import {
  bootstrapExtension,
  createProviderConfig,
  PROVIDER_ID,
  registerCommandCodeGoExtension,
  type ExtensionDeps,
} from "../index.js";
import { resetCatalogRegistry } from "../src/catalog.js";
import type { RefreshCatalogResult } from "../src/dynamic-catalog.js";
import type {
  CommandCodeGoModel,
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from "../src/types.js";

function makeModel(id: string, inputCost = 0.1): CommandCodeGoModel {
  return {
    id,
    wireId: `vendor/${id}`,
    name: id,
    contextWindow: 1_000_000,
    maxTokens: 200_000,
    reasoning: true,
    input: ["text"],
    toolCall: true,
    cost: { input: inputCost, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  };
}

interface Harness {
  pi: ExtensionAPI;
  providers: Map<string, ProviderConfig>;
  registerCalls: { name: string; modelIds: string[] }[];
  commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void> | void>;
  events: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>;
  notifications: { message: string; level?: string }[];
  discoverRefreshCalls: { providerIds: string[]; strategy?: string }[];
  liveRegistryModels: { provider: string; id: string }[];
  ctx: ExtensionContext;
  waitForBackground: () => Promise<void>;
}

function createHarness(
  initialModels: CommandCodeGoModel[],
  deps: Partial<ExtensionDeps> = {}
): Harness {
  const providers = new Map<string, ProviderConfig>();
  const registerCalls: { name: string; modelIds: string[] }[] = [];
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void> | void>();
  const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const notifications: { message: string; level?: string }[] = [];
  const discoverRefreshCalls: { providerIds: string[]; strategy?: string }[] = [];
  const liveRegistryModels = initialModels.map((m) => ({ provider: PROVIDER_ID, id: m.id }));
  const backgroundTasks: Promise<void>[] = [];

  const pi: ExtensionAPI = {
    registerProvider(name, config) {
      providers.set(name, config);
      if (name === PROVIDER_ID) {
        registerCalls.push({ name, modelIds: (config.models ?? []).map((m) => m.id) });
      }
    },
    registerCommand(name, spec) {
      commands.set(name, spec.handler);
    },
    on(event, handler) {
      events.set(event, handler);
    },
  };

  const ctx: ExtensionContext = {
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
    modelRegistry: {
      find(provider, id) {
        const hit = liveRegistryModels.find((m) => m.provider === provider && m.id === id);
        return hit ? { id: hit.id, name: hit.id } : undefined;
      },
      getAll() {
        return [...liveRegistryModels];
      },
      async refreshDiscoverableProviders(providerIds, strategy) {
        discoverRefreshCalls.push({ providerIds, strategy });
        if (providerIds.includes(PROVIDER_ID)) {
          const cfg = providers.get(PROVIDER_ID);
          if (cfg?.fetchDynamicModels) {
            const refreshed = await cfg.fetchDynamicModels();
            liveRegistryModels.length = 0;
            for (const m of refreshed) {
              liveRegistryModels.push({ provider: PROVIDER_ID, id: m.id });
            }
          }
        }
      },
    },
  };

  const prevBuiltinUsage = process.env.COMMANDCODE_GO_BUILTIN_USAGE;
  process.env.COMMANDCODE_GO_BUILTIN_USAGE = "0";
  try {
    registerCommandCodeGoExtension(pi, {
      loadCachedCatalog: () => initialModels,
      refreshCliVersion: async () => "1.95.0",
      selfUpdate: async () => ({ status: "current", detail: "already up to date" }),
      autoUpdateEnabled: () => false,
      onBackgroundSyncComplete: (task) => {
        backgroundTasks.push(task);
      },
      ...deps,
    });
  } finally {
    if (prevBuiltinUsage === undefined) delete process.env.COMMANDCODE_GO_BUILTIN_USAGE;
    else process.env.COMMANDCODE_GO_BUILTIN_USAGE = prevBuiltinUsage;
  }

  return {
    pi,
    providers,
    registerCalls,
    commands,
    events,
    notifications,
    discoverRefreshCalls,
    liveRegistryModels,
    ctx,
    async waitForBackground() {
      await Promise.all(backgroundTasks);
    },
  };
}

afterEach(() => {
  resetCatalogRegistry();
});

describe("extension live catalog auto-update", () => {
  test("fetchDynamicModels and refreshModels force a live upstream refresh", async () => {
    const forceArgs: Array<boolean | undefined> = [];
    const live = [makeModel("model-a"), makeModel("model-b")];
    const cfg = createProviderConfig([makeModel("model-a")], {
      refreshCatalog: async (force) => {
        forceArgs.push(force);
        return { models: live, newCount: 1, removedCount: 0, updatedCount: 0, source: "live" };
      },
    });

    const ompModels = await cfg.fetchDynamicModels!();
    const piModels = await cfg.refreshModels!();

    expect(forceArgs).toEqual([true, true]);
    expect(ompModels.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(piModels.map((m) => m.id)).toEqual(["model-a", "model-b"]);
  });

  test("/commandcode-go-refresh syncs live updates to host registry without double-fetching", async () => {
    const initial = [makeModel("model-a")];
    const updated = [makeModel("model-a", 0.05), makeModel("tinsel-alpha-free", 0)];
    let refreshCalls = 0;

    const h = createHarness(initial, {
      refreshCatalog: async (force): Promise<RefreshCatalogResult> => {
        refreshCalls++;
        expect(force).toBe(true);
        return { models: updated, newCount: 1, removedCount: 0, updatedCount: 1, source: "live" };
      },
    });

    await h.commands.get("commandcode-go-refresh")!("", h.ctx);

    // Only one upstream refresh despite invoking host refreshDiscoverableProviders.
    expect(refreshCalls).toBe(1);
    expect(h.registerCalls.at(-1)?.modelIds).toEqual(["model-a", "tinsel-alpha-free"]);
    expect(h.discoverRefreshCalls).toEqual([{ providerIds: [PROVIDER_ID], strategy: "online" }]);
    expect(h.liveRegistryModels.map((m) => m.id)).toEqual(["model-a", "tinsel-alpha-free"]);
    expect(h.notifications.at(-1)?.message).toContain("+1 new, ~1 updated");
  });

  test("/commandcode-go-refresh warns honestly and keeps registry intact on upstream fallback", async () => {
    const initial = [makeModel("model-a")];
    const h = createHarness(initial, {
      refreshCatalog: async (): Promise<RefreshCatalogResult> => ({
        models: initial,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "fallback",
        error: "HTTP 503",
      }),
    });

    await h.commands.get("commandcode-go-refresh")!("", h.ctx);

    expect(h.registerCalls.length).toBe(1); // Only initial registration
    expect(h.discoverRefreshCalls.length).toBe(0);
    expect(h.notifications.at(-1)?.level).toBe("warning");
    expect(h.notifications.at(-1)?.message).toContain("HTTP 503");
  });

  test("session_start auto-update pushes newly discovered upstream models live into host registry", async () => {
    const initial = [makeModel("model-a")];
    const live = [makeModel("model-a"), makeModel("minimax-m4")];
    let refreshCalls = 0;

    const h = createHarness(initial, {
      refreshCatalog: async (force): Promise<RefreshCatalogResult> => {
        refreshCalls++;
        expect(force).toBe(false);
        return { models: live, newCount: 1, removedCount: 0, updatedCount: 0, source: "live" };
      },
    });

    await h.events.get("session_start")!({}, h.ctx);
    await h.waitForBackground();

    expect(refreshCalls).toBe(1);
    expect(h.discoverRefreshCalls).toEqual([{ providerIds: [PROVIDER_ID], strategy: "online" }]);
    expect(h.liveRegistryModels.map((m) => m.id)).toEqual(["model-a", "minimax-m4"]);
    expect(h.notifications.some((n) => n.message.includes("auto-updated (+1 new; 2 models)"))).toBe(true);
  });

  test("session_start reconciles stale host registry against fresh cache with zero upstream fetches", async () => {
    const cached = [makeModel("model-a"), makeModel("tinsel-alpha-free")];
    let refreshCalls = 0;

    const h = createHarness([makeModel("model-a")], {
      refreshCatalog: async (): Promise<RefreshCatalogResult> => {
        refreshCalls++;
        return { models: cached, newCount: 0, removedCount: 0, updatedCount: 0, source: "cache" };
      },
    });

    await h.events.get("session_start")!({}, h.ctx);
    await h.waitForBackground();

    // Host registry had only 1 model while fresh cache has 2 -> synced via handoff with no forced refetch.
    expect(refreshCalls).toBe(1);
    expect(h.discoverRefreshCalls).toEqual([{ providerIds: [PROVIDER_ID], strategy: "online" }]);
    expect(h.liveRegistryModels.map((m) => m.id)).toEqual(["model-a", "tinsel-alpha-free"]);
  });

  test("session_start is a no-op when fresh cache already matches host registry", async () => {
    const cached = [makeModel("model-a")];
    const h = createHarness(cached, {
      refreshCatalog: async (): Promise<RefreshCatalogResult> => ({
        models: cached,
        newCount: 0,
        removedCount: 0,
        updatedCount: 0,
        source: "cache",
      }),
    });

    await h.events.get("session_start")!({}, h.ctx);
    await h.waitForBackground();

    expect(h.registerCalls.length).toBe(1);
    expect(h.discoverRefreshCalls.length).toBe(0);
    expect(h.notifications.length).toBe(0);
  });

  test("bootstrapExtension fetches live catalog and CLI version on cold start before registering", async () => {
    let currentCatalog = [makeModel("offline-seed")];
    const liveCatalog = [makeModel("live-model-1"), makeModel("live-model-2")];
    let cliRefreshes = 0;
    let catalogRefreshes = 0;
    const registered: string[][] = [];

    const pi: ExtensionAPI = {
      registerProvider(name, config) {
        if (name === PROVIDER_ID) {
          registered.push((config.models ?? []).map((m) => m.id));
        }
      },
    };

    const prevBuiltinUsage = process.env.COMMANDCODE_GO_BUILTIN_USAGE;
    process.env.COMMANDCODE_GO_BUILTIN_USAGE = "0";
    try {
      await bootstrapExtension(pi, {
        hasCachedCatalog: () => false,
        hasCliVersionCache: () => false,
        loadCachedCatalog: () => currentCatalog,
        refreshCliVersion: async () => {
          cliRefreshes++;
          return "2.0.0";
        },
        refreshCatalog: async () => {
          catalogRefreshes++;
          currentCatalog = liveCatalog;
          return { models: liveCatalog, newCount: 2, removedCount: 1, updatedCount: 0, source: "live" };
        },
      });
    } finally {
      if (prevBuiltinUsage === undefined) delete process.env.COMMANDCODE_GO_BUILTIN_USAGE;
      else process.env.COMMANDCODE_GO_BUILTIN_USAGE = prevBuiltinUsage;
    }

    expect(cliRefreshes).toBe(1);
    expect(catalogRefreshes).toBe(1);
    expect(registered).toEqual([["live-model-1", "live-model-2"]]);
  });

  test("bootstrapExtension respects startup timeout budget and skips waiting on warm cache", async () => {
    const warmCatalog = [makeModel("cached-model")];
    let warmRefreshCalls = 0;
    const warmRegistered: string[][] = [];
    const warmPi: ExtensionAPI = {
      registerProvider(name, config) {
        if (name === PROVIDER_ID) warmRegistered.push((config.models ?? []).map((m) => m.id));
      },
    };

    const prevBuiltinUsage = process.env.COMMANDCODE_GO_BUILTIN_USAGE;
    process.env.COMMANDCODE_GO_BUILTIN_USAGE = "0";
    try {
      await bootstrapExtension(warmPi, {
        hasCachedCatalog: () => true,
        hasCliVersionCache: () => true,
        loadCachedCatalog: () => warmCatalog,
        refreshCatalog: async () => {
          warmRefreshCalls++;
          return { models: warmCatalog, newCount: 0, removedCount: 0, updatedCount: 0, source: "cache" };
        },
        refreshCliVersion: async () => {
          warmRefreshCalls++;
          return "2.0.0";
        },
      });

      expect(warmRefreshCalls).toBe(0);
      expect(warmRegistered).toEqual([["cached-model"]]);

      // Slow cold start falls back cleanly once budget elapses without hanging startup.
      const coldRegistered: string[][] = [];
      const coldPi: ExtensionAPI = {
        registerProvider(name, config) {
          if (name === PROVIDER_ID) coldRegistered.push((config.models ?? []).map((m) => m.id));
        },
      };
      const start = Date.now();
      await bootstrapExtension(coldPi, {
        hasCachedCatalog: () => false,
        hasCliVersionCache: () => true,
        loadCachedCatalog: () => [makeModel("seed-fallback")],
        startupTimeoutMs: 40,
        refreshCatalog: () =>
          new Promise<RefreshCatalogResult>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  models: [makeModel("late-live")],
                  newCount: 1,
                  removedCount: 0,
                  updatedCount: 0,
                  source: "live",
                }),
              500
            ).unref?.();
          }),
      });
      expect(Date.now() - start).toBeLessThan(300);
      expect(coldRegistered).toEqual([["seed-fallback"]]);
    } finally {
      if (prevBuiltinUsage === undefined) delete process.env.COMMANDCODE_GO_BUILTIN_USAGE;
      else process.env.COMMANDCODE_GO_BUILTIN_USAGE = prevBuiltinUsage;
    }
  });
});
