"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const constants = require("../shared/constants.js");
const storage = require("../shared/storage.js");
const prompts = require("../shared/prompts.js");
const markdown = require("../shared/markdown.js");
const apiProvider = require("../shared/api-provider.js");
const extractor = require("../content/extractor.js");
const timer = require("../content/timer.js");

const ROOT = path.resolve(__dirname, "..");

describe("Manifest V3 & Project Structure", () => {
  it("has valid manifest.json referencing existing files", () => {
    const raw = fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8");
    const manifest = JSON.parse(raw);

    assert.equal(manifest.manifest_version, 3);
    assert.ok(manifest.name.includes("LeetAI"));
    assert.ok(manifest.background && manifest.background.service_worker);
    assert.ok(
      fs.existsSync(path.join(ROOT, manifest.background.service_worker)),
      "service worker file must exist",
    );

    assert.ok(manifest.action && manifest.action.default_popup);
    assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));

    for (const iconPath of Object.values(manifest.icons)) {
      assert.ok(fs.existsSync(path.join(ROOT, iconPath)), `missing icon ${iconPath}`);
    }

    for (const cs of manifest.content_scripts) {
      for (const jsFile of cs.js || []) {
        assert.ok(fs.existsSync(path.join(ROOT, jsFile)), `missing content script ${jsFile}`);
      }
      for (const cssFile of cs.css || []) {
        assert.ok(fs.existsSync(path.join(ROOT, cssFile)), `missing content css ${cssFile}`);
      }
    }

    for (const war of manifest.web_accessible_resources || []) {
      for (const res of war.resources || []) {
        assert.ok(fs.existsSync(path.join(ROOT, res)), `missing web accessible resource ${res}`);
        assert.ok(!res.includes("config.js"), "config.js must never be web accessible");
      }
    }
  });

  it("keeps external API fetches out of content scripts", () => {
    const contentDir = path.join(ROOT, "content");
    for (const file of fs.readdirSync(contentDir)) {
      if (!file.endsWith(".js")) continue;
      const src = fs.readFileSync(path.join(contentDir, file), "utf8");
      assert.ok(!src.includes("api.groq.com"), `${file} must not call Groq API directly`);
      assert.ok(!src.includes("api.openai.com"), `${file} must not call OpenAI API directly`);
      assert.ok(!src.includes("openrouter.ai"), `${file} must not call OpenRouter API directly`);
      assert.ok(!src.includes("GROQ_API_KEY"), `${file} must not reference raw API key`);
    }
  });

  it("keeps config.js in .gitignore", () => {
    const gi = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    assert.ok(gi.includes("config.js"));
  });
});

