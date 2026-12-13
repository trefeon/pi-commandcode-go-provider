/**
 * Pi 1.9.x+ hands a provider's `streamSimple` a *transcript* context: the system
 * prompt and the tool declarations live in `role: "system"` messages
 * (`content` + keyed `sections` patches for the prompt, `toolsAdded`/`toolsRemoved`
 * deltas for tools) instead of the legacy `context.systemPrompt` / `context.tools` fields.
 *
 * Reading only the legacy fields silently dropped both: the gateway received an
 * empty system prompt and `tools: []`, so models could not call any tool (and
 * emulated calls leaked into the text as raw special-token markup).
 *
 * This mirrors `getCurrentSystemPrompt` / `getCurrentTools` from
 * `@earendil-works/pi-ai` without adding a runtime dependency on it.
 */
import { isRecord, type ToolLike } from "./types.js";

type Recordish = Record<string, unknown>;

function asRecord(value: unknown): Recordish | undefined {
  return isRecord(value) ? value : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => asRecord(block))
    .filter((block): block is Recordish => block !== undefined && block.type === "text")
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

function normalizeLegacyPrompt(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      .join("\n\n");
  }
  return "";
}

/**
 * Replay every system message into one prompt: all `content` parts in order,
 * followed by active `sections` patched by name (`null` deletes a section).
 */
export function collectSystemPrompt(messages: readonly unknown[]): string {
  const contentParts: string[] = [];
  const sections = new Map<string, string>();
  for (const message of messages) {
    const rec = asRecord(message);
    if (!rec || rec.role !== "system") continue;
    const text = contentText(rec.content);
    if (text.length > 0) contentParts.push(text);
    const rawSections = asRecord(rec.sections);
    if (rawSections) {
      for (const [name, value] of Object.entries(rawSections)) {
        if (value === null) {
          sections.delete(name);
        } else if (typeof value === "string") {
          sections.set(name, value);
        }
      }
    }
  }
  const parts = [...contentParts];
  for (const value of sections.values()) {
    if (value.length > 0) parts.push(value);
  }
  return parts.join("\n\n");
}

/** A tool declaration as it appears in a Pi transcript system message. */
export type TranscriptTool = ToolLike & Recordish;

/** Resolve the tools in force after every transcript delta: removals then additions. */
export function collectTools(messages: readonly unknown[]): TranscriptTool[] {
  const tools = new Map<string, TranscriptTool>();
  for (const message of messages) {
    const rec = asRecord(message);
    if (!rec || rec.role !== "system") continue;
    if (Array.isArray(rec.toolsRemoved)) {
      for (const removed of rec.toolsRemoved) {
        const name = typeof removed === "string" ? removed : asRecord(removed)?.name;
        if (typeof name === "string") tools.delete(name);
      }
    }
    if (Array.isArray(rec.toolsAdded)) {
      for (const added of rec.toolsAdded) {
        const tool = asRecord(added);
        if (tool && typeof tool.name === "string") {
          tools.set(tool.name, tool as TranscriptTool);
        }
      }
    }
  }
  return [...tools.values()];
}

/**
 * Returns a context carrying `systemPrompt` and `tools` for hosts that deliver them
 * in the transcript. Legacy hosts (OMP and older Pi builds) are returned untouched.
 * System messages are stripped from `messages` because `buildRequest` folds the
 * prompt from `systemPrompt`; keeping them would duplicate the leading prompt.
 */
export type NormalizedTranscriptContext<T> = Omit<T, "systemPrompt" | "tools"> & {
  systemPrompt?: string | string[];
  tools?: readonly TranscriptTool[];
};

export function normalizeTranscriptContext<T extends { messages?: readonly unknown[] }>(
  context: T
): NormalizedTranscriptContext<T> {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  const hasTranscriptSystem = messages.some((message) => asRecord(message)?.role === "system");
  if (!hasTranscriptSystem) return context as unknown as NormalizedTranscriptContext<T>;

  const hasToolDeltas = messages.some((message) => {
    const rec = asRecord(message);
    return rec?.role === "system" && (Array.isArray(rec.toolsAdded) || Array.isArray(rec.toolsRemoved));
  });
  const tools = collectTools(messages);
  const transcriptPrompt = collectSystemPrompt(messages);
  const legacyPrompt = normalizeLegacyPrompt((context as { systemPrompt?: unknown }).systemPrompt);
  const systemPrompt = [legacyPrompt, transcriptPrompt].filter((part) => part.length > 0).join("\n\n");
  const legacyTools = Array.isArray((context as { tools?: unknown }).tools)
    ? ((context as { tools?: readonly TranscriptTool[] }).tools as readonly TranscriptTool[])
    : [];

  return {
    ...context,
    systemPrompt,
    tools: hasToolDeltas ? tools : [...legacyTools],
    messages: messages.filter((message) => asRecord(message)?.role !== "system"),
  } as NormalizedTranscriptContext<T>;
}
