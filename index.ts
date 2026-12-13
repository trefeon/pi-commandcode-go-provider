/**
 * Command Code Go ($1/mo plan) custom provider extension for Oh My Pi (OMP) and Pi.
 *
 * Implements the proprietary `/alpha/generate` protocol used by the official `cmd` CLI,
 * enabling full access to the Go-plan model catalog (https://commandcode.ai/docs/plans/go)
 * with live auto-updating and without requiring the $15/mo Provider API.
 */

import { hasApiKey, resolveApiKey } from "./src/auth.js";
import { preferredCompactionModelId, registerCatalogModels } from "./src/catalog.js";
import {
  hasCachedCatalog,
  loadCachedCatalog,
  refreshCatalog,
  type RefreshCatalogResult,
} from "./src/dynamic-catalog.js";
import { clampMaxTokens } from "./src/protocol.js";
import { fetchUsageOverview } from "./src/quota.js";
import { autoUpdateEnabled, selfUpdate, type UpdateResult } from "./src/self-update.js";
import { streamCommandCodeGo } from "./src/stream.js";
import type {
  CommandCodeGoModel,
  ContextLike,
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
  ProviderModelConfig,
  StreamOptions,
} from "./src/types.js";
import { COMMANDCODE_BUILTIN_ID, commandCodeUsageProvider } from "./src/usage.js";
import { getCliVersion, hasCliVersionCache, refreshCliVersion } from "./src/version.js";

