import { describe, it, expect, vi, afterEach } from "vitest";
import { streamPost } from "../src/client.js";

afterEach(() => {
	vi.unstubAllGlobals();
});

function okResponse(text: string): Response {
	return new Response(text, {
		status: 200,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}

describe("streamPost", () => {
	it("delivers the cumulative full text and ends with the complete body", async () => {
		vi.stubGlobal("fetch", async () => okResponse("hello world"));
		const seen: string[] = [];
		await streamPost("https://x.test/api", { q: 1 }, (t) => seen.push(t), { throttleMs: 0 });
		expect(seen.length).toBeGreaterThan(0);
		expect(seen[seen.length - 1]).toBe("hello world");
		// cumulative, not deltas: every entry is a prefix of the next
		for (let i = 1; i < seen.length; i++) {
			expect(seen[i]!.startsWith(seen[i - 1]!)).toBe(true);
		}
	});

	it("throttles onText (first chunk immediate, then throttled, final always fires)", async () => {
		vi.stubGlobal("fetch", async () => okResponse("abcdefghij"));
		const seen: string[] = [];
		await streamPost("https://x.test/api", {}, (t) => seen.push(t), { throttleMs: 60_000 });
		// first chunk fires immediately, the rest is throttled away, final call always fires
		expect(seen.length).toBeLessThanOrEqual(2);
		expect(seen[seen.length - 1]).toBe("abcdefghij");
	});

	it("throws the server's error message on non-OK", async () => {
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(JSON.stringify({ error: "AI_BUDGET_EXCEEDED:cap" }), { status: 429 }),
		);
		await expect(streamPost("https://x.test/api", {}, () => {})).rejects.toThrow(
			"AI_BUDGET_EXCEEDED",
		);
	});

	it("falls back to a status message when the error body is not JSON", async () => {
		vi.stubGlobal("fetch", async () => new Response("oops", { status: 500 }));
		await expect(streamPost("https://x.test/api", {}, () => {})).rejects.toThrow(
			"Request failed (500)",
		);
	});

	it("posts JSON with the right method and headers", async () => {
		let gotUrl = "";
		let gotInit: RequestInit = {};
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			gotUrl = url;
			gotInit = init;
			return okResponse("ok");
		});
		await streamPost("https://x.test/api/chat", { a: 1 }, () => {});
		expect(gotUrl).toBe("https://x.test/api/chat");
		expect(gotInit.method).toBe("POST");
		expect((gotInit.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
		expect(gotInit.body).toBe(JSON.stringify({ a: 1 }));
	});
});

describe("streamPost — method/headers options", () => {
	it("sends a custom method and merged headers", async () => {
		let gotInit: RequestInit = {};
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			gotInit = init;
			return okResponse("ok");
		});
		await streamPost(
			"https://x.test/api",
			{ a: 1 },
			() => {},
			{ method: "PUT", headers: { Authorization: "Bearer tok" } },
		);
		expect(gotInit.method).toBe("PUT");
		const h = gotInit.headers as Record<string, string>;
		expect(h["Authorization"]).toBe("Bearer tok");
		expect(h["Content-Type"]).toBe("application/json");
	});

	it("fetchInit.headers win over headers", async () => {
		let gotInit: RequestInit = {};
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			gotInit = init;
			return okResponse("ok");
		});
		await streamPost("https://x.test/api", {}, () => {}, {
			headers: { "X-A": "opts" },
			fetchInit: { headers: { "X-A": "init" } },
		});
		expect((gotInit.headers as Record<string, string>)["X-A"]).toBe("init");
	});
});

describe("streamPost — config surface (conv-458)", () => {
	it("DEFAULT_STREAM_POST_OPTIONS is frozen and drives the request defaults", async () => {
		const { DEFAULT_STREAM_POST_OPTIONS } = await import("../src/client.js");
		expect(Object.isFrozen(DEFAULT_STREAM_POST_OPTIONS)).toBe(true);
		expect(Object.isFrozen(DEFAULT_STREAM_POST_OPTIONS.headers)).toBe(true);
		expect(DEFAULT_STREAM_POST_OPTIONS).toEqual({
			throttleMs: 80,
			method: "POST",
			headers: { "Content-Type": "application/json" },
		});
		const fetchMock = vi.fn(async () => okResponse("ok"));
		vi.stubGlobal("fetch", fetchMock);
		await streamPost("/x", {}, () => {});
		const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(init.method).toBe("POST");
		expect(init.headers).toEqual({ "Content-Type": "application/json" });
	});
});
