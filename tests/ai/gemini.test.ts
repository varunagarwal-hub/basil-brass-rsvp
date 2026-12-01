// The Gemini layer with fetch mocked: no API calls. Proves the fallback is always behind it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const okBody = (o: unknown) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] }, finishReason: "STOP" }] });

function mockFetch(handler: (body: Record<string, unknown>, call: number) => { status: number; json?: unknown; text?: string } | Promise<never>) {
  let n = 0;
  const f = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const r = await handler(body, n++);
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), { status: r.status });
  });
  vi.stubGlobal("fetch", f);
  return f;
}

async function fresh() {
  vi.resetModules();
  return { ...(await import("@/ai/classify")), ...(await import("@/ai/gemini")) };
}

beforeEach(() => {
  process.env.GEMINI_API_KEY = "test-key";
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GEMINI_API_KEY;
});

describe("gemini path", () => {
  it("uses Gemini's answer when confident, with the model id and x-goog-api-key", async () => {
    const f = mockFetch(() => ({ status: 200, json: okBody({ intent: "ATTENDING", plus_ones: 0, dietary: [], confidence: 0.94, reason: "substitute attends" }) }));
    const { classifyReply } = await fresh();
    const c = await classifyReply("I can't make it, but my colleague will attend in my place.");
    expect(c).toMatchObject({ intent: "ATTENDING", plus_ones: 0, source: "gemini", model: "gemini-3.8-flash" });
    const [url, init] = f.mock.calls[0];
    expect(url).toContain("/models/gemini-3.8-flash:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
  });

  it("sends temperature 0 first; on a 400 retries without it, then remembers what worked", async () => {
    const seen: string[] = [];
    mockFetch((body) => {
      const gc = body.generationConfig as Record<string, unknown>;
      seen.push("temperature" in gc ? "with-temp" : "responseSchema" in gc ? "no-temp" : "plain");
      if ("temperature" in gc) return { status: 400, text: '{"error":{"message":"temperature is not supported"}}' };
      return { status: 200, json: okBody({ intent: "DECLINED", plus_ones: null, dietary: null, confidence: 0.9, reason: "x" }) };
    });
    const { classifyReply } = await fresh();
    expect((await classifyReply("Not this time, unfortunately.")).request_variant).toBe("no_temperature");
    await classifyReply("No thanks");
    expect(seen).toEqual(["with-temp", "no-temp", "no-temp"]);
  });

  it("falls back on timeout, within the deadline", async () => {
    mockFetch(() => new Promise<never>(() => undefined));
    const { classifyReply } = await fresh();
    const t = Date.now();
    const c = await classifyReply("Sorry, can't make it", { timeoutMs: 150 });
    expect(Date.now() - t).toBeLessThan(1500);
    expect(c).toMatchObject({ intent: "DECLINED", source: "fallback" });
    expect(c.fallback_reason).toMatch(/timeout/);
  });

  it("falls back on HTTP errors and malformed JSON", async () => {
    mockFetch(() => ({ status: 503, text: "overloaded" }));
    let m = await fresh();
    expect((await m.classifyReply("count me in")).fallback_reason).toMatch(/gemini http: HTTP 503/);
    mockFetch(() => ({ status: 200, json: { candidates: [{ content: { parts: [{ text: "Sure! The guest is coming." }] } }] } }));
    m = await fresh();
    const c = await m.classifyReply("count me in");
    expect(c.source).toBe("fallback");
    expect(c.fallback_reason).toMatch(/malformed/);
    mockFetch(() => ({ status: 200, json: okBody({ intent: "PROBABLY", confidence: 0.9 }) }));
    m = await fresh();
    expect((await m.classifyReply("count me in")).fallback_reason).toMatch(/bad intent/);
  });

  it("falls back below confidence 0.6 and records what Gemini said", async () => {
    mockFetch(() => ({ status: 200, json: okBody({ intent: "ATTENDING", plus_ones: 0, dietary: null, confidence: 0.41, reason: "unsure" }) }));
    const { classifyReply } = await fresh();
    const c = await classifyReply("maybe, let me check");
    expect(c).toMatchObject({ intent: "UNCLEAR", source: "fallback", gemini_intent: "ATTENDING", gemini_confidence: 0.41 });
  });

  it("an explicit opt-out phrase wins over the model", async () => {
    mockFetch(() => ({ status: 200, json: okBody({ intent: "ATTENDING", plus_ones: 0, dietary: null, confidence: 0.97, reason: "says coming" }) }));
    const { classifyReply } = await fresh();
    const c = await classifyReply("Yes I'm coming but stop emailing me");
    expect(c.intent).toBe("OPT_OUT");
    expect(c.fallback_reason).toMatch(/explicit opt-out/);
  });

  it("no API key → fallback, no network call", async () => {
    delete process.env.GEMINI_API_KEY;
    const f = mockFetch(() => ({ status: 200, json: {} }));
    const { classifyReply } = await fresh();
    const c = await classifyReply("count me in");
    expect(c.source).toBe("fallback");
    expect(c.fallback_reason).toBe("gemini not configured");
    expect(f).not.toHaveBeenCalled();
  });

  it("empty reply never calls the model", async () => {
    const f = mockFetch(() => ({ status: 200, json: {} }));
    const { classifyReply } = await fresh();
    expect((await classifyReply("--\nRegards")).intent).toBe("UNCLEAR");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("parseGeminiJson", () => {
  it("normalises tags, clamps plus-ones and per-person counts to the party", async () => {
    const { parseGeminiJson } = await fresh();
    const c = parseGeminiJson("```json\n" + JSON.stringify({ intent: "attending", plus_ones: 99, dietary: [{ tag: "nut allergy", count: 3 }, { tag: "PALEO", count: 1 }, { tag: "VEGAN", count: 50 }], confidence: 1.4 }) + "\n```");
    expect(c.intent).toBe("ATTENDING");
    expect(c.plus_ones).toBe(20);
    expect(c.dietary).toEqual({ NUT_ALLERGY: 3, VEGAN: 21 });
    expect(c.confidence).toBe(1);
  });
  it("drops plus-ones and dietary for non-attending intents", async () => {
    const { parseGeminiJson } = await fresh();
    expect(parseGeminiJson(JSON.stringify({ intent: "DECLINED", plus_ones: 2, dietary: [{ tag: "VEGAN", count: 1 }], confidence: 0.9 }))).toMatchObject({ plus_ones: null, dietary: null });
  });
});
