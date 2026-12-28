# @dawn-studio/ai-cache

**[繁體中文](README.md) | [English](README.en.md)**

為 Dawn Studio app 而設：以 KV 快取的 AI streaming，加上按週期計算的支出預算 guard。零 dependency，edge-safe（只用 WebCrypto）。抽取自 Numerology 久經實戰的 AI 層。

**設計原則：** 預設值無須設定即可使用，而且*每一項*設定均對外開放；凡是合理的 app 可能想改的，都沒有寫死。

## 安裝

```bash
npm i @dawn-studio/ai-cache
```

## 內容

### 1. 回應快取（`cache.ts`）

確定性的 AI 生成（相同輸入 + 相同設定 → 相同回應）會快取於 KV，重複的問題成本為**零**。只有完整而成功的回應才會寫入。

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

內建規則：
- Cache key = 將各部分穩定序列化後的 `sha256`；更改 key prefix 即可一次過令全部快取失效。
- Stream 經 tee 分流：無論接上多少 listener，內層 stream 只有一個（每個 chunk 只累積一次）。
- KV 讀取失敗 → 當作 miss；寫入失敗 → 忽略；空白或失敗的生成 → 永不快取。快取絕不會令回應出錯。
- 請勿用於 chat／對話式呼叫（命中率約等於 0）。

### 刻意重新執行

用戶明確按下重新生成／重試時，想要的是*不同*的結果，而不是快取中的那一個。傳入 `forceRefresh: true` 即略過 KV 讀取；新的生成經正常的 miss 路徑，並**覆寫**快取項目：

```ts
const result = await prepareCachedStream(
  env.AI_BUDGET_KV,
  { provider: "workers-ai", promptHash, inputHash },
  () => myProvider.textStream({ ... }),
  { forceRefresh: true }, // user asked for a fresh take
);
```

### 2. 預算 guard（`budget.ts`）

Workers AI 沒有原生的支出上限，此 guard 在應用層強制執行。每次呼叫前，先在 KV 查核本週期至今（UTC）的 neuron 總數；到達上限即以 `BudgetExceededError` 拒絕。錯誤訊息帶有穩定的 `AI_BUDGET_EXCEEDED:` 標記（下游 classifier 將其對應至 HTTP 429）。

```ts
import { checkBudget, recordUsage } from "@dawn-studio/ai-cache";

await checkBudget(env.AI_BUDGET_KV); // throws BudgetExceededError at the cap
const out = await runWorkersAi(...); // your call
await recordUsage(env.AI_BUDGET_KV, out.usage.neurons);
```

