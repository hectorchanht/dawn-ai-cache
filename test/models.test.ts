import { describe, it, expect } from "vitest";
import { listModels, ModelListError, providerErrorText } from "../src/models.js";

type Call = { url: string; headers: Record<string, string> };
const answer = (body: unknown, status = 200, calls: Call[] = []) => async (url: string, init?: RequestInit) => {
	calls.push({ url, headers: init?.headers as Record<string, string> });
	return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
};
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("did not throw"); }, (e: ModelListError) => e);
const ids = (ms: { id: string }[]) => ms.map((m) => m.id);

describe("listModels", () => {
	it("follows the provider: an added model appears, a removed one is gone", async () => {
		const before = await listModels("groq", { fetch: answer({ data: [{ id: "a-1" }, { id: "b-1" }] }) });
		const after = await listModels("groq", { fetch: answer({ data: [{ id: "b-1" }, { id: "c-9" }] }) });
		expect(ids(before)).toEqual(["a-1", "b-1"]);
		expect(ids(after)).toEqual(["b-1", "c-9"]);
	});

	it("sends the key only in the header that provider reads", async () => {
		const calls: Call[] = [];
		await listModels("openai", { apiKey: " sk-secret ", fetch: answer({ data: [{ id: "x" }] }, 200, calls) });
		await listModels("anthropic", { apiKey: "sk-secret", fetch: answer({ data: [{ id: "y", display_name: "Y" }] }, 200, calls) });
		await listModels("workers-ai", { apiKey: "sk-secret", fetch: answer({ models: [{ name: "@cf/a/b", task: { name: "Text Generation" } }] }, 200, calls) });
		expect(calls[0]!.headers.authorization).toBe("Bearer sk-secret");
		expect(calls[1]!.headers["x-api-key"]).toBe("sk-secret");
		expect(calls[1]!.headers.authorization).toBeUndefined();
		expect(JSON.stringify(calls[2])).not.toContain("sk-secret");
		expect(calls.map((c) => c.url).join()).not.toContain("sk-secret");
	});

	it("reads names, free and reasoning, and leaves out models that do not chat", async () => {
		const ms = await listModels("openrouter", { fetch: answer({ data: [
			{ id: "v/a:free", name: "A" }, { id: "v/b", name: "B", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["reasoning"] },
			{ id: "v/c", pricing: { prompt: "0.1", completion: "0.2" } }, { id: "text-embedding-3" }, { id: "whisper-9" }, {},
		] }) });
		expect(ms).toEqual([{ id: "v/a:free", name: "A", free: true }, { id: "v/b", name: "B", free: true, reasoning: true }, { id: "v/c", name: "v/c" }]);
	});

	it("Workers AI: current text models only", async () => {
		const m = (name: string, props: object[] = [], task = "Text Generation", more = {}) => ({ name, task: { name: task }, properties: props, ...more });
		const price = (...units: string[]) => ({ property_id: "price", value: units.map((unit) => ({ unit, price: 1 })) });
		const body = { models: [
			m("@cf/v/live", [price("per M input tokens", "per M output tokens"), { property_id: "reasoning", value: "true" }]),
			m("@cf/v/retired", [{ property_id: "planned_deprecation_date", value: "2020-01-01" }]),
			m("@cf/v/later", [{ property_id: "planned_deprecation_date", value: "2999-01-01" }]),
			m("@cf/v/gone", [], "Text Generation", { deprecated: true }),
			m("@cf/v/judge", [price("per M input tokens")]),
			m("@cf/v/pic", [], "Text-to-Image"),
		] };
		expect(await listModels("workers-ai", { fetch: answer(body) })).toEqual([
			{ id: "@cf/v/live", name: "live", reasoning: true }, { id: "@cf/v/later", name: "later" },
		]);
		expect(ids(await listModels("workers-ai", { chatOnly: false, fetch: answer(body) }))).toEqual(["@cf/v/live", "@cf/v/later", "@cf/v/judge", "@cf/v/pic"]);
	});

	it("a failed fetch gives the provider's own words, without the key", async () => {
		const e = await failure(listModels("openai", { apiKey: "sk-secret", fetch: answer({ error: { message: "Incorrect API key provided: sk-secret." } }, 401) }));
		expect(e).toBeInstanceOf(ModelListError);
		expect(e.message).toBe("Incorrect API key provided: [key]. (HTTP 401)");
		expect([e.status, e.needsKey]).toEqual([401, true]);
		const g = await failure(listModels("gemini", { fetch: answer([{ error: { code: 400, message: "Please pass a valid API key" } }], 400) }));
		expect([g.message, g.needsKey]).toEqual(["Please pass a valid API key (HTTP 400)", true]);
		const n = await failure(listModels("glm", { apiKey: "sk-secret", fetch: async () => { throw new Error("getaddrinfo ENOTFOUND sk-secret"); } }));
		expect([n.message, n.status]).toEqual(["getaddrinfo ENOTFOUND [key]", undefined]);
	});

	it("never passes a wrong or empty answer off as a list", async () => {
		expect((await failure(listModels("groq", { fetch: answer("<html>login</html>") }))).message).toBe("The answer is not a model list");
		expect((await failure(listModels("groq", { fetch: answer({ data: [] }) }))).message).toBe("The provider lists no usable model");
		expect((await failure(listModels("nobody"))).message).toMatch(/No model list is known/);
		const slow = (_: string, init?: RequestInit) => new Promise<Response>((_ok, no) => init!.signal!.addEventListener("abort", () => no(init!.signal!.reason)));
		expect((await failure(listModels("groq", { timeoutMs: 10, fetch: slow }))).message).toBe("no answer in 0.01 s");
	});

	it("asks a caller's own endpoint", async () => {
		const calls: Call[] = [];
		await listModels("custom", { baseUrl: "https://x.test/v1/", headers: { "x-access": "1" }, fetch: answer({ data: [{ id: "m" }] }, 200, calls) });
		expect(calls[0]!.url).toBe("https://x.test/v1/models");
		expect(calls[0]!.headers["x-access"]).toBe("1");
	});
});

it("providerErrorText reads every shape", () => {
	expect(providerErrorText('{"error":"nope"}', 400)).toBe("nope (HTTP 400)");
	expect(providerErrorText('{"errors":[{"message":"no route"}]}', 404)).toBe("no route (HTTP 404)");
	expect(providerErrorText("<!DOCTYPE html><p>x", 502)).toBe("HTTP 502");
	expect(providerErrorText("upstream down", 503)).toBe("upstream down (HTTP 503)");
	expect(providerErrorText("", 500)).toBe("HTTP 500");
});
