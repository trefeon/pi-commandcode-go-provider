import { describe, expect, test } from "bun:test";
import {
  collectSystemPrompt,
  collectTools,
  normalizeTranscriptContext,
} from "../src/pi-transcript.js";
import { resolveModel } from "../src/catalog.js";
import { streamCommandCodeGo } from "../src/stream.js";

function tool(name: string) {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: {}, required: [] },
  };
}

function createMockStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("normalizeTranscriptContext", () => {
  test("resolves the prompt from content and sections, and tools from transcript deltas", () => {
    const messages = [
      {
        role: "system",
        content: "",
        sections: { rules: "Be terse." },
        toolsAdded: [tool("read"), tool("bash")],
        timestamp: 0,
      },
      { role: "user", content: "hi" },
      {
        role: "system",
        content: "Later guidance.",
        toolsRemoved: [tool("bash")],
        toolsAdded: [tool("grep")],
        timestamp: 1,
      },
    ];

    expect(collectSystemPrompt(messages)).toBe("Be terse.\n\nLater guidance.");
    expect(collectTools(messages).map((entry) => entry.name)).toEqual(["read", "grep"]);
  });

  test("folds a transcript context into systemPrompt and tools, dropping system turns", () => {
    const context = {
      messages: [
        { role: "system", content: "You are Pi.", toolsAdded: [tool("read")], timestamp: 0 },
        { role: "user", content: "hi" },
      ],
    };

    const normalized = normalizeTranscriptContext(context);
    expect(normalized.systemPrompt).toBe("You are Pi.");
    expect(normalized.tools?.map((entry) => String(entry.name))).toEqual(["read"]);
    expect(normalized.messages.map((message: { role: string }) => message.role)).toEqual(["user"]);
  });

  test("leaves a legacy context untouched", () => {
    const legacy = {
      systemPrompt: "You are helpful.",
      tools: [tool("read")],
      messages: [{ role: "user", content: "hi" }],
    };

    expect(normalizeTranscriptContext(legacy)).toBe(legacy);
  });

  test("keeps legacy prompt and tools when the transcript has no system message", () => {
    const context = {
      systemPrompt: "You are helpful.",
      tools: [tool("read")],
      messages: [{ role: "user", content: "hi" }],
    };

    const normalized = normalizeTranscriptContext(context);
    expect(normalized.systemPrompt).toBe("You are helpful.");
    expect(normalized.tools).toEqual([tool("read")]);
  });

  test("sends the transcript prompt and tools to the gateway", async () => {
    let requestBody: Record<string, any> | undefined;
    const mockFetch = async (_url: unknown, init?: { body?: unknown }) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        createMockStream([
          '{"type":"text-start"}\n',
          '{"type":"text-delta","text":"ok"}\n',
          '{"type":"text-end"}\n',
          '{"type":"finish","finishReason":"stop"}\n',
        ]),
        { status: 200, headers: { "content-type": "application/x-ndjson" } }
      );
    };

    const stream = streamCommandCodeGo(
      resolveModel("deepseek-v4-flash"),
      {
        messages: [
          {
            role: "system",
            content: "You are Pi.",
            sections: { rules: "Never guess." },
            toolsAdded: [tool("read")],
            timestamp: 0,
          },
          { role: "user", content: "hi" },
        ],
      } as never,
      { apiKey: "mock_test_key_12345", fetch: mockFetch as never }
    );

    for await (const _event of stream) {
      // drain
    }

    expect(requestBody).toBeDefined();
    const params = requestBody?.params;
    expect(params?.system).toContain("You are Pi.");
    expect(params?.system).toContain("Never guess.");
    expect(params?.tools?.map((entry: { name: string }) => entry.name)).toEqual(["read"]);
    expect(params?.messages?.some((message: { role: string }) => message.role === "system")).toBe(false);
    expect(params?.messages?.at(-1)?.content).toBe("hi");
  });
});
