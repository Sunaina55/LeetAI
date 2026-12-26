(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  /**
   * Internal provider registry:
   * - Gemini & Groq are core free-tier-friendly providers.
   * - OpenAI is optional & paid: strictly excluded from routing unless the user
   *   provides a key AND explicitly consents via allowPaidOpenAI = true.
   */
  const PROVIDERS = {
    gemini: {
      id: "gemini",
      label: "Google Gemini",
      shortLabel: "Gemini",
      paid: false,
      endpointBase: "https://generativelanguage.googleapis.com/v1beta",
      defaultModel: "gemini-3.6-flash",
      keyPlaceholder: "AIza...",
      docsUrl: "https://aistudio.google.com/app/apikey",
      configVarName: "GEMINI_API_KEY",
    },
    groq: {
      id: "groq",
      label: "Groq",
      shortLabel: "Groq",
      paid: false,
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      modelsEndpoint: "https://api.groq.com/openai/v1/models",
      transcriptionEndpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
      whisperModels: ["whisper-large-v3-turbo", "whisper-large-v3"],
      maxAudioBytes: 5 * 1024 * 1024,
      maxRecordingSec: 90,
      defaultModel: "openai/gpt-oss-120b",
      keyPlaceholder: "gsk_...",
      docsUrl: "https://console.groq.com/keys",
      configVarName: "GROQ_API_KEY",
    },
    openai: {
      id: "openai",
      label: "OpenAI",
      shortLabel: "OpenAI",
      paid: true,
      endpoint: "https://api.openai.com/v1/chat/completions",
      modelsEndpoint: "https://api.openai.com/v1/models",
      defaultModel: "gpt-4o-mini",
      keyPlaceholder: "sk-...",
      docsUrl: "https://platform.openai.com/api-keys",
      configVarName: "OPENAI_API_KEY",
    },
  };

  const PROVIDER_ORDER = ["gemini", "groq", "openai"];

  // Retired / deprecated models strictly excluded from automatic routing
  const RETIRED_MODELS = new Set([
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "gemini-1.5-flash",
    "gemini-1.5-pro",
    "qwen/qwen3.6-27b",
    "llama-3.1-8b-instant",
    "llama-3.3-70b-versatile",
    "groq/compound",
    "groq/compound-mini",
  ]);

  /**
   * Newer models held back from default routes until validated via testing.
   * Verified live working models remain promoted in TASK_ROUTES below.
   */
  const CANDIDATE_MODELS = {
    gemini: ["gemini-3.8-flash", "gemini-3.1-pro-preview"],
    groq: ["qwen/qwen3-32b"], // Not active on all free-tier accounts — excluded from default routes
    openai: ["gpt-4o"],
  };

  const AI_ACTIONS = {
    GET_HINT: "get_hint",
    NEXT_LINE: "next_line",
    ANALYZE_CODE: "analyze_code",
    DEBUG_CODE: "debug_code",
    TEST_CASES: "test_cases",
    COPY_WITH_MAIN: "copy_with_main",
    CHAT: "chat",
    INTERVIEW_START: "interview_start",
    INTERVIEW_TURN: "interview_turn",
    INTERVIEW_FEEDBACK: "interview_feedback",
    SESSION_FEEDBACK: "session_feedback",
  };

  const TASK_LABELS = {
    get_hint: "Progressive Hints",
    next_line: "Next Step",
    analyze_code: "Analyze Code",
    debug_code: "Smart Debugger",
    test_cases: "Test Cases",
    copy_with_main: "Copy with Main",
    chat: "Context-aware Chat",
    interview_start: "Interview Mode",
    interview_turn: "Interview Mode",
    interview_feedback: "Interview Feedback",
    session_feedback: "Post-Session Feedback",
  };

  /**
   * Centralized deterministic task-to-model routing registry.
   * - Quick tasks (next_line, Level 1-2 hints) prioritize verified low-latency models.
   * - Heavy reasoning tasks (analyze_code, debug_code, Level 3-4 hints) use stronger models.
   * - Unverified model IDs (e.g. qwen/qwen3-32b) are excluded from default routes to prevent wasted retries.
   * - OpenAI entries are skipped unless allowPaidOpenAI === true.
   * - Zero extra LLM calls are ever made to pick a model.
   */
  const FAST_HINT_ROUTE = [
    { provider: "gemini", model: "gemini-3.5-flash-lite" },
    { provider: "groq", model: "openai/gpt-oss-20b" },
    { provider: "gemini", model: "gemini-3.6-flash" },
    { provider: "groq", model: "openai/gpt-oss-120b" },
    { provider: "openai", model: "gpt-4o-mini" },
  ];

  const TASK_ROUTES = {
    get_hint: [
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    debug_code: [
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    chat: [
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    interview_start: [
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    interview_turn: [
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    session_feedback: [
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    interview_feedback: [
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    analyze_code: [
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    next_line: [
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    test_cases: [
      { provider: "groq", model: "qwen/qwen3.8-27b" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
    copy_with_main: [
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "gemini", model: "gemini-3.6-flash" },
      { provider: "openai", model: "gpt-4o-mini" },
    ],
  };

  // Bounded task-specific timeouts (ms) so slow requests fail fast into fallback
  const TASK_TIMEOUTS_MS = {
    next_line: 7000,
    get_hint: 10000,
    interview_start: 10000,
    test_cases: 12000,
    chat: 15000,
    interview_turn: 15000,
    debug_code: 18000,
    analyze_code: 18000,
    session_feedback: 18000,
    interview_feedback: 20000,
    copy_with_main: 24000,
  };

  // Token limits sized with headroom for reasoning models (concise prompts keep visible output tight)
  const TASK_TOKEN_LIMITS = {
    next_line: 420,
    get_hint: 650,
    interview_start: 650,
    interview_turn: 1000,
    chat: 750,
    test_cases: 800,
    debug_code: 900,
    analyze_code: 900,
    session_feedback: 1100,
    interview_feedback: 1600,
    copy_with_main: 2200,
  };

  const CACHEABLE_TASKS = new Set([
    "get_hint",
    "next_line",
    "analyze_code",
    "debug_code",
    "test_cases",
    "copy_with_main",
  ]);

  const LANGUAGES = [
    "C++",
    "Python3",
    "Python",
    "Java",
    "JavaScript",
    "TypeScript",
    "C",
    "C#",
    "Go",
    "Rust",
    "Kotlin",
    "Swift",
  ];

  const DEFAULT_SETTINGS = {
    preferredLanguage: "C++",
    hintDepth: "balanced", // gentle | balanced | detailed
    responseLength: "concise", // concise (default) | standard | indepth
    teachingStyle: "socratic", // socratic | direct | visual | technical
    timers: {
      easy: 15,
      medium: 30,
      hard: 45,
    },
    autoStartTimer: false,
    interviewerStrictness: "balanced", // supportive | balanced | strict
    interview: {
      persona: "realistic", // friendly | realistic | strict
      inputMode: "text", // text | voice
      speakResponses: false,
      saveTranscript: false,
      durationMode: "difficulty", // difficulty | custom
      customDurationMin: 30,
    },
    saveHistory: true,
    allowPaidOpenAI: false, // Explicit user consent required before using OpenAI paid API
    providers: {
      gemini: { apiKey: "" },
      groq: { apiKey: "" },
      openai: { apiKey: "" },
    },
    connectionStatus: {}, // Cached status from last Save & Connect
    sidebar: {
      width: 420,
      isOpen: false,
      activeTab: "mentor",
    },
  };

  const STORAGE_KEYS = {
    SETTINGS: "leetai_settings",
    TIMERS: "leetai_timers",
    SESSIONS: "leetai_sessions",
    CONVERSATIONS: "leetai_conversations",
    INTERVIEWS: "leetai_interviews",
    ANALYTICS: "leetai_analytics",
    JOURNAL: "leetai_journal",
    REVISIONS: "leetai_revisions",
    HINT_PROGRESS: "leetai_hint_progress",
    ACTIVE_PROBLEM: "leetai_active_problem",
  };

  const MESSAGE_TYPES = {
    AI_REQUEST: "LEETAI_AI_REQUEST",
    TRANSCRIBE_AUDIO: "LEETAI_TRANSCRIBE_AUDIO",
    SAVE_AND_CONNECT: "LEETAI_SAVE_AND_CONNECT",
    GET_API_STATUS: "LEETAI_GET_API_STATUS",
    SET_ALARM: "LEETAI_SET_ALARM",
    CLEAR_ALARM: "LEETAI_CLEAR_ALARM",
    TIMER_TIMEOUT: "LEETAI_TIMER_TIMEOUT",
    TOGGLE_SIDEBAR: "LEETAI_TOGGLE_SIDEBAR",
    OPEN_SIDEBAR_TAB: "LEETAI_OPEN_SIDEBAR_TAB",
    GET_PAGE_STATE: "LEETAI_GET_PAGE_STATE",
    START_INTERVIEW: "LEETAI_START_INTERVIEW",
    URL_CHANGED: "LEETAI_URL_CHANGED",
    NOTIFY: "LEETAI_NOTIFY",
  };

  const MAX_HISTORY_PROBLEMS = 40;
  const MAX_MESSAGES_PER_PROBLEM = 60;
  const MAX_SESSIONS = 200;
  const MAX_INTERVIEWS = 50;
  const MAX_JOURNAL_ENTRIES = 200;
  const MAX_REVISIONS = 200;

  LeetAI.constants = {
    PROVIDERS,
    PROVIDER_ORDER,
    RETIRED_MODELS,
    CANDIDATE_MODELS,
    FAST_HINT_ROUTE,
    TASK_ROUTES,
    TASK_TIMEOUTS_MS,
    TASK_TOKEN_LIMITS,
    CACHEABLE_TASKS,
    TASK_LABELS,
    LANGUAGES,
    DEFAULT_SETTINGS,
    STORAGE_KEYS,
    MESSAGE_TYPES,
    AI_ACTIONS,
    MAX_HISTORY_PROBLEMS,
    MAX_MESSAGES_PER_PROBLEM,
    MAX_SESSIONS,
    MAX_INTERVIEWS,
    MAX_JOURNAL_ENTRIES,
    MAX_REVISIONS,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.constants;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
