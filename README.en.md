# @dawn-studio/ai-cache

**[繁體中文](README.md) | [English](README.en.md)**

KV-cached AI streaming + period spend budget guard for Dawn Studio apps. Zero dependencies, edge-safe (WebCrypto only). Extracted from Numerology's battle-tested AI layer.

**Design principle:** zero-config defaults that just work, and *every* setting exposed — nothing is hardcoded that a reasonable app would want to change.

## Install

```bash
npm i @dawn-studio/ai-cache
```

## What's inside

### 1. Response cache (`cache.ts`)

Deterministic AI generations (same input + same config → same response) are cached in KV, so repeated questions cost **zero**. Only complete, successful responses are ever written.

```ts
import { prepareCachedStream, streamToPrimedResponse } from "@dawn-studio/ai-cache";

// In your route handler (Cloudflare Workers example):
const result = await prepareCachedStream(
  env.AI_BUDGET_KV,                       // any { get, put } — injected, never env-coupled
  {
    provider: "workers-ai",
    promptHash: await sha256hex(systemPrompt), // prompt version — change prompt → new key
    inputHash,                                // canonical input hash
    extra: { locale, section },               // any other output-changing dimensions
  },
  () => myProvider.textStream({ ... }),  // lazy — only called on cache MISS
);

if ("hit" in result) return result.hit; // Response with `X-Cache: HIT`

// Miss: wait for the first chunk (or failure) BEFORE returning headers, then stream:
const response = await streamToPrimedResponse(result.miss.stream);
result.miss.armPersistence((p) => ctx.waitUntil(p));   // writes on success only
return response; // `X-Cache: MISS`
```

Rules baked in:
- Cache key = `sha256` of the stable-serialized parts — bump the key prefix to invalidate everything at once.
- The stream is tee'd: however many listeners attach, the inner stream gets exactly one (every chunk accumulated exactly once).
- KV read failure → miss; write failure → swallowed; empty/failed generations → never cached. The cache never breaks a response.
- Don't use this for chat / conversational calls (hit rate ≈ 0).

### Deliberate re-run

When the user explicitly hits regenerate / retry, they want a *different* result — not the cached one. Pass `forceRefresh: true` to skip the KV read; the fresh generation flows through the normal miss path and **overwrites** the cached entry:

```ts
const result = await prepareCachedStream(
  env.AI_BUDGET_KV,
  { provider: "workers-ai", promptHash, inputHash },
  () => myProvider.textStream({ ... }),
  { forceRefresh: true }, // user asked for a fresh take
);
```

### 2. Budget guard (`budget.ts`)

Workers AI has no native spending cap — this enforces one at the application layer. Every call checks the period-to-date (UTC) neuron total in KV before running, and refuses with `BudgetExceededError` at the cap. The error message carries the stable `AI_BUDGET_EXCEEDED:` marker (downstream classifiers map it → HTTP 429).

```ts
import { checkBudget, recordUsage } from "@dawn-studio/ai-cache";

await checkBudget(env.AI_BUDGET_KV); // throws BudgetExceededError at the cap
const out = await runWorkersAi(...); // your call
await recordUsage(env.AI_BUDGET_KV, out.usage.neurons);
```

