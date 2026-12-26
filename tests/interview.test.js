"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const constants = require("../shared/constants.js");
const storage = require("../shared/storage.js");
const prompts = require("../shared/prompts.js");
const engine = require("../shared/interview-engine.js");
const groq = require("../shared/providers/groq.js");
const modelRouter = require("../shared/model-router.js");
const timer = require("../content/timer.js");
const voice = require("../content/voice.js");

function makeMockAudioBase64(byteLen = 512) {
  return Buffer.alloc(byteLen, 0x42).toString("base64");
}

describe("Interview State Machine & Stage Directives", () => {
  it("defines all 8 required interview stages in order", () => {
    assert.deepEqual(engine.STAGE_IDS, [
      "introduction",
      "clarification",
      "approach",
      "complexity",
      "coding",
      "debugging",
      "explanation",
      "feedback",
    ]);
  });

  it("strips [[STAGE:...]] directives cleanly and adapts across active stages without jumping to feedback", () => {
    const parsed = engine.parseStageDirective(
      "Good point about constraints. What is your initial approach?\n[[STAGE:approach]]",
    );
    assert.equal(parsed.cleanText, "Good point about constraints. What is your initial approach?");
    assert.equal(parsed.nextStage, "approach");
    assert.ok(!parsed.cleanText.includes("STAGE"));

    assert.equal(engine.resolveSafeStage("clarification", "approach"), "approach");
    assert.equal(engine.resolveSafeStage("approach", "clarification"), "clarification"); // revisit allowed
    assert.equal(engine.resolveSafeStage("approach", "coding"), "coding"); // natural skip allowed
    assert.equal(engine.resolveSafeStage("approach", "feedback"), "approach"); // no premature feedback jump
  });

  it("detects meaningful code changes without per-keystroke polling", () => {
    assert.equal(engine.computeCodeChangeSummary("", "").changed, false);
    assert.equal(engine.computeCodeChangeSummary("int x = 1;", "int x = 1;").changed, false);
    const initial = engine.computeCodeChangeSummary("", "class Solution {\n  int solve() {}\n}");
    assert.equal(initial.changed, true);
    assert.ok(initial.summary.includes("3 non-empty lines"));
    const updated = engine.computeCodeChangeSummary("int x = 1;", "int x = 1;\nint y = 2;");
    assert.equal(updated.changed, true);
    assert.ok(updated.summary.includes("+1"));
    const cleared = engine.computeCodeChangeSummary("int x = 1;", "");
    assert.equal(cleared.changed, true);
    assert.ok(cleared.summary.includes("cleared"));
  });

  it("prepares clean spoken text free of Markdown, code fences, and stage tags", () => {
    const raw =
      "### Good thought\nTry a **hash map** in `O(N log k)` or `O(N²)`.\n```cpp\nint x = 1;\n```\n[[STAGE:complexity]]";
    const spoken = engine.toSpokenText(raw);
    assert.ok(!spoken.includes("###"));
    assert.ok(!spoken.includes("**"));
    assert.ok(!spoken.includes("```"));
    assert.ok(!spoken.includes("STAGE"));
    assert.ok(spoken.includes("O of N log k"));
    assert.ok(spoken.includes("O of N squared"));
  });
});