describe("Markdown Renderer & XSS Sanitization", () => {
  it("escapes HTML and blocks script/event injection", () => {
    const out = markdown.renderMarkdown(
      '<script>alert(1)</script> <img src=x onerror="alert(2)"> [click](javascript:alert(3))',
    );
    assert.ok(!out.includes("<script>"));
    assert.ok(!out.includes("<img"));
    assert.ok(!out.includes("javascript:"));
    assert.ok(out.includes("&lt;script&gt;"));
    assert.ok(out.includes("&lt;img"));
  });

  it("allows safe https links with rel=noopener", () => {
    const out = markdown.renderMarkdown("[Docs](https://example.com/path)");
    assert.ok(out.includes('href="https://example.com/path"'));
    assert.ok(out.includes('rel="noopener noreferrer"'));
  });

  it("renders headings, lists, bold, inline code, and syntax-highlighted code blocks", () => {
    const sample = [
      "### Approach",
      "- Use a **hash map** with `mpp.find(rem)`",
      "",
      "```cpp",
      "// comment",
      "unordered_map<int, int> mpp;",
      "return 0;",
      "```",
    ].join("\n");

    const out = markdown.renderMarkdown(sample);
    assert.ok(out.includes('<h3 class="md-h md-h3">Approach</h3>'));
    assert.ok(out.includes("<strong>hash map</strong>"));
    assert.ok(out.includes('<code class="md-inline-code">mpp.find(rem)</code>'));
    assert.ok(out.includes('data-action="copy-code"'));
    assert.ok(out.includes('tok-com'));
    assert.ok(out.includes('tok-typ'));
    assert.ok(out.includes('tok-kw'));
    assert.ok(out.includes('tok-num'));
  });

  it("escapes malicious HTML inside fenced code blocks", () => {
    const out = markdown.renderMarkdown("```html\n<script>alert(9)</script>\n```");
    assert.ok(!out.includes("<script>"));
    assert.ok(out.includes("&lt;script&gt;"));
  });

  it("converts accidental LaTeX math safely without corrupting currency or code", () => {
    assert.equal(markdown.normalizeLatexText("Runs in $O(N \\log k)$ and $O(N \\times k)$"), "Runs in O(N log k) and O(N × k)");
    assert.equal(markdown.normalizeLatexText("Time \\(O(n^2)\\) and \\[O(1)\\]"), "Time O(n²) and O(1)");
    assert.equal(markdown.normalizeLatexText("Costs $5 to $100.50 per month"), "Costs $5 to $100.50 per month");
    const codeOut = markdown.renderMarkdown("Use `$HOME` and:\n```cpp\nstring s = \"$O(n^2)$\";\n```");
    assert.ok(codeOut.includes("$HOME"));
    assert.ok(codeOut.includes("$O(n^2)$"));
  });

  it("renders Possible Topics as compact tags and Time/Space as compact badges", () => {
    const sample = [
      "### Possible Topics",
      "- **Heap**",
      "- Divide and Conquer",
      "- Linked List",
      "",
      "### Optimal Approach",
      "- Use a **min-heap** of size k.",
      "- **Time:** O(N log k) | **Space:** O(k)",
    ].join("\n");
    const out = markdown.renderMarkdown(sample);
    assert.ok(out.includes('class="md-tags"'));
    assert.ok(out.includes('class="md-tag"'));
    assert.ok(out.includes('class="md-complexity-row"'));
    assert.ok(out.includes('class="md-cx-badge"'));
    assert.ok(out.includes("O(N log k)"));
    assert.ok(out.includes("O(k)"));

    const pairSample = [
      "### Brute Force Approach",
      "- Scan all pairs.",
      "- **Time:** O(N²)",
      "- **Space:** O(1)",
    ].join("\n");
    const pairOut = markdown.renderMarkdown(pairSample);
    assert.ok(pairOut.includes('class="md-complexity-row"'));
    assert.ok(pairOut.includes("O(N²)"));
    assert.ok(pairOut.includes("O(1)"));
  });
});

describe("Extractor Utilities", () => {
  it("parses LeetCode problem slugs accurately", () => {
    assert.equal(extractor.getSlugFromUrl("https://leetcode.com/problems/two-sum/description/"), "two-sum");
    assert.equal(extractor.getSlugFromUrl("https://leetcode.com/problems/lru-cache/"), "lru-cache");
    assert.equal(extractor.getSlugFromUrl("https://leetcode.com/problemset/all/"), null);
    assert.equal(extractor.slugToTitle("longest-substring-without-repeating-characters"), "Longest Substring Without Repeating Characters");
  });

  it("splits description and constraints cleanly", () => {
    const res = extractor.splitDescriptionAndConstraints(
      "Given an array nums.\n\nConstraints:\n1 <= nums.length <= 10^4\nFollow up: Can you do O(n)?",
    );
    assert.equal(res.description, "Given an array nums.");
    assert.equal(res.constraints, "1 <= nums.length <= 10^4");
  });

  it("detects scoped Hard difficulty ignoring unrelated Easy badges and never defaults to Easy", () => {
    const prevDoc = globalThis.document;
    try {
      const makeBadge = (text, cls, top = 80) => ({
        innerText: text,
        textContent: text,
        className: cls,
        children: [],
        offsetParent: {},
        getBoundingClientRect: () => ({ width: 40, height: 20, top }),
        closest: () => null,
        getAttribute: () => null,
      });

      const hardBadge = makeBadge("Hard", "text-difficulty-hard", 90);
      const easySimilarBadge = makeBadge("Easy", "text-difficulty-easy", 650);
      const headerContainer = {
        parentElement: null,
        querySelectorAll: (sel) => {
          if (sel.includes("a[href^=")) return [];
          if (sel.includes("text-difficulty-")) return [hardBadge];
          if (sel === "div, span") return [hardBadge];
          return [];
        },
      };
      const titleEl = {
        innerText: "23. Merge k Sorted Lists",
        parentElement: headerContainer,
        offsetParent: {},
        getBoundingClientRect: () => ({ width: 200, height: 28, top: 60 }),
      };

      globalThis.document = {
        querySelector: (sel) => (sel === '[data-cy="question-title"]' ? titleEl : null),
        querySelectorAll: (sel) => (sel.includes("text-difficulty-") ? [easySimilarBadge, hardBadge] : []),
        getElementById: () => null,
      };
      assert.equal(extractor.extractDifficulty("merge-k-sorted-lists"), "Hard");

      // When detection fails completely, return "" (displayed as Unknown), NEVER "Easy"
      globalThis.document = {
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
      };
      assert.equal(extractor.extractDifficulty("some-problem"), "");
    } finally {
      globalThis.document = prevDoc;
    }
  });
});