Defaults: **$2/month** cap, $0.011/1K neurons, `ai-budget:` key prefix, zh-Hant refusal copy — everything configurable via `BudgetOptions` (see [Options → BudgetOptions](#budgetoptions)).

Mixed-model apps: pass `recordUsage(kv, { neurons, model }, opts)` — each call is normalized to reference neurons at the base rate, so **one cap covers all models** (a 2×-priced model burns the cap 2× faster). Plain `recordUsage(kv, neurons)` still works. `rateForModel(opts, model)` and `usdForNeurons(neurons, opts, model)` are exported for your own cost math; `budgetPeriodKey(opts, date)` gives the current period's KV key (month keys are unchanged from v0.4.x, so existing counters keep working).

Conservative accounting: every neuron counts (including any free tier), so set the cap under the free allowance and the bill stays $0. KV is eventually consistent, so concurrent requests can slightly overshoot — acceptable for a spend guard.

### 3. `sha256hex` (`hash.ts`)

WebCrypto SHA-256 hex — the primitive behind cache keys and input hashes.

### 4. Live model list (`models.ts`)

An app never ships its own list of model names: a copied list goes stale and offers models that fail. Ask the provider, and when that fails show its own words (conv-697).

```ts
import { listModels, ModelListError } from "@dawn-studio/ai-cache";

try {
	return Response.json({ models: await listModels("groq", { apiKey }) }); // [{ id, name, free?, reasoning? }]
} catch (e) {
	const { message, needsKey } = e as ModelListError; // "Invalid API Key (HTTP 401)" — the key is cut out
	console.warn(`[models] groq: ${message}`);
	return Response.json({ models: [], error: message, needsKey }, { status: 424 });
}
```

Knows `workers-ai` (Cloudflare's catalog, no token), `openai`, `anthropic`, `gemini`, `groq`, `openrouter`, `xai`, `glm`, `pollinations`; any other OpenAI-compatible endpoint through `baseUrl`. It never returns a built-in list: a fallback is the app's choice, and must be shown as one, next to the error.

## Options

Every setting is an option; zero-config defaults are unchanged. Each default is exported as a frozen object that the library itself reads, so read or spread it instead of copying literals:

```ts
import { DEFAULT_BUDGET_OPTIONS, checkBudget } from "@dawn-studio/ai-cache";

await checkBudget(env.AI_BUDGET_KV, {
	...DEFAULT_BUDGET_OPTIONS,
	usdPerMonth: 5,
	message: ({ period, usdCap }) => `AI budget for this ${period} ($${usdCap}) is used up. Try again later.`,
});
```

### CacheOptions

`prepareCachedStream(kv, parts, makeStream, opts)` — defaults in `DEFAULT_CACHE_OPTIONS`.

| option | default | why |
|---|---|---|
| `prefix` | `"aicache:2:"` (`DEFAULT_CACHE_PREFIX`) | key namespace; bump it to invalidate every old entry at once |
| `ttlSeconds` | `7776000` (90 days, `DEFAULT_CACHE_TTL_SECONDS`) | cached generations are deterministic, so a long TTL is safe |
| `forceRefresh` | `false` | `true` when the user deliberately re-runs: skip the read, overwrite the entry |
| `hitHeaders` | `DEFAULT_HIT_HEADERS`: `Content-Type: text/plain; charset=utf-8`, `Cache-Control: public, max-age=86400`, `X-Cache: HIT` | merged over the defaults: add CORS, change max-age per route |
| `shouldCache` | `defaultShouldCache`: non-blank text | write filter on the complete text; return `false` to skip refusals, too-short or invalid output. A throwing filter skips the write. Failed streams are never cached regardless |
| `onCacheHit` / `onCacheMiss` / `onCacheWrite` | none | observability hooks; a throwing hook never breaks the response |

### BudgetOptions

`checkBudget` / `recordUsage` / `budgetPeriodKey` — defaults in `DEFAULT_BUDGET_OPTIONS`.

| option | default | why |
|---|---|---|
| `usdPerMonth` | `2` (`DEFAULT_BUDGET_USD_PER_MONTH`) | hard cap in USD for the period (name kept for back-compat; applies to any `period`) |
| `usdPer1kNeurons` | `0.011` (`DEFAULT_USD_PER_1K_NEURONS`) | Workers AI base price; fallback when a model has no `rates` entry |
| `rates` | `{}` | per-model price table, e.g. `{ "m2m100-1.2b": 0.022 }` (case-insensitive) — one cap covers mixed models |
| `period` | `"month"` (`DEFAULT_BUDGET_PERIOD`) | `"month"` (UTC calendar), `"week"` (Monday UTC start) or `"day"` (UTC date) |
| `keyPrefix` | `"ai-budget:"` | KV key namespace for the period counter |
| `message` | `defaultBudgetMessage` (zh-Hant: `本月 AI 用量已達上限…`) | refusal copy in your app's language; receives `{ period, usdCap, usedNeurons }`. The library always prefixes `AI_BUDGET_EXCEEDED:` (`BUDGET_EXCEEDED_MARKER`), so classifiers keep mapping it to 429; a throwing `message` falls back to the default copy |

### StreamResponseOptions

`streamToResponse(stream, opts)` and `streamToPrimedResponse(stream, opts)` — defaults in `DEFAULT_STREAM_RESPONSE_OPTIONS`.

| option | default | why |
|---|---|---|
| `headers` | `STREAM_HEADERS`: `Content-Type: text/plain; charset=utf-8`, `Cache-Control: no-store`, `X-Accel-Buffering: no` | merged over the defaults; `no-store` + no proxy buffering keep the stream progressive |
| `status` | `200` | HTTP status of the streaming response |
| `firstChunkTimeoutMs` | `20000` | primed only: how long to wait for the first token before rejecting, so a stuck provider becomes a proper error. The older positional form `streamToPrimedResponse(stream, timeoutMs, opts)` still works and wins over this |

### StreamPostOptions

`streamPost(url, body, onText, opts)` (client side) — defaults in `DEFAULT_STREAM_POST_OPTIONS`.

| option | default | why |
|---|---|---|
| `throttleMs` | `80` | minimum ms between `onText` calls, so long responses don't O(n²) a markdown re-parse |
| `method` | `"POST"` | HTTP method |
| `headers` | `Content-Type: application/json` | extra request headers merged over the default; `fetchInit.headers` wins over these |
| `signal` | none | `AbortSignal` to cancel the request |
| `fetchInit` | none | any other `fetch` init (e.g. `credentials`) |

### ListModelsOptions

`listModels(provider, opts)` — defaults in `DEFAULT_LIST_MODELS_OPTIONS`.

| option | default | why |
|---|---|---|
| `apiKey` | none | sent only to that provider, in a header |
| `baseUrl` | the provider's own (`MODEL_LIST_URLS`) | another OpenAI-compatible endpoint |
| `headers` | none | extra headers, e.g. an access token of a private endpoint |
| `timeoutMs` | `8000` | how long to wait for the list |
| `chatOnly` | `true` | leave out embedding, speech, image and moderation models |
| `fetch` | `globalThis.fetch` | injected in tests |

## API

| Export | Description |
|---|---|
| `prepareCachedStream(kv, parts, makeStream, opts?)` | HIT → `Response`; MISS → tee'd stream + `armPersistence`. Never throws on KV faults. `opts`: [CacheOptions](#cacheoptions). |
| `streamToPrimedResponse(stream, opts?)` (or `(stream, timeoutMs, opts?)`) | Waits for the first chunk (or failure) before returning the `Response`; replays the primed chunk so the body is complete. Provider failures surface as rejections — the caller returns a proper JSON error instead of a truncated stream. `opts`: [StreamResponseOptions](#streamresponseoptions). |
| `streamToResponse(stream, opts?)` | Immediate streaming `Response` (no priming). `opts`: `headers`, `status`. |
| `streamPost(url, body, onText, opts?)` | **Client-side.** POST JSON and stream the text back; `onText` gets the *cumulative* full text, throttled (default 80ms) so long responses don't O(n²) your markdown re-parse. Final call always delivers the complete text. Throws the server's `{ error }` on non-OK. `opts`: [StreamPostOptions](#streampostoptions). |
| `aiCacheKey(parts, prefix?)` | Stable cache key. |
| `teeTextStream(inner)` | Fan-out wrapper; inner gets exactly one text listener. |
| `checkBudget(kv, opts?, now?)` | Pre-call guard; throws `BudgetExceededError` at cap. |
| `recordUsage(kv, neurons \| { neurons, model }, opts?, now?)` | Post-call accounting; returns new total. With `model` + `opts.rates`, usage is normalized to reference neurons. |
| `budgetPeriodKey(opts?, now?)` | `"<prefix>YYYY-MM"` (month) / `"<prefix>week:YYYY-MM-DD"` (Monday UTC) / `"<prefix>day:YYYY-MM-DD"` on UTC boundaries. |
| `budgetMonthKey(opts?, now?)` | Kept for back-compat; identical to `budgetPeriodKey` with `period: "month"`. |
| `rateForModel(opts?, model?)` | USD per 1K neurons for a model (rates table → base fallback). |
| `usdForNeurons(neurons, opts?, model?)` | USD cost of a neuron count. |
| `BudgetExceededError` | Carries `usedNeurons` + `period`; message keeps the `AI_BUDGET_EXCEEDED:` marker. |
| `sha256hex(text)` | SHA-256 hex via WebCrypto. |
| `DEFAULT_CACHE_OPTIONS`, `DEFAULT_BUDGET_OPTIONS`, `DEFAULT_STREAM_RESPONSE_OPTIONS`, `DEFAULT_STREAM_POST_OPTIONS` | Frozen option defaults (see [Options](#options)). |
| `DEFAULT_HIT_HEADERS`, `STREAM_HEADERS` | Frozen default header sets for HIT and streaming responses. |
| `defaultShouldCache`, `defaultBudgetMessage`, `BUDGET_EXCEEDED_MARKER` | The default write filter, default refusal copy and the stable error marker. |

## License

Apache-2.0
