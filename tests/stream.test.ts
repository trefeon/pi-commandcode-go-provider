import { afterEach, describe, expect, test } from "bun:test";
import { registerCatalogModels, resetCatalogRegistry, resolveModel } from "../src/catalog.js";
import { streamCommandCodeGo } from "../src/stream.js";
import type { AssistantMessageEvent, AssistantMessageLike } from "../src/types.js";

function createMockStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

afterEach(() => {
  resetCatalogRegistry();
});

describe("streamCommandCodeGo", () => {
  test("streams text and finish successfully with mock fetch", async () => {
    const mockBody = createMockStream([
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"Hello "}\n',
      '{"type":"text-delta","text":"from CommandCode Go!"}\n',
      '{"type":"text-end"}\n',
      '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":12,"outputTokens":6}}\n',
    ]);

    const mockFetch = async () =>
      new Response(mockBody, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });

    const model = resolveModel("deepseek-v4-flash");
    const stream = streamCommandCodeGo(
      model,
      {
        systemPrompt: "You are a test assistant.",
        messages: [{ role: "user", content: "Hi" }],
      },
      {
        apiKey: "mock_test_key_12345",
        fetch: mockFetch,
      }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events.length).toBeGreaterThan(0);
    const startEvent = events.find((e) => e.type === "start");
    expect(startEvent).toBeDefined();

    const deltas = events.filter((e) => e.type === "text_delta");
    expect(deltas.length).toBe(2);

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    if (doneEvent && doneEvent.type === "done") {
      expect(doneEvent.reason).toBe("stop");
      expect(doneEvent.message.usage.input).toBe(12);
      expect(doneEvent.message.usage.output).toBe(6);
      expect(doneEvent.message.content.length).toBe(1);
      expect(doneEvent.message.content[0].type).toBe("text");
      if (doneEvent.message.content[0].type === "text") {
        expect(doneEvent.message.content[0].text).toBe("Hello from CommandCode Go!");
      }
    }
  });

  test("streams thinking/reasoning content accurately", async () => {
    const mockBody = createMockStream([
      '{"type":"reasoning-start"}\n',
      '{"type":"reasoning-delta","text":"Thinking "}\n',
      '{"type":"reasoning-delta","text":"deeply..."}\n',
      '{"type":"reasoning-end"}\n',
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"Done."}\n',
      '{"type":"text-end"}\n',
      '{"type":"finish","finishReason":"stop"}\n',
    ]);

    const mockFetch = async () =>
      new Response(mockBody, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });

    const model = resolveModel("claude-sonnet-5");
    const stream = streamCommandCodeGo(
      model,
      { messages: [{ role: "user", content: "Plan this" }] },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const thinkingDelta = events.filter((e) => e.type === "thinking_delta");
    expect(thinkingDelta.length).toBe(2);

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    if (doneEvent && doneEvent.type === "done") {
      const thinkingBlock = doneEvent.message.content.find((c) => c.type === "thinking");
      expect(thinkingBlock).toBeDefined();
      if (thinkingBlock && thinkingBlock.type === "thinking") {
        expect(thinkingBlock.thinking).toBe("Thinking deeply...");
      }
    }
  });

  test("emits toolcall events and filters optional null arguments", async () => {
    const mockBody = createMockStream([
      JSON.stringify({
        type: "tool-call",
        toolCallId: "call_abc_999",
        toolName: "bash",
        input: { command: "ls -la", timeoutMs: null },
      }) + "\n",
      '{"type":"finish","finishReason":"tool_calls"}\n',
    ]);

    const mockFetch = async () =>
      new Response(mockBody, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });

    const model = resolveModel("deepseek-v4-pro");
    const stream = streamCommandCodeGo(
      model,
      {
        messages: [{ role: "user", content: "List files" }],
        tools: [
          {
            name: "bash",
            description: "Run shell command",
            parameters: {
              type: "object",
              properties: {
                command: { type: "string" },
                timeoutMs: { type: "number" },
              },
              required: ["command"],
            },
          },
        ],
      },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const toolCallEvent = events.find((e) => e.type === "toolcall_end");
    expect(toolCallEvent).toBeDefined();
    if (toolCallEvent && toolCallEvent.type === "toolcall_end") {
      expect(toolCallEvent.toolCall.id).toBe("call_abc_999");
      expect(toolCallEvent.toolCall.name).toBe("bash");
      expect(toolCallEvent.toolCall.arguments.command).toBe("ls -la");
      // Optional timeoutMs: null must be stripped!
      expect(toolCallEvent.toolCall.arguments.timeoutMs).toBeUndefined();
    }

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    if (doneEvent && doneEvent.type === "done") {
      expect(doneEvent.reason).toBe("toolUse");
    }
  });

  test("resolves upstream tool aliases and repairs their arguments", async () => {
    const mockBody = createMockStream([
      JSON.stringify({
        type: "tool-call",
        toolCallId: "call_alias_1",
        toolName: "read_file",
        input: { file_path: "a.txt" },
      }) + "\n",
      '{"type":"finish","finishReason":"tool_calls"}\n',
    ]);

    const mockFetch = async () =>
      new Response(mockBody, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });

    const model = resolveModel("deepseek-v4-pro");
    const stream = streamCommandCodeGo(
      model,
      {
        messages: [{ role: "user", content: "Open a.txt" }],
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" }, i: { type: "string" } },
              required: ["path"],
            },
          },
        ],
      },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const toolCallEvent = events.find((e) => e.type === "toolcall_end");
    expect(toolCallEvent).toBeDefined();
    if (toolCallEvent && toolCallEvent.type === "toolcall_end") {
      expect(toolCallEvent.toolCall.name).toBe("read");
      expect(toolCallEvent.toolCall.arguments.path).toBe("a.txt");
    }
  });

  test("assembles arguments from tool-input deltas when the final event omits input", async () => {
    const chunks = [
      JSON.stringify({ type: "tool-input-start", id: "call_delta_1", toolName: "bash" }) + "\n",
      JSON.stringify({ type: "tool-input-delta", id: "call_delta_1", delta: '{"' }) + "\n",
      JSON.stringify({ type: "tool-input-delta", id: "call_delta_1", delta: 'command":"echo delta"}' }) + "\n",
      JSON.stringify({ type: "tool-input-end", id: "call_delta_1" }) + "\n",
      JSON.stringify({ type: "tool-call", toolCallId: "call_delta_1", toolName: "bash" }) + "\n",
      '{"type":"finish","finishReason":"tool_calls"}\n',
    ];
    const mockBody = createMockStream(chunks);

    const mockFetch = async () =>
      new Response(mockBody, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });

    const model = resolveModel("deepseek-v4-pro");
    const stream = streamCommandCodeGo(
      model,
      {
        messages: [{ role: "user", content: "Echo" }],
        tools: [
          {
            name: "bash",
            description: "Run shell command",
            parameters: {
              type: "object",
              properties: { command: { type: "string" }, i: { type: "string" } },
              required: ["command"],
            },
          },
        ],
      },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const toolCallEvent = events.find((e) => e.type === "toolcall_end");
    expect(toolCallEvent).toBeDefined();
    if (toolCallEvent && toolCallEvent.type === "toolcall_end") {
      expect(toolCallEvent.toolCall.name).toBe("bash");
      expect(toolCallEvent.toolCall.arguments.command).toBe("echo delta");
    }
  });

  test("errors when the stream closes without a finish signal", async () => {
    const mockBody = createMockStream([
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"partial"}\n',
    ]);
    const mockFetch = async () =>
      new Response(mockBody, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    const stream = streamCommandCodeGo(
      resolveModel("deepseek-v4-pro"),
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);

    expect(events.some((e) => e.type === "done")).toBe(false);
    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    if (errorEvent && errorEvent.type === "error") {
      expect(errorEvent.error.errorMessage).toContain("without a finish event");
    }
  });

  test("errors when the provider reports a failure finish reason", async () => {
    const mockBody = createMockStream([
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"partial"}\n',
      '{"type":"finish","finishReason":"error","message":"upstream exploded"}\n',
    ]);
    const mockFetch = async () =>
      new Response(mockBody, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    const stream = streamCommandCodeGo(
      resolveModel("deepseek-v4-pro"),
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);

    expect(events.some((e) => e.type === "done")).toBe(false);
    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    if (errorEvent && errorEvent.type === "error") {
      expect(errorEvent.error.errorMessage).toBe("upstream exploded");
    }
  });

  test("treats finish-step as a completion signal", async () => {
    const mockBody = createMockStream([
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"done"}\n',
      '{"type":"finish-step","finishReason":"stop"}\n',
    ]);
    const mockFetch = async () =>
      new Response(mockBody, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    const stream = streamCommandCodeGo(
      resolveModel("deepseek-v4-pro"),
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    if (doneEvent && doneEvent.type === "done") {
      expect(doneEvent.reason).toBe("stop");
    }
  });

  test("retries once with the max_tokens ceiling named by a 400", async () => {
    const bodies: string[] = [];
    const okBody = createMockStream([
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"ok"}\n',
      '{"type":"text-end"}\n',
      '{"type":"finish","finishReason":"stop"}\n',
    ]);

    const mockFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'Invalid request error. Validation error: Too big: expected number to be <=131072 at "params.max_tokens"',
              code: "BAD_REQUEST",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(okBody, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    };

    const stream = streamCommandCodeGo(
      resolveModel("deepseek-v4.1-flash"),
      { messages: [{ role: "user", content: "Continue the session" }] },
      { apiKey: "mock_key", maxTokens: 200_000, fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(bodies.length).toBe(2);
    const first = JSON.parse(bodies[0]) as { params: { max_tokens: number } };
    const second = JSON.parse(bodies[1]) as { params: { max_tokens: number } };
    expect(first.params.max_tokens).toBe(200_000);
    expect(second.params.max_tokens).toBe(131_072);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(events.find((e) => e.type === "done")).toBeDefined();
  });

  test("normalizes cached input so the host gauge matches the gateway prompt", async () => {
    const mockBody = createMockStream([
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"ok"}\n',
      '{"type":"text-end"}\n',
      JSON.stringify({
        type: "finish",
        finishReason: "stop",
        totalUsage: {
          inputTokens: 570_477,
          outputTokens: 305,
          inputTokenDetails: { noCacheTokens: 5_000, cacheReadTokens: 565_477 },
        },
      }) + "\n",
    ]);

    const mockFetch = async () =>
      new Response(mockBody, { status: 200, headers: { "content-type": "application/x-ndjson" } });

    const model = resolveModel("deepseek-v4.1-flash");
    const stream = streamCommandCodeGo(
      model,
      { messages: [{ role: "user", content: "Long session" }] },
      { apiKey: "mock_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    if (!doneEvent || doneEvent.type !== "done") return;

    const { usage } = doneEvent.message;
    // Hosts compute prompt occupancy as input + cacheRead + cacheWrite, so the
    // whole prompt must not sit in `input` as well: 570K would render as ~105%.
    expect(usage.input + usage.cacheRead + usage.cacheWrite).toBe(570_477);
    expect(usage.contextTokens).toBe(570_477);
    expect(usage.input).toBe(5_000);
    expect(usage.cacheRead).toBe(565_477);
    expect(usage.totalTokens).toBe(570_782);

    const expectedCost =
      (5_000 / 1_000_000) * model.cost.input +
      (565_477 / 1_000_000) * model.cost.cacheRead +
      (305 / 1_000_000) * model.cost.output;
    expect(usage.cost.total).toBeCloseTo(expectedCost, 10);
  });

  test("emits error event on HTTP 401 / 403 failure without hanging", async () => {
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          error: { message: "Invalid credentials", code: "UNAUTHORIZED" },
        }),
        { status: 401, headers: { "content-type": "application/json" } }
      );

    const model = resolveModel("deepseek-v4-flash");
    const stream = streamCommandCodeGo(
      model,
      { messages: [{ role: "user", content: "Hi" }] },
      { apiKey: "bad_key", fetch: mockFetch }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    if (errorEvent && errorEvent.type === "error") {
      expect(errorEvent.error.errorMessage).toContain("401");
      expect(errorEvent.error.errorMessage).toContain("Invalid credentials");
    }
  });

  // Regression for patlux/pi-commandcode-provider#87 → PR #88 (merged):
  // timeoutMs is Pi's httpIdleTimeoutMs (default 300s). It must bound the gap
  // between chunks, not the total wall-clock duration, or long reasoning
  // generations that stream steadily get aborted at exactly timeoutMs.
  test("does not abort an actively streaming response that exceeds timeoutMs overall", async () => {
    const encoder = new TextEncoder();
    const GAP_MS = 50;
    const TIMEOUT_MS = 110;
    const lines = [
      '{"type":"text-start"}\n',
      '{"type":"text-delta","text":"a "}\n',
      '{"type":"text-delta","text":"b "}\n',
      '{"type":"text-delta","text":"c "}\n',
      '{"type":"text-delta","text":"d "}\n',
      '{"type":"text-delta","text":"e "}\n',
      '{"type":"text-end"}\n',
      '{"type":"finish","finishReason":"stop"}\n',
    ];
    let capturedSignal: AbortSignal | undefined;
    const queue = [...lines];

    // Each pull waits GAP_MS (< TIMEOUT_MS) then checks the abort signal.
    // Total stream time (8 * 50ms = 400ms) far exceeds TIMEOUT_MS.
    // Integration exception (ts-no-test-timers): this test deliberately exercises
    // real wall-clock behavior — the bug under test is a wall-clock timeout.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const delay = Promise.withResolvers<void>();
        setTimeout(delay.resolve, GAP_MS);
        await delay.promise;
        if (capturedSignal?.aborted) {
          controller.error(new Error("aborted by timeout"));
          return;
        }
        const next = queue.shift();
        if (next === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(next));
      },
    });
    const mockFetch = async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    };

    const model = resolveModel("deepseek-v4-flash");
    const stream = streamCommandCodeGo(
      model,
      { messages: [{ role: "user", content: "Stream a long answer" }] },
      { apiKey: "mock_key", fetch: mockFetch, timeoutMs: TIMEOUT_MS }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const doneEvent = events.find((e) => e.type === "done");
    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeUndefined();
    expect(doneEvent).toBeDefined();
    if (doneEvent && doneEvent.type === "done") {
      expect(doneEvent.reason).toBe("stop");
    }
  });

  // Companion: a stream that never yields a chunk must still abort, so the
  // idle timer remains a real liveness guard (not an infinite wait).
  test("aborts a stalled stream that exceeds timeoutMs between chunks", async () => {
    const TIMEOUT_MS = 60;
    let capturedSignal: AbortSignal | undefined;
    let onAbort: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // no enqueue or close: stall until the idle timer aborts, then surface
        // the rejection so parseEventStream's read can settle.
        onAbort = () => controller.error(new Error("aborted by timeout"));
      },
    });
    const mockFetch = async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      capturedSignal?.addEventListener("abort", () => onAbort?.(), { once: true });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    };
    const model = resolveModel("deepseek-v4-flash");

    const stream = streamCommandCodeGo(
      model,
      { messages: [{ role: "user", content: "Stall" }] },
      { apiKey: "mock_key", fetch: mockFetch, timeoutMs: TIMEOUT_MS }
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    if (errorEvent && errorEvent.type === "error") {
      // The mock's injected rejection message surfaces here; the real proof
      // that the idle timer fired is the aborted signal asserted below.
      expect(errorEvent.error.errorMessage).toContain("timeout");
    }
    expect(capturedSignal?.aborted).toBe(true);
  });

  test("auto-refreshes catalog and cold CLI version before sending an uncatalogued model", async () => {
    let activeVersion = "1.96.1";
    let versionRefreshes = 0;
    let catalogRefreshes = 0;
    let capturedHeaders: Record<string, string> | undefined;
    let capturedModel: string | undefined;

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      capturedHeaders = init?.headers as Record<string, string>;
      capturedModel = JSON.parse(String(init?.body)).params.model;
      return new Response(
        createMockStream([
          '{"type":"text-start"}\n',
          '{"type":"text-delta","text":"auto-resolved"}\n',
          '{"type":"text-end"}\n',
          '{"type":"finish","finishReason":"stop"}\n',
        ]),
        { status: 200, headers: { "content-type": "application/x-ndjson" } }
      );
    };

    const stream = streamCommandCodeGo(
      { id: "future-live-model" },
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "mock_key", fetch: mockFetch },
      {
        autoRefresh: true,
        getCliVersion: () => activeVersion,
        hasCliVersionCache: () => false,
        hasFreshCliVersionCache: () => false,
        refreshCliVersion: async () => {
          versionRefreshes++;
          activeVersion = "2.3.0";
          return activeVersion;
        },
        refreshCatalog: async () => {
          catalogRefreshes++;
          registerCatalogModels([
            {
              id: "future-live-model",
              wireId: "newvendor/future-live-model",
              name: "Future Live Model",
              contextWindow: 1_000_000,
              maxTokens: 200_000,
              reasoning: true,
              input: ["text"],
              toolCall: true,
              cost: { input: 0.1, output: 0.3, cacheRead: 0.01, cacheWrite: 0 },
            },
          ]);
        },
      }
    );

    const final = await stream.result();
    expect(final.stopReason).toBe("stop");
    expect(versionRefreshes).toBe(1);
    expect(catalogRefreshes).toBe(1);
    expect(capturedHeaders?.["x-command-code-version"]).toBe("2.3.0");
    expect(capturedModel).toBe("newvendor/future-live-model");
  });

  test("retries once with refreshed CLI version header on 426 outdated CLI rejection", async () => {
    let activeVersion = "1.90.0";
    const seenVersions: string[] = [];

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      seenVersions.push(headers["x-command-code-version"]);
      if (seenVersions.length === 1) {
        return new Response(JSON.stringify({ error: { message: "CLI version outdated; please upgrade" } }), {
          status: 426,
        });
      }
      return new Response(
        createMockStream([
          '{"type":"text-start"}\n',
          '{"type":"text-delta","text":"recovered"}\n',
          '{"type":"text-end"}\n',
          '{"type":"finish","finishReason":"stop"}\n',
        ]),
        { status: 200, headers: { "content-type": "application/x-ndjson" } }
      );
    };

    const stream = streamCommandCodeGo(
      resolveModel("deepseek-v4-flash"),
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "mock_key", fetch: mockFetch },
      {
        autoRefresh: true,
        getCliVersion: () => activeVersion,
        hasCliVersionCache: () => true,
        hasFreshCliVersionCache: () => true,
        refreshCliVersion: async (force) => {
          expect(force).toBe(true);
          activeVersion = "2.1.0";
          return activeVersion;
        },
      }
    );

    const final = await stream.result();
    expect(final.stopReason).toBe("stop");
    expect(seenVersions).toEqual(["1.90.0", "2.1.0"]);
  });

  test("retries once with refreshed catalog wireId on 404 unknown model error", async () => {
    registerCatalogModels([
      {
        id: "renamed-model",
        wireId: "oldvendor/renamed-model",
        name: "Renamed Model",
        contextWindow: 1_000_000,
        maxTokens: 200_000,
        reasoning: true,
        input: ["text"],
        toolCall: true,
        cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
      },
    ]);

    const seenModels: string[] = [];
    const mockFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      const modelId = JSON.parse(String(init?.body)).params.model as string;
      seenModels.push(modelId);
      if (seenModels.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Model oldvendor/renamed-model not found" } }), {
          status: 404,
        });
      }
      return new Response(
        createMockStream([
          '{"type":"text-start"}\n',
          '{"type":"text-delta","text":"fixed"}\n',
          '{"type":"text-end"}\n',
          '{"type":"finish","finishReason":"stop"}\n',
        ]),
        { status: 200, headers: { "content-type": "application/x-ndjson" } }
      );
    };

    const stream = streamCommandCodeGo(
      { id: "renamed-model" },
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "mock_key", fetch: mockFetch },
      {
        autoRefresh: true,
        getCliVersion: () => "1.96.1",
        hasCliVersionCache: () => true,
        hasFreshCliVersionCache: () => true,
        refreshCatalog: async (force) => {
          expect(force).toBe(true);
          registerCatalogModels([
            {
              id: "renamed-model",
              wireId: "newvendor/renamed-model",
              name: "Renamed Model",
              contextWindow: 1_000_000,
              maxTokens: 200_000,
              reasoning: true,
              input: ["text"],
              toolCall: true,
              cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
            },
          ]);
        },
      }
    );

    const final = await stream.result();
    expect(final.stopReason).toBe("stop");
    expect(seenModels).toEqual(["oldvendor/renamed-model", "newvendor/renamed-model"]);
  });

  test("honors AbortSignal during pre-flight refresh and does not double-refresh on 404 after pre-flight", async () => {
    // 1) Abort during stalled pre-flight refresh resolves immediately with error
    const ac = new AbortController();
    let fetchCalled = false;
    const abortStream = streamCommandCodeGo(
      { id: "never-resolves-model" },
      { messages: [{ role: "user", content: "hi" }] },
      {
        apiKey: "mock_key",
        signal: ac.signal,
        fetch: async () => {
          fetchCalled = true;
          return new Response("", { status: 200 });
        },
      },
      {
        autoRefresh: true,
        hasCliVersionCache: () => true,
        hasFreshCliVersionCache: () => true,
        refreshCatalog: () => new Promise(() => {}),
      }
    );
    queueMicrotask(() => ac.abort(new Error("caller cancelled")));
    const aborted = await abortStream.result();
    expect(aborted.stopReason).toBe("error");
    expect(aborted.errorMessage).toContain("caller cancelled");
    expect(fetchCalled).toBe(false);

    // 2) Unknown model pre-flight already forced a catalog refresh -> 404 does not refresh a second time
    let catalogRefreshes = 0;
    const notFoundStream = streamCommandCodeGo(
      { id: "nonexistent-typo-model" },
      { messages: [{ role: "user", content: "hi" }] },
      {
        apiKey: "mock_key",
        fetch: async () =>
          new Response(JSON.stringify({ error: { message: "Model nonexistent-typo-model not found" } }), {
            status: 404,
          }),
      },
      {
        autoRefresh: true,
        hasCliVersionCache: () => true,
        hasFreshCliVersionCache: () => true,
        refreshCatalog: async () => {
          catalogRefreshes++;
        },
      }
    );
    const failed = await notFoundStream.result();
    expect(failed.stopReason).toBe("error");
    expect(catalogRefreshes).toBe(1);
  });
});