預設：上限 **$2/月**、$0.011/1K neurons、key prefix `ai-budget:`、繁體中文拒絕文案。全部可經 `BudgetOptions` 設定（見 [Options → BudgetOptions](#budgetoptions)）。

混合使用多個 model 的 app：傳入 `recordUsage(kv, { neurons, model }, opts)`，每次呼叫均按基本價格換算為參考 neuron，因此**一個上限涵蓋所有 model**（價格為 2 倍的 model，消耗上限亦快 2 倍）。原有的 `recordUsage(kv, neurons)` 仍然可用。`rateForModel(opts, model)` 及 `usdForNeurons(neurons, opts, model)` 均已 export，供自行計算成本；`budgetPeriodKey(opts, date)` 給出當前週期的 KV key（月份 key 與 v0.4.x 相同，現有計數器可繼續使用）。

保守計算：每個 neuron 都計入（包括免費額度），因此將上限設於免費額度之下，帳單即保持 $0。KV 屬 eventually consistent，同時發生的 request 可能輕微超出上限；作為支出 guard，可以接受。

### 3. `sha256hex`（`hash.ts`）

WebCrypto SHA-256 hex，即 cache key 及 input hash 背後的基本函數。

### 4. 即時 model 清單（`models.ts`）

App 不自帶 model 名單：抄下來的名單會過時，令用戶揀到已失效的 model。應向 provider 查詢；失敗時顯示 provider 的原文（conv-697）。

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

已支援 `workers-ai`（Cloudflare 的 catalog，免 token）、`openai`、`anthropic`、`gemini`、`groq`、`openrouter`、`xai`、`glm`、`pollinations`；其他 OpenAI-compatible endpoint 經 `baseUrl` 查詢。它不會以內建名單頂替：是否 fallback 由 app 決定，並須在 error 旁註明。

## Options

每項設定都是 option；無須設定的預設值維持不變。每組預設值均以 frozen object 形式 export，library 本身亦讀取同一 object，因此請直接讀取或 spread，不要抄寫數值：

```ts
import { DEFAULT_BUDGET_OPTIONS, checkBudget } from "@dawn-studio/ai-cache";

await checkBudget(env.AI_BUDGET_KV, {
	...DEFAULT_BUDGET_OPTIONS,
	usdPerMonth: 5,
	message: ({ period, usdCap }) => `AI budget for this ${period} ($${usdCap}) is used up. Try again later.`,
});
```

### CacheOptions

`prepareCachedStream(kv, parts, makeStream, opts)` — 預設值在 `DEFAULT_CACHE_OPTIONS`。

| option | 預設 | 原因 |
|---|---|---|
| `prefix` | `"aicache:2:"`（`DEFAULT_CACHE_PREFIX`） | key namespace；更改即可一次過令所有舊項目失效 |
| `ttlSeconds` | `7776000`（90 日，`DEFAULT_CACHE_TTL_SECONDS`） | 快取的生成結果是確定性的，因此長 TTL 亦安全 |
| `forceRefresh` | `false` | 用戶刻意重新執行時設為 `true`：略過讀取，覆寫項目 |
| `hitHeaders` | `DEFAULT_HIT_HEADERS`：`Content-Type: text/plain; charset=utf-8`、`Cache-Control: public, max-age=86400`、`X-Cache: HIT` | 合併並覆蓋預設值：可加入 CORS，或按 route 更改 max-age |
| `shouldCache` | `defaultShouldCache`：非空白文字 | 對完整文字的寫入過濾；回傳 `false` 即略過拒答、過短或無效的輸出。過濾函數拋出錯誤時略過寫入。失敗的 stream 無論如何都不會快取 |
| `onCacheHit` / `onCacheMiss` / `onCacheWrite` | 無 | 觀測用 hook；hook 拋出錯誤絕不會令回應出錯 |

### BudgetOptions

`checkBudget` / `recordUsage` / `budgetPeriodKey` — 預設值在 `DEFAULT_BUDGET_OPTIONS`。

| option | 預設 | 原因 |
|---|---|---|
| `usdPerMonth` | `2`（`DEFAULT_BUDGET_USD_PER_MONTH`） | 該週期的美元硬上限（名稱為向後相容而保留；適用於任何 `period`） |
| `usdPer1kNeurons` | `0.011`（`DEFAULT_USD_PER_1K_NEURONS`） | Workers AI 基本價格；model 在 `rates` 沒有項目時使用 |
| `rates` | `{}` | 各 model 價目表，例如 `{ "m2m100-1.2b": 0.022 }`（不分大小寫）；一個上限涵蓋混合使用的 model |
| `period` | `"month"`（`DEFAULT_BUDGET_PERIOD`） | `"month"`（UTC 曆月）、`"week"`（UTC 星期一開始）或 `"day"`（UTC 日期） |
| `keyPrefix` | `"ai-budget:"` | 週期計數器的 KV key namespace |
| `message` | `defaultBudgetMessage`（繁體中文：`本月 AI 用量已達上限…`） | 以 app 所用語言寫的拒絕文案；接收 `{ period, usdCap, usedNeurons }`。Library 必定加上 `AI_BUDGET_EXCEEDED:`（`BUDGET_EXCEEDED_MARKER`）前綴，classifier 因此可繼續將其對應至 429；`message` 拋出錯誤時回退至預設文案 |

### StreamResponseOptions

`streamToResponse(stream, opts)` 及 `streamToPrimedResponse(stream, opts)` — 預設值在 `DEFAULT_STREAM_RESPONSE_OPTIONS`。

| option | 預設 | 原因 |
|---|---|---|
| `headers` | `STREAM_HEADERS`：`Content-Type: text/plain; charset=utf-8`、`Cache-Control: no-store`、`X-Accel-Buffering: no` | 合併並覆蓋預設值；`no-store` 加上不經 proxy buffering，令 stream 逐步送達 |
| `status` | `200` | streaming 回應的 HTTP status |
| `firstChunkTimeoutMs` | `20000` | 只適用於 primed：等待第一個 token 的時限，逾時即 reject，令卡住的 provider 變成正式錯誤。較舊的位置參數形式 `streamToPrimedResponse(stream, timeoutMs, opts)` 仍可使用，並優先於此項 |

### StreamPostOptions

`streamPost(url, body, onText, opts)`（client 端）— 預設值在 `DEFAULT_STREAM_POST_OPTIONS`。

| option | 預設 | 原因 |
|---|---|---|
| `throttleMs` | `80` | 兩次 `onText` 呼叫之間的最少毫秒數，避免長回應令 markdown 重新解析變成 O(n²) |
| `method` | `"POST"` | HTTP method |
| `headers` | `Content-Type: application/json` | 額外的 request header，合併並覆蓋預設值；`fetchInit.headers` 優先於此項 |
| `signal` | 無 | 用以取消 request 的 `AbortSignal` |
| `fetchInit` | 無 | 其他任何 `fetch` init（例如 `credentials`） |

### ListModelsOptions

`listModels(provider, opts)`，預設值見 `DEFAULT_LIST_MODELS_OPTIONS`。

| option | 預設 | 原因 |
|---|---|---|
| `apiKey` | 無 | 只經 header 送往該 provider |
| `baseUrl` | provider 官方網址（`MODEL_LIST_URLS`） | 改用其他 OpenAI-compatible endpoint |
| `headers` | 無 | 額外 header，例如私人 endpoint 的 access token |
| `timeoutMs` | `8000` | 等候清單的時限 |
| `chatOnly` | `true` | 略去 embedding、語音、圖像及 moderation model |
| `fetch` | `globalThis.fetch` | 供測試注入 |

## API

| Export | 說明 |
|---|---|
| `prepareCachedStream(kv, parts, makeStream, opts?)` | HIT → `Response`；MISS → 經 tee 的 stream + `armPersistence`。KV 出錯時絕不拋出。`opts`：[CacheOptions](#cacheoptions)。 |
| `streamToPrimedResponse(stream, opts?)`（或 `(stream, timeoutMs, opts?)`） | 等到第一個 chunk（或失敗）才回傳 `Response`；已讀取的 chunk 會重播，body 因此完整。Provider 失敗以 rejection 形式出現，呼叫方可回傳正式的 JSON 錯誤，而不是中途截斷的 stream。`opts`：[StreamResponseOptions](#streamresponseoptions)。 |
| `streamToResponse(stream, opts?)` | 立即回傳 streaming `Response`（不等第一個 chunk）。`opts`：`headers`、`status`。 |
| `streamPost(url, body, onText, opts?)` | **Client 端。** POST JSON 並以 stream 取回文字；`onText` 收到*累積*的全文，並有節流（預設 80ms），避免長回應令 markdown 重新解析變成 O(n²)。最後一次呼叫必定送達完整文字。非 OK 時拋出伺服器的 `{ error }`。`opts`：[StreamPostOptions](#streampostoptions)。 |
| `aiCacheKey(parts, prefix?)` | 穩定的 cache key。 |
| `teeTextStream(inner)` | Fan-out wrapper；內層只有一個 text listener。 |
| `checkBudget(kv, opts?, now?)` | 呼叫前的 guard；到達上限時拋出 `BudgetExceededError`。 |
| `recordUsage(kv, neurons \| { neurons, model }, opts?, now?)` | 呼叫後記帳；回傳新的總數。有 `model` + `opts.rates` 時，用量換算為參考 neuron。 |
| `budgetPeriodKey(opts?, now?)` | 按 UTC 界線給出 `"<prefix>YYYY-MM"`（月）／`"<prefix>week:YYYY-MM-DD"`（UTC 星期一）／`"<prefix>day:YYYY-MM-DD"`。 |
| `budgetMonthKey(opts?, now?)` | 為向後相容而保留；與 `period: "month"` 的 `budgetPeriodKey` 相同。 |
| `rateForModel(opts?, model?)` | 某 model 每 1K neurons 的美元價格（先查 rates 表，再回退至基本價格）。 |
| `usdForNeurons(neurons, opts?, model?)` | 某 neuron 數量的美元成本。 |
| `BudgetExceededError` | 帶有 `usedNeurons` + `period`；訊息保留 `AI_BUDGET_EXCEEDED:` 標記。 |
| `sha256hex(text)` | 以 WebCrypto 計算的 SHA-256 hex。 |
| `DEFAULT_CACHE_OPTIONS`、`DEFAULT_BUDGET_OPTIONS`、`DEFAULT_STREAM_RESPONSE_OPTIONS`、`DEFAULT_STREAM_POST_OPTIONS` | Frozen 的 option 預設值（見 [Options](#options)）。 |
| `DEFAULT_HIT_HEADERS`、`STREAM_HEADERS` | HIT 回應及 streaming 回應的 frozen 預設 header。 |
| `defaultShouldCache`、`defaultBudgetMessage`、`BUDGET_EXCEEDED_MARKER` | 預設的寫入過濾、預設拒絕文案，以及穩定的錯誤標記。 |

## 授權

Apache-2.0
