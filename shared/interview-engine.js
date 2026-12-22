(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  const STAGES = [
    {
      id: "introduction",
      label: "Problem Introduction",
      shortLabel: "Intro",
      goal: "Briefly welcome the candidate, confirm the problem and language, and ask if anything is unclear.",
    },
    {
      id: "clarification",
      label: "Candidate Clarification",
      shortLabel: "Clarify",
      goal: "Answer clarifying questions about constraints/edge cases and ask for their initial approach.",
    },
    {
      id: "approach",
      label: "Initial Approach",
      shortLabel: "Approach",
      goal: "Evaluate their proposed algorithm, challenge weak assumptions or inefficiency, and probe trade-offs.",
    },
    {
      id: "complexity",
      label: "Complexity Discussion",
      shortLabel: "Big-O",
      goal: "Ask for time and space complexity with justification, then invite them to start coding when solid.",
    },
    {
      id: "coding",
      label: "Coding",
      shortLabel: "Coding",
      goal: "Let them code while thinking out loud. Review submitted code snapshots without giving away full code.",
    },
    {
      id: "debugging",
      label: "Debugging & Edge Cases",
      shortLabel: "Debug",
      goal: "Walk through tricky edge cases, invariants, and concrete bugs in their current code.",
    },
    {
      id: "explanation",
      label: "Final Explanation",
      shortLabel: "Explain",
      goal: "Ask for a concise summary of the final solution, invariants, complexity, and possible follow-ups.",
    },
    {
      id: "feedback",
      label: "Interview Feedback",
      shortLabel: "Feedback",
      goal: "Deliver a grounded, structured final report based only on observed evidence.",
    },
  ];

  const STAGE_IDS = STAGES.map((s) => s.id);
  const ACTIVE_STAGE_IDS = STAGE_IDS.filter((id) => id !== "feedback");

  function getStageIndex(stageId) {
    const idx = STAGE_IDS.indexOf(stageId);
    return idx >= 0 ? idx : 0;
  }

  function getStageInfo(stageId) {
    return STAGES[getStageIndex(stageId)] || STAGES[0];
  }

  function getNextStage(stageId) {
    const idx = getStageIndex(stageId);
    if (idx < STAGES.length - 1) return STAGES[idx + 1].id;
    return "feedback";
  }

  function createInterviewSession({
    id,
    slug,
    title,
    difficulty,
    language,
    persona,
    inputMode,
    speakResponses,
    saveTranscript,
    durationMs,
    initialCode,
  }) {
    return {
      id: id || `int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      slug: slug || "unknown",
      title: title || "LeetCode Problem",
      difficulty: difficulty || "",
      language: language || "C++",
      persona: ["friendly", "realistic", "strict"].includes(persona) ? persona : "realistic",
      inputMode: inputMode === "voice" ? "voice" : "text",
      speakResponses: Boolean(speakResponses),
      saveTranscript: Boolean(saveTranscript),
      durationMs: Math.max(60 * 1000, Number(durationMs) || 30 * 60 * 1000),
      stage: "introduction",
      status: "active", // active | completed | timed_out | ended_early
      lastCodeSnapshot: String(initialCode || ""),
      messages: [],
      turnsCount: 0,
      reportMarkdown: "",
      reportMeta: null,
      savedRecordId: null,
      startedAt: Date.now(),
      endedAt: null,
    };
  }

  function normalizeLines(code) {
    return String(code || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /**
   * Detects meaningful code changes between snapshots (used only on submit or explicit review,
   * never on every keystroke).
   */
  function computeCodeChangeSummary(prevCode, nextCode) {
    const prev = String(prevCode || "").trim();
    const next = String(nextCode || "").trim();
    if (!next && !prev) return { changed: false, summary: "No code written yet." };
    if (!next && prev) return { changed: true, summary: "Editor was cleared." };
    if (next === prev) return { changed: false, summary: "No code changes since last turn." };

    const prevLines = normalizeLines(prev);
    const nextLines = normalizeLines(next);
    const delta = nextLines.length - prevLines.length;
    if (!prev && next) {
      return {
        changed: true,
        summary: `Candidate added initial code (${nextLines.length} non-empty lines).`,
      };
    }

    const prevSet = new Set(prevLines);
    let added = 0;
    for (const line of nextLines) {
      if (!prevSet.has(line)) added++;
    }
    const deltaStr = delta > 0 ? `+${delta}` : String(delta);
    return {
      changed: true,
      summary: `Code updated (${nextLines.length} lines, net ${deltaStr}, ~${added} new/modified lines).`,
    };
  }

  /**
   * Strips optional hidden `[[STAGE:stage_id]]` directive emitted by the interviewer model.
   * Returns `{ cleanText, nextStage }` so visible UI & TTS never display control markers.
   */
  function parseStageDirective(rawText) {
    const text = String(rawText || "");
    let nextStage = null;
    const cleanText = text
      .replace(/\[\[\s*STAGE\s*:\s*([a-z_]+)\s*\]\]/gi, (_, rawId) => {
        const candidate = String(rawId || "").toLowerCase().trim();
        if (STAGE_IDS.includes(candidate)) nextStage = candidate;
        return "";
      })
      .trim();
    return { cleanText, nextStage };
  }

  /**
   * Allows adaptive internal focus updates across active interview stages while
   * preventing ordinary turns from jumping prematurely into "feedback".
   */
  function resolveSafeStage(currentStage, suggestedStage) {
    if (!suggestedStage || !STAGE_IDS.includes(suggestedStage)) return currentStage;
    if (suggestedStage === "feedback") return currentStage;
    return suggestedStage;
  }

  /**
   * Lightweight helper for preparing text to speak via browser SpeechSynthesis.
   * Removes Markdown symbols, code blocks, and raw URLs so spoken turns sound natural.
   */
  function toSpokenText(markdownText) {
    let s = String(markdownText || "");
    // Strip stage markers if any slipped in
    s = s.replace(/\[\[\s*STAGE\s*:\s*[a-z_]+\s*\]\]/gi, "");
    // Replace fenced code blocks with a brief spoken reference
    s = s.replace(/```[\s\S]*?```/g, " I've shown a short snippet in the chat. ");
    // Replace markdown links [label](url) -> label
    s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    // Strip inline markdown formatting
    s = s.replace(/`([^`]+)`/g, "$1");
    s = s.replace(/^#{1,6}\s*/gm, "");
    s = s.replace(/\*\*|__|~~|\*/g, "");
    s = s.replace(/^\s*[-*+]\s+/gm, "");
    // Make common complexity symbols speak cleanly
    s = s
      .replace(/O\(([^)]+)\)/g, (_, inner) => `O of ${inner.replace(/×/g, " times ").replace(/²/g, " squared").replace(/³/g, " cubed")}`)
      .replace(/\s+/g, " ")
      .trim();
    return s;
  }

  LeetAI.interviewEngine = {
    STAGES,
    STAGE_IDS,
    ACTIVE_STAGE_IDS,
    getStageIndex,
    getStageInfo,
    getNextStage,
    createInterviewSession,
    computeCodeChangeSummary,
    parseStageDirective,
    resolveSafeStage,
    toSpokenText,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.interviewEngine;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
