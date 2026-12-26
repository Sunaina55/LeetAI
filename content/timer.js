(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  function getDurationForDifficulty(difficulty, timerPrefs) {
    const prefs = timerPrefs || { easy: 15, medium: 30, hard: 45 };
    const key = String(difficulty || "medium").toLowerCase();
    let minutes = prefs.medium || 30;
    if (key === "easy") minutes = prefs.easy || 15;
    else if (key === "hard") minutes = prefs.hard || 45;
    else minutes = prefs.medium || 30;
    return Math.max(1, Number(minutes)) * 60 * 1000;
  }

  function createTimerState({ slug, title, difficulty, mode, durationMs }) {
    return {
      slug: slug || "",
      title: title || "",
      difficulty: difficulty || "Medium",
      mode: mode || "learning",
      durationMs: Math.max(60 * 1000, Number(durationMs) || 30 * 60 * 1000),
      startedAt: null,
      accumulatedMs: 0,
      status: "idle", // idle | running | paused | completed | timed_out
      completedAt: null,
      aiUnlockedAfterEnd: false,
      sessionRecorded: false,
    };
  }

  function getElapsedMs(state, now = Date.now()) {
    if (!state) return 0;
    const base = Math.max(0, Number(state.accumulatedMs) || 0);
    if (state.status === "running" && state.startedAt) {
      return base + Math.max(0, now - state.startedAt);
    }
    return base;
  }

  function getRemainingMs(state, now = Date.now()) {
    if (!state) return 0;
    const elapsed = getElapsedMs(state, now);
    return Math.max(0, (Number(state.durationMs) || 0) - elapsed);
  }

  function isTimedOut(state, now = Date.now()) {
    if (!state) return false;
    if (state.status === "timed_out") return true;
    return state.status === "running" && getRemainingMs(state, now) <= 0;
  }

  function startTimer(state, now = Date.now()) {
    if (!state) return state;
    if (state.status === "running") return state;
    if (state.status === "completed" || state.status === "timed_out") {
      return {
        ...state,
        accumulatedMs: 0,
        startedAt: now,
        status: "running",
        completedAt: null,
        aiUnlockedAfterEnd: false,
        sessionRecorded: false,
      };
    }
    return {
      ...state,
      startedAt: now,
      status: "running",
    };
  }

  function pauseTimer(state, now = Date.now()) {
    if (!state || state.status !== "running") return state;
    const elapsed = getElapsedMs(state, now);
    return {
      ...state,
      accumulatedMs: Math.min(elapsed, state.durationMs),
      startedAt: null,
      status: "paused",
    };
  }

  function resumeTimer(state, now = Date.now()) {
    if (!state || state.status !== "paused") return state;
    return {
      ...state,
      startedAt: now,
      status: "running",
    };
  }

  function resetTimer(state, newDurationMs) {
    if (!state) return state;
    return {
      ...state,
      durationMs: newDurationMs != null ? Math.max(60 * 1000, newDurationMs) : state.durationMs,
      accumulatedMs: 0,
      startedAt: null,
      status: "idle",
      completedAt: null,
      aiUnlockedAfterEnd: false,
      sessionRecorded: false,
    };
  }

  function completeTimer(state, now = Date.now()) {
    if (!state) return state;
    const elapsed = Math.min(getElapsedMs(state, now), state.durationMs);
    return {
      ...state,
      accumulatedMs: elapsed,
      startedAt: null,
      status: "completed",
      completedAt: now,
      aiUnlockedAfterEnd: true,
    };
  }

  function markTimedOut(state, now = Date.now()) {
    if (!state) return state;
    return {
      ...state,
      accumulatedMs: state.durationMs,
      startedAt: null,
      status: "timed_out",
      completedAt: now,
      aiUnlockedAfterEnd: true,
    };
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
    return `${pad(mins)}:${pad(secs)}`;
  }

  function formatMinutesShort(ms) {
    const mins = Math.round((Number(ms) || 0) / 60000);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }

  LeetAI.timer = {
    getDurationForDifficulty,
    createTimerState,
    getElapsedMs,
    getRemainingMs,
    isTimedOut,
    startTimer,
    pauseTimer,
    resumeTimer,
    resetTimer,
    completeTimer,
    markTimedOut,
    formatDuration,
    formatMinutesShort,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.timer;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
