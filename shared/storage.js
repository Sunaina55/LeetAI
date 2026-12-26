(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const constants =
    LeetAI.constants ||
    (typeof require === "function" ? require("./constants.js") : null);

  function clone(val) {
    return JSON.parse(JSON.stringify(val));
  }

  /**
   * Migrates settings from older schemas seamlessly so users never re-enter keys:
   * - v2.0 legacy `apiConfig: { provider, apiKey }` -> `providers[provider].apiKey`
   * - v2.1 `providers.{gemini,groq}.apiKey` -> preserved cleanly
   * - drops obsolete OpenRouter / manual taskOverrides / fallback toggles silently
   */
  function mergeSettings(raw) {
    const base = clone(constants.DEFAULT_SETTINGS);
    if (!raw || typeof raw !== "object") return base;

    const mergedProviders = clone(base.providers);
    if (raw.providers && typeof raw.providers === "object") {
      for (const pid of constants.PROVIDER_ORDER) {
        const entry = raw.providers[pid];
        if (entry && typeof entry === "object" && typeof entry.apiKey === "string") {
          mergedProviders[pid] = { apiKey: entry.apiKey.trim() };
        }
      }
    }

    // Legacy v2.0 migration: apiConfig -> providers[provider]
    if (raw.apiConfig && typeof raw.apiConfig === "object") {
      const legacyProv = raw.apiConfig.provider;
      const legacyKey =
        typeof raw.apiConfig.apiKey === "string" ? raw.apiConfig.apiKey.trim() : "";
      if (legacyKey && constants.PROVIDERS[legacyProv] && !mergedProviders[legacyProv].apiKey) {
        mergedProviders[legacyProv].apiKey = legacyKey;
      }
    }

    const merged = {
      preferredLanguage: raw.preferredLanguage || base.preferredLanguage,
      hintDepth: ["gentle", "balanced", "detailed"].includes(raw.hintDepth)
        ? raw.hintDepth
        : base.hintDepth,
      responseLength: ["concise", "standard", "indepth"].includes(raw.responseLength)
        ? raw.responseLength
        : base.responseLength,
      teachingStyle: ["socratic", "direct", "visual", "technical"].includes(raw.teachingStyle)
        ? raw.teachingStyle
        : base.teachingStyle,
      timers: {
        ...base.timers,
        ...(raw.timers && typeof raw.timers === "object" ? raw.timers : {}),
      },
      autoStartTimer:
        typeof raw.autoStartTimer === "boolean" ? raw.autoStartTimer : base.autoStartTimer,
      interviewerStrictness: ["supportive", "balanced", "strict"].includes(
        raw.interviewerStrictness,
      )
        ? raw.interviewerStrictness
        : base.interviewerStrictness,
      interview: (() => {
        const src = raw.interview && typeof raw.interview === "object" ? raw.interview : {};
        const fallbackPersona =
          raw.interviewerStrictness === "supportive"
            ? "friendly"
            : raw.interviewerStrictness === "strict"
              ? "strict"
              : base.interview.persona;
        const customMin = Number(src.customDurationMin);
        return {
          persona: ["friendly", "realistic", "strict"].includes(src.persona)
            ? src.persona
            : fallbackPersona,
          inputMode: ["text", "voice"].includes(src.inputMode)
            ? src.inputMode
            : base.interview.inputMode,
          speakResponses:
            typeof src.speakResponses === "boolean"
              ? src.speakResponses
              : base.interview.speakResponses,
          saveTranscript:
            typeof src.saveTranscript === "boolean"
              ? src.saveTranscript
              : base.interview.saveTranscript,
          durationMode: ["difficulty", "custom"].includes(src.durationMode)
            ? src.durationMode
            : base.interview.durationMode,
          customDurationMin:
            Number.isFinite(customMin) && customMin >= 5 && customMin <= 120
              ? Math.round(customMin)
              : base.interview.customDurationMin,
        };
      })(),
      saveHistory: typeof raw.saveHistory === "boolean" ? raw.saveHistory : base.saveHistory,
      allowPaidOpenAI:
        typeof raw.allowPaidOpenAI === "boolean" ? raw.allowPaidOpenAI : base.allowPaidOpenAI,
      providers: mergedProviders,
      connectionStatus:
        raw.connectionStatus && typeof raw.connectionStatus === "object"
          ? clone(raw.connectionStatus)
          : {},
      sidebar: {
        ...base.sidebar,
        ...(raw.sidebar && typeof raw.sidebar === "object" ? raw.sidebar : {}),
      },
    };

    for (const diff of ["easy", "medium", "hard"]) {
      const n = Number(merged.timers[diff]);
      merged.timers[diff] =
        Number.isFinite(n) && n >= 1 && n <= 180 ? Math.round(n) : base.timers[diff];
    }

    const w = Number(merged.sidebar.width);
    merged.sidebar.width =
      Number.isFinite(w) && w >= 320 && w <= 760 ? Math.round(w) : base.sidebar.width;
    if (merged.sidebar.activeTab === "practice") {
      merged.sidebar.activeTab = "interview";
    }
    if (!["mentor", "interview", "progress", "settings"].includes(merged.sidebar.activeTab)) {
      merged.sidebar.activeTab = "mentor";
    }

    return merged;
  }

  function getChromeStorage() {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      return chrome.storage.local;
    }
    return null;
  }

  const memoryStore = {};

  async function storageGet(key) {
    const store = getChromeStorage();
    if (!store) return memoryStore[key];
    return new Promise((resolve, reject) => {
      store.get([key], (result) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(result ? result[key] : undefined);
      });
    });
  }

  async function storageSet(key, value) {
    const store = getChromeStorage();
    if (!store) {
      memoryStore[key] = clone(value);
      return;
    }
    return new Promise((resolve, reject) => {
      store.set({ [key]: value }, () => {
        if (chrome.runtime && chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });
  }

  async function getSettings() {
    const raw = await storageGet(constants.STORAGE_KEYS.SETTINGS);
    return mergeSettings(raw);
  }

  async function saveSettings(partial) {
    const current = await getSettings();
    const nextProviders = clone(current.providers);
    if (partial && partial.providers && typeof partial.providers === "object") {
      for (const pid of constants.PROVIDER_ORDER) {
        if (partial.providers[pid] && typeof partial.providers[pid] === "object") {
          nextProviders[pid] = {
            apiKey:
              typeof partial.providers[pid].apiKey === "string"
                ? partial.providers[pid].apiKey.trim()
                : nextProviders[pid].apiKey,
          };
        }
      }
    }

    const next = mergeSettings({
      ...current,
      ...partial,
      timers: {
        ...current.timers,
        ...(partial && partial.timers ? partial.timers : {}),
      },
      providers: nextProviders,
      connectionStatus:
        partial && partial.connectionStatus !== undefined
          ? partial.connectionStatus
          : current.connectionStatus,
      interview: {
        ...current.interview,
        ...(partial && partial.interview ? partial.interview : {}),
      },
      sidebar: {
        ...current.sidebar,
        ...(partial && partial.sidebar ? partial.sidebar : {}),
      },
    });
    await storageSet(constants.STORAGE_KEYS.SETTINGS, next);
    return next;
  }

  async function resetSettings() {
    const fresh = clone(constants.DEFAULT_SETTINGS);
    await storageSet(constants.STORAGE_KEYS.SETTINGS, fresh);
    return fresh;
  }

  async function getTimers() {
    const raw = await storageGet(constants.STORAGE_KEYS.TIMERS);
    return raw && typeof raw === "object" ? raw : {};
  }

  async function getTimerForProblem(slug) {
    if (!slug) return null;
    const timers = await getTimers();
    return timers[slug] || null;
  }

  async function saveTimerForProblem(slug, state) {
    if (!slug) return;
    const timers = await getTimers();
    timers[slug] = state;
    await storageSet(constants.STORAGE_KEYS.TIMERS, timers);
  }

  async function removeTimerForProblem(slug) {
    if (!slug) return;
    const timers = await getTimers();
    delete timers[slug];
    await storageSet(constants.STORAGE_KEYS.TIMERS, timers);
  }

  async function getHintProgress(slug) {
    if (!slug) return { level: 0, hints: [] };
    const all = (await storageGet(constants.STORAGE_KEYS.HINT_PROGRESS)) || {};
    const entry = all[slug];
    if (!entry || typeof entry !== "object") return { level: 0, hints: [] };
    return {
      level: Math.max(0, Math.min(4, Number(entry.level) || 0)),
      hints: Array.isArray(entry.hints) ? entry.hints.slice(-4) : [],
    };
  }

  async function saveHintProgress(slug, progress) {
    if (!slug) return;
    const all = (await storageGet(constants.STORAGE_KEYS.HINT_PROGRESS)) || {};
    all[slug] = {
      level: Math.max(0, Math.min(4, Number(progress.level) || 0)),
      hints: Array.isArray(progress.hints) ? progress.hints.slice(-4) : [],
      updatedAt: Date.now(),
    };
    await storageSet(constants.STORAGE_KEYS.HINT_PROGRESS, all);
  }

  async function clearHintProgress(slug) {
    if (!slug) return;
    const all = (await storageGet(constants.STORAGE_KEYS.HINT_PROGRESS)) || {};
    delete all[slug];
    await storageSet(constants.STORAGE_KEYS.HINT_PROGRESS, all);
  }

  async function getSessions() {
    const raw = await storageGet(constants.STORAGE_KEYS.SESSIONS);
    return Array.isArray(raw) ? raw : [];
  }

  async function addSession(session) {
    const sessions = await getSessions();
    const entry = {
      id: session.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      slug: session.slug || "unknown",
      title: session.title || "Untitled Problem",
      difficulty: session.difficulty || "Medium",
      mode: session.mode || "practice",
      language: session.language || "C++",
      status: session.status || "completed",
      durationMs: Math.max(0, Number(session.durationMs) || 0),
      elapsedMs: Math.max(0, Number(session.elapsedMs) || 0),
      hintsUsed: Math.max(0, Number(session.hintsUsed) || 0),
      completedAt: session.completedAt || Date.now(),
    };
    sessions.unshift(entry);
    if (sessions.length > constants.MAX_SESSIONS) {
      sessions.length = constants.MAX_SESSIONS;
    }
    await storageSet(constants.STORAGE_KEYS.SESSIONS, sessions);
    return entry;
  }

  async function clearSessions() {
    await storageSet(constants.STORAGE_KEYS.SESSIONS, []);
  }

  async function getAllConversations() {
    const raw = await storageGet(constants.STORAGE_KEYS.CONVERSATIONS);
    return raw && typeof raw === "object" ? raw : {};
  }

  async function getConversation(slug) {
    if (!slug) return [];
    const all = await getAllConversations();
    return Array.isArray(all[slug]) ? all[slug] : [];
  }

  async function saveConversation(slug, messages) {
    if (!slug) return;
    const all = await getAllConversations();
    const trimmed = Array.isArray(messages)
      ? messages.slice(-constants.MAX_MESSAGES_PER_PROBLEM)
      : [];
    all[slug] = trimmed;

    const keys = Object.keys(all);
    if (keys.length > constants.MAX_HISTORY_PROBLEMS) {
      keys
        .sort((a, b) => {
          const lastA = all[a][all[a].length - 1]?.timestamp || 0;
          const lastB = all[b][all[b].length - 1]?.timestamp || 0;
          return lastA - lastB;
        })
        .slice(0, keys.length - constants.MAX_HISTORY_PROBLEMS)
        .forEach((k) => delete all[k]);
    }
    await storageSet(constants.STORAGE_KEYS.CONVERSATIONS, all);
  }

  async function clearConversation(slug) {
    if (!slug) return;
    const all = await getAllConversations();
    delete all[slug];
    await storageSet(constants.STORAGE_KEYS.CONVERSATIONS, all);
  }

  async function clearAllConversations() {
    await storageSet(constants.STORAGE_KEYS.CONVERSATIONS, {});
  }

  async function getInterviews() {
    const raw = await storageGet(constants.STORAGE_KEYS.INTERVIEWS);
    return Array.isArray(raw) ? raw : [];
  }

  async function getUnfinishedInterviewForSlug(slug) {
    if (!slug) return null;
    const list = await getInterviews();
    const key = String(slug).toLowerCase();
    return (
      list.find(
        (item) =>
          item &&
          String(item.slug || "").toLowerCase() === key &&
          (item.status === "paused" || item.status === "active"),
      ) || null
    );
  }

  async function saveInterview(record) {
    if (!record || typeof record !== "object") return null;
    const list = await getInterviews();
    const allowedStatus = ["active", "paused", "completed", "timed_out"];
    const resolvedStatus = allowedStatus.includes(record.status)
      ? record.status
      : record.endReason === "timed_out"
        ? "timed_out"
        : record.endReason === "paused"
          ? "paused"
          : "completed";
    const transcriptAuthorized = Boolean(record.transcriptSaved);
    // Privacy: never persist raw audio fields; persist transcript & code snapshot ONLY with consent
    const entry = {
      id: record.id || `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      slug: record.slug || "unknown",
      title: record.title || "Untitled Problem",
      difficulty: record.difficulty || "Unknown",
      language: record.language || "C++",
      persona: ["friendly", "realistic", "strict"].includes(record.persona)
        ? record.persona
        : "realistic",
      inputMode: record.inputMode === "voice" ? "voice" : "text",
      durationMs: Math.max(0, Number(record.durationMs) || 0),
      elapsedMs: Math.max(0, Number(record.elapsedMs) || 0),
      remainingMs:
        record.remainingMs != null
          ? Math.max(0, Number(record.remainingMs) || 0)
          : Math.max(0, (Number(record.durationMs) || 0) - (Number(record.elapsedMs) || 0)),
      status: resolvedStatus,
      internalStage: record.internalStage || record.stageReached || "introduction",
      stageReached: record.stageReached || record.internalStage || "introduction",
      turnsCount: Math.max(0, Number(record.turnsCount) || 0),
      endReason: record.endReason || resolvedStatus,
      summaryMarkdown: String(record.summaryMarkdown || "").slice(0, 8000),
      feedbackGenerated: Boolean(record.feedbackGenerated || record.summaryMarkdown),
      isCodePartial: Boolean(record.isCodePartial),
      transcriptSaved: transcriptAuthorized,
      codeSnapshot:
        transcriptAuthorized && typeof record.codeSnapshot === "string"
          ? record.codeSnapshot.slice(0, 8000)
          : "",
      transcript:
        transcriptAuthorized && Array.isArray(record.transcript)
          ? record.transcript
              .filter((m) => m && (m.role === "user" || m.role === "assistant") && m.content)
              .slice(-60)
              .map((m) => ({
                role: m.role,
                content: String(m.content).slice(0, 2500),
                stage: m.stage || "",
                timestamp: m.timestamp || Date.now(),
              }))
          : null,
      createdAt: record.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    const existingIdx = list.findIndex((item) => item && item.id === entry.id);
    if (existingIdx >= 0) {
      entry.createdAt = list[existingIdx].createdAt || entry.createdAt;
      list[existingIdx] = entry;
    } else {
      list.unshift(entry);
    }

    const maxItems = constants.MAX_INTERVIEWS || 50;
    if (list.length > maxItems) list.length = maxItems;
    await storageSet(constants.STORAGE_KEYS.INTERVIEWS, list);
    return entry;
  }

  async function deleteInterview(id) {
    if (!id) return [];
    const list = await getInterviews();
    const next = list.filter((item) => item && item.id !== id);
    await storageSet(constants.STORAGE_KEYS.INTERVIEWS, next);
    return next;
  }

  async function clearInterviews() {
    await storageSet(constants.STORAGE_KEYS.INTERVIEWS, []);
  }

  // ---------- Analytics, Mistake Journal & Revision List ----------
  function todayKey(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  function createEmptyProblemAnalytics(slug, meta = {}) {
    return {
      slug: String(slug || "").toLowerCase(),
      title: meta.title || slug || "LeetCode Problem",
      difficulty: ["Easy", "Medium", "Hard"].includes(meta.difficulty) ? meta.difficulty : "",
      language: meta.language || "",
      topics: Array.isArray(meta.topics) ? meta.topics.slice(0, 12) : [],
      counts: { get_hint: 0, next_line: 0, analyze_code: 0, test_cases: 0, chat: 0 },
      accepted: false,
      acceptedAt: null,
      acceptedElapsedMs: 0,
      practiced: false,
      lastActiveAt: 0,
    };
  }

  async function getAnalytics() {
    const raw = await storageGet(constants.STORAGE_KEYS.ANALYTICS);
    if (!raw || typeof raw !== "object") {
      return { problems: {}, activeDays: [] };
    }
    return {
      problems: raw.problems && typeof raw.problems === "object" ? raw.problems : {},
      activeDays: Array.isArray(raw.activeDays) ? raw.activeDays : [],
    };
  }

  function touchActiveDay(data, ts = Date.now()) {
    const k = todayKey(ts);
    if (!data.activeDays.includes(k)) {
      data.activeDays.push(k);
      if (data.activeDays.length > 400) data.activeDays = data.activeDays.slice(-400);
    }
  }

  function mergeProblemMeta(entry, meta = {}) {
    if (meta.title) entry.title = meta.title;
    if (["Easy", "Medium", "Hard"].includes(meta.difficulty)) entry.difficulty = meta.difficulty;
    if (meta.language) entry.language = meta.language;
    if (Array.isArray(meta.topics) && meta.topics.length > 0) {
      const seen = new Set(entry.topics.map((t) => String(t).toLowerCase()));
      for (const t of meta.topics) {
        const clean = String(t || "").trim();
        if (!clean) continue;
        if (seen.has(clean.toLowerCase())) continue;
        seen.add(clean.toLowerCase());
        entry.topics.push(clean);
        if (entry.topics.length >= 12) break;
      }
    }
  }

  async function recordAssistance(slug, action, meta = {}) {
    const key = String(slug || "").toLowerCase();
    if (!key || !["get_hint", "next_line", "analyze_code", "test_cases", "chat"].includes(action)) {
      return null;
    }
    const data = await getAnalytics();
    const entry = data.problems[key] || createEmptyProblemAnalytics(key, meta);
    if (!entry.counts) {
      entry.counts = { get_hint: 0, next_line: 0, analyze_code: 0, test_cases: 0, chat: 0 };
    }
    entry.counts[action] = (Number(entry.counts[action]) || 0) + 1;
    entry.practiced = true;
    const now = Date.now();
    entry.lastActiveAt = now;
    mergeProblemMeta(entry, meta);
    touchActiveDay(data, now);
    data.problems[key] = entry;
    await storageSet(constants.STORAGE_KEYS.ANALYTICS, data);
    return data;
  }

  async function recordProblemTopics(slug, topics, meta = {}) {
    const key = String(slug || "").toLowerCase();
    if (!key || !Array.isArray(topics) || topics.length === 0) return null;
    const data = await getAnalytics();
    const entry = data.problems[key] || createEmptyProblemAnalytics(key, meta);
    mergeProblemMeta(entry, { ...meta, topics });
    data.problems[key] = entry;
    await storageSet(constants.STORAGE_KEYS.ANALYTICS, data);
    return data;
  }

  async function recordAcceptedSubmission(slug, meta = {}) {
    const key = String(slug || "").toLowerCase();
    if (!key) return null;
    const data = await getAnalytics();
    const entry = data.problems[key] || createEmptyProblemAnalytics(key, meta);
    const alreadyAccepted = Boolean(entry.accepted);
    const now = Date.now();
    entry.accepted = true;
    entry.practiced = true;
    if (!alreadyAccepted) {
      entry.acceptedAt = now;
      if (Number(meta.elapsedMs) > 0) {
        entry.acceptedElapsedMs = Math.round(Number(meta.elapsedMs));
      }
    }
    entry.lastActiveAt = now;
    mergeProblemMeta(entry, meta);
    touchActiveDay(data, now);
    data.problems[key] = entry;
    await storageSet(constants.STORAGE_KEYS.ANALYTICS, data);
    return { data, newlySolved: !alreadyAccepted };
  }

  async function clearAnalytics() {
    await storageSet(constants.STORAGE_KEYS.ANALYTICS, { problems: {}, activeDays: [] });
  }

  async function getJournalEntries() {
    const raw = await storageGet(constants.STORAGE_KEYS.JOURNAL);
    return Array.isArray(raw) ? raw : [];
  }

  async function saveJournalEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const mistake = String(entry.mistake || "").trim();
    if (!mistake) return null;
    const list = await getJournalEntries();
    const now = Date.now();
    const record = {
      id: entry.id || `mj-${now}-${Math.random().toString(36).slice(2, 7)}`,
      slug: String(entry.slug || "unknown").toLowerCase(),
      title: String(entry.title || "Untitled Problem").trim().slice(0, 140),
      topic: String(entry.topic || "").trim().slice(0, 60),
      mistake: mistake.slice(0, 600),
      lesson: String(entry.lesson || "").trim().slice(0, 600),
      notes: String(entry.notes || "").trim().slice(0, 800),
      resolved: Boolean(entry.resolved),
      createdAt: entry.createdAt || now,
      updatedAt: now,
    };
    const idx = list.findIndex((it) => it && it.id === record.id);
    if (idx >= 0) {
      record.createdAt = list[idx].createdAt || record.createdAt;
      list[idx] = record;
    } else {
      list.unshift(record);
    }
    const maxItems = constants.MAX_JOURNAL_ENTRIES || 200;
    if (list.length > maxItems) list.length = maxItems;
    await storageSet(constants.STORAGE_KEYS.JOURNAL, list);
    return record;
  }

  async function deleteJournalEntry(id) {
    if (!id) return [];
    const list = await getJournalEntries();
    const next = list.filter((it) => it && it.id !== id);
    await storageSet(constants.STORAGE_KEYS.JOURNAL, next);
    return next;
  }

  async function clearJournalEntries() {
    await storageSet(constants.STORAGE_KEYS.JOURNAL, []);
  }

  async function getRevisions() {
    const raw = await storageGet(constants.STORAGE_KEYS.REVISIONS);
    return Array.isArray(raw) ? raw : [];
  }

  async function saveRevision(item) {
    if (!item || !item.slug) return null;
    const slug = String(item.slug).toLowerCase();
    const list = await getRevisions();
    const now = Date.now();
    const rawUrl = String(item.url || "").trim();
    const safeUrl = /^https:\/\/leetcode\.com\/problems\//i.test(rawUrl)
      ? rawUrl
      : `https://leetcode.com/problems/${slug}/`;
    const record = {
      slug,
      title: String(item.title || slug).trim().slice(0, 140),
      url: safeUrl,
      difficulty: ["Easy", "Medium", "Hard"].includes(item.difficulty) ? item.difficulty : "Unknown",
      topics: Array.isArray(item.topics) ? item.topics.slice(0, 8) : [],
      notes: String(item.notes || "").trim().slice(0, 500),
      completed: Boolean(item.completed),
      createdAt: item.createdAt || now,
      updatedAt: now,
    };
    const idx = list.findIndex((it) => it && String(it.slug).toLowerCase() === slug);
    if (idx >= 0) {
      record.createdAt = list[idx].createdAt || record.createdAt;
      if (!item.notes && list[idx].notes && item.preserveNotes) {
        record.notes = list[idx].notes;
      }
      list[idx] = record;
    } else {
      list.unshift(record);
    }
    const maxItems = constants.MAX_REVISIONS || 200;
    if (list.length > maxItems) list.length = maxItems;
    await storageSet(constants.STORAGE_KEYS.REVISIONS, list);
    return record;
  }

  async function toggleRevisionCompleted(slug) {
    const key = String(slug || "").toLowerCase();
    const list = await getRevisions();
    const idx = list.findIndex((it) => it && String(it.slug).toLowerCase() === key);
    if (idx >= 0) {
      list[idx].completed = !list[idx].completed;
      list[idx].updatedAt = Date.now();
      await storageSet(constants.STORAGE_KEYS.REVISIONS, list);
    }
    return list;
  }

  async function deleteRevision(slug) {
    const key = String(slug || "").toLowerCase();
    const list = await getRevisions();
    const next = list.filter((it) => it && String(it.slug).toLowerCase() !== key);
    await storageSet(constants.STORAGE_KEYS.REVISIONS, next);
    return next;
  }

  async function clearRevisions() {
    await storageSet(constants.STORAGE_KEYS.REVISIONS, []);
  }

  function computeStats(sessions) {
    const list = Array.isArray(sessions) ? sessions : [];
    const total = list.length;
    const completed = list.filter((s) => s.status === "completed").length;
    const timedOut = list.filter((s) => s.status === "timed_out").length;
    const totalElapsedMs = list.reduce((sum, s) => sum + (Number(s.elapsedMs) || 0), 0);
    const avgElapsedMs = total > 0 ? Math.round(totalElapsedMs / total) : 0;

    const byDifficulty = { Easy: 0, Medium: 0, Hard: 0 };
    const solvedSlugs = new Set();

    for (const s of list) {
      if (s.difficulty in byDifficulty) byDifficulty[s.difficulty]++;
      if (s.status === "completed" && s.slug) solvedSlugs.add(s.slug);
    }

    const daySet = new Set(
      list.map((s) => {
        const d = new Date(s.completedAt || 0);
        return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      }),
    );
    let streak = 0;
    const cursor = new Date();
    const todayKey = `${cursor.getFullYear()}-${cursor.getMonth()}-${cursor.getDate()}`;
    if (!daySet.has(todayKey)) {
      cursor.setDate(cursor.getDate() - 1);
    }
    while (daySet.has(`${cursor.getFullYear()}-${cursor.getMonth()}-${cursor.getDate()}`)) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }

    return {
      total,
      completed,
      timedOut,
      uniqueSolved: solvedSlugs.size,
      totalElapsedMs,
      avgElapsedMs,
      byDifficulty,
      streak,
    };
  }

  LeetAI.storage = {
    mergeSettings,
    getSettings,
    saveSettings,
    resetSettings,
    getTimers,
    getTimerForProblem,
    saveTimerForProblem,
    removeTimerForProblem,
    getHintProgress,
    saveHintProgress,
    clearHintProgress,
    getSessions,
    addSession,
    clearSessions,
    getAllConversations,
    getConversation,
    saveConversation,
    clearConversation,
    clearAllConversations,
    getInterviews,
    getUnfinishedInterviewForSlug,
    saveInterview,
    deleteInterview,
    clearInterviews,
    getAnalytics,
    recordAssistance,
    recordProblemTopics,
    recordAcceptedSubmission,
    clearAnalytics,
    getJournalEntries,
    saveJournalEntry,
    deleteJournalEntry,
    clearJournalEntries,
    getRevisions,
    saveRevision,
    toggleRevisionCompleted,
    deleteRevision,
    clearRevisions,
    computeStats,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.storage;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
