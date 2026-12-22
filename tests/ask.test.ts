import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, ask, PassClient } from "../src/index.js";

const ID = "0b9f0c5e-0000-4000-8000-000000000001";
const answer = (status: string, more = {}) => [200, JSON.stringify({ id: ID, status, message: "", comment: null, ...more })] as const;

describe("ask", () => {
  let server: Server;
  let answers: (readonly [number, string])[];
  let asked: { method?: string; url?: string; auth?: string; body: any }[];

  beforeEach(async () => {
    answers = [];
    asked = [];
    server = createServer((request, response) => {
      let text = "";
      request.on("data", (part) => (text += part)).on("end", () => {
        asked.push({ method: request.method, url: request.url, auth: request.headers.authorization, body: text ? JSON.parse(text) : null });
        const [status, body] = answers.shift()!;
        response.writeHead(status, status === 302 ? { Location: "/elsewhere" } : {}).end(body);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    vi.stubEnv("NODELOOM_PASS", "nlp_test");
    vi.stubEnv("NODELOOM_ENDPOINT", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const wait = globalThis.setTimeout;
    // Only the pauses between two tries, not the timers fetch sets for itself
    vi.stubGlobal("setTimeout", (run: () => void, ms: number, ...rest: unknown[]) => wait(run, rest.length > 0 ? ms : 0, ...rest));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server.closeAllConnections();
    server.close();
  });

  it("waits for the person and says yes", async () => {
    answers = [answer("waiting"), answer("waiting"), answer("approved", { comment: "Fine" })];
    expect(await ask("send_payment", { amount: 4200 })).toEqual({ approved: true, status: "approved", message: "", comment: "Fine", id: ID });
    expect(asked[0]).toMatchObject({ method: "POST", url: "/gw/ask", auth: "Bearer nlp_test", body: { action: "send_payment", details: { amount: 4200 } } });
    expect(asked[0].body.key).toHaveLength(36);
    expect(asked[1]).toMatchObject({ method: "GET", url: `/gw/ask/${ID}?wait=45` });
  });

  it.each(["refused", "expired"])("does not take %s for a yes", async (status) => {
    answers = [answer(status)];
    expect(await ask("send_payment")).toMatchObject({ approved: false, status });
  });

  it("stops waiting after the timeout", async () => {
    answers = [answer("waiting")];
    expect(await ask("send_payment", {}, { timeoutMs: 0 })).toMatchObject({ approved: false, status: "waiting" });
    expect(asked).toHaveLength(1);
  });

  it("asks again with the same key after a problem, and every question is its own", async () => {
    answers = [[503, "{}"], [429, "{}"], answer("approved"), answer("approved")];
    await ask("send_payment");
    expect(new Set(asked.map((call) => call.body.key)).size).toBe(1);
    await ask("send_payment");
    expect(asked[3].body.key).not.toBe(asked[0].body.key);
  });

  it("uses the key it was given", async () => {
    answers = [answer("approved")];
    await ask("send_payment", {}, { key: "order-7" });
    expect(asked[0].body.key).toBe("order-7");
  });

  it.each([[403, '{"error":{"message":"This pass was stopped."}}'], [200, '{"status":"sure"}'], [200, "<html>"], [200, '{"status":"waiting"}'], [302, ""]] as const)(
    "throws on %i %s",
    async (status, body) => {
      answers = [[status, body]];
      const problem = await ask("send_payment").catch((error) => error);
      expect(problem).toBeInstanceOf(ApiError);
      if (status === 403) expect(problem.message).toContain("This pass was stopped.");
      expect(asked).toHaveLength(1);
    },
  );

  it("throws when NodeLoom can't be reached", async () => {
    await expect(new PassClient({ endpoint: "http://127.0.0.1:1" }).ask("send_payment")).rejects.toThrow();
  });

  it("can be stopped", async () => {
    const stop = new AbortController();
    stop.abort(new Error("enough"));
    await expect(ask("send_payment", {}, { signal: stop.signal })).rejects.toThrow("enough");
    expect(asked).toHaveLength(0);
  });

  it("keeps a strange id from the server as one part of the follow-up address", async () => {
    answers = [answer("waiting", { id: "a/../b?c=1#d" }), answer("approved")];
    await ask("send_payment");
    expect(asked[1]).toMatchObject({ method: "GET", url: "/gw/ask/a%2F..%2Fb%3Fc%3D1%23d?wait=45" });
  });

  it.each([".", ".."])("does not follow the id %s", async (id) => {
    answers = [answer("waiting", { id })];
    await expect(ask("send_payment")).rejects.toBeInstanceOf(ApiError);
    expect(asked).toHaveLength(1);
  });

  it("needs a pass", async () => {
    vi.stubEnv("NODELOOM_PASS", "");
    await expect(ask("send_payment")).rejects.toThrow("NODELOOM_PASS");
  });
});