export const PROVIDER_ID = "commandcode-go";
export const PROVIDER_NAME = "Command Code Go";
export const PROVIDER_API = "commandcode-go";
export const GATEWAY_BASE_URL = "https://api.commandcode.ai/alpha/generate";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatCountdown(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return iso;
  if (ms <= 0) return "now";
  const minutes = Math.round(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function toProviderModelConfig(
  model: CommandCodeGoModel,
  compactionModelRef: string
): ProviderModelConfig {
  return {
    id: model.id,
    name: model.name,
    api: PROVIDER_API,
    reasoning: model.reasoning,
    thinking: model.thinking,
    thinkingLevelMap: model.thinkingLevelMap,
    input: model.input ? [...model.input] : ["text"],
    contextWindow: model.contextWindow,
    maxTokens: clampMaxTokens(model.maxTokens),
    cost: model.cost,
    compactionModel: compactionModelRef,
  };
}

function toProviderModels(models: readonly CommandCodeGoModel[]): ProviderModelConfig[] {
  const compactionModelRef = `${PROVIDER_ID}/${preferredCompactionModelId(models)}`;
  return models.map((model) => toProviderModelConfig(model, compactionModelRef));
}

function formatCatalogChanges(result: Pick<RefreshCatalogResult, "newCount" | "removedCount" | "updatedCount">): string[] {
  const changes: string[] = [];
  if (result.newCount > 0) changes.push(`+${result.newCount} new`);
  if (result.removedCount > 0) changes.push(`-${result.removedCount} removed`);
  if (result.updatedCount > 0) changes.push(`~${result.updatedCount} updated`);
  return changes;
}

function registryMatchesCatalog(ctx: ExtensionContext, models: readonly CommandCodeGoModel[]): boolean {
  const registry = ctx.modelRegistry;
  if (!registry) return true;
  if (typeof registry.getAll === "function") {
    const registeredIds = new Set(
      registry
        .getAll()
        .filter((entry) => entry.provider === PROVIDER_ID)
        .map((entry) => entry.id)
    );
    if (registeredIds.size !== models.length) return false;
    return models.every((model) => registeredIds.has(model.id));
  }
  if (typeof registry.find === "function") {
    return models.every((model) => registry.find(PROVIDER_ID, model.id) !== undefined);
  }
  return true;
}

export interface CreateProviderConfigOptions {
  refreshCatalog?: (force?: boolean) => Promise<RefreshCatalogResult>;
  consumePendingSyncModels?: () => readonly CommandCodeGoModel[] | undefined;
}

export function createProviderConfig(
  initialCatalog: readonly CommandCodeGoModel[] = loadCachedCatalog(),
  options: CreateProviderConfigOptions = {}
): ProviderConfig {
  registerCatalogModels(initialCatalog);
  const initialModels = toProviderModels(initialCatalog);
  const apiKey = resolveApiKey();
  const refresh = options.refreshCatalog ?? ((force?: boolean) => refreshCatalog(force));

  return {
    name: PROVIDER_NAME,
    baseUrl: GATEWAY_BASE_URL,
    apiKey: apiKey ?? "COMMANDCODE_API_KEY",
    api: PROVIDER_API,
    // No `usage` here: registering one synthesizes a reportable account from
    // this config's apiKey and the dashboard renders the same data twice —
    // once as "Commandcode" (the overridden built-in id below) and once as
    // "Commandcode Go". The override on the built-in id is the single source.
    streamSimple: (model: CommandCodeGoModel, context: ContextLike, streamOptions?: StreamOptions) => {
      return streamCommandCodeGo(model, context, streamOptions);
    },
    models: initialModels,
    // OMP calls fetchDynamicModels on `omp models refresh`, F5, or SQLite TTL expiry;
    // force a live fetch unless we are landing a catalog already fetched seconds ago.
    fetchDynamicModels: async () => {
      const handoff = options.consumePendingSyncModels?.();
      if (handoff && handoff.length > 0) {
        registerCatalogModels(handoff);
        return toProviderModels(handoff);
      }
      const res = await refresh(true);
      return toProviderModels(res.models);
    },
    // Pi calls refreshModels explicitly for a live catalog refresh; must not return empty.
    refreshModels: async () => {
      const res = await refresh(true);
      return toProviderModels(res.models);
    },
    oauth: {
      name: PROVIDER_NAME,
      login: async (callbacks) => {
        const raw = await callbacks.onPrompt({
          message: "Paste your Command Code Go API key (starts with user_...):",
        });
        const key = raw.trim();
        if (!key) throw new Error("No API key provided");
        return {
          refresh: key,
          access: key,
          expires: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000,
        };
      },
      refreshToken: async (credentials) => credentials,
      getApiKey: (credentials) => credentials.access,
    },
  };
}

export interface ExtensionDeps {
  loadCachedCatalog?: () => CommandCodeGoModel[];
  refreshCatalog?: (force?: boolean) => Promise<RefreshCatalogResult>;
  refreshCliVersion?: (force?: boolean) => Promise<string>;
  selfUpdate?: () => Promise<UpdateResult>;
  autoUpdateEnabled?: () => boolean;
  onBackgroundSyncComplete?: (task: Promise<void>) => void;
}

export function registerCommandCodeGoExtension(pi: ExtensionAPI, deps: ExtensionDeps = {}): void {
  const doLoadCachedCatalog = deps.loadCachedCatalog ?? (() => loadCachedCatalog());
  const doRefreshCatalog = deps.refreshCatalog ?? ((force?: boolean) => refreshCatalog(force));
  const doRefreshCliVersion = deps.refreshCliVersion ?? ((force?: boolean) => refreshCliVersion(force));
  const doSelfUpdate = deps.selfUpdate ?? (() => selfUpdate());
  const doAutoUpdateEnabled = deps.autoUpdateEnabled ?? (() => autoUpdateEnabled());

  let pendingSyncModels: readonly CommandCodeGoModel[] | undefined;
  const consumePendingSyncModels = (): readonly CommandCodeGoModel[] | undefined => {
    const models = pendingSyncModels;
    pendingSyncModels = undefined;
    return models;
  };

  const buildConfig = (models: readonly CommandCodeGoModel[]): ProviderConfig =>
    createProviderConfig(models, {
      refreshCatalog: doRefreshCatalog,
      consumePendingSyncModels,
    });

  /**
   * Pushes an updated catalog into both Pi (via `registerProvider`) and OMP
   * (via `registerProvider` + `modelRegistry.refreshDiscoverableProviders`),
   * handing off the already-fetched list so OMP updates its live `/model`
   * registry and SQLite cache without issuing a duplicate HTTP request.
   */
  const syncHostCatalog = async (
    ctx: ExtensionContext,
    models: readonly CommandCodeGoModel[]
  ): Promise<void> => {
    pi.registerProvider(PROVIDER_ID, buildConfig(models));
    if (typeof ctx.modelRegistry?.refreshDiscoverableProviders === "function") {
      pendingSyncModels = models;
      try {
        await ctx.modelRegistry.refreshDiscoverableProviders([PROVIDER_ID], "online");
      } finally {
        pendingSyncModels = undefined;
      }
    }
  };

  // Register custom provider for Command Code Go
  pi.registerProvider(PROVIDER_ID, buildConfig(doLoadCachedCatalog()));

  // Override the built-in `commandcode` usage fetcher so omp's native `/usage`
  // dashboard renders the monthly limit (built-in only shows 5h/weekly/balance).
  // Models for that id stay hidden via `disabledProviders`; only usage is overridden.
  // Set COMMANDCODE_GO_BUILTIN_USAGE=0 to leave the built-in `commandcode` usage fetcher untouched.
  if (process.env.COMMANDCODE_GO_BUILTIN_USAGE !== "0") {
    pi.registerProvider(COMMANDCODE_BUILTIN_ID, {
      usage: commandCodeUsageProvider(COMMANDCODE_BUILTIN_ID),
    });
  }

  // Status command: displays configuration and active key presence safely
  if (pi.registerCommand) {
    pi.registerCommand("commandcode-go-status", {
      description: "Show Command Code Go provider configuration and auth status",
      handler: async (_args: string, ctx: ExtensionContext) => {
        const keyPresent = hasApiKey();
        const activeModel = ctx.model?.provider === PROVIDER_ID ? ctx.model.id : "none";
        const models = doLoadCachedCatalog();
        const message = [
          `Provider: ${PROVIDER_NAME} (${PROVIDER_ID})`,
          `Gateway: ${GATEWAY_BASE_URL}`,
          `CLI version header: ${getCliVersion()}`,
          `Models available: ${models.length}`,
          `API key configured: ${keyPresent ? "Yes" : "No (set COMMANDCODE_API_KEY or command-code-go-api-keys file)"}`,
          `Active model: ${activeModel}`,
        ].join("\n");

        if (ctx.ui?.notify) {
          ctx.ui.notify(message, keyPresent ? "info" : "warning");
        } else {
          console.log(message);
        }
      },
    });

    pi.registerCommand("commandcode-go-models", {
      description: "List all models supported by Command Code Go plan",
      handler: async (_args: string, ctx: ExtensionContext) => {
        const models = doLoadCachedCatalog();
        const lines = [
          `Command Code Go Models (${models.length} available):`,
          ...models.map(
            (m) =>
              `- ${m.id} (${m.name}) | ctx: ${(m.contextWindow / 1000).toFixed(0)}k | out: ${(m.maxTokens / 1000).toFixed(0)}k | reasoning: ${m.reasoning ? "yes" : "no"}`
          ),
        ];
        const text = lines.join("\n");
        if (ctx.ui?.notify) {
          ctx.ui.notify(text, "info");
        } else {
          console.log(text);
        }
      },
    });

    pi.registerCommand("commandcode-go-quota", {
      description:
        "Show Command Code usage overview: token/run totals, credit balance, and 5h/weekly/monthly limits",
      handler: async (_args: string, ctx: ExtensionContext) => {
        if (!hasApiKey()) {
          ctx.ui?.notify("No Command Code API key configured.", "warning");
          return;
        }

        ctx.ui?.notify("Fetching Command Code usage overview...", "info");
        const overview = await fetchUsageOverview();
        if (!overview) {
          ctx.ui?.notify("Unable to retrieve usage information from Command Code.", "warning");
          return;
        }

        const { summary, quota, monthlyGrant } = overview;
        const monthDay = (iso: string) =>
          new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

        let monthlyReset: string | undefined;
        if (summary.periodStart) {
          const d = new Date(summary.periodStart);
          if (!Number.isNaN(d.getTime())) {
            d.setMonth(d.getMonth() + 1);
            monthlyReset = monthDay(d.toISOString());
          }
        }

        const pct = (used: number, cap: number) => (cap > 0 ? `${Math.round((used / cap) * 100)}%` : "0%");
        const usd = (n: number) => `$${n.toFixed(2)}`;

        const lines = [
          "Command Code Usage Overview:",
          summary.periodStart ? `Billing period: since ${monthDay(summary.periodStart)}` : undefined,
          `Total tokens: ${formatTokens(summary.totalTokens)} (in ${formatTokens(summary.totalTokensIn)} / out ${formatTokens(summary.totalTokensOut)})`,
          `Total runs: ${summary.totalRuns.toLocaleString()}${
            summary.successRate !== undefined ? ` (${Math.round(summary.successRate)}% success)` : ""
          }${summary.failedRuns > 0 ? `, ${summary.failedRuns} failed` : ""}`,
          quota?.creditsRemaining !== undefined
            ? monthlyGrant !== undefined
              ? `Credit balance: ${usd(quota.creditsRemaining)} of ${usd(monthlyGrant)} monthly credits remaining`
              : `Credit balance: ${usd(quota.creditsRemaining)} monthly credits remaining`
            : undefined,
          quota?.purchasedCredits !== undefined ? `Purchased credits: ${usd(quota.purchasedCredits)}` : undefined,
          quota?.freeCredits !== undefined ? `Free credits: ${usd(quota.freeCredits)}` : undefined,
          quota?.fiveHourWindow
            ? `5-Hour Limit: ${pct(quota.fiveHourWindow.used, quota.fiveHourWindow.cap)} (${usd(quota.fiveHourWindow.used)} of ${usd(quota.fiveHourWindow.cap)})${
                quota.fiveHourWindow.resetAt ? ` — resets in ${formatCountdown(quota.fiveHourWindow.resetAt)}` : ""
              }`
            : undefined,
          quota?.weeklyWindow
            ? `Weekly Limit: ${pct(quota.weeklyWindow.used, quota.weeklyWindow.cap)} (${usd(quota.weeklyWindow.used)} of ${usd(quota.weeklyWindow.cap)})${
                quota.weeklyWindow.resetAt ? ` — resets in ${formatCountdown(quota.weeklyWindow.resetAt)}` : ""
              }`
            : undefined,
          monthlyGrant !== undefined
            ? `Monthly Limit: ${pct(summary.totalMonthlyCredits, monthlyGrant)} (${usd(summary.totalMonthlyCredits)} of ${usd(monthlyGrant)})${
                monthlyReset ? ` — resets on ${monthlyReset}` : ""
              }`
            : summary.totalMonthlyCredits !== undefined
              ? `Monthly spend: ${usd(summary.totalMonthlyCredits)}`
              : undefined,
          quota?.belowThreshold ? "Warning: credit balance below threshold." : undefined,
        ].filter(Boolean) as string[];

        ctx.ui?.notify(lines.join("\n"), "info");
      },
    });

    pi.registerCommand("commandcode-go-refresh", {
      description: "Auto-refresh model catalog from Command Code upstream",
      handler: async (_args: string, ctx: ExtensionContext) => {
        ctx.ui?.notify("Checking for new Command Code models upstream...", "info");
        const result = await doRefreshCatalog(true);
        if (result.source === "fallback") {
          ctx.ui?.notify(
            `Could not refresh Command Code Go catalog (${result.error ?? "upstream unavailable"}). Keeping cached catalog (${result.models.length} models).`,
            "warning"
          );
          return;
        }
        await syncHostCatalog(ctx, result.models);
        const changes = formatCatalogChanges(result);
        const msg =
          changes.length > 0
            ? `Catalog updated (${changes.join(", ")}). Total catalog: ${result.models.length} models.`
            : `Catalog is up to date (${result.models.length} models available).`;
        ctx.ui?.notify(msg, "info");
      },
    });

    pi.registerCommand("commandcode-go-update", {
      description: "Pull latest plugin updates from git repository",
      handler: async (_args: string, ctx: ExtensionContext) => {
        ctx.ui?.notify("Updating plugin, CLI version, and model catalog...", "info");
        const [update, cliVersion, catalog] = await Promise.all([
          doSelfUpdate(),
          doRefreshCliVersion(true),
          doRefreshCatalog(true),
        ]);
        if (catalog.source === "live" || !registryMatchesCatalog(ctx, catalog.models)) {
          await syncHostCatalog(ctx, catalog.models);
        }
        const catalogLine =
          catalog.source === "fallback"
            ? `Catalog: ${catalog.models.length} cached models (refresh failed: ${catalog.error ?? "upstream unavailable"})`
            : `Catalog: ${catalog.models.length} models`;
        ctx.ui?.notify(
          `Plugin: ${update.detail}${update.status === "updated" ? " (run /reload to apply)" : ""}\n` +
            `Command Code CLI version: ${cliVersion}\n${catalogLine}`,
          update.status === "skipped" || catalog.source === "fallback" ? "warning" : "info"
        );
      },
    });
  }

  // Auto-bind model on session start if selected, and sync live catalog in background
  if (pi.on) {
    pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
      // Background auto-update: never blocks session start, surfaces host-sync errors cleanly.
      const backgroundTask = (async () => {
        await doRefreshCliVersion();
        const catalog = await doRefreshCatalog(false);
        const catalogChanged =
          catalog.newCount > 0 || catalog.removedCount > 0 || catalog.updatedCount > 0;
        const hostOutOfSync = !registryMatchesCatalog(ctx, catalog.models);

        if ((catalog.source === "live" && (catalogChanged || hostOutOfSync)) || (catalog.source === "cache" && hostOutOfSync)) {
          try {
            await syncHostCatalog(ctx, catalog.models);
            if (catalog.source === "live" && (catalog.newCount > 0 || catalog.removedCount > 0)) {
              const changes = formatCatalogChanges(catalog);
              ctx.ui?.notify(
                `Command Code Go catalog auto-updated (${changes.join(", ")}; ${catalog.models.length} models).`,
                "info"
              );
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            ctx.ui?.notify(`Command Code Go failed to sync updated catalog into host registry: ${detail}`, "warning");
          }
        }

        if (!doAutoUpdateEnabled()) return;
        const update = await doSelfUpdate();
        if (update.status === "updated") {
          ctx.ui?.notify(`Command Code Go plugin auto-updated (${update.detail}). Run /reload to apply.`, "info");
        }
      })().catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        ctx.ui?.notify(`Command Code Go background auto-update failed: ${detail}`, "warning");
      });
      deps.onBackgroundSyncComplete?.(backgroundTask);

      const provider = ctx.model?.provider;
      if (provider === PROVIDER_ID && ctx.model && ctx.modelRegistry && pi.setModel) {
        const registered = ctx.modelRegistry.find(provider, ctx.model.id);
        if (registered) {
          await pi.setModel(registered);
        }
      }
    });
  }
}

