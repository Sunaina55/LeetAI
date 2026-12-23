(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  const ASSISTANCE_ACTIONS = [
    "get_hint",
    "next_line",
    "analyze_code",
    "test_cases",
    "chat",
  ];

  const ASSISTANCE_LABELS = {
    get_hint: "Get Hint",
    next_line: "Next Step",
    analyze_code: "Analyze Code",
    test_cases: "Test Cases",
    chat: "Mentor Chat",
  };

  function normalizeTopicName(raw) {
    const cleaned = String(raw || "")
      .replace(/\*+/g, "")
      .replace(/`+/g, "")
      .replace(/^[-*•\d.)\s]+/, "")
      .replace(/[.!;:]+$/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return "";
    // Reject full sentences or filler phrases pretending to be topics
    if (cleaned.split(" ").length > 5) return "";
    if (/^(insufficient evidence|none|n\/a|unknown|no issues)/i.test(cleaned)) return "";
    return cleaned
      .split(" ")
      .map((w) => (w.length <= 2 ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
  }

  function mergeTopics(existing, incoming) {
    const out = [];
    const seen = new Set();
    for (const src of [existing, incoming]) {
      if (!Array.isArray(src)) continue;
      for (const item of src) {
        const norm = normalizeTopicName(item);
        if (!norm) continue;
        const key = norm.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(norm);
        if (out.length >= 12) return out;
      }
    }
    return out;
  }

  /**
   * Extracts compact DSA topic names from existing AI responses
   * (`### Possible Topics`, `### Recommended Practice Topics`, `### Suggested Practice Topics`).
   * Zero extra AI requests are made.
   */
  function extractTopicsFromMarkdown(mdText) {
    const lines = String(mdText || "").split(/\r?\n/);
    const found = [];
    let inTopicsSection = false;
    for (const line of lines) {
      const trimmed = line.trim();
      const hdr = trimmed.match(/^#{1,4}\s+(.+)$/);
      if (hdr) {
        const hText = hdr[1].replace(/\*+/g, "").toLowerCase();
        inTopicsSection =
          hText.includes("possible topic") || hText.includes("practice topic");
        continue;
      }
      if (!inTopicsSection) continue;
      if (!trimmed) continue;
      if (/^[-*•]\s+/.test(trimmed)) {
        const raw = trimmed.replace(/^[-*•]\s+/, "");
        const parts = raw.includes(",") && raw.length < 100 ? raw.split(",") : [raw];
        for (const p of parts) {
          const norm = normalizeTopicName(p);
          if (norm) found.push(norm);
        }
      } else {
        inTopicsSection = false;
      }
    }
    return mergeTopics([], found);
  }

  function totalAssistanceForProblem(entry) {
    if (!entry || !entry.counts) return 0;
    return ASSISTANCE_ACTIONS.reduce((sum, k) => sum + (Number(entry.counts[k]) || 0), 0);
  }

  function isProblemPracticed(entry, sessionSlugs, interviewSlugs) {
    if (!entry) return false;
    const slug = String(entry.slug || "").toLowerCase();
    if (sessionSlugs.has(slug) || interviewSlugs.has(slug)) return true;
    if (entry.accepted) return true;
    if (totalAssistanceForProblem(entry) > 0) return true;
    return false;
  }

  function dateKey(ts) {
    const d = new Date(ts || 0);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  function computeStreak(activeDayKeys) {
    if (!activeDayKeys || activeDayKeys.size === 0) return 0;
    let streak = 0;
    const cursor = new Date();
    const today = dateKey(cursor.getTime());
    if (!activeDayKeys.has(today)) {
      cursor.setDate(cursor.getDate() - 1);
    }
    while (activeDayKeys.has(dateKey(cursor.getTime()))) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }
    return streak;
  }

  /**
   * Computes honest, deduplicated dashboard metrics from real local records only.
   * - Opening a problem alone NEVER counts as practiced or solved.
   * - Solved counts ONLY problems with a reliably detected Accepted submission.
   * - Active time sums only non-paused elapsed time per unique session/interview ID.
   */
  function computeDashboardMetrics({
    sessions = [],
    interviews = [],
    analytics = null,
  } = {}) {
    const problemsMap = (analytics && analytics.problems && typeof analytics.problems === "object")
      ? analytics.problems
      : {};
    const validSessions = Array.isArray(sessions) ? sessions : [];
    const validInterviews = Array.isArray(interviews) ? interviews : [];

    // Deduplicate sessions and interviews by id for accurate active time & counts
    const seenSessionIds = new Set();
    const sessionSlugs = new Set();
    const activeDays = new Set(
      analytics && Array.isArray(analytics.activeDays) ? analytics.activeDays : [],
    );

    let totalSessionMs = 0;
    for (const s of validSessions) {
      if (!s || (s.id && seenSessionIds.has(s.id))) continue;
      if (s.id) seenSessionIds.add(s.id);
      const elapsed = Math.max(0, Number(s.elapsedMs) || 0);
      if (elapsed <= 0) continue; // Ignore zero-time shells
      if (s.slug) sessionSlugs.add(String(s.slug).toLowerCase());
      // Avoid double-counting interview sessions that are already recorded in leetai_interviews
      if (s.mode !== "interview") totalSessionMs += elapsed;
      if (s.completedAt) activeDays.add(dateKey(s.completedAt));
    }

    const seenInterviewIds = new Set();
    const interviewSlugs = new Set();
    let completedInterviews = 0;
    let totalInterviewMs = 0;
    for (const it of validInterviews) {
      if (!it || (it.id && seenInterviewIds.has(it.id))) continue;
      if (it.id) seenInterviewIds.add(it.id);
      const elapsed = Math.max(0, Number(it.elapsedMs) || 0);
      const hasEngagement =
        elapsed > 0 || (Number(it.turnsCount) || 0) > 0 || it.status === "completed";
      if (!hasEngagement) continue;
      if (it.slug) interviewSlugs.add(String(it.slug).toLowerCase());
      totalInterviewMs += elapsed;
      if (it.status === "completed") completedInterviews++;
      if (it.updatedAt || it.createdAt) activeDays.add(dateKey(it.updatedAt || it.createdAt));
    }

    // Aggregate unique practiced problems, solved problems, difficulty distribution, and assistance
    const practicedBySlug = new Map();
    const solvedSlugs = new Set();
    const solveDurations = [];
    const assistanceTotals = {
      get_hint: 0,
      next_line: 0,
      analyze_code: 0,
      test_cases: 0,
      chat: 0,
    };
    const problemHelpList = [];

    const registerProblem = (slug, meta) => {
      const key = String(slug || "").toLowerCase();
      if (!key || key === "unknown") return;
      const existing = practicedBySlug.get(key) || {
        slug: key,
        title: (meta && meta.title) || key,
        difficulty: "",
        topics: [],
        accepted: false,
      };
      if (meta && meta.title && (!existing.title || existing.title === key)) {
        existing.title = meta.title;
      }
      if (meta && ["Easy", "Medium", "Hard"].includes(meta.difficulty)) {
        existing.difficulty = meta.difficulty;
      }
      if (meta && Array.isArray(meta.topics)) {
        existing.topics = mergeTopics(existing.topics, meta.topics);
      }
      if (meta && meta.accepted) existing.accepted = true;
      practicedBySlug.set(key, existing);
    };

    for (const [slug, entry] of Object.entries(problemsMap)) {
      if (!entry) continue;
      const totalHelp = totalAssistanceForProblem(entry);
      if (totalHelp > 0) {
        for (const action of ASSISTANCE_ACTIONS) {
          assistanceTotals[action] += Number((entry.counts && entry.counts[action]) || 0);
        }
        problemHelpList.push({
          slug: String(slug).toLowerCase(),
          title: entry.title || slug,
          difficulty: entry.difficulty || "Unknown",
          totalHelp,
          accepted: Boolean(entry.accepted),
        });
      }
      if (entry.accepted) {
        const key = String(slug).toLowerCase();
        solvedSlugs.add(key);
        if (Number(entry.acceptedElapsedMs) > 0) {
          solveDurations.push(Number(entry.acceptedElapsedMs));
        }
      }
      if (isProblemPracticed({ ...entry, slug }, sessionSlugs, interviewSlugs)) {
        registerProblem(slug, entry);
        if (entry.lastActiveAt) activeDays.add(dateKey(entry.lastActiveAt));
      }
    }

    for (const s of validSessions) {
      if (!s || !s.slug || (Number(s.elapsedMs) || 0) <= 0) continue;
      registerProblem(s.slug, { title: s.title, difficulty: s.difficulty });
    }
    for (const it of validInterviews) {
      if (!it || !it.slug) continue;
      if ((Number(it.elapsedMs) || 0) > 0 || (Number(it.turnsCount) || 0) > 0 || it.status === "completed") {
        registerProblem(it.slug, { title: it.title, difficulty: it.difficulty });
      }
    }

    const byDifficulty = { Easy: 0, Medium: 0, Hard: 0, Unknown: 0 };
    for (const p of practicedBySlug.values()) {
      if (p.difficulty === "Easy" || p.difficulty === "Medium" || p.difficulty === "Hard") {
        byDifficulty[p.difficulty]++;
      } else {
        byDifficulty.Unknown++;
      }
    }

    const totalActiveMs = totalSessionMs + totalInterviewMs;
    const avgSolvingMs =
      solveDurations.length > 0
        ? Math.round(solveDurations.reduce((a, b) => a + b, 0) / solveDurations.length)
        : null;

    problemHelpList.sort((a, b) => b.totalHelp - a.totalHelp);

    return {
      uniqueProblemsPracticed: practicedBySlug.size,
      solvedProblems: solvedSlugs.size,
      completedInterviews,
      totalActiveMs,
      avgSolvingMs,
      streak: computeStreak(activeDays),
      byDifficulty,
      assistanceTotals,
      totalAssistanceCalls: ASSISTANCE_ACTIONS.reduce((s, k) => s + assistanceTotals[k], 0),
      mostAssistedProblems: problemHelpList.slice(0, 5),
      practicedProblems: Array.from(practicedBySlug.values()),
    };
  }

  /**
   * Computes topic-wise stats distinguishing insufficient practice from weak performance.
   */
  function computeTopicAnalytics({ analytics = null, journal = [] } = {}) {
    const problemsMap = (analytics && analytics.problems && typeof analytics.problems === "object")
      ? analytics.problems
      : {};
    const topicMap = new Map();

    const ensure = (rawTopic) => {
      const name = normalizeTopicName(rawTopic);
      if (!name) return null;
      const key = name.toLowerCase();
      if (!topicMap.has(key)) {
        topicMap.set(key, {
          topic: name,
          slugs: new Set(),
          acceptedCount: 0,
          assistanceCount: 0,
          openMistakes: 0,
          totalMistakes: 0,
        });
      }
      return topicMap.get(key);
    };

    for (const [slug, entry] of Object.entries(problemsMap)) {
      if (!entry || !Array.isArray(entry.topics)) continue;
      const helpCount = totalAssistanceForProblem(entry);
      const engaged = Boolean(entry.accepted || helpCount > 0 || entry.practiced);
      if (!engaged) continue;
      for (const t of entry.topics) {
        const bucket = ensure(t);
        if (!bucket) continue;
        const sKey = String(slug).toLowerCase();
        if (!bucket.slugs.has(sKey)) {
          bucket.slugs.add(sKey);
          if (entry.accepted) bucket.acceptedCount++;
        }
        bucket.assistanceCount += helpCount;
      }
    }

    for (const j of Array.isArray(journal) ? journal : []) {
      if (!j || !j.topic) continue;
      const bucket = ensure(j.topic);
      if (!bucket) continue;
      bucket.totalMistakes++;
      if (!j.resolved) bucket.openMistakes++;
    }

    const result = [];
    for (const b of topicMap.values()) {
      const problemsCount = b.slugs.size;
      let status = "practicing";
      let statusLabel = "Practicing";
      if (problemsCount < 2 && b.totalMistakes === 0) {
        status = "insufficient";
        statusLabel = "Not enough data";
      } else if (
        b.openMistakes > 0 ||
        (problemsCount >= 2 && b.acceptedCount === 0 && b.assistanceCount >= problemsCount * 2)
      ) {
        status = "needs_focus";
        statusLabel = "Needs Focus";
      }
      result.push({
        topic: b.topic,
        problemsCount,
        acceptedCount: b.acceptedCount,
        assistanceCount: b.assistanceCount,
        openMistakes: b.openMistakes,
        totalMistakes: b.totalMistakes,
        status,
        statusLabel,
      });
    }

    result.sort((a, b) => {
      const order = { needs_focus: 0, practicing: 1, insufficient: 2 };
      if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
      return b.problemsCount - a.problemsCount || b.openMistakes - a.openMistakes;
    });
    return result;
  }

  /**
   * Surfaces reviewable mistake suggestions from existing saved interview feedback
   * or code-analysis replies — NEVER auto-saves and NEVER calls an AI API.
   */
  function extractMistakeSuggestions({ interviews = [], messages = [], activeContext = null, existingJournal = [] } = {}) {
    const existingKeys = new Set(
      (Array.isArray(existingJournal) ? existingJournal : []).map(
        (j) => `${String(j.slug || "").toLowerCase()}::${String(j.mistake || "").toLowerCase().slice(0, 60)}`,
      ),
    );
    const suggestions = [];
    const seen = new Set();

    const extractFromMarkdown = (md, meta) => {
      const lines = String(md || "").split(/\r?\n/);
      let capturing = false;
      for (const line of lines) {
        const trimmed = line.trim();
        const hdr = trimmed.match(/^#{1,4}\s+(.+)$/);
        if (hdr) {
          const h = hdr[1].toLowerCase();
          capturing =
            h.includes("areas to improve") ||
            h.includes("improvement areas") ||
            h.includes("findings") ||
            h.includes("root cause");
          continue;
        }
        if (!capturing || !/^[-*•]\s+/.test(trimmed)) continue;
        const bullet = trimmed
          .replace(/^[-*•]\s+/, "")
          .replace(/\*\*/g, "")
          .trim();
        if (bullet.length < 12 || bullet.length > 220) continue;
        if (/^(insufficient evidence|no real issues|no issues found|skip\b|none\b)/i.test(bullet)) continue;

        const slug = String((meta && meta.slug) || "").toLowerCase();
        const key = `${slug}::${bullet.toLowerCase().slice(0, 60)}`;
        if (existingKeys.has(key) || seen.has(key)) continue;
        seen.add(key);

        suggestions.push({
          slug: slug || "unknown",
          title: (meta && meta.title) || "LeetCode Problem",
          topic: (meta && meta.topic) || "",
          mistake: bullet,
          source: (meta && meta.source) || "analysis",
        });
        if (suggestions.length >= 6) return;
      }
    };

    for (const it of Array.isArray(interviews) ? interviews.slice(0, 5) : []) {
      if (it && it.summaryMarkdown && it.feedbackGenerated) {
        extractFromMarkdown(it.summaryMarkdown, {
          slug: it.slug,
          title: it.title,
          topic: "",
          source: "Interview Feedback",
        });
        if (suggestions.length >= 6) return suggestions;
      }
    }

    for (const m of Array.isArray(messages) ? messages.slice().reverse() : []) {
      if (m && m.role === "assistant" && m.label === "Code Analysis" && m.content) {
        extractFromMarkdown(m.content, {
          slug: activeContext && activeContext.slug,
          title: activeContext && activeContext.title,
          topic: "",
          source: "Analyze Code",
        });
        if (suggestions.length >= 6) return suggestions;
      }
    }

    return suggestions;
  }

  /**
   * Generates concise, locally computed recommendations grounded ONLY in real saved data.
   * Never fabricates external problem links or fake skill scores.
   */
  function computeRecommendations({
    topicStats = [],
    journal = [],
    revisions = [],
    metrics = null,
  } = {}) {
    const recs = [];

    const pendingRevs = (Array.isArray(revisions) ? revisions : []).filter((r) => r && !r.completed);
    if (pendingRevs.length > 0) {
      const first = pendingRevs[0];
      recs.push({
        kind: "revision",
        text: `Revisit ${first.title} (${pendingRevs.length} problem${pendingRevs.length === 1 ? "" : "s"} pending in your Revision List).`,
        url: first.url || "",
        label: "Open",
      });
    }

    const openMistakes = (Array.isArray(journal) ? journal : []).filter((j) => j && !j.resolved);
    if (openMistakes.length > 0) {
      const top = openMistakes[0];
      recs.push({
        kind: "mistake",
        text: `Review unresolved mistake on ${top.title}${top.topic ? ` (${top.topic})` : ""}: ${top.mistake.slice(0, 90)}${top.mistake.length > 90 ? "…" : ""}`,
      });
    }

    const weakTopics = (Array.isArray(topicStats) ? topicStats : []).filter(
      (t) => t.status === "needs_focus",
    );
    if (weakTopics.length > 0) {
      recs.push({
        kind: "topic",
        text: `Focus area: ${weakTopics
          .slice(0, 2)
          .map((t) => t.topic)
          .join(", ")} (based on your recorded mistakes and assistance history).`,
      });
    }

    if (metrics && Array.isArray(metrics.mostAssistedProblems)) {
      const retryCandidate = metrics.mostAssistedProblems.find(
        (p) => !p.accepted && p.totalHelp >= 3,
      );
      if (retryCandidate) {
        recs.push({
          kind: "retry",
          text: `Try solving ${retryCandidate.title} independently once more (${retryCandidate.totalHelp} mentor requests, not yet Accepted).`,
        });
      }
    }

    return recs.slice(0, 4);
  }

  LeetAI.analytics = {
    ASSISTANCE_ACTIONS,
    ASSISTANCE_LABELS,
    normalizeTopicName,
    mergeTopics,
    extractTopicsFromMarkdown,
    totalAssistanceForProblem,
    computeDashboardMetrics,
    computeTopicAnalytics,
    extractMistakeSuggestions,
    computeRecommendations,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.analytics;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
