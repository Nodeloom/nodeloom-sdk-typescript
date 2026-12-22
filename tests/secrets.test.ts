import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api.js";
import { PassClient } from "../src/ask.js";
import { BatchProcessor } from "../src/batch-processor.js";
import { NodeLoomClient } from "../src/client.js";
import { isLoopbackUrl, resolveConfig } from "../src/config.js";
import { Transport } from "../src/transport.js";

const API_KEY = "sdk_secret_key_that_must_not_leak";
const PASS = "nlp_secret_pass_that_must_not_leak";

function shown(value: unknown): string[] {
  const out: string[] = [inspect(value, { depth: 10, showHidden: false }), JSON.stringify(value) ?? ""];
  // console.log formats with util.inspect
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  console.log(value);
  console.log("%o", value);
  out.push(...log.mock.calls.map((call) => inspect(call)));
  log.mockRestore();
  return out;
}

describe("secrets are not printed", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it("resolved config masks the API key but still reads it", () => {
    const config = resolveConfig({ apiKey: API_KEY, silent: true });
    expect(config.apiKey).toBe(API_KEY);
    for (const text of shown(config)) expect(text).not.toContain(API_KEY);
    expect(JSON.parse(JSON.stringify(config))).toMatchObject({ apiKey: "***", endpoint: "https://api.nodeloom.io" });
    expect(Object.keys(config)).not.toContain("apiKey");
  });

  it("client, batch processor and transport do not show the API key", async () => {
    const client = new NodeLoomClient({ apiKey: API_KEY, disabled: true });
    const config = resolveConfig({ apiKey: API_KEY, silent: true });
    const processor = new BatchProcessor(config);
    for (const value of [client, client.api, processor, new Transport(config)]) {
      for (const text of shown(value)) expect(text).not.toContain(API_KEY);
    }
    await processor.shutdown();
    await client.shutdown();
  });

  it("ApiClient does not show the API key", () => {
    const api = new ApiClient(API_KEY, "https://api.nodeloom.io");
    for (const text of shown(api)) expect(text).not.toContain(API_KEY);
  });

  it("PassClient does not show the pass", () => {
    const pass = new PassClient({ pass: PASS, endpoint: "https://api.nodeloom.io" });
    for (const text of shown(pass)) expect(text).not.toContain(PASS);
  });
});

describe("plain HTTP warnings", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "http://localhost:8080",
    "http://LOCALHOST",
    "http://api.localhost:8080",
    "http://127.0.0.1:3000",
    "http://[::1]:8080",
    "https://api.example.com",
  ])("does not warn for %s", (endpoint) => {
    resolveConfig({ apiKey: API_KEY, endpoint });
    new PassClient({ pass: PASS, endpoint });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    "http://api.example.com",
    "http://localhost.example.com",
    "http://example.com/localhost",
    "http://127.0.0.1.example.com",
    "http://10.0.0.5:8080",
  ])("warns for %s", (endpoint) => {
    resolveConfig({ apiKey: API_KEY, endpoint });
    new PassClient({ pass: PASS, endpoint });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain("API keys will be sent in plaintext");
    expect(warn.mock.calls[1][0]).toContain("The pass will be sent in plaintext");
    for (const call of warn.mock.calls) {
      expect(call[0]).not.toContain(API_KEY);
      expect(call[0]).not.toContain(PASS);
    }
  });

  it("warns for a plain HTTP NODELOOM_ENDPOINT", () => {
    vi.stubEnv("NODELOOM_ENDPOINT", "http://nodeloom.internal");
    try {
      new PassClient({ pass: PASS });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("only treats exact loopback hosts as local", () => {
    expect(isLoopbackUrl("http://localhost")).toBe(true);
    expect(isLoopbackUrl("http://localhost.")).toBe(true);
    expect(isLoopbackUrl("http://evil-localhost.com")).toBe(false);
    expect(isLoopbackUrl("http://user:localhost@example.com")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });
});
