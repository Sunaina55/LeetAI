"use strict";

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const constants = require("../shared/constants.js");
const errors = require("../shared/providers/errors.js");
const cacheMod = require("../shared/response-cache.js");
const gemini = require("../shared/providers/gemini.js");
const groq = require("../shared/providers/groq.js");
const router = require("../shared/model-router.js");

function makeSSEResponse(events) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    },
  });
  return {
    ok: true,
    headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "text/event-stream; charset=utf-8" : null) },
    body: stream,
  };
}

beforeEach(() => {
  router.resetModelHealth();
});

describe("Response Optimization — Task Tiering, Timeouts & Fast Fallback", () => {
  it("routes Level 1-2 quick hints to fast models and Level 3-4 hints to heavier models", () => {
    const both = { gemini: "AIza_1", groq: "gsk_1", openai: "" };
    const quick = router.buildCandidateChain({ task: "get_hint", hintLevel: 1, providerKeys: both });
    assert.equal(quick[0].model, "gemini-3.5-flash-lite");
    assert.equal(quick[1].model, "openai/gpt-oss-20b");

    const deep = router.buildCandidateChain({ task: "get_hint", hintLevel: 3, providerKeys: both });
    assert.equal(deep[0].model, "gemini-3.6-flash");
    assert.equal(deep[1].model, "openai/gpt-oss-120b");

    // Groq-only quick hint uses fast gpt-oss-20b
    const groqOnly = { gemini: "", groq: "gsk_1", openai: "" };
    assert.equal(
      router.buildCandidateChain({ task: "get_hint", hintLevel: 1, providerKeys: groqOnly })[0].model,
      "openai/gpt-oss-20b",
    );
    assert.equal(
      router.buildCandidateChain({ task: "get_hint", hintLevel: 4, providerKeys: groqOnly })[0].model,
      "openai/gpt-oss-120b",
    );
  });

  it("excludes unverified qwen/qwen3-32b from default test_cases route", () => {
    const tc = constants.TASK_ROUTES.test_cases.map((r) => r.model);
    assert.ok(!tc.includes("qwen/qwen3-32b"));
    assert.equal(tc[0], "qwen/qwen3.8-27b");
    assert.equal(tc[1], "openai/gpt-oss-120b");
  });

  it("applies fast fallback (0 retries on failing model) when backup candidates exist", async () => {
    const calls = [];
    const res = await router.routeTask({
      task: "test_cases",
      messages: [{ role: "user", content: "cases" }],
      providerKeys: { gemini: "", groq: "gsk_1", openai: "" },
      adaptersOverride: {
        groq: {
          send: async ({ model }) => {
            calls.push(model);
            if (model === "qwen/qwen3.8-27b") {
              throw new errors.ProviderError("Rate limit", {
                code: "RATE_LIMIT",
                retryable: true,
                provider: "groq",
                model,
              });
            }
            return { content: "Fast fallback result", provider: "groq", model };
          },
        },
      },
    });
    assert.deepEqual(calls, ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"]);
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.content, "Fast fallback result");
  });

  it("defines tighter bounded timeouts for quick tasks than heavy tasks", () => {
    assert.ok(constants.TASK_TIMEOUTS_MS.next_line < constants.TASK_TIMEOUTS_MS.analyze_code);
    assert.ok(constants.TASK_TIMEOUTS_MS.get_hint < constants.TASK_TIMEOUTS_MS.copy_with_main);
    assert.ok(constants.TASK_TOKEN_LIMITS.next_line < constants.TASK_TOKEN_LIMITS.analyze_code);
    assert.ok(constants.TASK_TOKEN_LIMITS.get_hint < constants.TASK_TOKEN_LIMITS.copy_with_main);
  });
});

