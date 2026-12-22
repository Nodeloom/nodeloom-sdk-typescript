# NodeLoom TypeScript SDK

[NodeLoom](https://nodeloom.io) is a firewall for AI agents. It limits what they may spend and do, keeps your provider keys out of their reach, and asks a person before something important happens.

You do not need this SDK to use a pass: any OpenAI or Claude client works (see [Use a pass](#use-a-pass)). The SDK adds four things:

- **Ask a person**: one line before a payment or a delete, and your app goes on or stops
- **Agent activity**: see each agent run, its model calls, tool calls and token usage in NodeLoom
- **Guardrail checks**: check text for prompt injection, personal data and your own rules
- **Remote stop**: an agent you stop in NodeLoom can no longer start new runs

## Features

- Fire-and-forget telemetry that never blocks your application
- Automatic batching and retry with exponential backoff
- Full TypeScript support with strict types
- Built-in integrations for LangChain and Claude Managed Agents
- Dual output: ESM and CommonJS
- Bounded in-memory queue prevents unbounded memory growth
- Zero hard runtime dependencies

## Requirements

- Node.js 20+

## Installation

```bash
npm install @nodeloom/sdk
```

## Quick Start

```typescript
import { NodeLoomClient, SpanType } from "@nodeloom/sdk";

const client = new NodeLoomClient({
  apiKey: "sdk_your_api_key",
});

const trace = client.trace("my-agent", {
  input: { query: "What is NodeLoom?" },
});

const span = trace.span("openai-call", SpanType.LLM);
span.setInput({ messages: [{ role: "user", content: "What is NodeLoom?" }] });
span.setOutput({ text: "NodeLoom is a firewall for AI agents." });
span.setTokenUsage({ promptTokens: 15, completionTokens: 20, model: "gpt-5.6-terra" });
span.end();

trace.end("success", {
  output: { response: "NodeLoom is a firewall for AI agents." },
});

await client.shutdown();
```

## Use a pass

Create a pass in NodeLoom, then change the key and the address in the client you already use. Nothing else changes, and the real key never reaches your app.

```typescript
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

const openai = new OpenAI({
  baseURL: "https://api.nodeloom.io/gw/openai/v1",
  apiKey: "nlp_your_pass",
});
const claude = new Anthropic({
  baseURL: "https://api.nodeloom.io/gw/anthropic",
  apiKey: "nlp_your_pass",
});
```

| Provider | Address |
|----------|---------|
| OpenAI | `https://api.nodeloom.io/gw/openai/v1` |
| Claude | `https://api.nodeloom.io/gw/anthropic` |

If you host NodeLoom yourself, use your own address instead of `https://api.nodeloom.io`. A pass (`nlp_...`) is for model and tool calls. The SDK itself uses an API token (`sdk_...`).

## Ask a person

Give your app a pass and set two variables: `NODELOOM_PASS`, and `NODELOOM_ENDPOINT` if you host NodeLoom yourself.

```typescript
import { ask } from "@nodeloom/sdk"; // reads NODELOOM_PASS and NODELOOM_ENDPOINT

const answer = await ask("send_payment", { amount: 4200, recipient: "ACME" });
if (answer.approved) await sendPayment(4200, "ACME");
```

The rules and policies of your team answer at once, or a person decides in NodeLoom or Slack, and sees every detail you send. The call waits until then. Without a decision the request expires after 24 hours.

Only `approved` means yes. The status can also be `refused` or `expired`, and problems such as a stopped pass raise an error. Rules for an action start with `app/`, like `app/send_payment`.

Each call is a question of its own. If your app may restart while it waits, set `{ key: "invoice-1093" }` as the third argument: asking again with the same key and details returns to the first question. `timeoutMs` limits how long you wait, and asking again with the same key picks the question up later.

`new PassClient({ pass, endpoint })` takes the pass and the address from your code instead.

## Traces and Spans

A **trace** represents a single end-to-end agent execution. A **span** represents a unit of work within a trace.

### Span Types

| Type | Description |
|------|-------------|
| `SpanType.LLM` | Language model call |
| `SpanType.Tool` | Tool or function invocation |
| `SpanType.Retrieval` | Vector search or data retrieval |
| `SpanType.Chain` | Pipeline or chain of steps |
| `SpanType.Agent` | Sub-agent invocation |
| `SpanType.Custom` | User-defined operation |

### Nested Spans

```typescript
const parentSpan = trace.span("agent-step", SpanType.Agent);
const childSpan = parentSpan.span("llm-call", SpanType.LLM);
childSpan.setOutput({ response: "..." });
childSpan.setTokenUsage({ promptTokens: 10, completionTokens: 20, model: "gpt-5.6-terra" });
childSpan.end();
parentSpan.end();
```

### Custom Metrics

```typescript
client.metric("answer_seconds", 1.8, { unit: "s", tags: { region: "eu" } });
```

### Error Handling

```typescript
span.setError("Connection timeout");
span.end(); // status is automatically set to "error"

trace.end("error", { error: "Agent failed" });
```

### Trace Options

```typescript
const trace = client.trace("my-agent", {
  input: { query: "hello" },
  metadata: { userId: "user-123" },
  agentVersion: "1.0.0",
  environment: "production",
});
```

## LangChain Integration

```typescript
import { NodeLoomClient } from "@nodeloom/sdk";
import { NodeLoomCallbackHandler } from "@nodeloom/sdk/integrations/langchain";

const client = new NodeLoomClient({ apiKey: "sdk_your_api_key" });
const handler = new NodeLoomCallbackHandler(client);

const result = await chain.invoke(input, { callbacks: [handler] });

await client.shutdown();
```

The callback handler automatically instruments LLM calls, chain runs, tool invocations, and retriever queries with proper parent-child span relationships.

Requires `@langchain/core` >= 0.1.0 as an optional peer dependency.

## Guardrail Checks

```typescript
// The team is taken from your API token, so the first argument can stay empty.
const result = await client.api.checkGuardrails("", userInput, {
  detectPromptInjection: true,
  redactPii: true,
  agentName: "my-agent",
});
if (!result.passed) {
  // do not send the text to the model
}
```

The check runs on the text you send. It does not look at anything you do not pass to it.

## Remote Stop

When someone stops an agent, or the whole team, in NodeLoom, the SDK learns about it with the next batch of activity or within 60 seconds, and throws `AgentHaltedError` when the agent starts a new trace:

```typescript
import { AgentHaltedError } from "@nodeloom/sdk";

try {
  const trace = client.trace("my-agent");
  // ...
} catch (error) {
  if (error instanceof AgentHaltedError) console.log("Stopped:", error.message);
  else throw error;
}
```

A program that has just started does not know about an earlier stop until its first batch. Call `await client.api.getAgentControl("my-agent")` first if that matters.

The stop works only if your code lets it, and the SDK keeps the last answer it got. If NodeLoom can't be reached, the SDK treats the agent as not stopped, so it keeps running. Passes are different: NodeLoom checks them on its own servers, so a stopped pass is refused even then.

This stops agents that use the SDK to start their runs. To cut off model access no matter what the agent does, stop its pass. New calls are refused at once, and answers that are still running are cut off within seconds. The API token needs the Operator role for this:

```typescript
await client.api.stopPass(teamId, passId, "Key may have leaked");
```

## API Access

`client.api` reads data from NodeLoom: agent runs, passes, calls, costs, metrics and stored keys (names only, never the key). An API token can read, run guardrail checks, report activity, and stop agents and passes. It cannot change anything else, so an agent that is taken over cannot lift its own limits. Make changes in the NodeLoom app.

## Configuration

```typescript
const client = new NodeLoomClient({
  apiKey: "sdk_your_api_key",      // required
  endpoint: "https://api.nodeloom.io", // default
  maxBatchSize: 100,               // events per batch
  flushIntervalMs: 5000,           // ms between flushes
  maxQueueSize: 10000,             // max queued events
  maxRetries: 3,                   // retry attempts
  disabled: false,                 // set true to disable
});
```

| Parameter | Default | Description |
|-----------|---------|-------------|
| `apiKey` | *required* | SDK API key (starts with `sdk_`) |
| `endpoint` | `https://api.nodeloom.io` | NodeLoom API base URL |
| `maxBatchSize` | `100` | Max events per batch |
| `flushIntervalMs` | `5000` | Milliseconds between automatic flushes |
| `maxQueueSize` | `10000` | Max queued events before dropping |
| `maxRetries` | `3` | Retry attempts for failed requests |
| `controlPollIntervalMs` | `60000` | Milliseconds between checks for a remote stop, 0 to turn them off |
| `disabled` | `false` | Set to `true` to disable telemetry |

## Development

```bash
npm install
npm run build      # Build ESM + CJS
npm test           # Run tests
npm run test:watch # Watch mode
npm run lint       # Type check
```

## License

MIT
