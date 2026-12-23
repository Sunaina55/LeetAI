"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const analytics = require("../shared/analytics.js");
const storage = require("../shared/storage.js");

const ROOT = path.resolve(__dirname, "..");

describe("Personalized Progress Dashboard & Deduplication", () => {
  it("never counts opening a problem alone as practiced or solved", () => {
    const metrics = analytics.computeDashboardMetrics({
      sessions: [],
      interviews: [],
      analytics: {
        problems: {
          "two-sum": {
            slug: "two-sum",
            title: "Two Sum",
            difficulty: "Easy",
            topics: ["Array", "Hash Table"],
            counts: { get_hint: 0, next_line: 0, analyze_code: 0, test_cases: 0, chat: 0 },
            accepted: false,
            practiced: false,
          },
        },
        activeDays: [],
      },
    });
    assert.equal(metrics.uniqueProblemsPracticed, 0);
    assert.equal(metrics.solvedProblems, 0);
    assert.equal(metrics.completedInterviews, 0);
    assert.equal(metrics.totalActiveMs, 0);
    assert.equal(metrics.avgSolvingMs, null);
    assert.equal(metrics.streak, 0);
  });

  it("deduplicates sessions & interviews and avoids double-counting active time", () => {
    const now = Date.now();
    const metrics = analytics.computeDashboardMetrics({
      sessions: [
        { id: "s1", slug: "two-sum", title: "Two Sum", difficulty: "Easy", mode: "practice", elapsedMs: 600000, completedAt: now },
        { id: "s1", slug: "two-sum", title: "Two Sum", difficulty: "Easy", mode: "practice", elapsedMs: 600000, completedAt: now }, // dup
        { id: "s2", slug: "merge-k-sorted-lists", title: "Merge K Sorted Lists", difficulty: "Hard", mode: "interview", elapsedMs: 900000, completedAt: now }, // interview mode skipped here
        { id: "s3", slug: "empty-idle", title: "Idle", difficulty: "Medium", mode: "practice", elapsedMs: 0, completedAt: now }, // idle skipped
      ],
      interviews: [
        { id: "int-1", slug: "merge-k-sorted-lists", title: "Merge K Sorted Lists", difficulty: "Hard", status: "completed", elapsedMs: 900000, turnsCount: 4, createdAt: now },
        { id: "int-1", slug: "merge-k-sorted-lists", title: "Merge K Sorted Lists", difficulty: "Hard", status: "completed", elapsedMs: 900000, turnsCount: 4, createdAt: now }, // dup
      ],
      analytics: {
        problems: {
          "two-sum": {
            slug: "two-sum",
            title: "Two Sum",
            difficulty: "Easy",
            counts: { get_hint: 2, next_line: 1, analyze_code: 1, test_cases: 0, chat: 1 },
            accepted: true,
            acceptedElapsedMs: 540000,
            lastActiveAt: now,
          },
        },
        activeDays: [],
      },
    });
    assert.equal(metrics.uniqueProblemsPracticed, 2);
    assert.equal(metrics.solvedProblems, 1);
    assert.equal(metrics.completedInterviews, 1);
    assert.equal(metrics.totalActiveMs, 600000 + 900000);
    assert.equal(metrics.avgSolvingMs, 540000);
    assert.equal(metrics.totalAssistanceCalls, 5);
    assert.equal(metrics.byDifficulty.Easy, 1);
    assert.equal(metrics.byDifficulty.Hard, 1);
    assert.equal(metrics.streak, 1);
  });
});