describe("Timestamp-Based Timer Engine", () => {
  it("maps difficulties to configured default durations", () => {
    const prefs = { easy: 15, medium: 30, hard: 45 };
    assert.equal(timer.getDurationForDifficulty("Easy", prefs), 15 * 60000);
    assert.equal(timer.getDurationForDifficulty("Medium", prefs), 30 * 60000);
    assert.equal(timer.getDurationForDifficulty("Hard", prefs), 45 * 60000);
  });

  it("tracks elapsed/remaining across start, pause, resume, reset, and timeout", () => {
    const t0 = 1000000;
    let s = timer.createTimerState({
      slug: "two-sum",
      title: "Two Sum",
      difficulty: "Easy",
      durationMs: 10 * 60000,
    });

    s = timer.startTimer(s, t0);
    assert.equal(timer.getElapsedMs(s, t0 + 120000), 120000);
    assert.equal(timer.getRemainingMs(s, t0 + 120000), 8 * 60000);
    assert.equal(timer.formatDuration(8 * 60000), "08:00");

    s = timer.pauseTimer(s, t0 + 120000);
    assert.equal(s.status, "paused");
    // Time passing while paused must not advance elapsed
    assert.equal(timer.getElapsedMs(s, t0 + 500000), 120000);

    s = timer.resumeTimer(s, t0 + 500000);
    assert.equal(timer.getElapsedMs(s, t0 + 560000), 180000);

    // Timeout detection
    assert.equal(timer.isTimedOut(s, t0 + 500000 + 8 * 60000), true);
    s = timer.markTimedOut(s, t0 + 500000 + 8 * 60000);
    assert.equal(s.status, "timed_out");

    // Reset
    s = timer.resetTimer(s, 15 * 60000);
    assert.equal(s.status, "idle");
    assert.equal(s.durationMs, 15 * 60000);
  });

  it("completes a session cleanly and records elapsed time", () => {
    let s = timer.createTimerState({
      slug: "3sum",
      title: "3Sum",
      difficulty: "Medium",
      durationMs: 30 * 60000,
    });
    s = timer.startTimer(s, 100000);
    s = timer.completeTimer(s, 160000);
    assert.equal(s.status, "completed");
    assert.equal(s.accumulatedMs, 60000);
  });
});

describe("Storage & Preference Persistence", () => {
  it("sanitizes invalid timer values and preserves defaults", () => {
    const merged = storage.mergeSettings({
      timers: { easy: -5, medium: 25, hard: 999 },
      sidebar: { width: 100 },
      apiConfig: { provider: "nonexistent" },
    });
    assert.equal(merged.timers.easy, constants.DEFAULT_SETTINGS.timers.easy);
    assert.equal(merged.timers.medium, 25);
    assert.equal(merged.timers.hard, constants.DEFAULT_SETTINGS.timers.hard);
    assert.equal(merged.sidebar.width, constants.DEFAULT_SETTINGS.sidebar.width);
    assert.equal(merged.allowPaidOpenAI, false);
    assert.equal(merged.providers.groq.apiKey, "");
    assert.equal(merged.defaultMode, undefined);
  });

  it("persists settings, sessions, and computes real stats", async () => {
    await storage.saveSettings({
      preferredLanguage: "Python3",
      hintDepth: "gentle",
      timers: { easy: 10, medium: 25, hard: 40 },
    });
    const s = await storage.getSettings();
    assert.equal(s.preferredLanguage, "Python3");
    assert.equal(s.hintDepth, "gentle");
    assert.equal(s.timers.easy, 10);

    await storage.clearSessions();
    await storage.addSession({
      slug: "two-sum",
      title: "Two Sum",
      difficulty: "Easy",
      mode: "timed",
      language: "Python3",
      status: "completed",
      durationMs: 10 * 60000,
      elapsedMs: 6 * 60000,
    });
    await storage.addSession({
      slug: "trapping-rain-water",
      title: "Trapping Rain Water",
      difficulty: "Hard",
      mode: "independent",
      language: "C++",
      status: "timed_out",
      durationMs: 40 * 60000,
      elapsedMs: 40 * 60000,
    });

    const stats = storage.computeStats(await storage.getSessions());
    assert.equal(stats.total, 2);
    assert.equal(stats.completed, 1);
    assert.equal(stats.timedOut, 1);
    assert.equal(stats.byDifficulty.Easy, 1);
    assert.equal(stats.byDifficulty.Hard, 1);
    assert.equal(stats.byMode, undefined);
    assert.equal(stats.totalElapsedMs, 46 * 60000);
    assert.equal(stats.streak, 1);
  });
});

