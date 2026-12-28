// @dawn-studio/ai-cache — KV-cached AI streaming + period budget guard.
export {
	aiCacheKey,
	prepareCachedStream,
	teeTextStream,
	defaultShouldCache,
	DEFAULT_CACHE_OPTIONS,
	DEFAULT_CACHE_PREFIX,
	DEFAULT_CACHE_TTL_SECONDS,
	DEFAULT_HIT_HEADERS,
} from "./cache.js";
export type {
	AiCacheKeyParts,
	CacheDefaults,
	CacheEvent,
	CacheOptions,
	CachedStream,
	KvLike,
	TextStream,
} from "./cache.js";
export {
	BudgetExceededError,
	budgetMonthKey,
	budgetPeriodKey,
	checkBudget,
	recordUsage,
	rateForModel,
	usdForNeurons,
	defaultBudgetMessage,
	BUDGET_EXCEEDED_MARKER,
	DEFAULT_BUDGET_OPTIONS,
	DEFAULT_BUDGET_USD_PER_MONTH,
	DEFAULT_USD_PER_1K_NEURONS,
	DEFAULT_BUDGET_PERIOD,
} from "./budget.js";
export type {
	BudgetKV,
	BudgetMessageInfo,
	BudgetOptions,
	BudgetPeriod,
	UsageInput,
} from "./budget.js";
export { sha256hex } from "./hash.js";
export {
	streamToResponse,
	streamToPrimedResponse,
	DEFAULT_STREAM_RESPONSE_OPTIONS,
	STREAM_HEADERS,
} from "./stream.js";
export type { StreamResponseOptions } from "./stream.js";
export { streamPost, DEFAULT_STREAM_POST_OPTIONS } from "./client.js";
export type { StreamPostDefaults, StreamPostOptions } from "./client.js";
export {
	listModels,
	ModelListError,
	providerErrorText,
	redactKey,
	DEFAULT_LIST_MODELS_OPTIONS,
	MODEL_LIST_URLS,
} from "./models.js";
export type { ListModelsDefaults, ListModelsOptions, ModelProvider, ProviderModel } from "./models.js";
