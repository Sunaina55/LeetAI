"use strict";

/**
 * LeetAI Streaming & Latency Benchmark (Easy / Medium / Hard)
 * Measures REAL TTFT (Time to First Token), Total Latency, Word Count,
 * Fallbacks, and Cache-Hit Latency without fabricating any numbers.
 */

const fs = require("node:fs");
const path = require("node:path");

const constants = require("../shared/constants.js");
const prompts = require("../shared/prompts.js");
const cacheMod = require("../shared/response-cache.js");
const router = require("../shared/model-router.js");
require("../shared/providers/gemini.js");
require("../shared/providers/groq.js");
require("../shared/providers/openai.js");

function loadKeys() {
  const keys = {
    gemini: (process.env.GEMINI_API_KEY || "").trim(),
    groq: (process.env.GROQ_API_KEY || "").trim(),
    openai: (process.env.OPENAI_API_KEY || "").trim(),
  };

  const configPath = path.resolve(__dirname, "..", "config.js");
  if (fs.existsSync(configPath)) {
    const text = fs.readFileSync(configPath, "utf8");
    for (const pid of constants.PROVIDER_ORDER) {
      if (keys[pid]) continue;
      const varName = constants.PROVIDERS[pid].configVarName;
      const re = new RegExp(`(?:const|let|var)\\s+${varName}\\s*=\\s*["']([^"']+)["']`);
      const m = text.match(re);
      if (m && m[1] && !/your_.*_api_key/i.test(m[1])) keys[pid] = m[1].trim();
    }
  }
  return keys;
}

const PROBLEMS = [
  {
    difficulty: "Easy",
    slug: "two-sum",
    title: "Two Sum",
    language: "C++",
    description: "Given an array of integers nums and an integer target, return indices of the two numbers such that they add up to target.",
    constraints: "2 <= nums.length <= 10^4",
    code: "class Solution {\npublic:\n  vector<int> twoSum(vector<int>& nums, int target) {\n    for (int i = 0; i < nums.size(); i++)\n      for (int j = i + 1; j < nums.size(); j++)\n        if (nums[i] + nums[j] == target) return {i, j};\n    return {};\n  }\n};",
    leakKeywords: ["unordered_map", "hash map", "target - nums[i]"],
  },
  {
    difficulty: "Medium",
    slug: "longest-substring-without-repeating-characters",
    title: "Longest Substring Without Repeating Characters",
    language: "Python3",
    description: "Given a string s, find the length of the longest substring without duplicate characters.",
    constraints: "0 <= s.length <= 5 * 10^4",
    code: "class Solution:\n    def lengthOfLongestSubstring(self, s: str) -> int:\n        seen = set()\n        l = 0\n        ans = 0\n        for r in range(len(s)):\n            while s[r] in seen:\n                seen.remove(s[l])\n                l += 1\n            seen.add(s[r])\n            ans = max(ans, r - l + 1)\n        return ans",
    leakKeywords: ["while s[r] in seen"],
  },
  {
    difficulty: "Hard",
    slug: "trapping-rain-water",
    title: "Trapping Rain Water",
    language: "C++",
    description: "Given n non-negative integers representing an elevation map where width of each bar is 1, compute how much water it can trap after raining.",
    constraints: "1 <= n <= 2 * 10^4\n0 <= height[i] <= 10^5",
    code: "class Solution {\npublic:\n  int trap(vector<int>& height) {\n    int n = height.size();\n    return 0;\n  }\n};",
    leakKeywords: ["while (left < right)", "leftMax = max"],
  },
];

const TASKS = [
  { task: "get_hint", meta: { hintLevel: 1 } },
  { task: "next_line", meta: {} },
  { task: "analyze_code", meta: {} },
  { task: "test_cases", meta: {} },
];

async function run() {
  const keys = loadKeys();
  const allowPaidOpenAI = process.env.ALLOW_PAID_OPENAI === "1";
  const cache = cacheMod.createResponseCache();

  console.log("=== LeetAI Optimized Streaming Benchmark ===");
  for (const pid of constants.PROVIDER_ORDER) {
    const label = !keys[pid]
      ? "SKIPPED (no credentials)"
      : pid === "openai" && !allowPaidOpenAI
        ? "SKIPPED (paid consent not enabled)"
        : "CONFIGURED";
    console.log(`Provider ${pid}: ${label}`);
  }
  console.log("");

  const results = [];
  for (const prob of PROBLEMS) {
    for (const { task, meta } of TASKS) {
      const settings = { ...constants.DEFAULT_SETTINGS, responseLength: "concise", preferredLanguage: prob.language };
      const messages = prompts.buildMessages(task, { context: prob, settings, meta });
      const cacheKey = cache.buildKey({ action: task, context: prob, settings, meta });

      const start = Date.now();
      try {
        const res = await router.routeTask({
          task,
          hintLevel: meta.hintLevel || 0,
          messages,
          providerKeys: keys,
          allowPaidOpenAI,
          stream: true,
          temperature: 0.2,
        });
        cache.set(cacheKey, res, prob.slug);
        const words = res.content.split(/\s+/).filter(Boolean).length;
        const lower = res.content.toLowerCase();
        const leak = task === "get_hint" ? prob.leakKeywords.some((kw) => lower.includes(kw.toLowerCase())) : false;

        // Measure genuine cache-hit lookup latency
        const cStart = Date.now();
        const hit = cache.get(cacheKey);
        const cacheHitMs = Date.now() - cStart;

        results.push({
          difficulty: prob.difficulty,
          problem: prob.title,
          task,
          status: "OK",
          provider: res.provider,
          model: res.model,
          ttftMs: res.ttftMs,
          latencyMs: res.latencyMs,
          cacheHitMs: hit ? cacheHitMs : null,
          words,
          leak,
          fallbackUsed: res.fallbackUsed,
          preview: res.content.replace(/\s+/g, " ").slice(0, 120),
        });
        console.log(
          `[OK] ${prob.difficulty.padEnd(6)} | ${task.padEnd(12)} | ${res.provider}/${res.model} | TTFT ${String(res.ttftMs).padStart(4)}ms | Total ${String(res.latencyMs).padStart(5)}ms | ${String(words).padStart(3)}w${leak ? " | LEAK?" : ""}${res.fallbackUsed ? " | FALLBACK" : ""}`,
        );
      } catch (err) {
        results.push({
          difficulty: prob.difficulty,
          problem: prob.title,
          task,
          status: "ERROR",
          errorCode: err.code,
          error: err.userMessage,
          latencyMs: Date.now() - start,
        });
        console.log(`[ERR] ${prob.difficulty.padEnd(6)} | ${task.padEnd(12)} | ${err.code}: ${err.userMessage}`);
      }
    }
  }

  const ok = results.filter((r) => r.status === "OK");
  if (ok.length > 0) {
    const avgTtft = Math.round(ok.reduce((a, r) => a + r.ttftMs, 0) / ok.length);
    const avgTotal = Math.round(ok.reduce((a, r) => a + r.latencyMs, 0) / ok.length);
    const maxTotal = Math.max(...ok.map((r) => r.latencyMs));
    console.log(`\nSummary (${ok.length}/${results.length} OK): Avg TTFT = ${avgTtft}ms | Avg Total = ${avgTotal}ms | Max Total = ${maxTotal}ms`);
  }

  const outPath = path.resolve(__dirname, "..", "benchmark-results-after.json");
  fs.writeFileSync(outPath, JSON.stringify({ timestamp: new Date().toISOString(), results }, null, 2));
}

run().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
