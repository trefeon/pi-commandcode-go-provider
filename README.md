# pi-commandcode-go-provider

Custom provider extension for **Oh My Pi (OMP)** and **Pi coding agent** that connects to the **Command Code Go plan ($1/mo)**.

---

## Background & Problem

Command Code accounts fall into two categories:
1. **Provider API ($15/mo Provider plan, GOAT, Pro, Max):** Uses documented inference endpoints (`/provider/v1/messages`, `/provider/v1/chat/completions`, `/provider/v1/responses`).
2. **Command Code Go plan ($1/mo):** Has **no Provider API entitlement**. If called against `/provider/v1/`, upstream rejects requests with `403 upgrade_required`. Existing plugins (such as `pi-commandcode-provider`) intentionally halt on this error and do not fallback to internal endpoints.

Command Code Go instead communicates via Command Code's internal CLI gateway:
- **Endpoint:** `POST https://api.commandcode.ai/alpha/generate`
- **Protocol:** Line-delimited JSON (NDJSON) streaming
- **Headers:** `x-command-code-version: <latest>` (auto-tracked at runtime from npm `command-code`), `x-cli-environment: production`, `user-agent: cli`

This extension implements that wire protocol directly, allowing OMP and Pi to use the live Go-plan model catalog ([commandcode.ai/docs/plans/go](https://commandcode.ai/docs/plans/go)) with full tool calling, reasoning/thinking, and streaming support.

---

## Quick Install (One-Liner)

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/trefeon/pi-commandcode-go-provider/main/scripts/install.ps1 | iex
```

### Linux / macOS / Git Bash
```bash
curl -fsSL https://raw.githubusercontent.com/trefeon/pi-commandcode-go-provider/main/scripts/install.sh | bash
```

### Manual Installation
Clone the repository into your OMP extensions folder:
```bash
git clone https://github.com/trefeon/pi-commandcode-go-provider.git ~/.omp/agent/extensions/pi-commandcode-go-provider
```
Then create `~/.omp/agent/extensions/commandcode-go.ts`:
```typescript
import extension from "./pi-commandcode-go-provider/index.ts";
export default extension;
```

---

## Fully Automatic Model Catalog & CLI Version Tracking

Both the Go-plan model catalog (`GET https://api.commandcode.ai/provider/v1/models?view=client`, matching [commandcode.ai/docs/plans/go](https://commandcode.ai/docs/plans/go) 1:1 with visible `minimumPlan=individual-go` rows only) and the `x-command-code-version` header (latest `command-code` on npm) stay up to date **automatically at runtime** with no scheduled repo bot required:

1. **Cold-Start Live Bootstrap:** On a fresh install (no local cache yet), extension startup fetches the live Go-plan catalog and latest npm CLI version within a bounded 2.5s budget before registering the provider, falling back smoothly to the bundled offline seed (`src/generated-catalog.ts`) if offline.
2. **Background Sync on Session Start:** Every session start refreshes the CLI version header (6h cache) and Go-plan catalog (6h cache) in the background, pushing added, updated, or pruned models straight into the host's live model registry (`registerProvider` + OMP's `refreshDiscoverableProviders`) without requiring a restart, and fast-forwards git checkouts (skipped if dirty; set `COMMANDCODE_GO_AUTO_UPDATE=0` to disable git pull).
3. **Request-Time Self-Healing:** If a request targets a newly launched model not yet in cache, the provider automatically refreshes the live catalog before sending. If the gateway ever rejects a stale CLI version header or renamed wire model ID, the provider refreshes from npm / upstream and retries once automatically.
4. **Host-Driven & Manual Refresh:** OMP (`omp models refresh`, F5 in `/model`, or SQLite TTL expiry) invokes `fetchDynamicModels`, and Pi invokes `refreshModels`. Inside a session, run `/commandcode-go-refresh` or `/commandcode-go-update` to force an immediate live sync.

---

## Coexistence with OMP's built-in `commandcode` provider

This extension registers its own provider id `commandcode-go` (API `commandcode-go`), so models, `/model` refs, and streaming never touch the built-in `commandcode` provider (`/provider/v1/*`, Provider-plan keys). The only shared surface is `/usage`: by default the plugin overrides the built-in `commandcode` usage fetcher to add the monthly limit. Set `COMMANDCODE_GO_BUILTIN_USAGE=0` to leave the built-in fetcher untouched. API-key lookup reads the same `COMMANDCODE_API_KEY` sources, so one key serves both.

---

## Authentication

The provider automatically searches for your API key in the following precedence order:
1. Explicit `--api-key` or stream options passed by host
2. Environment variable: `COMMANDCODE_API_KEY`
3. Environment variable: `COMMAND_CODE_API_KEY`
4. Local fixture file: `command-code-go-api-keys` (in current working directory or plugin directory)
5. `~/.commandcode/auth.json`
6. `~/.pi/agent/auth.json`
7. `~/.omp/agent/auth.json`

---

## Usage

Reference models with the `commandcode-go/` provider prefix:

```bash
# Non-interactive command
omp --model commandcode-go/deepseek-v4.1-flash -p "Explain goroutine scheduling"

# Reasoning models with effort level
omp --model commandcode-go/gpt-6-luna --thinking=high "Review this architecture"

# Fast coding
omp --model commandcode-go/kimi-k2.7-code
```

### Extension Commands

Inside an OMP / Pi interactive session:
- `/commandcode-go-status` - Displays gateway URL, CLI version header, API key status, model count, and active model.
- `/commandcode-go-models` - Lists every Go-plan model with context window, output cap, and reasoning support.
- `/commandcode-go-quota` - Studio-style usage overview: billing-period token/run totals, credit balance (monthly/purchased/free), and 5-hour/weekly/monthly limit percentages with reset times.
- `/commandcode-go-refresh` - Forces an immediate upstream catalog refresh and updates `/model` live in the current session.
- `/commandcode-go-update` - Pulls plugin git updates, refreshes the `command-code` CLI version header, and refreshes the live model catalog together.

### Native `/usage` Dashboard

The extension overrides omp's built-in `commandcode` usage fetcher, so the native `/usage` dashboard (TUI overlay and `omp usage`) renders the full per-account limit set for Command Code: 5-hour, weekly, and **monthly** (spend vs. the $10.00 credit grant, reset = billing-period start + 1 month). The built-in fetcher never calls `/alpha/usage/summary`, so the monthly row was missing. Model registration for the built-in id stays disabled via `disabledProviders`; only the usage section is overridden (`cacheVersion: 3` keeps the two report caches separate).

---

## Supported Models

Every visible Go-plan model listed on [commandcode.ai/docs/plans/go](https://commandcode.ai/docs/plans/go) is discovered automatically at runtime and cached in your agent config directory (`~/.omp/agent/commandcode-go-catalog.json` or `~/.pi/agent/commandcode-go-catalog.json`).

- Run `/commandcode-go-models` or `omp models commandcode-go` to inspect the live catalog.
- Vendor-prefixed aliases (e.g. `deepseek/deepseek-v4.1-flash`, `moonshotai/Kimi-K2.7-Code`) and upstream aliases (e.g. `minimax/minimax-m3.1-flash-preview`) are accepted and normalized to the exact upstream wire ID.
- Models above the Go plan (Claude, GPT-5.x Pro/Max, Gemini, etc.) are filtered out, so the picker only shows runnable models.
- Model rows declare their effort ladders without baking a default level: a new session's starting effort comes from your selector suffix (e.g. `commandcode-go/deepseek-v4.1-flash:max` in `modelRoles`) or the host `defaultThinkingLevel`.

---

## Protocol Compatibility (OMP & Pi)

- **Wire protocol:** `/alpha/generate` NDJSON stream with the official CLI headers (`x-command-code-version` auto-tracked from npm `command-code`, `x-cli-environment: production`, `user-agent: cli`).
- **Pi 1.9+ transcript context:** Reads system prompts (`role: "system"` content and keyed `sections` patches) and tool declarations (`toolsAdded` / `toolsRemoved` deltas) from Pi 1.9+ transcripts while keeping OMP and legacy Pi `systemPrompt` / `tools` contexts untouched.
- **Tool schemas:** Sent verbatim as `input_schema`, matching official CLI `toWireTools` with no injected nullability hints.
- **Tool inputs:** Official-CLI parity (`coerceToolInput`): single-element array unwrap, JSON-string parse, bare-string root wrapping, plus smashed-key repair for reasoning models.
- **Tool results:** Accepts OMP's `role: "toolResult"`, Pi's `role: "tool"`, and any message carrying a `toolCallId`, emitting one wire `tool` turn per result with the original call id and tool name.
- **Stream parsing:** Text and reasoning deltas, `tool-call` frames, usage totals, finish reasons, and mid-stream error events.
- **Usage accounting:** Upstream `inputTokens` is the whole prompt, cache hits included (`noCacheTokens + cacheReadTokens + cacheWriteTokens`). `usage.input` carries only the uncached remainder and `usage.contextTokens` the full prompt, matching the host convention (`input + cacheRead + cacheWrite`).
- **Idle timeout:** `timeoutMs` (Pi's `httpIdleTimeoutMs`, default 300s) bounds the gap between stream chunks, not total generation time. The timer re-arms on every raw chunk so long reasoning turns are not cut off while genuinely stalled streams still abort.
- **Output budget:** `max_tokens` uses each model's upstream declared cap, clamped to the gateway ceiling (200,000). If upstream ever reports a lower cap in a 400, the request retries once with that value.
- **Compaction:** Every registered model carries a `compactionModel` reference resolved dynamically from the active catalog by `preferredCompactionModelId(models)` at the compaction workload (500K in / 8K out): 1M+ window required, free/stealth-preview rows excluded, then cheapest tier-aware cost using upstream `contextTiers`.

---

## Testing

```bash
bun test
bun run typecheck
```

Unit tests use mock stream, catalog, and registry responders and do not make live network calls. To optionally refresh the bundled offline fallback seed (`src/generated-catalog.ts`) against live upstream, run `bun run catalog:generate`.