describe("Response Optimization — SSE Streaming & Live Think Filter", () => {
  it("strips split <think>...</think> blocks cleanly across streaming chunks", () => {
    const filter = errors.createThinkFilter();
    const parts = [
      "Hi ",
      "<thi",
      "nk>secret reasoning",
      "</thi",
      "nk>Answer!",
    ];
    const emitted = parts.map((p) => filter.push(p)).join("") + filter.flush();
    assert.equal(emitted, "Hi Answer!");
  });

  it("streams Groq SSE chunks and ignores <think> scratchpads", async () => {
    const chunks = [];
    const res = await groq.send({
      model: "qwen/qwen3.8-27b",
      apiKey: "gsk_test",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      onChunk: (delta) => chunks.push(delta),
      fetchImpl: async () =>
        makeSSEResponse([
          'data: {"model":"qwen/qwen3.8-27b","choices":[{"delta":{"content":"<think>math"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"</think>Case 1"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":": [1,2]"}}]}\n\n',
          "data: [DONE]\n\n",
        ]),
    });

    assert.equal(res.content, "Case 1: [1,2]");
    assert.equal(chunks.join(""), "Case 1: [1,2]");
  });

  it("streams Gemini SSE chunks and skips thought parts", async () => {
    const chunks = [];
    const res = await gemini.send({
      model: "gemini-3.5-flash-lite",
      apiKey: "AIza_test",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      onChunk: (delta) => chunks.push(delta),
      fetchImpl: async (url) => {
        assert.ok(url.includes("streamGenerateContent?alt=sse"));
        return makeSSEResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"hmm","thought":true}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"Try "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"two pointers."}]}}]}\n\n',
        ]);
      },
    });

    assert.equal(res.content, "Try two pointers.");
    assert.deepEqual(chunks, ["Try ", "two pointers."]);
  });

  it("stops immediately on AbortSignal without retrying or falling back", async () => {
    const controller = new AbortController();
    let calls = 0;

    await assert.rejects(
      () =>
        router.routeTask({
          task: "get_hint",
          hintLevel: 1,
          messages: [{ role: "user", content: "hi" }],
          providerKeys: { gemini: "AIza_1", groq: "gsk_1" },
          signal: controller.signal,
          adaptersOverride: {
            gemini: {
              send: async () => {
                calls++;
                controller.abort();
                throw new errors.ProviderError("Stopped", { code: "ABORTED", retryable: false });
              },
            },
            groq: {
              send: async () => {
                calls++;
                return { content: "should never run", provider: "groq", model: "x" };
              },
            },
          },
        }),
      (err) => err.code === "ABORTED",
    );
    assert.equal(calls, 1);
  });
});

describe("Response Optimization — LRU Response Cache", () => {
  it("caches identical requests, respects TTL expiry, and evicts oldest entries", () => {
    const c = cacheMod.createResponseCache({ ttlMs: 1000, maxEntries: 2 });
    const k1 = c.buildKey({
      action: "get_hint",
      context: { slug: "two-sum", code: "a", language: "C++" },
      settings: { responseLength: "concise" },
      meta: { hintLevel: 1 },
    });
    const k2 = c.buildKey({
      action: "get_hint",
      context: { slug: "two-sum", code: "a", language: "C++" },
      settings: { responseLength: "concise" },
      meta: { hintLevel: 2 },
    });
    const k3 = c.buildKey({
      action: "next_line",
      context: { slug: "3sum", code: "b", language: "C++" },
      settings: { responseLength: "concise" },
    });

    assert.notEqual(k1, k2);
    c.set(k1, { content: "h1" }, "two-sum", 100);
    c.set(k2, { content: "h2" }, "two-sum", 100);
    assert.deepEqual(c.get(k1, 200), { content: "h1" }); // k1 refreshed -> k2 is oldest
    c.set(k3, { content: "n3" }, "3sum", 200);
    assert.equal(c.size(), 2);
    assert.equal(c.get(k2, 300), null); // evicted
    assert.deepEqual(c.get(k1, 300), { content: "h1" });
    assert.equal(c.get(k1, 1500), null); // expired after TTL
  });
});