describe("Interview Prompts & Grounded Feedback Report", () => {
  const ctx = {
    title: "Merge K Sorted Lists",
    difficulty: "Hard",
    language: "C++",
    description: "Merge k sorted linked lists into one sorted list.",
    constraints: "k == lists.length, 0 <= k <= 10^4",
    code: "class Solution { public: ListNode* mergeKLists(vector<ListNode*>& lists) { return nullptr; } };",
  };

  it("enforces persona, one-question rule, no-LaTeX, and no-solution rules", () => {
    for (const persona of ["friendly", "realistic", "strict"]) {
      const msgs = prompts.buildMessages("interview_turn", {
        context: ctx,
        settings: constants.DEFAULT_SETTINGS,
        history: [{ role: "assistant", content: "Any clarifying questions?" }],
        userMessage: "Can k be zero?",
        meta: { persona, stage: "clarification", language: "C++", codeChangeSummary: "No code changes since last turn." },
      });
      assert.ok(msgs[0].content.toUpperCase().includes(persona.toUpperCase()));
      assert.ok(msgs[0].content.includes("ONLY ONE"));
      assert.ok(msgs[0].content.includes("NEVER use LaTeX"));
      assert.ok(msgs[0].content.includes("Do NOT reveal complete solutions"));
    }
  });

  it("builds a concise 7-section evidence-based feedback prompt acknowledging partial code", () => {
    const msgs = prompts.buildMessages("interview_feedback", {
      context: ctx,
      settings: constants.DEFAULT_SETTINGS,
      history: [
        { role: "assistant", content: "What is your initial approach?" },
        { role: "user", content: "I will use a min-heap of size k." },
      ],
      meta: { persona: "realistic", stage: "feedback", endReason: "completed", isCodePartial: true, elapsedMs: 120000, durationMs: 1800000 },
    });
    const sys = msgs[0].content;
    for (const section of [
      "### Problem Solving & Approach",
      "### Code Correctness",
      "### Complexity & Edge Cases",
      "### Communication",
      "### Strengths",
      "### Areas to Improve",
      "### Recommended Practice Topics",
    ]) {
      assert.ok(sys.includes(section), `missing section ${section}`);
    }
    assert.ok(sys.includes("Insufficient evidence"));
    assert.ok(sys.includes("PARTIAL"));
    assert.ok(sys.includes("NEVER invent compilation errors"));
  });

  it("instructs natural adaptive flow without self-answering or repeating intros on resume", () => {
    const msgs = prompts.buildMessages("interview_turn", {
      context: ctx,
      settings: constants.DEFAULT_SETTINGS,
      history: [{ role: "assistant", content: "Tell me your approach." }],
      userMessage: "I'd jump straight to a min-heap of size k.",
      meta: { persona: "realistic", stage: "approach", isResume: true },
    });
    const sys = msgs[0].content;
    const ctxSys = msgs[1].content;
    assert.ok(sys.includes("NEVER follow a rigid script"));
    assert.ok(sys.includes("NEVER answer your own question"));
    assert.ok(ctxSys.includes("Do NOT repeat the introduction"));
  });
});

describe("Groq Whisper Transcription (Mocked)", () => {
  it("transcribes audio using whisper-large-v3-turbo first", async () => {
    let seenUrl = "";
    let seenModel = "";
    const mockFetch = async (url, init) => {
      seenUrl = url;
      seenModel = init.body.get("model");
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ text: "I would use a min heap of size k." }),
      };
    };

    const res = await groq.transcribeAudio({
      audioBase64: makeMockAudioBase64(512),
      mimeType: "audio/webm",
      fileName: "answer.webm",
      apiKey: "gsk_test",
      fetchImpl: mockFetch,
    });
    assert.equal(seenUrl, constants.PROVIDERS.groq.transcriptionEndpoint);
    assert.equal(seenModel, "whisper-large-v3-turbo");
    assert.equal(res.text, "I would use a min heap of size k.");
    assert.equal(res.model, "whisper-large-v3-turbo");
  });

  it("falls back to whisper-large-v3 when turbo model is rate limited or unavailable", async () => {
    const calledModels = [];
    const mockFetch = async (_url, init) => {
      const m = init.body.get("model");
      calledModels.push(m);
      if (m === "whisper-large-v3-turbo") {
        return {
          ok: false,
          status: 429,
          headers: new Map(),
          json: async () => ({ error: { message: "rate limited" } }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({ text: "Fallback transcript ok." }),
      };
    };

    const res = await groq.transcribeAudio({
      audioBase64: makeMockAudioBase64(512),
      apiKey: "gsk_test",
      fetchImpl: mockFetch,
    });
    assert.deepEqual(calledModels, ["whisper-large-v3-turbo", "whisper-large-v3"]);
    assert.equal(res.text, "Fallback transcript ok.");
    assert.equal(res.model, "whisper-large-v3");
  });

  it("handles missing key, invalid key, empty transcript, and tiny/oversize clips gracefully", async () => {
    await assert.rejects(
      () => groq.transcribeAudio({ audioBase64: makeMockAudioBase64(512), apiKey: "" }),
      (err) => err.code === "NO_KEY",
    );

    await assert.rejects(
      () => groq.transcribeAudio({ audioBase64: makeMockAudioBase64(20), apiKey: "gsk_test" }),
      (err) => err.code === "BAD_REQUEST",
    );

    await assert.rejects(
      () =>
        groq.transcribeAudio({
          audioBase64: makeMockAudioBase64(512),
          apiKey: "gsk_bad",
          fetchImpl: async () => ({
            ok: false,
            status: 401,
            headers: new Map(),
            json: async () => ({ error: { message: "invalid api key" } }),
          }),
        }),
      (err) => err.code === "AUTH",
    );

    await assert.rejects(
      () =>
        groq.transcribeAudio({
          audioBase64: makeMockAudioBase64(512),
          apiKey: "gsk_test",
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({ text: "   " }),
          }),
        }),
      (err) => err.code === "EMPTY_RESPONSE",
    );
  });
});

