/**
 * Ask before doing something, such as sending a payment. The rules of your
 * team answer at once, or a person is asked in NodeLoom or Slack. Anything
 * other than a clear yes is not a yes: problems throw an error.
 */

import { randomUUID } from "node:crypto";
import { ApiError } from "./api.js";
import { DEFAULT_ENDPOINT, stripTrailingSlashes, warnIfPlainHttp } from "./config.js";

export interface Answer {
  /** True only for a clear yes. */
  approved: boolean;
  /** "expired": nobody decided in time. "waiting": your `timeoutMs` ran out first. */
  status: "approved" | "refused" | "waiting" | "expired";
  message: string;
  /** What the person wrote, if anything. */
  comment: string | null;
  id: string | null;
}

export interface AskOptions {
  /**
   * Names this one question. Asking again with the same key returns to it
   * instead of asking a second time, for example after a restart. Made up for
   * you when left out.
   */
  key?: string;
  /** How long to wait for a person. Without it, waits until somebody decides or the request expires. */
  timeoutMs?: number;
  /** Stops waiting. */
  signal?: AbortSignal;
}

const STATUSES: unknown[] = ["approved", "refused", "waiting", "expired"];
// The server holds a question open this long, so an answer arrives at once.
const WAIT_SECONDS = 45;
const REQUEST_TIMEOUT_MS = 75_000;
const ASK_ATTEMPTS = 4;
// A person may take hours, and the server may restart meanwhile.
const FOLLOW_ATTEMPTS = 10;
const LONGEST_PAUSE_MS = 30_000;

/** Asks with a pass (`nlp_...`). Without arguments it reads NODELOOM_PASS and NODELOOM_ENDPOINT. */
export class PassClient {
  // An ES private field: never shown by console.log, util.inspect or JSON.stringify.
  readonly #token: string;
  private readonly url: string;

  constructor(options: { pass?: string; endpoint?: string } = {}) {
    const token = options.pass || process.env.NODELOOM_PASS;
    if (!token) throw new Error("Set NODELOOM_PASS to a pass from NodeLoom, or hand it to PassClient.");
    this.#token = token;
    const endpoint = stripTrailingSlashes(options.endpoint || process.env.NODELOOM_ENDPOINT || DEFAULT_ENDPOINT);
    warnIfPlainHttp(endpoint, "The pass");
    this.url = `${endpoint}/gw/ask`;
  }

  /**
   * Ask whether something may be done, and wait for the answer.
   *
   * @param action - A name like "send_payment". Rules for it start with "app/".
   * @param details - What the person should know, and what policies look at.
   * @throws {ApiError} The question was not accepted, for example because the pass was stopped.
   */
  async ask(action: string, details: Record<string, unknown> = {}, options: AskOptions = {}): Promise<Answer> {
    const { key, timeoutMs, signal } = options;
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
    const body = JSON.stringify({ action, details, key: key || randomUUID() });
    let answer = await this.send(this.url, { method: "POST", body }, ASK_ATTEMPTS, signal);
    while (answer.status === "waiting") {
      const left = (deadline - performance.now()) / 1000;
      if (left <= 0) return answer;
      const started = performance.now();
      const wait = Math.min(WAIT_SECONDS, Math.max(1, Math.floor(left)));
      answer = await this.send(`${this.url}/${pathSegment(answer.id!)}?wait=${wait}`, { method: "GET" }, FOLLOW_ATTEMPTS, signal);
      // The server did not hold the question open
      if (answer.status === "waiting" && performance.now() - started < 1000) await pause(1000, signal);
    }
    return answer;
  }

  private async send(url: string, request: RequestInit, attempts: number, signal?: AbortSignal): Promise<Answer> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          ...request,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#token}` },
          redirect: "manual",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        const found: unknown = await response.text().then(parse);
        if (response.status === 200) return read(found);
        throw new ApiError(response.status, problem(found) ?? (response.statusText || "The question was not accepted."), found);
      } catch (error) {
        const final = error instanceof ApiError && error.statusCode !== 429 && error.statusCode < 500;
        if (final || signal?.aborted || attempt === attempts) throw error;
      }
      await pause(Math.min(LONGEST_PAUSE_MS, 1000 * 2 ** (attempt - 1)), signal);
    }
  }
}

/**
 * Ask with the pass in NODELOOM_PASS. See {@link PassClient.ask}.
 *
 * @example
 * ```ts
 * const answer = await ask("send_payment", { amount: 4200, recipient: "ACME" });
 * if (answer.approved) await sendPayment(4200, "ACME");
 * ```
 */
export async function ask(action: string, details: Record<string, unknown> = {}, options: AskOptions = {}): Promise<Answer> {
  return new PassClient().ask(action, details, options);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function read(found: unknown): Answer {
  const answer = (found ?? {}) as Partial<Answer>;
  if (!STATUSES.includes(answer.status) || (answer.status === "waiting" && typeof answer.id !== "string")) {
    throw new ApiError(200, "This is not an answer from NodeLoom. Check NODELOOM_ENDPOINT.", found);
  }
  return {
    approved: answer.status === "approved",
    status: answer.status!,
    message: answer.message ?? "",
    comment: answer.comment ?? null,
    id: answer.id ?? null,
  };
}

// The id comes from the server; it must stay one path segment of the follow-up URL.
function pathSegment(id: string): string {
  if (id === "" || id === "." || id === "..") {
    throw new ApiError(200, "This is not an answer from NodeLoom. Check NODELOOM_ENDPOINT.", { id });
  }
  return encodeURIComponent(id);
}

function problem(found: unknown): string | undefined {
  const error = (found as { error?: unknown } | undefined)?.error;
  const message = typeof error === "object" ? (error as { message?: unknown } | null)?.message : error;
  return typeof message === "string" ? message : undefined;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}
