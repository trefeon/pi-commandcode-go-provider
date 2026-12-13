import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoUpdateEnabled } from "../src/self-update.js";
import {
  FALLBACK_CLI_VERSION,
  getCliVersion,
  hasCliVersionCache,
  hasFreshCliVersionCache,
  refreshCliVersion,
} from "../src/version.js";

const tempDirs: string[] = [];

function makeTempVersionCachePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-go-version-"));
  tempDirs.push(dir);
  return join(dir, "commandcode-go-cli-version.json");
}

afterEach(() => {
  delete process.env.COMMANDCODE_GO_AUTO_UPDATE;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cli version tracking", () => {
  test("getCliVersion is never older than the bundled fallback", () => {
    const cachePath = makeTempVersionCachePath();
    expect(hasCliVersionCache(cachePath)).toBe(false);
    expect(getCliVersion(cachePath)).toBe(FALLBACK_CLI_VERSION);
  });

  test("fetches latest npm version, persists cache, honors TTL, and ignores downgrades", async () => {
    const cachePath = makeTempVersionCachePath();
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify({ version: "9.99.1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const first = await refreshCliVersion(false, { cachePath, fetchImpl });
    expect(first).toBe("9.99.1");
    expect(calls).toBe(1);
    expect(hasCliVersionCache(cachePath)).toBe(true);
    expect(hasFreshCliVersionCache(cachePath)).toBe(true);
    expect(getCliVersion(cachePath)).toBe("9.99.1");

    // Non-forced call within 6h TTL reuses cache without fetching.
    const second = await refreshCliVersion(false, { cachePath, fetchImpl });
    expect(second).toBe("9.99.1");
    expect(calls).toBe(1);

    // Never downgrades below bundled fallback.
    const oldFetch = (async () =>
      new Response(JSON.stringify({ version: "0.0.1" }), { status: 200 })) as unknown as typeof fetch;
    const afterOld = await refreshCliVersion(true, { cachePath, fetchImpl: oldFetch });
    expect(afterOld).toBe(FALLBACK_CLI_VERSION);
  });

  test("coalesces concurrent refreshes for the same cache path into one npm request", async () => {
    const cachePath = makeTempVersionCachePath();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = (async () => {
      calls++;
      await gate;
      return new Response(JSON.stringify({ version: "8.1.2" }), { status: 200 });
    }) as unknown as typeof fetch;

    const p1 = refreshCliVersion(true, { cachePath, fetchImpl });
    const p2 = refreshCliVersion(false, { cachePath, fetchImpl });
    release();

    const [v1, v2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(v1).toBe("8.1.2");
    expect(v2).toBe("8.1.2");
  });

  test("refresh ignores malformed registry payloads and network errors", async () => {
    const cachePath = makeTempVersionCachePath();
    const before = getCliVersion(cachePath);
    const badFetch = (async () =>
      new Response(JSON.stringify({ version: "not-a-version" }))) as unknown as typeof fetch;
    expect(await refreshCliVersion(true, { cachePath, fetchImpl: badFetch })).toBe(before);

    const errFetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await refreshCliVersion(true, { cachePath, fetchImpl: errFetch })).toBe(before);
  });

  test("auto-update can be disabled via env", () => {
    expect(autoUpdateEnabled()).toBe(true);
    process.env.COMMANDCODE_GO_AUTO_UPDATE = "0";
    expect(autoUpdateEnabled()).toBe(false);
  });
});
