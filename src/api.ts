/**
 * REST API client for NodeLoom.
 *
 * SDK tokens can read, run guardrail checks and stop things.
 * They cannot change anything else, so an agent that is taken over cannot lift
 * its own limits. Use the NodeLoom app for changes.
 */

import type { AgentControlPayload, ControlRegistry } from "./control.js";

// Trailing-slash stripping via a linear scan. The regex /\/+$/ would work
// but CodeQL's polynomial-ReDoS check flags it (endpoint is technically a
// string input to the function). A single-pass slice is equivalent and
// avoids the static-analysis noise.
function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--;
  return end === s.length ? s : s.slice(0, end);
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  params?: Record<string, string | number>;
}

export interface ApiErrorResponse {
  error: string;
}

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly response?: unknown,
  ) {
    super(`API error ${statusCode}: ${message}`);
    this.name = "ApiError";
  }
}

export class ApiClient {
  private readonly endpoint: string;
  // An ES private field: never shown by console.log, util.inspect or JSON.stringify.
  readonly #apiKey: string;
  private readonly controlRegistry: ControlRegistry | null;
  private readonly requestTimeoutMs: number;

  constructor(
    apiKey: string,
    endpoint: string = "https://api.nodeloom.io",
    controlRegistry: ControlRegistry | null = null,
    requestTimeoutMs: number = 30_000,
  ) {
    this.#apiKey = apiKey;
    this.endpoint = stripTrailingSlashes(endpoint);
    this.controlRegistry = controlRegistry;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  /**
   * Make an authenticated API request.
   *
   * @param path - API path (e.g., "/api/credentials")
   * @param options - Request options (method, body, params)
   * @returns Parsed JSON response
   * @throws {ApiError} If the request fails with a non-2xx status code
   */
  async request<T = unknown>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    const { method = "GET", body, params } = options;

    let url = `${this.endpoint}${path}`;
    if (params) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        searchParams.set(key, String(value));
      }
      url += `?${searchParams.toString()}`;
    }

    const response = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.#apiKey}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      let errorBody: unknown;
      try {
        errorBody = await response.json();
      } catch {
        errorBody = undefined;
      }
      const message =
        errorBody && typeof errorBody === "object" && "error" in errorBody
          ? String((errorBody as ApiErrorResponse).error)
          : response.statusText;
      throw new ApiError(response.status, message, errorBody);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json() as Promise<T>;
  }

  // ── Execution Operations ─────────────────────────────────────

  /** List the agent runs of a team, or of one of its agents. The runs are in `content`. */
  async listExecutions(
    teamId: string,
    page = 0,
    size = 20,
    agentId?: string,
  ): Promise<unknown> {
    const params: Record<string, string | number> = { page, size };
    if (agentId) params.agentId = agentId;
    return this.request(`/api/executions/team/${encodeURIComponent(teamId)}`, { params });
  }

  /** Get one agent run with its steps. */
  async getExecution(executionId: string): Promise<unknown> {
    return this.request(`/api/executions/${encodeURIComponent(executionId)}`);
  }

  // ── Credential Operations ────────────────────────────────────

  /** List the stored keys of a team. The keys themselves are never returned. */
  async listCredentials(teamId: string): Promise<unknown[]> {
    return this.request<unknown[]>("/api/credentials", {
      params: { teamId },
    });
  }

  // ── Guardrail Operations ────────────────────────────────────

  /**
   * Run guardrail checks on text content.
   *
   * @param teamId - Team UUID. Pass empty string for SDK-token callers — the
   *     backend infers the team from the token. Required for session-auth.
   * @param text - Text to evaluate.
   * @param options - Check configuration (detectors, agentName, etc.).
   */
  async checkGuardrails(
    teamId: string,
    text: string,
    options: {
      detectPromptInjection?: boolean;
      redactPii?: boolean;
      filterContent?: boolean;
      applyCustomRules?: boolean;
      detectSemanticManipulation?: boolean;
      onViolation?: "BLOCKED" | "WARNED" | "LOGGED";
      /**
       * SDK agent name. Required to get a guardrail session id, which agents
       * with required guardrails need.
       */
      agentName?: string;
      [key: string]: unknown;
    } = {},
  ): Promise<{
    passed: boolean;
    violations: Array<{
      type: string;
      severity: string;
      action: string;
      message: string;
      confidence: number;
      details: Record<string, unknown>;
    }>;
    redactedContent: string;
    checks: Array<{
      type: string;
      passed: boolean;
      violationsFound: number;
      durationMs: number;
    }>;
    guardrailSessionId?: string | null;
  }> {
    // SDK-token callers can pass empty teamId; the backend infers from the token.
    const params: Record<string, string | number> | undefined = teamId ? { teamId } : undefined;
    const response = await this.request<{
      passed: boolean;
      violations: Array<{
        type: string;
        severity: string;
        action: string;
        message: string;
        confidence: number;
        details: Record<string, unknown>;
      }>;
      redactedContent: string;
      checks: Array<{
        type: string;
        passed: boolean;
        violationsFound: number;
        durationMs: number;
      }>;
      guardrailSessionId?: string | null;
    }>("/api/guardrails/check", {
      method: "POST",
      params,
      body: { text, ...options },
    });

    if (this.controlRegistry && options.agentName && response?.guardrailSessionId) {
      const cached = this.controlRegistry.get(options.agentName);
      this.controlRegistry.recordGuardrailSession(
        options.agentName,
        response.guardrailSessionId,
        cached.guardrailSessionTtlSeconds || 300,
      );
    }
    return response;
  }


  // ── Cost Operations ──────────────────────────────────────

  /**
   * Get the cost summary of the team, or of one agent. Times are ISO 8601 with
   * a time zone, for example `2026-01-01T00:00:00Z`.
   */
  async getCosts(options?: { from?: string; to?: string; agentId?: string }): Promise<unknown> {
    const params: Record<string, string> = {};
    if (options?.from) params.from = options.from;
    if (options?.to) params.to = options.to;
    if (options?.agentId) params.agentId = options.agentId;
    return this.request("/api/sdk/v1/costs", { params });
  }

  // ── Agent Guardrails ──────────────────────────────────────

  /** Get the current guardrail configuration (read-only). Change it in the NodeLoom app. */
  async getGuardrailConfig(agentName: string): Promise<unknown> {
    return this.request(`/api/sdk/v1/agents/${encodeURIComponent(agentName)}/guardrails`);
  }

  // ── Remote Control (kill switch) ──────────────────────────────

  /**
   * Fetch the current remote-control payload for an agent. When the client was
   * built with a {@link ControlRegistry}, the response is also merged into the
   * registry so subsequent traces immediately observe the latest halt state.
   */
  async getAgentControl(agentName: string): Promise<AgentControlPayload> {
    const response = await this.request<AgentControlPayload>(
      `/api/sdk/v1/agents/${encodeURIComponent(agentName)}/control`,
    );
    if (this.controlRegistry) {
      this.controlRegistry.updateFromPayload(response);
    }
    return response;
  }

  // ── Metrics Operations ───────────────────────────────────

  /** Get custom metrics, summed up. Times as in {@link getCosts}. */
  async getMetrics(options?: { name?: string; from?: string; to?: string }): Promise<unknown> {
    const params: Record<string, string> = {};
    if (options?.name) params.name = options.name;
    if (options?.from) params.from = options.from;
    if (options?.to) params.to = options.to;
    return this.request("/api/sdk/v1/metrics", { params });
  }

  // ── Key Firewall ─────────────────────────────────────────

  /** List the passes of a team with their limits and what they spent. */
  async listPasses(teamId: string): Promise<unknown[]> {
    return this.request<unknown[]>(`/api/gateway/team/${encodeURIComponent(teamId)}/passes`);
  }

  /**
   * Stop a pass at once. Answers that are still running are cut off. Only a
   * team admin can start it again, in the NodeLoom app.
   */
  async stopPass(teamId: string, passId: string, reason?: string): Promise<unknown> {
    return this.request(
      `/api/gateway/team/${encodeURIComponent(teamId)}/passes/${encodeURIComponent(passId)}/stop`,
      { method: "POST", body: reason ? { reason } : {} },
    );
  }

  /** List calls made with passes, newest first. */
  async listRequests(
    teamId: string,
    options: {
      passId?: string;
      outcome?: "ALLOWED" | "BLOCKED" | "WAITING" | "FAILED" | "CUT_OFF";
      page?: number;
      size?: number;
    } = {},
  ): Promise<{ items: unknown[]; total: number; page: number; size: number }> {
    const params: Record<string, string | number> = {
      page: options.page ?? 0,
      size: options.size ?? 50,
    };
    if (options.passId) params.passId = options.passId;
    if (options.outcome) params.outcome = options.outcome;
    return this.request(`/api/gateway/team/${encodeURIComponent(teamId)}/requests`, { params });
  }
}