const COLD_START_SYNC_BUDGET_MS = 2_500;

export interface BootstrapExtensionDeps extends ExtensionDeps {
  hasCachedCatalog?: () => boolean;
  hasCliVersionCache?: () => boolean;
  startupTimeoutMs?: number;
}

/**
 * Cold-start bootstrap: when no local cache exists yet (fresh install or cache
 * schema upgrade), fetches the live upstream Go-plan catalog and latest npm CLI
 * version within a bounded startup budget before registering the provider.
 * Warm starts with an existing cache skip waiting and register immediately (0ms).
 */
export async function bootstrapExtension(
  pi: ExtensionAPI,
  deps: BootstrapExtensionDeps = {}
): Promise<void> {
  const doHasCachedCatalog = deps.hasCachedCatalog ?? (() => hasCachedCatalog());
  const doHasCliVersionCache = deps.hasCliVersionCache ?? (() => hasCliVersionCache());
  const doRefreshCatalog = deps.refreshCatalog ?? ((force?: boolean) => refreshCatalog(force));
  const doRefreshCliVersion = deps.refreshCliVersion ?? ((force?: boolean) => refreshCliVersion(force));
  const budgetMs = deps.startupTimeoutMs ?? COLD_START_SYNC_BUDGET_MS;

  const coldTasks: Promise<unknown>[] = [];
  if (!doHasCliVersionCache()) {
    coldTasks.push(doRefreshCliVersion(false).catch(() => {}));
  }
  if (!doHasCachedCatalog()) {
    coldTasks.push(doRefreshCatalog(false).catch(() => {}));
  }

  if (coldTasks.length > 0 && budgetMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(coldTasks),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  registerCommandCodeGoExtension(pi, deps);
}

export default async function (pi: ExtensionAPI): Promise<void> {
  await bootstrapExtension(pi);
}