describe("Voice Recorder Error Mapping & SpeechSynthesis Cleanup", () => {
  it("maps microphone denial and hardware errors to typed-input fallback messages", () => {
    assert.ok(voice.mapMicError({ name: "NotAllowedError" }).includes("permission denied"));
    assert.ok(voice.mapMicError({ name: "NotFoundError" }).includes("No microphone"));
    assert.ok(voice.mapMicError({ name: "NotReadableError" }).includes("busy"));
    assert.equal(voice.extensionForMime("audio/mp4"), "m4a");
    assert.equal(voice.extensionForMime("audio/ogg;codecs=opus"), "ogg");
    assert.equal(voice.extensionForMime("audio/webm;codecs=opus"), "webm");
  });

  it("handles missing SpeechSynthesis voices gracefully and stops on disable/stop", () => {
    let canceled = 0;
    const fakeSynth = {
      getVoices: () => [],
      speak: () => {},
      cancel: () => {
        canceled++;
      },
    };
    const sc = voice.createSpeechController({ enabled: true, synthImpl: fakeSynth });
    sc.stop();
    assert.equal(canceled, 1);
    sc.setEnabled(false);
    assert.equal(canceled, 2);
    assert.equal(sc.isEnabled(), false);
  });
});

describe("Interview Privacy, Storage Migration & History Management", () => {
  it("migrates legacy practice tab to interview and strictness to persona", () => {
    const merged = storage.mergeSettings({
      interviewerStrictness: "supportive",
      sidebar: { activeTab: "practice", width: 420 },
    });
    assert.equal(merged.sidebar.activeTab, "interview");
    assert.equal(merged.interview.persona, "friendly");
    assert.equal(merged.interview.saveTranscript, false);
  });

  it("saves summary only by default, omits raw audio, and supports delete & clear", async () => {
    await storage.clearInterviews();
    const savedNoTx = await storage.saveInterview({
      id: "int-test-1",
      slug: "two-sum",
      title: "Two Sum",
      difficulty: "Easy",
      persona: "realistic",
      inputMode: "voice",
      audioBase64: "MUST_NOT_BE_SAVED",
      summaryMarkdown: "### Strengths\n- Clear reasoning.",
      transcriptSaved: false,
      transcript: [{ role: "user", content: "Secret draft" }],
    });
    assert.equal(savedNoTx.transcriptSaved, false);
    assert.equal(savedNoTx.transcript, null);
    assert.equal(savedNoTx.audioBase64, undefined);

    const savedWithTx = await storage.saveInterview({
      id: "int-test-2",
      slug: "merge-k-sorted-lists",
      title: "Merge K Sorted Lists",
      difficulty: "Hard",
      persona: "strict",
      inputMode: "text",
      summaryMarkdown: "### Strengths\n- Used min-heap.",
      transcriptSaved: true,
      transcript: [{ role: "user", content: "Min-heap of size k." }],
    });
    assert.equal(savedWithTx.transcriptSaved, true);
    assert.equal(savedWithTx.transcript.length, 1);

    let list = await storage.getInterviews();
    assert.equal(list.length, 2);

    list = await storage.deleteInterview("int-test-1");
    assert.equal(list.length, 1);
    assert.equal(list[0].id, "int-test-2");

    await storage.clearInterviews();
    assert.equal((await storage.getInterviews()).length, 0);
  });
});