describe("Topic Analytics, AI Topic Extraction & Recommendations", () => {
  it("extracts DSA topics cleanly from existing AI markdown without API calls", () => {
    const md = [
      "### Possible Topics",
      "- **Min-Heap**",
      "- Divide and Conquer, Linked List",
      "",
      "### Recommended Practice Topics",
      "- Priority Queue",
      "- Insufficient evidence",
    ].join("\n");
    const topics = analytics.extractTopicsFromMarkdown(md);
    assert.ok(topics.includes("Min-Heap"));
    assert.ok(topics.includes("Divide And Conquer"));
    assert.ok(topics.includes("Linked List"));
    assert.ok(topics.includes("Priority Queue"));
    assert.ok(!topics.some((t) => /insufficient/i.test(t)));
  });

  it("distinguishes Not enough data from Needs Focus and Practicing", () => {
    const stats = analytics.computeTopicAnalytics({
      analytics: {
        problems: {
          p1: { slug: "p1", topics: ["Trie"], counts: { get_hint: 1 }, accepted: false },
          p2: { slug: "p2", topics: ["Dynamic Programming"], counts: { get_hint: 2, analyze_code: 1 }, accepted: false },
          p3: { slug: "p3", topics: ["Dynamic Programming"], counts: { get_hint: 1, analyze_code: 1 }, accepted: false },
          p4: { slug: "p4", topics: ["Hash Table"], counts: { get_hint: 1 }, accepted: true },
          p5: { slug: "p5", topics: ["Hash Table"], counts: {}, accepted: true },
        },
      },
      journal: [],
    });
    const byName = Object.fromEntries(stats.map((t) => [t.topic, t]));
    assert.equal(byName["Trie"].statusLabel, "Not enough data");
    assert.equal(byName["Dynamic Programming"].statusLabel, "Needs Focus");
    assert.equal(byName["Hash Table"].statusLabel, "Practicing");
  });

  it("surfaces reviewable mistake suggestions and skips filler/insufficient evidence", () => {
    const suggestions = analytics.extractMistakeSuggestions({
      interviews: [
        {
          slug: "merge-k-sorted-lists",
          title: "Merge K Sorted Lists",
          feedbackGenerated: true,
          summaryMarkdown: [
            "### Areas to Improve",
            "- Insufficient evidence",
            "- Handle empty input lists before pushing into the min-heap.",
          ].join("\n"),
        },
      ],
      messages: [],
      existingJournal: [],
    });
    assert.equal(suggestions.length, 1);
    assert.ok(suggestions[0].mistake.includes("empty input lists"));
  });

  it("computes local recommendations only from real saved data", () => {
    assert.deepEqual(
      analytics.computeRecommendations({ topicStats: [], journal: [], revisions: [], metrics: null }),
      [],
    );
    const recs = analytics.computeRecommendations({
      topicStats: [{ topic: "Heap", status: "needs_focus" }],
      journal: [{ title: "Merge K", topic: "Heap", mistake: "Forgot null check", resolved: false }],
      revisions: [{ title: "Two Sum", url: "https://leetcode.com/problems/two-sum/", completed: false }],
      metrics: { mostAssistedProblems: [{ title: "LRU Cache", totalHelp: 4, accepted: false }] },
    });
    assert.equal(recs.length, 4);
    assert.ok(recs[0].url.includes("leetcode.com/problems/two-sum/"));
  });
});

describe("Storage: Assistance, Accepted, Mistake Journal & Revision List", () => {
  it("tracks assistance and Accepted deduplication properly", async () => {
    await storage.clearAnalytics();
    await storage.recordAssistance("two-sum", "get_hint", { title: "Two Sum", difficulty: "Easy", topics: ["Hash Table"] });
    await storage.recordAssistance("two-sum", "chat", { title: "Two Sum", difficulty: "Easy" });
    const r1 = await storage.recordAcceptedSubmission("two-sum", { title: "Two Sum", difficulty: "Easy", elapsedMs: 300000 });
    const r2 = await storage.recordAcceptedSubmission("two-sum", { title: "Two Sum", difficulty: "Easy", elapsedMs: 999999 });
    assert.equal(r1.newlySolved, true);
    assert.equal(r2.newlySolved, false);
    const data = await storage.getAnalytics();
    assert.equal(data.problems["two-sum"].counts.get_hint, 1);
    assert.equal(data.problems["two-sum"].counts.chat, 1);
    assert.equal(data.problems["two-sum"].acceptedElapsedMs, 300000);
    await storage.clearAnalytics();
  });

  it("supports Mistake Journal CRUD and Revision List deduplication + URL validation", async () => {
    await storage.clearJournalEntries();
    await storage.clearRevisions();

    const saved = await storage.saveJournalEntry({
      slug: "two-sum",
      title: "Two Sum",
      topic: "Hash Table",
      mistake: "Used same element twice",
      lesson: "Check map before inserting current element",
    });
    assert.equal(saved.resolved, false);
    await storage.saveJournalEntry({ ...saved, resolved: true });
    let entries = await storage.getJournalEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].resolved, true);
    entries = await storage.deleteJournalEntry(saved.id);
    assert.equal(entries.length, 0);

    const rev1 = await storage.saveRevision({
      slug: "two-sum",
      title: "Two Sum",
      url: "javascript:alert(1)",
      difficulty: "Easy",
      topics: ["Hash Table"],
    });
    assert.equal(rev1.url, "https://leetcode.com/problems/two-sum/");
    await storage.saveRevision({
      slug: "two-sum",
      title: "Two Sum",
      difficulty: "Easy",
    });
    let revs = await storage.getRevisions();
    assert.equal(revs.length, 1); // deduplicated by slug
    revs = await storage.toggleRevisionCompleted("two-sum");
    assert.equal(revs[0].completed, true);
    revs = await storage.deleteRevision("two-sum");
    assert.equal(revs.length, 0);
  });
});

describe("Final Security & Repository Hygiene Checks", () => {
  it("keeps minimal permissions, no eval/new Function, and excludes secrets & benchmarks from git", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.permissions.sort(), ["alarms", "notifications", "storage", "tabs"]);

    const gi = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    assert.ok(gi.includes("config.js"));
    assert.ok(gi.includes("benchmark-results*.json"));

    for (const dir of ["shared", "content", "background", "popup"]) {
      const fullDir = path.join(ROOT, dir);
      const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walk(p);
          else if (ent.name.endsWith(".js")) {
            const src = fs.readFileSync(p, "utf8");
            assert.ok(!/\beval\s*\(/.test(src), `no eval() in ${p}`);
            assert.ok(!/\bnew\s+Function\b/.test(src), `no new Function in ${p}`);
          }
        }
      };
      walk(fullDir);
    }
  });
});
