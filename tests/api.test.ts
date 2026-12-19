import { describe, it, expect, vi, beforeEach } from "vitest";
import { ApiClient, ApiError } from "../src/api.js";

describe("ApiClient", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("strips trailing slash from endpoint", () => {
      const client = new ApiClient("sdk_test", "https://example.com/");
      // Access private field for testing
      expect((client as any).endpoint).toBe("https://example.com");
    });

    it("strips multiple trailing slashes", () => {
      // The non-regex implementation must still collapse ///// at the end.
      const client = new ApiClient("sdk_test", "https://example.com/////");
      expect((client as any).endpoint).toBe("https://example.com");
    });

    it("leaves interior slashes alone", () => {
      const client = new ApiClient("sdk_test", "https://example.com/api/v2/");
      expect((client as any).endpoint).toBe("https://example.com/api/v2");
    });

    it("uses default endpoint", () => {
      const client = new ApiClient("sdk_test");
      expect((client as any).endpoint).toBe("https://api.nodeloom.io");
    });
  });

  describe("request", () => {
    it("sends GET request with auth header", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([{ id: "wf-1" }]),
      });
      vi.stubGlobal("fetch", mockFetch);

      const client = new ApiClient("sdk_mykey");
      const result = await client.request("/api/credentials", {
        params: { teamId: "t1" },
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.nodeloom.io/api/credentials?teamId=t1",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: "Bearer sdk_mykey",
          }),
        }),
      );
      expect(result).toEqual([{ id: "wf-1" }]);
    });

    it("sends POST request with body", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: "ex-1" }),
      });
      vi.stubGlobal("fetch", mockFetch);

      const client = new ApiClient("sdk_test");
      await client.request("/api/guardrails/check", {
        method: "POST",
        body: { input: "hello" },
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ input: "hello" }),
        }),
      );
    });

    it("returns undefined for 204 responses", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: true,
        status: 204,
      }));

      const client = new ApiClient("sdk_test");
      const result = await client.request("/api/some/resource", { method: "DELETE" });
      expect(result).toBeUndefined();
    });

    it("throws ApiError on non-2xx response", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        json: () => Promise.resolve({ error: "Access denied" }),
      }));

      const client = new ApiClient("sdk_test");
      await expect(client.request("/api/credentials")).rejects.toThrow(ApiError);

      try {
        await client.request("/api/credentials");
      } catch (e) {
        expect((e as ApiError).statusCode).toBe(403);
        expect((e as ApiError).message).toContain("Access denied");
      }
    });

    it("handles non-JSON error responses", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        json: () => Promise.reject(new Error("not json")),
      }));

      const client = new ApiClient("sdk_test");
      await expect(client.request("/api/credentials")).rejects.toThrow(ApiError);
    });
  });

  describe("convenience methods", () => {
    let client: ApiClient;
    let mockFetch: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      });
      vi.stubGlobal("fetch", mockFetch);
      client = new ApiClient("sdk_test");
    });

    it.each<[string, (c: ApiClient) => Promise<unknown>, string, string, unknown?]>([
      ["listExecutions", (c) => c.listExecutions("team/1"), "GET", "/api/executions/team/team%2F1?page=0&size=20"],
      ["listExecutions of an agent", (c) => c.listExecutions("t", 0, 20, "a"), "GET", "/api/executions/team/t?page=0&size=20&agentId=a"],
      ["getExecution", (c) => c.getExecution("e 1"), "GET", "/api/executions/e%201"],
      ["listCredentials", (c) => c.listCredentials("t"), "GET", "/api/credentials?teamId=t"],
      ["getCosts", (c) => c.getCosts({ from: "f", agentId: "a" }), "GET", "/api/sdk/v1/costs?from=f&agentId=a"],
      ["getMetrics", (c) => c.getMetrics({ name: "m" }), "GET", "/api/sdk/v1/metrics?name=m"],
      ["getGuardrailConfig", (c) => c.getGuardrailConfig("my agent"), "GET", "/api/sdk/v1/agents/my%20agent/guardrails"],
      ["getAgentControl", (c) => c.getAgentControl("my agent"), "GET", "/api/sdk/v1/agents/my%20agent/control"],
      ["listPasses", (c) => c.listPasses("t"), "GET", "/api/gateway/team/t/passes"],
      ["stopPass", (c) => c.stopPass("t", "p", "leaked"), "POST", "/api/gateway/team/t/passes/p/stop", { reason: "leaked" }],
      ["stopPass without a reason", (c) => c.stopPass("t", "p"), "POST", "/api/gateway/team/t/passes/p/stop", {}],
      ["listRequests", (c) => c.listRequests("t", { passId: "p", outcome: "BLOCKED" }), "GET", "/api/gateway/team/t/requests?page=0&size=50&passId=p&outcome=BLOCKED"],
    ])("%s sends exactly what the backend expects", async (_name, call, method, path, body) => {
      await call(client);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, options] = mockFetch.mock.calls[0];
      expect(url).toBe("https://api.nodeloom.io" + path);
      expect(options.method).toBe(method);
      expect(options.body).toBe(body === undefined ? undefined : JSON.stringify(body));
    });

    it("only reads, checks and stops, since API tokens can do nothing else", () => {
      const names = Object.getOwnPropertyNames(ApiClient.prototype);
      expect(names.filter((n) => !/^(constructor|request|list|get|checkGuardrails|stopPass)/.test(n))).toEqual([]);
    });
  });
});

describe("NodeLoomClient.api", () => {
  it("returns an ApiClient instance", async () => {
    const { NodeLoomClient } = await import("../src/client.js");
    const client = new NodeLoomClient({ apiKey: "sdk_test", disabled: true });
    expect(client.api).toBeInstanceOf(ApiClient);
  });

  it("caches the ApiClient instance", async () => {
    const { NodeLoomClient } = await import("../src/client.js");
    const client = new NodeLoomClient({ apiKey: "sdk_test", disabled: true });
    expect(client.api).toBe(client.api);
  });
});
