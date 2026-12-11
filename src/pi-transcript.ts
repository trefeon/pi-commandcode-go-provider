/**
 * Pi 1.9.x hands a provider's `streamSimple` a *transcript* context: the system
 * prompt and the tool declarations live in `role: "system"` messages
 * (`content` + `sections` for the prompt, `toolsAdded`/`toolsRemoved` deltas for
 * tools) instead of the legacy `context.systemPrompt` / `context.tools` fields.
 *
 * Reading only the legacy fields silently dropped both: the gateway received an
 * empty system prompt and `tools: []`, so models could not call any tool (and
 * emulated calls leaked into the text as raw special-token markup).
 *
 * This mirrors `getCurrentSystemPrompt` / `getCurrentTools` from
 * `@earendil-works/pi-ai` without adding a runtime dependency on it.
 */
type Recordish = Record<string, unknown>;

function asRecord(value: unknown): Recordish | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Recordish)
    : undefined;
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

/** Replay every system message into one prompt: content first, then its sections. */
export function collectSystemPrompt(messages: readonly unknown[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    const rec = asRecord(message);
    if (!rec || rec.role !== "system") continue;
    const text = contentText(rec.content);
    if (text.length > 0) parts.push(text);
    const sections = asRecord(rec.sections);
    if (sections) {
      for (const value of Object.values(sections)) {
        if (typeof value === "string" && value.length > 0) parts.push(value);
      }
    }
  }
  return parts.join("\n\n");
}

/** A tool declaration as it appears in a Pi transcript system message. */
export type TranscriptTool = Recordish;

/** Resolve the tools in force after every transcript delta: adds then removals. */
export function collectTools(messages: readonly unknown[]): TranscriptTool[] {
  const tools = new Map<string, Recordish>();
  for (const message of messages) {
    const rec = asRecord(message);
    if (!rec || rec.role !== "system") continue;
    if (Array.isArray(rec.toolsRemoved)) {
      for (const removed of rec.toolsRemoved) {
        const name = asRecord(removed)?.name;
        if (typeof name === "string") tools.delete(name);
      }
    }
    if (Array.isArray(rec.toolsAdded)) {
      for (const added of rec.toolsAdded) {
        const tool = asRecord(added);
        if (tool && typeof tool.name === "string") tools.set(tool.name, tool);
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
export type NormalizedTranscriptContext<T> = T & {
  systemPrompt?: string;
  tools?: readonly TranscriptTool[];
};

export function normalizeTranscriptContext<T extends { messages?: readonly unknown[] }>(
  context: T
): NormalizedTranscriptContext<T> {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  const hasTranscriptSystem = messages.some((message) => asRecord(message)?.role === "system");
  if (!hasTranscriptSystem) return context;

  const tools = collectTools(messages);
  const transcriptPrompt = collectSystemPrompt(messages);
  const legacyPrompt =
    typeof (context as { systemPrompt?: unknown }).systemPrompt === "string"
      ? ((context as { systemPrompt?: string }).systemPrompt as string)
      : "";
  const systemPrompt = [legacyPrompt, transcriptPrompt].filter((part) => part.length > 0).join("\n\n");
  const legacyTools = Array.isArray((context as { tools?: unknown }).tools)
    ? ((context as { tools?: readonly Recordish[] }).tools as readonly Recordish[])
    : [];

  return {
    ...context,
    systemPrompt,
    tools: tools.length > 0 ? tools : [...legacyTools],
    messages: messages.filter((message) => {
      const role = asRecord(message)?.role;
      return role !== "system" && role !== "developer";
    }),
  } as NormalizedTranscriptContext<T>;
}