describe("End-to-End Text Interview Flow & Timer Completion (Mocked)", () => {
  it("runs start -> turns -> API failure recovery -> timer timeout -> feedback report", async () => {
    const ctx = {
      title: "Two Sum",
      difficulty: "Easy",
      language: "C++",
      description: "Find two indices adding up to target.",
      constraints: "2 <= n <= 10^4",
      code: "",
    };

    const session = engine.createInterviewSession({
      slug: "two-sum",
      title: ctx.title,
      difficulty: ctx.difficulty,
      language: ctx.language,
      persona: "realistic",
      inputMode: "text",
      durationMs: 15 * 60 * 1000,
    });

    // Reuse existing timer engine
    let ts = timer.createTimerState({
      slug: "two-sum",
      title: "Two Sum",
      difficulty: "Easy",
      mode: "interview",
      durationMs: session.durationMs,
    });
    ts = timer.startTimer(ts, 100000);
    assert.equal(ts.status, "running");

    const fakeAdapter = {
      send: async ({ messages }) => {
        const last = messages[messages.length - 1].content;
        if (last.includes("Begin the interview")) {
          return { content: "Hi! Confirming Two Sum in C++. Any clarifying questions? [[STAGE:clarification]]", provider: "groq", model: "openai/gpt-oss-20b" };
        }
        if (last.includes("FAIL_ME")) {
          throw new Error("Simulated outage");
        }
        if (last.includes("feedback report")) {
          return { content: "### Problem Understanding\n- Clarified duplicates.\n### Suggested Practice Topics\n- Hash Map", provider: "groq", model: "openai/gpt-oss-120b" };
        }
        return { content: "Duplicates are allowed. What initial approach comes to mind? [[STAGE:approach]]", provider: "groq", model: "openai/gpt-oss-120b" };
      },
    };

    modelRouter.resetModelHealth();
    const startRes = await modelRouter.routeTask({
      task: "interview_start",
      messages: prompts.buildMessages("interview_start", { context: ctx, settings: constants.DEFAULT_SETTINGS, meta: { stage: session.stage, persona: session.persona } }),
      providerKeys: { groq: "gsk_test" },
      adaptersOverride: { groq: fakeAdapter },
    });
    const p1 = engine.parseStageDirective(startRes.content);
    session.stage = engine.resolveSafeStage(session.stage, p1.nextStage);
    assert.equal(session.stage, "clarification");
    session.messages.push({ role: "assistant", content: p1.cleanText });

    const turnRes = await modelRouter.routeTask({
      task: "interview_turn",
      messages: prompts.buildMessages("interview_turn", { context: ctx, settings: constants.DEFAULT_SETTINGS, history: session.messages, userMessage: "Are duplicate numbers allowed?", meta: { stage: session.stage, persona: session.persona } }),
      providerKeys: { groq: "gsk_test" },
      adaptersOverride: { groq: fakeAdapter },
    });
    const p2 = engine.parseStageDirective(turnRes.content);
    session.stage = engine.resolveSafeStage(session.stage, p2.nextStage);
    assert.equal(session.stage, "approach");
    session.messages.push({ role: "user", content: "Are duplicate numbers allowed?" });
    session.messages.push({ role: "assistant", content: p2.cleanText });

    // Simulated API failure surfaces cleanly without throwing unhandled rejection
    await assert.rejects(() =>
      modelRouter.routeTask({
        task: "interview_turn",
        messages: prompts.buildMessages("interview_turn", { context: ctx, settings: constants.DEFAULT_SETTINGS, history: session.messages, userMessage: "FAIL_ME", meta: { stage: session.stage, persona: session.persona } }),
        providerKeys: { groq: "gsk_test" },
        adaptersOverride: { groq: fakeAdapter },
      }),
    );

    // Timer completion triggers timeout state cleanly
    assert.equal(timer.isTimedOut(ts, 100000 + 15 * 60 * 1000 + 1), true);
    ts = timer.markTimedOut(ts, 100000 + 15 * 60 * 1000 + 1);
    assert.equal(ts.status, "timed_out");

    const fbRes = await modelRouter.routeTask({
      task: "interview_feedback",
      messages: prompts.buildMessages("interview_feedback", { context: ctx, settings: constants.DEFAULT_SETTINGS, history: session.messages, meta: { stageLabel: "Initial Approach", endReason: "timed_out" } }),
      providerKeys: { groq: "gsk_test" },
      adaptersOverride: { groq: fakeAdapter },
    });
    assert.ok(fbRes.content.includes("### Problem Understanding"));
    assert.ok(fbRes.content.includes("### Suggested Practice Topics"));
  });

  it("detects finish_reason=length truncation and isolates unfinished interviews per problem", async () => {
    const truncRes = await groq.send({
      model: "openai/gpt-oss-20b",
      apiKey: "gsk_test",
      messages: [{ role: "user", content: "hi" }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          model: "openai/gpt-oss-20b",
          choices: [{ finish_reason: "length", message: { content: "Half finished sentence" } }],
        }),
      }),
    });
    assert.equal(truncRes.truncated, true);
    assert.equal(truncRes.finishReason, "length");

    await storage.clearInterviews();
    await storage.saveInterview({
      id: "int-p1",
      slug: "two-sum",
      title: "Two Sum",
      status: "paused",
      durationMs: 900000,
      elapsedMs: 120000,
      remainingMs: 780000,
      transcriptSaved: true,
      codeSnapshot: "vector<int> ans;",
      transcript: [{ role: "user", content: "Using hash map" }],
    });
    await storage.saveInterview({
      id: "int-p2",
      slug: "merge-k-sorted-lists",
      title: "Merge K Sorted Lists",
      status: "completed",
      transcriptSaved: false,
    });
    const unfinishedTwoSum = await storage.getUnfinishedInterviewForSlug("two-sum");
    const unfinishedMerge = await storage.getUnfinishedInterviewForSlug("merge-k-sorted-lists");
    assert.equal(unfinishedTwoSum.id, "int-p1");
    assert.equal(unfinishedTwoSum.remainingMs, 780000);
    assert.equal(unfinishedTwoSum.codeSnapshot, "vector<int> ans;");
    assert.equal(unfinishedMerge, null);
    await storage.clearInterviews();
  });

  it("keeps internal navigation inside LeetAI and removes setup speech toggle & stage UI", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const contentSrc = fs.readFileSync(path.join(__dirname, "..", "content", "content.js"), "utf8");
    assert.ok(!contentSrc.includes("history.back("), "must never call window.history.back()");
    assert.ok(!contentSrc.includes('id="int-speak-toggle"'), "setup speech toggle must be removed");
    assert.ok(!contentSrc.includes('class="stage-track"'), "visible 8-stage progress bar must be removed");
    assert.ok(!contentSrc.includes('id="int-next-stage"'), "manual Next Stage button must be removed");
    assert.ok(contentSrc.includes('id="int-back-btn"'), "internal back arrow button must exist");
    assert.ok(contentSrc.includes("Leave this interview?"), "exit confirmation modal must exist");
    assert.ok(contentSrc.includes("Save &amp; Resume Later"), "Save & Resume Later option must exist");
    assert.ok(contentSrc.includes('id="int-tts-toggle"'), "single in-interview speaker icon must exist");
  });
});
