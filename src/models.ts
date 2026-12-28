// @dawn-studio/ai-cache — the live model list of an AI provider.
//
// An app never ships its own list of model names: providers add and retire models every week, so a copied
// list goes stale and offers picks that fail. `listModels` asks the provider and returns what it answers today.
//
// When that fails it throws `ModelListError` with the provider's own words. Show that message to the user and
// log it: "Invalid API Key" can be acted on, "something went wrong" cannot. The key is cut out of it first.

export interface ProviderModel {
	id: string;
	name: string;
	/** Costs nothing to call (OpenRouter `:free`, zero price). */
	free?: boolean;
	/** Thinks before it answers: leave room for that in the token cap. */
	reasoning?: boolean;
}

export type ModelProvider =
	| "workers-ai"
	| "openai"
	| "anthropic"
	| "gemini"
	| "groq"
	| "openrouter"
	| "xai"
	| "glm"
	| "pollinations";

export interface ListModelsOptions {
	/** The user's or the site's key. Sent only to that provider, in a header. */
	apiKey?: string;
	/** An OpenAI-compatible base URL to ask instead of the provider's own (`<baseUrl>/models`). */
	baseUrl?: string;
	/** Extra request headers, e.g. an access token of a private endpoint. */
	headers?: Record<string, string>;
	/** @default 8000 */
	timeoutMs?: number;
	/** Keep only models that write text. `false` = everything the provider lists. @default true */
	chatOnly?: boolean;
	/** Injected in tests. @default globalThis.fetch */
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** Defaulted ListModelsOptions keys. */
export type ListModelsDefaults = Required<Pick<ListModelsOptions, "timeoutMs" | "chatOnly">>;

/** Every ListModelsOptions default, frozen. The code reads these: spread them, don't copy. */
export const DEFAULT_LIST_MODELS_OPTIONS: Readonly<ListModelsDefaults> = Object.freeze({
	timeoutMs: 8000,
	chatOnly: true,
});

/** Where each provider lists its models. Workers AI: Cloudflare's own catalog, readable without a token. */
export const MODEL_LIST_URLS: Readonly<Record<ModelProvider, string>> = Object.freeze({
	"workers-ai": "https://ai-cloudflare-com.pages.dev/api/models",
	openai: "https://api.openai.com/v1/models",
	anthropic: "https://api.anthropic.com/v1/models?limit=1000",
	gemini: "https://generativelanguage.googleapis.com/v1beta/openai/models",
	groq: "https://api.groq.com/openai/v1/models",
	openrouter: "https://openrouter.ai/api/v1/models",
	xai: "https://api.x.ai/v1/models",
	glm: "https://open.bigmodel.cn/api/paas/v4/models",
	pollinations: "https://text.pollinations.ai/openai/models",
});

/** The list could not be read. `message` is the real reason and is safe to show: the key is not in it. */
export class ModelListError extends Error {
	constructor(
		readonly provider: string,
		message: string,
		/** The provider's HTTP status; undefined = no answer at all. */
		readonly status?: number,
	) {
		super(message);
		this.name = "ModelListError";
	}
	/** The provider wants a key, or refused this one. */
	get needsKey(): boolean {
		return this.status === 401 || this.status === 403 || /api[ _-]?key/i.test(this.message);
	}
}

/** Cut a key out of a text before it is shown or logged. */
export function redactKey(text: string, apiKey?: string): string {
	const key = apiKey?.trim();
	return key ? text.split(key).join("[key]") : text;
}

/**
 * The provider's own error text from a failed response body, whatever its shape
 * (`{error:{message}}`, `{error:"…"}`, `{message}`, `{errors:[{message}]}`, Gemini's one-item array, plain text).
 */
export function providerErrorText(body: string, status: number, apiKey?: string): string {
	let text = "";
	try {
		const parsed: unknown = JSON.parse(body);
		const o = (Array.isArray(parsed) ? parsed[0] : parsed) as {
			error?: string | { message?: unknown };
			errors?: { message?: unknown }[];
			message?: unknown;
		} | null;
		const found = (typeof o?.error === "object" ? o.error?.message : o?.error) ?? o?.errors?.[0]?.message ?? o?.message;
		if (typeof found === "string") text = found;
	} catch {
		// Not JSON: a gateway's HTML page says nothing to a user, a short plain text does.
		if (!/^\s*</.test(body)) text = body;
	}
	const clean = redactKey(text, apiKey).replace(/\s+/g, " ").trim().slice(0, 300);
	return clean ? `${clean} (HTTP ${status})` : `HTTP ${status}`;
}

/** Model kinds that do not write a chat answer, by the words providers use in their ids. */
const NOT_CHAT =
	/embed|whisper|transcri|\btts\b|speech|audio|realtime|-live\b|image|\bveo\b|lyria|orpheus|dall-e|\bsora\b|moderation|guard|rerank|robotics|\baqa\b|babbage|davinci|-lora$/i;

type Row = Record<string, unknown>;

function fromOpenAiShape(rows: Row[]): ProviderModel[] {
	return rows.map((r) => {
		const pricing = r.pricing as { prompt?: unknown; completion?: unknown } | undefined;
		const id = String(r.id);
		const free = id.endsWith(":free") || (!!pricing && Number(pricing.prompt) === 0 && Number(pricing.completion ?? 0) === 0);
		const reasoning = Array.isArray(r.supported_parameters) && r.supported_parameters.includes("reasoning");
		const name = r.display_name ?? r.name;
		return { id, name: typeof name === "string" && name ? name : id, ...(free && { free }), ...(reasoning && { reasoning }) };
	});
}

function fromWorkersAi(rows: Row[], chatOnly: boolean, today: string): ProviderModel[] {
	const out: ProviderModel[] = [];
	for (const r of rows) {
		const props = (Array.isArray(r.properties) ? r.properties : []) as { property_id?: string; value?: unknown }[];
		const prop = (id: string) => props.find((p) => p.property_id === id)?.value;
		const ends = prop("planned_deprecation_date");
		if (r.deprecated === true || (typeof ends === "string" && ends <= today)) continue;
		if (chatOnly) {
			if ((r.task as { name?: unknown } | undefined)?.name !== "Text Generation") continue;
			// A price for reading but none for writing = a classifier filed under Text Generation.
			const price = prop("price");
			if (Array.isArray(price) && price.length && !price.some((p: { unit?: unknown }) => /output/.test(String(p.unit)))) continue;
		}
		const id = String(r.name);
		out.push({ id, name: id.split("/").pop() || id, ...(String(prop("reasoning")) === "true" && { reasoning: true }) });
	}
	return out;
}

/**
 * The models this provider offers now, in the provider's order.
 *
 * @throws ModelListError with the real reason: no answer, a refused key, a changed format or an empty list.
 *         Never returns a built-in list in its place.
 */
export async function listModels(provider: ModelProvider | (string & {}), opts: ListModelsOptions = {}): Promise<ProviderModel[]> {
	const { timeoutMs, chatOnly } = {
		timeoutMs: opts.timeoutMs ?? DEFAULT_LIST_MODELS_OPTIONS.timeoutMs,
		chatOnly: opts.chatOnly ?? DEFAULT_LIST_MODELS_OPTIONS.chatOnly,
	};
	const base = opts.baseUrl?.trim().replace(/\/+$/, "");
	const url = base ? `${base}/models` : (MODEL_LIST_URLS as Record<string, string | undefined>)[provider];
	if (!url) throw new ModelListError(provider, `No model list is known for "${provider}"`);

	const key = opts.apiKey?.trim();
	const headers: Record<string, string> = { accept: "application/json" };
	const anthropic = provider === "anthropic" && !base;
	if (anthropic) {
		headers["anthropic-version"] = "2023-06-01";
		headers["anthropic-dangerous-direct-browser-access"] = "true";
	}
	if (key && provider !== "workers-ai") headers[anthropic ? "x-api-key" : "authorization"] = anthropic ? key : `Bearer ${key}`;
	Object.assign(headers, opts.headers);

	let status: number | undefined;
	let body: string;
	try {
		const res = await (opts.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
		status = res.status;
		body = await res.text();
		if (!res.ok) throw new ModelListError(provider, providerErrorText(body, res.status, key), res.status);
	} catch (e) {
		if (e instanceof ModelListError) throw e;
		const why = (e as Error)?.name === "TimeoutError" ? `no answer in ${timeoutMs / 1000} s` : redactKey(String((e as Error)?.message ?? e), key);
		throw new ModelListError(provider, why, status);
	}

	let rows: Row[] | undefined;
	try {
		const j = JSON.parse(body) as { data?: Row[]; models?: Row[] };
		rows = provider === "workers-ai" && !base ? j.models : j.data;
	} catch {
		// handled below: a body that is not JSON has no rows
	}
	if (!Array.isArray(rows)) throw new ModelListError(provider, "The answer is not a model list", status);
	const all =
		provider === "workers-ai" && !base
			? fromWorkersAi(rows, chatOnly, new Date().toISOString().slice(0, 10))
			: fromOpenAiShape(rows.filter((r) => typeof r?.id === "string" && r.id));
	const models = chatOnly ? all.filter((m) => !NOT_CHAT.test(m.id)) : all;
	if (!models.length) throw new ModelListError(provider, "The provider lists no usable model", status);
	return models;
}