describe("Prompt Builders & API Provider Layer", () => {
  it("builds prompts for every supported action respecting preferences", () => {
    const ctx = {
      title: "Two Sum",
      difficulty: "Easy",
      language: "C++",
      description: "Find two indices summing to target.",
      constraints: "2 <= nums.length <= 10^4",
      code: "class Solution {};",
    };
    const settings = {
      preferredLanguage: "C++",
      hintDepth: "gentle",
      responseLength: "concise",
      teachingStyle: "socratic",
      interviewerStrictness: "strict",
    };

    const hintMsgs = prompts.buildMessages("get_hint", { context: ctx, settings });
    assert.ok(hintMsgs[0].content.includes("Possible Topics"));
    assert.ok(hintMsgs[0].content.includes("Brute Force Approach"));
    assert.ok(hintMsgs[0].content.includes("Better Approach"));
    assert.ok(hintMsgs[0].content.includes("Optimal Approach"));
    assert.ok(hintMsgs[0].content.includes("Socratic"));
    assert.ok(hintMsgs[1].content.includes("Two Sum"));

    const nextLineMsgs = prompts.buildMessages("next_line", { context: ctx, settings });
    assert.ok(nextLineMsgs[1].content.includes("class Solution"));

    const analyzeMsgs = prompts.buildMessages("analyze_code", { context: ctx, settings });
    assert.ok(analyzeMsgs[0].content.includes("Incomplete"));

    const mainMsgs = prompts.buildMessages("copy_with_main", { context: ctx, settings });
    assert.ok(mainMsgs[0].content.includes("#include <bits/stdc++.h>"));

    const intMsgs = prompts.buildMessages("interview_start", { context: ctx, settings });
    assert.ok(intMsgs[0].content.includes("Interviewer persona: STRICT"));

    const fbMsgs = prompts.buildMessages("session_feedback", {
      context: ctx,
      settings,
      meta: { mode: "independent", status: "completed", elapsedMs: 600000, durationMs: 900000 },
    });
    assert.ok(fbMsgs[0].content.includes("post-session feedback"));
  });

  it("strips markdown fences for copy_with_main output", () => {
    const raw = "```cpp\n#include <bits/stdc++.h>\nint main() {}\n```";
    assert.equal(apiProvider.stripCodeFences(raw), "#include <bits/stdc++.h>\nint main() {}");
  });

  it("handles mocked provider responses and normalized errors", async () => {
    await assert.rejects(
      () =>
        apiProvider.callChatCompletion({
          provider: "groq",
          apiKey: "",
          messages: [{ role: "user", content: "hi" }],
        }),
      /No Groq API key configured/,
    );

    const okRes = await apiProvider.callChatCompletion({
      provider: "groq",
      model: "openai/gpt-oss-120b",
      apiKey: "test-key",
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          model: "openai/gpt-oss-120b",
          choices: [{ message: { content: "  Hello mentor  " } }],
        }),
      }),
    });
    assert.equal(okRes.content, "Hello mentor");

    await assert.rejects(
      () =>
        apiProvider.callChatCompletion({
          provider: "groq",
          apiKey: "bad-key",
          messages: [{ role: "user", content: "hi" }],
          fetchImpl: async () => ({
            ok: false,
            status: 401,
            json: async () => ({ error: { message: "invalid" } }),
          }),
        }),
      /rejected the API key/,
    );
  });
});
