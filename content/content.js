(function (root) {
  "use strict";

  const HOST_ID = "leetai-shadow-host";
  if (document.getElementById(HOST_ID)) {
    return; // Prevent duplicate injection
  }

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const { constants, storage, markdown, interviewEngine, analytics, extractor, navigation, timer, voice } = LeetAI;
  const T = constants.MESSAGE_TYPES;
  const ACTIONS = constants.AI_ACTIONS;

  // ---------- Application State ----------
  const state = {
    settings: JSON.parse(JSON.stringify(constants.DEFAULT_SETTINGS)),
    apiStatus: { configured: false, provider: "gemini", providers: {} },
    slug: null,
    context: null,
    manualOverride: null,
    showContextDrawer: false,
    interviewActive: false,
    interviewSession: null,
    interviewHistory: [],
    interviewLoading: false,
    interviewStreamingText: "",
    expandedInterviewId: null,
    historyViewMode: {}, // interviewId -> "conversation" | "feedback"
    confirmClearInterviews: false,
    interviewModal: null, // null | { kind: "leave" | "replace" }
    lastInterviewRetry: null,
    voiceState: "idle", // idle | requesting | recording | transcribing | error
    voiceError: "",
    voiceElapsedSec: 0,
    voiceDraft: "",
    voiceDraftFromStt: false,
    speechSpeaking: false,
    timerState: null,
    hintsUsed: 0,
    messages: [],
    loading: false,
    streamingText: "",
    streamingLabel: "",
    connecting: false,
    isOpen: false,
    activeTab: "mentor",
    sessions: [],
    analyticsData: { problems: {}, activeDays: [] },
    journalEntries: [],
    revisions: [],
    showJournalForm: false,
    editingJournalId: null,
    journalDraft: { title: "", topic: "", mistake: "", lesson: "", notes: "" },
    confirmClearJournal: false,
    confirmClearRevisions: false,
    progressView: "home", // home | revisions | interviews
    progressFilter: "all",
    toast: null,
    confirmClearProgress: false,
    confirmClearChats: false,
    showKeys: { gemini: false, groq: false, openai: false },
  };

  let hostEl = null;
  let shadow = null;
  let toastTimer = null;
  let tickInterval = null;
  let tickCount = 0;
  let lastAcceptedSlug = "";
  let cancelWaitReady = null;
  let navWatcher = null;
  let lastRetry = null;
  let streamPort = null;
  let activeRequestId = null;
  let activeInterviewRequestId = null;
  let interviewWatchdogTimer = null;
  let streamRafId = null;
  let interviewRafId = null;
  let voiceRecorder = null;
  let speechCtrl = null;

  // ---------- Messaging Helpers ----------
  function sendRuntimeMessage(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: "Empty response from background worker." });
        });
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    });
  }

  async function copyText(text) {
    const val = String(text || "");
    try {
      await navigator.clipboard.writeText(val);
      return true;
    } catch (_) {
      try {
        const ta = document.createElement("textarea");
        ta.value = val;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch (__) {
        return false;
      }
    }
  }

  function showToast(text, kind = "info", durationMs = 3800) {
    state.toast = { kind, text };
    renderToast();
    if (toastTimer) clearTimeout(toastTimer);
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        state.toast = null;
        renderToast();
      }, durationMs);
    }
  }

  // ---------- Effective Context ----------
  function getEffectiveContext() {
    const base = state.context || {
      slug: state.slug || "unknown",
      title: extractor.slugToTitle(state.slug || "") || "LeetCode Problem",
      difficulty: "",
      description: "",
      constraints: "",
      language: state.settings.preferredLanguage || "C++",
      code: "",
      isCodePartial: false,
      missing: ["description", "code"],
    };

    if (state.manualOverride && state.manualOverride.active) {
      return {
        ...base,
        title: state.manualOverride.title.trim() || base.title,
        difficulty: state.manualOverride.difficulty || base.difficulty,
        language: state.manualOverride.language || base.language,
        description: state.manualOverride.description || base.description,
        constraints: state.manualOverride.constraints ?? base.constraints,
        code: state.manualOverride.code !== "" ? state.manualOverride.code : base.code,
        isManual: true,
      };
    }
    return { ...base, isManual: false };
  }

  function refreshExtractedContext(silent = false) {
    const fresh = extractor.extractProblemContext(state.settings.preferredLanguage);
    if (fresh) {
      state.context = fresh;
      if (state.timerState && state.timerState.status === "idle" && !state.manualOverride?.active) {
        const diff = fresh.difficulty || "Medium";
        const dur = timer.getDurationForDifficulty(diff, state.settings.timers);
        if (state.timerState.difficulty !== diff || state.timerState.durationMs !== dur) {
          state.timerState.difficulty = diff;
          state.timerState.title = fresh.title || state.timerState.title;
          state.timerState.durationMs = dur;
          storage.saveTimerForProblem(state.slug, state.timerState).catch(() => {});
        }
      }
      if (!silent) showToast("Context refreshed from LeetCode.", "success", 2000);
    }
  }

  // ---------- Shadow DOM Bootstrap ----------
  async function mountUI() {
    hostEl = document.createElement("div");
    hostEl.id = HOST_ID;
    hostEl.style.cssText =
      "position:fixed;top:0;right:0;z-index:2147483000;pointer-events:none;width:0;height:0;";
    document.body.appendChild(hostEl);

    shadow = hostEl.attachShadow({ mode: "open" });

    let cssText = "";
    try {
      const res = await fetch(chrome.runtime.getURL("content/sidebar.css"));
      if (res.ok) cssText = await res.text();
    } catch (_) {
      cssText = "";
    }

    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    shadow.appendChild(styleEl);

    const rootWrap = document.createElement("div");
    rootWrap.id = "leetai-root";
    rootWrap.style.pointerEvents = "auto";
    rootWrap.innerHTML = `
      <button type="button" class="fab" id="fab" aria-label="Open LeetAI Mentor sidebar">
        <span class="fab-dot" aria-hidden="true"></span>
        <span>LeetAI</span>
        <span class="fab-timer hidden" id="fab-timer"></span>
      </button>

      <aside class="sidebar" id="sidebar" aria-label="LeetAI Coding Mentor" aria-hidden="true">
        <div class="resize-handle" id="resize-handle" title="Drag to resize"></div>

        <header class="header">
          <div class="brand">
            <div class="brand-mark" aria-hidden="true">&lt;/&gt;</div>
            <div class="brand-text">
              <span class="brand-name">LeetAI</span>
              <span class="brand-sub" id="brand-sub">AI Coding Mentor</span>
            </div>
          </div>
          <div class="header-actions">
            <button type="button" class="timer-pill" id="header-timer" title="Open Interview &amp; Timer">
              <span id="header-timer-text">30:00</span>
            </button>
            <button type="button" class="icon-btn" id="btn-collapse" aria-label="Collapse LeetAI sidebar" title="Collapse (Esc)">&#10005;</button>
          </div>
        </header>

        <nav class="tabs" role="tablist" aria-label="LeetAI Sections">
          <button type="button" class="tab-btn" role="tab" data-tab="mentor" aria-selected="true">Mentor</button>
          <button type="button" class="tab-btn" role="tab" data-tab="interview" aria-selected="false">Interview</button>
          <button type="button" class="tab-btn" role="tab" data-tab="progress" aria-selected="false">Progress</button>
          <button type="button" class="tab-btn" role="tab" data-tab="settings" aria-selected="false">Settings</button>
        </nav>

        <div class="toast hidden" id="toast" role="status" aria-live="polite"></div>

        <main class="panel" id="panel-mentor"></main>
        <main class="panel hidden" id="panel-interview"></main>
        <main class="panel hidden" id="panel-progress"></main>
        <main class="panel hidden" id="panel-settings"></main>
        <div id="modal-root"></div>
      </aside>
    `;
    shadow.appendChild(rootWrap);

    bindShellEvents();
    applySidebarWidth(state.settings.sidebar.width);
    updateOpenState();
    renderAll();
  }

  function qs(sel) {
    return shadow ? shadow.querySelector(sel) : null;
  }

  function bindShellEvents() {
    qs("#fab").addEventListener("click", () => setSidebarOpen(true));
    qs("#btn-collapse").addEventListener("click", () => setSidebarOpen(false));
    qs("#header-timer").addEventListener("click", () => switchTab("interview"));

    shadow.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    const handle = qs("#resize-handle");
    const sidebar = qs("#sidebar");
    let resizing = false;

    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      resizing = true;
      sidebar.classList.add("resizing");
      handle.setPointerCapture(e.pointerId);
    });

    handle.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      const newWidth = Math.round(window.innerWidth - e.clientX);
      const clamped = Math.max(320, Math.min(760, Math.min(newWidth, window.innerWidth - 36)));
      state.settings.sidebar.width = clamped;
      sidebar.style.width = `${clamped}px`;
    });

    const endResize = () => {
      if (!resizing) return;
      resizing = false;
      sidebar.classList.remove("resizing");
      storage.saveSettings({ sidebar: { width: state.settings.sidebar.width } }).catch(() => {});
    };
    handle.addEventListener("pointerup", endResize);
    handle.addEventListener("pointercancel", endResize);

    sidebar.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (state.interviewModal) {
          state.interviewModal = null;
          renderModal();
        } else {
          setSidebarOpen(false);
        }
      }
    });

    // Delegated actions inside chat messages (copy code, copy msg, regenerate, retry)
    sidebar.addEventListener("click", async (e) => {
      const codeBtn = e.target.closest('[data-action="copy-code"]');
      if (codeBtn) {
        const block = codeBtn.closest(".md-code-block");
        const raw = block ? block.getAttribute("data-code") || "" : "";
        const ok = await copyText(raw);
        codeBtn.textContent = ok ? "Copied!" : "Failed";
        setTimeout(() => (codeBtn.textContent = "Copy"), 1500);
        return;
      }

      const msgBtn = e.target.closest('[data-action="copy-msg"]');
      if (msgBtn) {
        const msgId = msgBtn.getAttribute("data-msg-id");
        const intMsgs = (state.interviewSession && state.interviewSession.messages) || [];
        const found = state.messages.find((m) => m.id === msgId) || intMsgs.find((m) => m.id === msgId);
        if (found) {
          const ok = await copyText(found.content);
          msgBtn.textContent = ok ? "Copied!" : "Failed";
          setTimeout(() => (msgBtn.textContent = "Copy"), 1500);
        }
        return;
      }

      const regenBtn = e.target.closest('[data-action="regen-msg"]');
      if (regenBtn && !state.loading) {
        const msgId = regenBtn.getAttribute("data-msg-id");
        const found = state.messages.find((m) => m.id === msgId);
        if (found && found.request) {
          executeAI(found.request.action, {
            ...found.request.opts,
            skipUserEcho: true,
            forceNew: true,
          });
        }
        return;
      }

      const retryBtn = e.target.closest('[data-action="retry-last"]');
      if (retryBtn && lastRetry && !state.loading) {
        executeAI(lastRetry.action, { ...lastRetry.opts, skipUserEcho: true, forceNew: true });
      }
    });
  }

  function applySidebarWidth(width) {
    const sidebar = qs("#sidebar");
    if (!sidebar) return;
    const clamped = Math.max(320, Math.min(760, Number(width) || 420));
    sidebar.style.width = `${Math.min(clamped, window.innerWidth - 24)}px`;
  }

  function setSidebarOpen(open) {
    state.isOpen = Boolean(open);
    if (state.isOpen) {
      // Always default to Mentor tab when opening LeetAI (never auto-restore previous tab)
      state.activeTab = "mentor";
      refreshExtractedContext(true);
    } else {
      if (state.interviewActive && state.interviewSession && state.interviewSession.status === "active") {
        pauseInterviewSession({ silent: true, keepActiveView: true });
      } else {
        stopInterviewMedia();
      }
    }
    updateOpenState();
    renderAll();
  }

  function updateOpenState() {
    const fab = qs("#fab");
    const sidebar = qs("#sidebar");
    if (!fab || !sidebar) return;
    const visibleOnPage = Boolean(state.slug);
    hostEl.style.display = visibleOnPage ? "block" : "none";
    fab.classList.toggle("sidebar-open", state.isOpen);
    sidebar.classList.toggle("open", state.isOpen && visibleOnPage);
    sidebar.setAttribute("aria-hidden", String(!(state.isOpen && visibleOnPage)));
  }

  function switchTab(tab) {
    const normalized = tab === "practice" ? "interview" : tab;
    if (!["mentor", "interview", "progress", "settings"].includes(normalized)) return;
    state.activeTab = normalized;
    state.confirmClearProgress = false;
    state.confirmClearChats = false;
    state.confirmClearInterviews = false;
    if (normalized === "progress") {
      state.progressView = "home";
      Promise.all([
        storage.getSessions(),
        storage.getInterviews(),
        storage.getAnalytics(),
        storage.getJournalEntries(),
        storage.getRevisions(),
      ]).then(([sess, ints, ana, journal, revs]) => {
        state.sessions = sess;
        state.interviewHistory = ints;
        state.analyticsData = ana;
        state.journalEntries = journal;
        state.revisions = revs;
        if (state.activeTab === "progress") renderProgress();
      }).catch(() => {});
    }
    if (normalized === "interview") {
      storage.getInterviews().then((list) => {
        state.interviewHistory = list;
        if (state.activeTab === "interview" && !state.interviewActive) renderInterview();
      });
      refreshApiStatus();
    }
    if (normalized === "settings") refreshApiStatus();
    renderTabs();
    renderActivePanel();
  }

  async function refreshApiStatus() {
    const res = await sendRuntimeMessage({ type: T.GET_API_STATUS });
    if (res && res.ok) {
      state.apiStatus = res;
      if (state.activeTab === "settings") renderSettings();
    }
  }

  // ---------- Rendering ----------
  function renderToast() {
    const el = qs("#toast");
    if (!el) return;
    if (!state.toast) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }
    el.className = `toast ${state.toast.kind || "info"}`;
    el.innerHTML = `
      <span>${markdown.escapeHTML(state.toast.text)}</span>
      <button type="button" class="toast-close" id="toast-close" aria-label="Dismiss">&times;</button>
    `;
    const closeBtn = el.querySelector("#toast-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        state.toast = null;
        renderToast();
      });
    }
  }

  function renderTabs() {
    if (!shadow) return;
    shadow.querySelectorAll(".tab-btn").forEach((btn) => {
      const isAct = btn.dataset.tab === state.activeTab;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
    });
    for (const name of ["mentor", "interview", "progress", "settings"]) {
      const panel = qs(`#panel-${name}`);
      if (panel) panel.classList.toggle("hidden", name !== state.activeTab);
    }
  }

  function renderHeader() {
    const sub = qs("#brand-sub");
    if (sub) {
      sub.textContent = state.interviewActive ? "Interview Mode" : "AI Coding Mentor";
    }
    updateTimerDisplayOnly();
  }

  function updateTimerDisplayOnly() {
    if (!shadow || !state.timerState) return;
    const now = Date.now();
    const remaining = timer.getRemainingMs(state.timerState, now);
    const formatted = timer.formatDuration(remaining);
    const ratio = state.timerState.durationMs > 0
      ? Math.min(100, (timer.getElapsedMs(state.timerState, now) / state.timerState.durationMs) * 100)
      : 0;
    const isWarn = state.timerState.status === "running" && remaining <= 120000 && remaining > 0;
    const isOut = state.timerState.status === "timed_out";

    const pill = qs("#header-timer");
    const pillText = qs("#header-timer-text");
    if (pill && pillText) {
      pillText.textContent = formatted;
      pill.className = "timer-pill";
      if (isOut) pill.classList.add("timed_out");
      else if (isWarn) pill.classList.add("warning");
      else if (state.timerState.status === "running") pill.classList.add("running");
    }

    const fabTimer = qs("#fab-timer");
    if (fabTimer) {
      if (state.timerState.status === "running" || state.timerState.status === "paused") {
        fabTimer.textContent = formatted;
        fabTimer.classList.remove("hidden");
      } else {
        fabTimer.classList.add("hidden");
      }
    }

    const intTimer = qs("#interview-timer-inline");
    if (intTimer) {
      intTimer.textContent = formatted;
      intTimer.className = "interview-timer-inline";
      if (isOut) intTimer.classList.add("timed_out");
      else if (isWarn) intTimer.classList.add("warning");
    }

    const pTimer = qs("#interview-setup-timer");
    if (pTimer) {
      pTimer.textContent = formatted;
      pTimer.className = "timer-compact-val";
      if (isOut) pTimer.classList.add("timed_out");
      else if (isWarn) pTimer.classList.add("warning");
      else if (state.timerState.status === "running") pTimer.classList.add("running");
    }

    const pFill = qs("#interview-progress-fill");
    if (pFill) {
      pFill.style.width = `${ratio}%`;
      pFill.className = "progress-fill";
      if (isOut) pFill.classList.add("timed_out");
      else if (isWarn) pFill.classList.add("warning");
    }
  }

  function renderAll() {
    if (!shadow) return;
    renderHeader();
    renderTabs();
    renderToast();
    renderActivePanel();
    renderModal();
  }

  function renderActivePanel() {
    if (state.activeTab === "mentor") renderMentor();
    else if (state.activeTab === "interview") renderInterview();
    else if (state.activeTab === "progress") renderProgress();
    else if (state.activeTab === "settings") renderSettings();
  }

  function diffBadgeClass(diff) {
    const d = String(diff || "").toLowerCase();
    if (d === "easy") return "badge-easy";
    if (d === "medium") return "badge-medium";
    if (d === "hard") return "badge-hard";
    return "";
  }

  // ---------- Mentor Tab ----------
  function renderMentor() {
    const panel = qs("#panel-mentor");
    if (!panel) return;
    const ctx = getEffectiveContext();
    const esc = markdown.escapeHTML;
    const isInterview = state.interviewActive;
    const sessionEnded =
      state.timerState &&
      (state.timerState.status === "completed" || state.timerState.status === "timed_out");

    const codeLines = ctx.code ? ctx.code.split("\n").length : 0;
    const diffLabel = ctx.difficulty || "Unknown";

    const contextWarn =
      !ctx.description || !ctx.code
        ? `<div class="context-warn">Incomplete extraction (${[
            !ctx.description ? "description" : null,
            !ctx.code ? "code" : null,
          ]
            .filter(Boolean)
            .join(" & ")} missing). Click <strong>Edit</strong> to add manually.</div>`
        : ctx.isCodePartial
          ? `<div class="context-warn">Editor may be scrolled/virtualized — verify code in <strong>Edit</strong> if needed.</div>`
          : "";

    const drawerHtml = state.showContextDrawer
      ? `
        <div class="context-drawer" id="ctx-drawer">
          <div class="grid-2">
            <div class="field">
              <label for="ctx-title">Title</label>
              <input class="input" id="ctx-title" value="${esc(ctx.title)}" />
            </div>
            <div class="field">
              <label for="ctx-diff">Difficulty</label>
              <select class="select" id="ctx-diff">
                <option value="" ${!["Easy", "Medium", "Hard"].includes(diffLabel) ? "selected" : ""}>Unknown</option>
                <option value="Easy" ${diffLabel === "Easy" ? "selected" : ""}>Easy</option>
                <option value="Medium" ${diffLabel === "Medium" ? "selected" : ""}>Medium</option>
                <option value="Hard" ${diffLabel === "Hard" ? "selected" : ""}>Hard</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label for="ctx-lang">Language</label>
            <select class="select" id="ctx-lang">
              ${constants.LANGUAGES.map(
                (l) => `<option value="${esc(l)}" ${ctx.language === l ? "selected" : ""}>${esc(l)}</option>`,
              ).join("")}
            </select>
          </div>
          <div class="field">
            <label for="ctx-desc">Problem Description</label>
            <textarea class="textarea" id="ctx-desc" rows="3" placeholder="Paste problem statement...">${esc(ctx.description)}</textarea>
          </div>
          <div class="field">
            <label for="ctx-constraints">Constraints</label>
            <textarea class="textarea" id="ctx-constraints" rows="2" placeholder="Paste constraints...">${esc(ctx.constraints || "")}</textarea>
          </div>
          <div class="field">
            <label for="ctx-code">Editor Code</label>
            <textarea class="textarea" id="ctx-code" rows="4" placeholder="Paste your current code...">${esc(ctx.code)}</textarea>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary btn-sm" id="ctx-apply">Apply Override</button>
            <button type="button" class="btn btn-ghost btn-sm" id="ctx-reset">Use Auto-Extract</button>
          </div>
        </div>
      `
      : "";

    const postSessionBanner = sessionEnded
      ? `
          <div class="mode-banner">
            <div class="mode-banner-row">
              <span class="badge badge-accent">${state.timerState.status === "completed" ? "Session Completed" : "Time's Up"}</span>
              <button type="button" class="btn btn-primary btn-sm" id="btn-post-feedback" ${state.loading ? "disabled" : ""}>Get Feedback</button>
            </div>
          </div>
        `
      : "";

    const messagesHtml = state.messages.length
        ? state.messages
            .map((m) => {
              const roleLabel =
                m.role === "user"
                  ? "You"
                  : m.role === "error"
                    ? "Error"
                    : m.label || "LeetAI";
              const bodyHtml =
                m.role === "user"
                  ? `<div class="md-body">${esc(m.content).replace(/\n/g, "<br />")}</div>`
                  : m.role === "error"
                    ? `<div class="md-body">${esc(m.content)}</div>`
                    : `<div class="md-body">${markdown.renderMarkdown(m.content)}</div>`;

              const toolsHtml =
                m.role === "error"
                  ? `<button type="button" class="msg-copy-btn" data-action="retry-last">Retry</button>`
                  : m.role === "assistant"
                    ? `${m.request ? `<button type="button" class="msg-copy-btn" data-action="regen-msg" data-msg-id="${esc(m.id)}">Regen</button>` : ""}<button type="button" class="msg-copy-btn" data-action="copy-msg" data-msg-id="${esc(m.id)}">Copy</button>`
                    : "";

              const metaHtml =
                m.role === "assistant" && m.metaInfo && m.metaInfo.provider
                  ? `<div class="msg-meta">
                      <span class="msg-meta-pill">${esc(m.metaInfo.providerLabel || m.metaInfo.provider)}</span>
                      ${m.metaInfo.cached ? `<span class="msg-meta-pill">cached</span>` : ""}
                      ${m.metaInfo.stopped ? `<span class="msg-meta-pill msg-meta-fallback">stopped</span>` : ""}
                      ${m.metaInfo.latencyMs != null ? `<span>${esc(String(m.metaInfo.latencyMs))}ms</span>` : ""}
                    </div>`
                  : "";

              return `
                <article class="msg ${m.role}">
                  <div class="msg-head">
                    <span class="msg-role">${esc(roleLabel)}</span>
                    <div class="msg-tools">${toolsHtml}</div>
                  </div>
                  ${bodyHtml}
                  ${metaHtml}
                </article>
              `;
            })
            .join("")
        : `
          <div class="empty-state">
            <h3>Ready to solve together</h3>
            <p>Try Get Hint, Next Step, Analyze Code, Test Cases, or Copy with Main — or ask doubts and paste errors below.</p>
            ${
              !state.apiStatus.configured
                ? `<button type="button" class="btn btn-primary btn-sm" id="empty-open-settings">Configure API Keys</button>`
                : ""
            }
          </div>
        `;

      const loadingHtml = state.loading
        ? `<article class="msg" id="streaming-msg">
            <div class="msg-head">
              <span class="msg-role">${esc(state.streamingLabel || "LeetAI")}</span>
              <div class="msg-tools">
                <button type="button" class="msg-copy-btn" id="btn-stop-inline">Stop</button>
              </div>
            </div>
            <div class="md-body" id="streaming-body">${
              state.streamingText
                ? markdown.renderMarkdown(state.streamingText)
                : `<div class="loading-row"><span class="spinner" aria-hidden="true"></span><span>Thinking...</span></div>`
            }</div>
          </article>`
        : "";

      const mainContent = `<div class="chat-list" id="chat-list">${messagesHtml}${loadingHtml}</div>`;

    panel.innerHTML = `
      <div class="context-bar">
        <div class="context-top">
          <span class="context-title" title="${esc(ctx.title)}">${esc(ctx.title)}</span>
          <div class="btn-row" style="flex-wrap:nowrap">
            <button type="button" class="btn btn-ghost btn-sm ${isCurrentProblemRevised() ? "btn-rev-active" : ""}" id="btn-toggle-revision" title="${isCurrentProblemRevised() ? "Saved for revision (click to remove)" : "Mark problem for revision"}">${isCurrentProblemRevised() ? "&#9733;" : "&#9734;"}</button>
            <button type="button" class="btn btn-ghost btn-sm" id="ctx-refresh" title="Re-read LeetCode page">&#8635;</button>
            <button type="button" class="btn btn-ghost btn-sm" id="ctx-toggle">${state.showContextDrawer ? "Close" : "Edit"}</button>
          </div>
        </div>
        <div class="context-meta">
          <span class="badge ${diffBadgeClass(diffLabel)}">${esc(diffLabel)}</span>
          <span class="badge">${esc(ctx.language)}</span>
          <span class="badge">${codeLines} line${codeLines === 1 ? "" : "s"}</span>
          ${ctx.isManual ? `<span class="badge badge-accent">Manual</span>` : ""}
        </div>
        ${contextWarn}
        ${drawerHtml}
      </div>

      <div class="actions-bar">
        <button type="button" class="action-btn" id="act-hint" ${state.loading ? "disabled" : ""}>
          <span class="action-icon" aria-hidden="true">&#128161;</span><span>Get Hint</span>
        </button>
        <button type="button" class="action-btn" id="act-nextline" ${state.loading ? "disabled" : ""}>
          <span class="action-icon" aria-hidden="true">&#10148;</span><span>Next Step</span>
        </button>
        <button type="button" class="action-btn" id="act-analyze" ${state.loading ? "disabled" : ""}>
          <span class="action-icon" aria-hidden="true">&#128202;</span><span>Analyze Code</span>
        </button>
        <button type="button" class="action-btn" id="act-tests" ${state.loading ? "disabled" : ""}>
          <span class="action-icon" aria-hidden="true">&#129514;</span><span>Test Cases</span>
        </button>
        <button type="button" class="action-btn" id="act-copy-main" ${state.loading ? "disabled" : ""}>
          <span class="action-icon" aria-hidden="true">&#128203;</span><span>Copy with Main</span>
        </button>
      </div>

      ${postSessionBanner}
      ${mainContent}

      <form class="composer" id="composer">
        <div class="composer-row">
          <textarea class="composer-input" id="composer-input" rows="1" placeholder="Ask a doubt, paste an error, or request help... (Enter to send)"></textarea>
          ${
            state.loading
              ? `<button type="button" class="btn btn-danger" id="btn-stop-gen">Stop</button>`
              : `<button type="submit" class="btn btn-primary" id="composer-send">Send</button>`
          }
        </div>
        <div class="composer-foot">
          <span>Shift+Enter for new line</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-clear-chat" ${state.messages.length === 0 ? "disabled" : ""}>Clear Chat</button>
        </div>
      </form>
    `;

    // Bind Mentor events
    const stopGenBtn = qs("#btn-stop-gen");
    if (stopGenBtn) stopGenBtn.addEventListener("click", stopGenerating);
    const stopInlineBtn = qs("#btn-stop-inline");
    if (stopInlineBtn) stopInlineBtn.addEventListener("click", stopGenerating);

    const revBtn = qs("#btn-toggle-revision");
    if (revBtn) {
      revBtn.addEventListener("click", async () => {
        try {
          if (!state.slug) return;
          if (isCurrentProblemRevised()) {
            state.revisions = await storage.deleteRevision(state.slug);
            showToast("Removed from Revision List.", "info", 1800);
          } else {
            const c = getEffectiveContext();
            const topics =
              (c.topics && c.topics.length > 0 ? c.topics : null) ||
              ((state.analyticsData && state.analyticsData.problems && state.analyticsData.problems[state.slug] && state.analyticsData.problems[state.slug].topics) || []);
            await storage.saveRevision({
              slug: state.slug,
              title: c.title || state.slug,
              url: c.url || `https://leetcode.com/problems/${state.slug}/`,
              difficulty: c.difficulty || "Unknown",
              topics,
              completed: false,
            });
            state.revisions = await storage.getRevisions();
            showToast("Saved to Revision List in Progress.", "success", 2200);
          }
          renderMentor();
        } catch (err) {
          showToast((err && err.message) || "Could not update Revision List.", "error", 2800);
        }
      });
    }

    qs("#ctx-refresh").addEventListener("click", () => {
      refreshExtractedContext(false);
      renderMentor();
    });
    qs("#ctx-toggle").addEventListener("click", () => {
      state.showContextDrawer = !state.showContextDrawer;
      renderMentor();
    });

    if (state.showContextDrawer) {
      qs("#ctx-apply").addEventListener("click", () => {
        state.manualOverride = {
          active: true,
          title: qs("#ctx-title").value,
          difficulty: qs("#ctx-diff").value,
          language: qs("#ctx-lang").value,
          description: qs("#ctx-desc").value,
          constraints: qs("#ctx-constraints").value,
          code: qs("#ctx-code").value,
        };
        if (state.timerState && state.timerState.status === "idle") {
          state.timerState.difficulty = state.manualOverride.difficulty;
          state.timerState.durationMs = timer.getDurationForDifficulty(
            state.manualOverride.difficulty,
            state.settings.timers,
          );
          storage.saveTimerForProblem(state.slug, state.timerState).catch(() => {});
        }
        state.showContextDrawer = false;
        showToast("Manual problem context applied.", "success", 2400);
        renderMentor();
        updateTimerDisplayOnly();
      });
      qs("#ctx-reset").addEventListener("click", () => {
        state.manualOverride = null;
        state.showContextDrawer = false;
        refreshExtractedContext(true);
        showToast("Restored auto-extracted context.", "info", 2000);
        renderMentor();
      });
    }

    qs("#act-hint").addEventListener("click", () =>
      executeAI(ACTIONS.GET_HINT, { label: "Hints" }),
    );
    qs("#act-nextline").addEventListener("click", () =>
      executeAI(ACTIONS.NEXT_LINE, { label: "Next Step" }),
    );
    qs("#act-analyze").addEventListener("click", () =>
      executeAI(ACTIONS.ANALYZE_CODE, { label: "Code Analysis" }),
    );
    qs("#act-tests").addEventListener("click", () =>
      executeAI(ACTIONS.TEST_CASES, { label: "Test Cases" }),
    );
    qs("#act-copy-main").addEventListener("click", () =>
      executeAI(ACTIONS.COPY_WITH_MAIN, { copyToClipboard: true, label: "Runnable C++ File" }),
    );

    const emptySettingsBtn = qs("#empty-open-settings");
    if (emptySettingsBtn) emptySettingsBtn.addEventListener("click", () => switchTab("settings"));

    const feedbackBtn = qs("#btn-post-feedback");
    if (feedbackBtn) {
      feedbackBtn.addEventListener("click", () => {
        executeAI(ACTIONS.SESSION_FEEDBACK, {
          label: "Post-Session Feedback",
          meta: {
            mode: state.interviewActive ? "interview" : "practice",
            status: state.timerState ? state.timerState.status : "completed",
            elapsedMs: timer.getElapsedMs(state.timerState),
            durationMs: state.timerState ? state.timerState.durationMs : 0,
          },
        });
      });
    }

    panel.querySelectorAll("[data-chip]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const input = qs("#composer-input");
        if (!input || input.disabled) return;
        input.value = chip.getAttribute("data-chip");
        input.focus();
      });
    });

    const composer = qs("#composer");
    const input = qs("#composer-input");
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        composer.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });
    composer.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text || state.loading) return;
      input.value = "";
      executeAI(ACTIONS.CHAT, { userMessage: text, label: "LeetAI" });
    });

    qs("#btn-clear-chat").addEventListener("click", async () => {
      state.messages = [];
      if (state.slug) {
        await storage.clearConversation(state.slug);
      }
      showToast("Conversation cleared.", "info", 1800);
      renderMentor();
    });

    const chatList = qs("#chat-list");
    if (chatList) chatList.scrollTop = chatList.scrollHeight;
  }

  // ---------- Interview Tab ----------
  function ensureSpeechController() {
    if (!speechCtrl && voice && voice.createSpeechController) {
      speechCtrl = voice.createSpeechController({
        enabled: Boolean(state.settings.interview && state.settings.interview.speakResponses),
        onChange: (speaking) => {
          state.speechSpeaking = speaking;
        },
      });
    }
    return speechCtrl;
  }

  function ensureVoiceRecorder() {
    if (voiceRecorder) return voiceRecorder;
    if (!voice || !voice.createVoiceRecorder) return null;
    const groqCfg = constants.PROVIDERS.groq || {};
    voiceRecorder = voice.createVoiceRecorder({
      maxRecordingSec: groqCfg.maxRecordingSec || 90,
      maxAudioBytes: groqCfg.maxAudioBytes || 5 * 1024 * 1024,
      onStateChange: (nextState, message) => {
        state.voiceState = nextState;
        if (nextState === "error") state.voiceError = message || "Recording error.";
        else if (nextState === "recording" || nextState === "requesting") state.voiceError = "";
        if (state.activeTab === "interview" && state.interviewActive) renderInterview();
      },
      onTick: (elapsed, maxSec) => {
        state.voiceElapsedSec = elapsed;
        const lbl = qs("#voice-timer-label");
        if (lbl) {
          lbl.textContent = `Recording ${timer.formatDuration(elapsed * 1000)} / ${timer.formatDuration(maxSec * 1000)}`;
        }
      },
      onAudioReady: async (audio) => {
        const res = await sendRuntimeMessage({
          type: T.TRANSCRIBE_AUDIO,
          payload: {
            audioBase64: audio.audioBase64,
            mimeType: audio.mimeType,
            fileName: audio.fileName,
          },
        });
        if (voiceRecorder) voiceRecorder.finishTranscription();
        if (res && res.ok && res.text) {
          const prev = state.voiceDraft.trim();
          state.voiceDraft = prev ? `${prev} ${res.text}` : res.text;
          state.voiceDraftFromStt = true;
          state.voiceError = "";
          state.voiceState = "idle";
          showToast("Transcribed — review or edit before sending.", "success", 2600);
        } else {
          state.voiceState = "error";
          state.voiceError =
            (res && res.error) || "Transcription failed. You can type your answer instead.";
        }
        if (state.activeTab === "interview") {
          renderInterview();
          const ta = qs("#int-input");
          if (ta) ta.focus();
        }
      },
      onError: (msg) => {
        state.voiceError = msg || "Microphone unavailable. Use typed input below.";
        state.voiceState = "error";
        if (state.activeTab === "interview") renderInterview();
      },
    });
    return voiceRecorder;
  }

  function stopInterviewMedia() {
    if (voiceRecorder) {
      voiceRecorder.cancel();
    }
    state.voiceState = "idle";
    state.voiceElapsedSec = 0;
    if (speechCtrl) {
      speechCtrl.stop();
    }
    state.speechSpeaking = false;
    if (interviewWatchdogTimer) {
      clearTimeout(interviewWatchdogTimer);
      interviewWatchdogTimer = null;
    }
    if (interviewRafId != null) {
      cancelAnimationFrame(interviewRafId);
      interviewRafId = null;
    }
    if (activeInterviewRequestId && streamPort) {
      try {
        streamPort.postMessage({ type: "cancel", requestId: activeInterviewRequestId });
      } catch (_) {
        // Ignore closed port
      }
      activeInterviewRequestId = null;
    }
    if (state.interviewLoading) {
      state.interviewLoading = false;
      state.interviewStreamingText = "";
    }
  }

  function renderModal() {
    const rootEl = qs("#modal-root");
    if (!rootEl) return;
    const modal = state.interviewModal;
    if (!modal) {
      rootEl.innerHTML = "";
      return;
    }

    if (modal.kind === "leave") {
      rootEl.innerHTML = `
        <div class="modal-backdrop" id="int-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="int-modal-title">
          <div class="modal-card">
            <h3 class="modal-title" id="int-modal-title">Leave this interview?</h3>
            <p class="modal-body">Your conversation and remaining time can be saved.</p>
            <div class="modal-actions">
              <button type="button" class="btn btn-primary" id="modal-continue">Continue Interview</button>
              <button type="button" class="btn" id="modal-save-later">Save &amp; Resume Later</button>
              <button type="button" class="btn btn-danger" id="modal-end-feedback">End &amp; Get Feedback</button>
            </div>
          </div>
        </div>
      `;
      qs("#modal-continue").addEventListener("click", () => {
        state.interviewModal = null;
        renderModal();
      });
      qs("#modal-save-later").addEventListener("click", async () => {
        state.interviewModal = null;
        renderModal();
        await pauseInterviewSession({ silent: false, keepActiveView: false });
      });
      qs("#modal-end-feedback").addEventListener("click", async () => {
        state.interviewModal = null;
        renderModal();
        await finishInterviewSession("completed");
      });
      return;
    }

    if (modal.kind === "replace") {
      rootEl.innerHTML = `
        <div class="modal-backdrop" id="int-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="int-modal-title">
          <div class="modal-card">
            <h3 class="modal-title" id="int-modal-title">Start a new interview?</h3>
            <p class="modal-body">You have an unfinished interview for this problem. Starting a new session will replace it with a fresh conversation and timer.</p>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel-replace">Keep Existing Session</button>
              <button type="button" class="btn btn-primary" id="modal-confirm-replace">Start New Interview</button>
            </div>
          </div>
        </div>
      `;
      qs("#modal-cancel-replace").addEventListener("click", () => {
        state.interviewModal = null;
        renderModal();
      });
      qs("#modal-confirm-replace").addEventListener("click", async () => {
        const unfinished = modal.existingId;
        state.interviewModal = null;
        renderModal();
        if (unfinished) {
          await storage.deleteInterview(unfinished);
          state.interviewHistory = await storage.getInterviews();
        }
        startInterviewSession();
      });
    }
  }

  function formatStatusLabel(status) {
    if (status === "active") return "Active";
    if (status === "paused") return "Paused";
    if (status === "timed_out") return "Timed Out";
    return "Completed";
  }

  function statusBadgeClass(status) {
    if (status === "active") return "badge-accent";
    if (status === "paused") return "badge-medium";
    if (status === "timed_out") return "badge-hard";
    return "badge-easy";
  }

  async function persistInterviewSession(session, overrideStatus) {
    if (!session || !session.id) return null;
    const status = overrideStatus || session.status || "active";
    const ts = state.timerState;
    const elapsedMs = ts && ts.slug === session.slug
      ? timer.getElapsedMs(ts)
      : Math.max(0, Number(session.savedElapsedMs) || 0);
    const remainingMs = ts && ts.slug === session.slug
      ? timer.getRemainingMs(ts)
      : Math.max(0, (Number(session.durationMs) || 0) - elapsedMs);
    const cleanMsgs = (session.messages || []).filter(
      (m) => m && (m.role === "user" || m.role === "assistant") && m.content,
    );
    const saved = await storage.saveInterview({
      id: session.id,
      slug: session.slug,
      title: session.title,
      difficulty: session.difficulty || "Unknown",
      language: session.language,
      persona: session.persona,
      inputMode: session.inputMode,
      durationMs: session.durationMs,
      elapsedMs,
      remainingMs,
      status,
      internalStage: session.stage || "introduction",
      stageReached: session.stage || "introduction",
      turnsCount: session.turnsCount || 0,
      endReason: status,
      summaryMarkdown: session.reportMarkdown && session.feedbackGenerated ? session.reportMarkdown : "",
      feedbackGenerated: Boolean(session.feedbackGenerated),
      isCodePartial: Boolean(session.isCodePartial),
      transcriptSaved: Boolean(session.saveTranscript),
      codeSnapshot: session.saveTranscript ? session.lastCodeSnapshot || "" : "",
      transcript: session.saveTranscript ? cleanMsgs : null,
      createdAt: session.startedAt || Date.now(),
    });
    if (saved) session.savedRecordId = saved.id;
    state.interviewHistory = await storage.getInterviews();
    return saved;
  }

  async function pauseInterviewSession({ silent = false, keepActiveView = false } = {}) {
    const session = state.interviewSession;
    if (!session) return;
    stopInterviewMedia();
    session.status = "paused";
    if (state.timerState && state.timerState.status === "running") {
      state.timerState = timer.pauseTimer(state.timerState);
      await storage.saveTimerForProblem(session.slug, state.timerState);
      syncBackgroundAlarm();
    }
    session.savedElapsedMs = timer.getElapsedMs(state.timerState);
    session.savedRemainingMs = timer.getRemainingMs(state.timerState);
    await persistInterviewSession(session, "paused");

    if (!keepActiveView) {
      state.interviewActive = false;
      state.interviewSession = null;
      state.voiceDraft = "";
      state.voiceDraftFromStt = false;
      state.voiceError = "";
    }
    if (!silent) {
      showToast("Interview paused & saved. Resume anytime.", "info", 2400);
    }
    renderHeader();
    renderActivePanel();
  }

  async function resumeInterviewRecord(record) {
    if (!record) return;
    if (record.slug && state.slug && record.slug !== state.slug) {
      showToast(`Open "${record.title}" on LeetCode to resume this interview.`, "warning", 4000);
      return;
    }
    stopInterviewMedia();
    refreshExtractedContext(true);
    const ctx = getEffectiveContext();
    const prefs = state.settings.interview || constants.DEFAULT_SETTINGS.interview;
    const durationMs = Math.max(60 * 1000, Number(record.durationMs) || 30 * 60 * 1000);
    const elapsedMs = Math.max(0, Number(record.elapsedMs) || 0);
    const remainingMs =
      record.remainingMs != null
        ? Math.max(0, Number(record.remainingMs) || 0)
        : Math.max(0, durationMs - elapsedMs);

    // Restore exact remaining time inside the shared timer engine (never creates a duplicate timer)
    state.timerState = {
      slug: record.slug || state.slug,
      title: record.title || ctx.title,
      difficulty: ["Easy", "Medium", "Hard"].includes(record.difficulty) ? record.difficulty : "Medium",
      mode: "interview",
      durationMs,
      startedAt: Date.now(),
      accumulatedMs: Math.max(0, durationMs - remainingMs),
      status: remainingMs > 0 ? "running" : "timed_out",
      completedAt: remainingMs > 0 ? null : Date.now(),
      aiUnlockedAfterEnd: remainingMs <= 0,
      sessionRecorded: false,
    };
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();

    const restoredMessages =
      record.transcriptSaved && Array.isArray(record.transcript)
        ? record.transcript.map((m, i) => ({
            id: `im-rest-${i}-${m.timestamp || Date.now()}`,
            role: m.role,
            content: m.content,
            stage: m.stage || record.internalStage || "approach",
            timestamp: m.timestamp || Date.now(),
          }))
        : [];

    state.interviewSession = interviewEngine.createInterviewSession({
      id: record.id,
      slug: record.slug || state.slug,
      title: record.title || ctx.title,
      difficulty: record.difficulty || ctx.difficulty || "",
      language: record.language || ctx.language || "C++",
      persona: record.persona || prefs.persona || "realistic",
      inputMode: record.inputMode || prefs.inputMode || "text",
      speakResponses: Boolean(prefs.speakResponses),
      saveTranscript: Boolean(record.transcriptSaved),
      durationMs,
      initialCode: record.codeSnapshot || ctx.code || "",
    });
    state.interviewSession.stage = record.internalStage || "approach";
    state.interviewSession.turnsCount = Number(record.turnsCount) || 0;
    state.interviewSession.messages = restoredMessages;
    state.interviewSession.resumed = true;
    state.interviewSession.resumedNotice = !record.transcriptSaved;
    state.interviewSession.savedRecordId = record.id;
    state.interviewActive = true;
    state.activeTab = "interview";
    state.voiceDraft = "";
    state.voiceDraftFromStt = false;
    state.voiceError = "";

    const sc = ensureSpeechController();
    if (sc) sc.setEnabled(Boolean(prefs.speakResponses));

    await persistInterviewSession(state.interviewSession, "active");
    renderTabs();
    renderHeader();
    renderInterview();
    showToast(
      restoredMessages.length
        ? "Interview resumed from where you left off."
        : "Timer resumed. (Transcript wasn't saved, so conversation starts fresh.)",
      "success",
      3000,
    );
  }

  function stopInterviewStreamOnly() {
    if (activeInterviewRequestId && streamPort) {
      try {
        streamPort.postMessage({ type: "cancel", requestId: activeInterviewRequestId });
      } catch (_) {
        // Ignore
      }
    }
  }

  function getGroqConfigured() {
    const provs = (state.apiStatus && state.apiStatus.providers) || {};
    return Boolean(provs.groq && provs.groq.configured);
  }

  function renderInterview() {
    const panel = qs("#panel-interview");
    if (!panel) return;
    const session = state.interviewSession;

    if (state.interviewActive && session && (session.status === "active" || session.status === "paused")) {
      renderInterviewActive(panel, session);
      return;
    }
    if (session && session.reportMarkdown) {
      renderInterviewReport(panel, session);
      return;
    }
    renderInterviewSetup(panel);
  }

  function speakerSvg(enabled) {
    if (enabled) {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`;
  }

  function backArrowSvg() {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>`;
  }

  function findUnfinishedForCurrentSlug() {
    if (!state.slug || !Array.isArray(state.interviewHistory)) return null;
    const key = String(state.slug).toLowerCase();
    return (
      state.interviewHistory.find(
        (item) =>
          item &&
          String(item.slug || "").toLowerCase() === key &&
          (item.status === "paused" || item.status === "active"),
      ) || null
    );
  }

  function renderInterviewSetup(panel) {
    const esc = markdown.escapeHTML;
    const ctx = getEffectiveContext();
    const prefs = state.settings.interview || constants.DEFAULT_SETTINGS.interview;
    const ts = state.timerState;
    const diff = ctx.difficulty || (ts && ts.difficulty) || "Unknown";
    const diffKnown = ["Easy", "Medium", "Hard"].includes(diff);
    const defaultMinForDiff = Math.round(
      timer.getDurationForDifficulty(diffKnown ? diff : "Medium", state.settings.timers) / 60000,
    );
    const selectedLang = ctx.language || state.settings.preferredLanguage || "C++";
    const groqReady = getGroqConfigured();
    const remaining = timer.getRemainingMs(ts);
    const statusMap = {
      idle: "Ready",
      running: "Running",
      paused: "Paused",
      completed: "Completed",
      timed_out: "Time's Up",
    };
    const statusLabel = statusMap[(ts && ts.status) || "idle"] || "Ready";
    const unfinished = findUnfinishedForCurrentSlug();

    const resumeCardHtml = unfinished
      ? `
        <div class="resume-card">
          <div class="resume-card-head">
            <strong style="font-size:12.5px;color:var(--text-primary)">Unfinished Interview</strong>
            <span class="badge ${statusBadgeClass(unfinished.status)}">${formatStatusLabel(unfinished.status)}</span>
          </div>
          <div class="resume-card-meta">
            ${esc(capitalize(unfinished.persona))} &middot; ${esc(unfinished.language || "C++")} &middot;
            ${timer.formatDuration(unfinished.remainingMs != null ? unfinished.remainingMs : Math.max(0, unfinished.durationMs - unfinished.elapsedMs))} left
            ${unfinished.transcriptSaved && unfinished.transcript ? ` &middot; ${unfinished.transcript.length} messages` : " &middot; summary only"}
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" id="btn-resume-interview" style="flex:1">Resume Interview</button>
            <button type="button" class="btn" id="btn-replace-interview">Start New</button>
          </div>
        </div>
      `
      : "";

    panel.innerHTML = `
      <div class="panel-scroll">
        ${resumeCardHtml}

        <div class="card">
          <div class="card-title">
            <span>Mock Technical Interview</span>
            <span class="badge ${diffBadgeClass(diff)}">${esc(diff)}</span>
          </div>

          <div class="field">
            <label>Duration</label>
            <div class="seg-group seg-2" style="margin-bottom:6px">
              <button type="button" class="seg-btn ${prefs.durationMode === "difficulty" ? "active" : ""}" data-int-durmode="difficulty">By Difficulty (${defaultMinForDiff}m)</button>
              <button type="button" class="seg-btn ${prefs.durationMode === "custom" ? "active" : ""}" data-int-durmode="custom">Custom Minutes</button>
            </div>
            ${
              prefs.durationMode === "custom"
                ? `<input class="input" id="int-custom-min" type="number" min="5" max="120" value="${prefs.customDurationMin}" aria-label="Custom interview duration in minutes" />`
                : ""
            }
          </div>

          <div class="field">
            <label>Interviewer Style</label>
            <div class="seg-group">
              <button type="button" class="seg-btn ${prefs.persona === "friendly" ? "active" : ""}" data-int-persona="friendly">Friendly</button>
              <button type="button" class="seg-btn ${prefs.persona === "realistic" ? "active" : ""}" data-int-persona="realistic">Realistic</button>
              <button type="button" class="seg-btn ${prefs.persona === "strict" ? "active" : ""}" data-int-persona="strict">Strict</button>
            </div>
          </div>

          <div class="field">
            <label for="int-lang">Programming Language</label>
            <select class="select" id="int-lang">
              ${constants.LANGUAGES.map(
                (l) => `<option value="${esc(l)}" ${selectedLang === l ? "selected" : ""}>${esc(l)}</option>`,
              ).join("")}
            </select>
          </div>

          <div class="field">
            <label>Your Answer Mode</label>
            <div class="seg-group seg-2">
              <button type="button" class="seg-btn ${prefs.inputMode === "text" ? "active" : ""}" data-int-mode="text">Text</button>
              <button type="button" class="seg-btn ${prefs.inputMode === "voice" ? "active" : ""}" data-int-mode="voice">Voice (Push-to-Talk)</button>
            </div>
          </div>

          <div class="toggle-row">
            <div>
              <div class="toggle-label">Save transcript locally</div>
              <div class="toggle-sub">Required to recover and view full conversation history</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="int-transcript-toggle" ${prefs.saveTranscript ? "checked" : ""} />
              <span class="switch-slider"></span>
            </label>
          </div>

          ${
            prefs.inputMode === "voice"
              ? `<div class="privacy-note ${groqReady ? "" : "warn"}">
                  ${
                    groqReady
                      ? "Audio is recorded only when you press Record and sent to Groq Whisper for transcription. Raw audio is never saved. Use the speaker icon inside the interview to toggle AI voice."
                      : "Connect a free Groq key in Settings for voice transcription — or start now using typed input."
                  }
                </div>`
              : `<div class="privacy-note">
                  ${
                    prefs.saveTranscript
                      ? "Conversation messages and remaining time save locally so you can pause and resume anytime. Raw audio is never saved."
                      : "Only session summaries and remaining time save locally. Enable 'Save transcript locally' above to restore full conversations."
                  }
                </div>`
          }

          <button type="button" class="btn btn-primary" id="btn-launch-interview" style="width:100%">
            ${unfinished ? "Start New Interview" : "Start Interview"}
          </button>
          <div class="field-hint" style="text-align:center;margin-top:8px">
            View saved interviews &amp; transcripts in <button type="button" class="btn-ghost" id="int-open-history-link" style="border:none;padding:0;color:var(--accent-bright);font-size:10.5px;cursor:pointer;text-decoration:underline;background:none">Progress → Interview History</button>.
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>Session Timer</span>
            <span class="badge ${ts && ts.status === "running" ? "badge-accent" : ts && ts.status === "timed_out" ? "badge-hard" : ""}">${esc(statusLabel)}</span>
          </div>
          <div class="timer-compact">
            <div class="timer-compact-val ${ts && ts.status === "running" ? "running" : ts && ts.status === "timed_out" ? "timed_out" : ""}" id="interview-setup-timer">
              ${timer.formatDuration(remaining)}
            </div>
            <div class="btn-row" style="flex-wrap:nowrap">
              ${
                ts && ts.status === "running"
                  ? `<button type="button" class="btn btn-sm" id="t-pause">Pause</button>`
                  : ts && ts.status === "paused"
                    ? `<button type="button" class="btn btn-primary btn-sm" id="t-resume">Resume</button>`
                    : `<button type="button" class="btn btn-primary btn-sm" id="t-start">${ts && (ts.status === "completed" || ts.status === "timed_out") ? "Restart" : "Start"}</button>`
              }
              <button type="button" class="btn btn-sm" id="t-reset">Reset</button>
              <button type="button" class="btn btn-sm" id="t-complete" ${ts && ts.status === "completed" ? "disabled" : ""}>Done</button>
            </div>
          </div>
          <div class="progress-track" style="margin-top:8px;margin-bottom:8px">
            <div class="progress-fill ${ts && ts.status === "timed_out" ? "timed_out" : ""}" id="interview-progress-fill" style="width:${ts && ts.durationMs > 0 ? Math.min(100, (timer.getElapsedMs(ts) / ts.durationMs) * 100) : 0}%"></div>
          </div>
          <div class="toggle-row" style="border-top:none;padding:2px 0 0">
            <div>
              <div class="toggle-label">Auto-start timer</div>
              <div class="toggle-sub">Start automatically on new problems</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="p-autostart" ${state.settings.autoStartTimer ? "checked" : ""} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>
      </div>
    `;

    const saveInterviewPrefs = async (patch) => {
      state.settings = await storage.saveSettings({
        interview: { ...(state.settings.interview || {}), ...patch },
      });
    };

    const resumeBtnTop = qs("#btn-resume-interview");
    if (resumeBtnTop && unfinished) {
      resumeBtnTop.addEventListener("click", () => resumeInterviewRecord(unfinished));
    }
    const replaceBtn = qs("#btn-replace-interview");
    if (replaceBtn && unfinished) {
      replaceBtn.addEventListener("click", () => {
        state.interviewModal = { kind: "replace", existingId: unfinished.id };
        renderModal();
      });
    }

    panel.querySelectorAll("[data-int-durmode]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await saveInterviewPrefs({ durationMode: btn.dataset.intDurmode });
        renderInterview();
      });
    });

    const customMinInput = qs("#int-custom-min");
    if (customMinInput) {
      customMinInput.addEventListener("change", async (e) => {
        const val = Math.max(5, Math.min(120, Math.round(Number(e.target.value) || 30)));
        e.target.value = String(val);
        await saveInterviewPrefs({ customDurationMin: val });
      });
    }

    panel.querySelectorAll("[data-int-persona]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await saveInterviewPrefs({ persona: btn.dataset.intPersona });
        renderInterview();
      });
    });

    panel.querySelectorAll("[data-int-mode]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await saveInterviewPrefs({ inputMode: btn.dataset.intMode });
        renderInterview();
      });
    });

    qs("#int-lang").addEventListener("change", async (e) => {
      const lang = e.target.value;
      if (state.context) state.context.language = lang;
      state.settings = await storage.saveSettings({ preferredLanguage: lang });
    });

    const transcriptToggle = qs("#int-transcript-toggle");
    if (transcriptToggle) {
      transcriptToggle.addEventListener("change", async (e) => {
        const checked = Boolean(e && e.currentTarget ? e.currentTarget.checked : e && e.target && e.target.checked);
        try {
          await saveInterviewPrefs({ saveTranscript: checked });
          renderInterview();
        } catch (err) {
          showToast((err && err.message) || "Could not save transcript preference.", "error", 3000);
        }
      });
    }

    const launchBtn = qs("#btn-launch-interview");
    if (launchBtn) {
      launchBtn.addEventListener("click", () => {
        if (unfinished) {
          state.interviewModal = { kind: "replace", existingId: unfinished.id };
          renderModal();
          return;
        }
        startInterviewSession();
      });
    }

    const historyLink = qs("#int-open-history-link");
    if (historyLink) historyLink.addEventListener("click", () => switchTab("progress"));

    // Reused timer controls
    const startBtn = qs("#t-start");
    if (startBtn) startBtn.addEventListener("click", handleStartTimer);
    const pauseBtn = qs("#t-pause");
    if (pauseBtn) pauseBtn.addEventListener("click", handlePauseTimer);
    const resumeBtn = qs("#t-resume");
    if (resumeBtn) resumeBtn.addEventListener("click", handleResumeTimer);
    const resetBtn = qs("#t-reset");
    if (resetBtn) resetBtn.addEventListener("click", handleResetTimer);
    const completeBtn = qs("#t-complete");
    if (completeBtn) completeBtn.addEventListener("click", handleCompleteSession);
    const autoStartToggle = qs("#p-autostart");
    if (autoStartToggle) {
      autoStartToggle.addEventListener("change", async (e) => {
        const checked = Boolean(e && e.currentTarget ? e.currentTarget.checked : e && e.target && e.target.checked);
        try {
          state.settings = await storage.saveSettings({ autoStartTimer: checked });
          showToast(checked ? "Auto-start enabled." : "Auto-start disabled.", "info", 2000);
        } catch (err) {
          showToast((err && err.message) || "Could not save auto-start preference.", "error", 3000);
        }
      });
    }
  }

  function renderInterviewActive(panel, session) {
    const esc = markdown.escapeHTML;
    const ts = state.timerState;
    const remaining = timer.getRemainingMs(ts);
    const isWarn = ts && ts.status === "running" && remaining <= 120000 && remaining > 0;
    const isOut = ts && ts.status === "timed_out";
    const isPaused = ts && ts.status === "paused";
    const maxRec = (constants.PROVIDERS.groq && constants.PROVIDERS.groq.maxRecordingSec) || 90;
    const groqReady = getGroqConfigured();
    const speechSupported = ensureSpeechController() ? ensureSpeechController().isSupported() : false;
    const speakOn = Boolean(state.settings.interview && state.settings.interview.speakResponses);

    const msgsHtml = session.messages.length
      ? session.messages
          .map((m) => {
            const roleLabel = m.role === "user" ? "You" : m.role === "error" ? "Error" : "Interviewer";
            const bodyHtml =
              m.role === "user"
                ? `<div class="md-body">${esc(m.content).replace(/\n/g, "<br />")}</div>`
                : m.role === "error"
                  ? `<div class="md-body">${esc(m.content)}</div>`
                  : `<div class="md-body">${markdown.renderMarkdown(m.content)}</div>`;
            const toolsHtml =
              m.role === "assistant"
                ? `<button type="button" class="msg-copy-btn" data-action="copy-msg" data-msg-id="${esc(m.id)}">Copy</button>`
                : m.role === "error" && state.lastInterviewRetry
                  ? `<button type="button" class="msg-copy-btn" id="int-retry-err">Retry</button>`
                  : "";
            const truncatedHtml =
              m.role === "assistant" && m.truncated
                ? `<div class="msg-truncated-note">
                    <span>Response hit length limit and may be incomplete.</span>
                    <button type="button" class="msg-copy-btn" id="int-retry-trunc">Retry</button>
                  </div>`
                : "";
            const metaHtml =
              m.role === "assistant" && m.metaInfo && m.metaInfo.provider
                ? `<div class="msg-meta"><span class="msg-meta-pill">${esc(m.metaInfo.providerLabel || m.metaInfo.provider)}</span>${m.metaInfo.latencyMs != null ? `<span>${esc(String(m.metaInfo.latencyMs))}ms</span>` : ""}</div>`
                : "";
            return `
              <article class="msg ${m.role}">
                <div class="msg-head">
                  <span class="msg-role">${esc(roleLabel)}</span>
                  <div class="msg-tools">${toolsHtml}</div>
                </div>
                ${bodyHtml}
                ${truncatedHtml}
                ${metaHtml}
              </article>
            `;
          })
          .join("")
      : `<div class="empty-state"><p>${session.resumed ? "Welcome back — continue your discussion below." : "Starting your interview..."}</p></div>`;

    const loadingHtml = state.interviewLoading
      ? `<article class="msg" id="int-streaming-msg">
          <div class="msg-head">
            <span class="msg-role">Interviewer</span>
            <div class="msg-tools">
              <button type="button" class="msg-copy-btn" id="int-stop-gen">Stop</button>
            </div>
          </div>
          <div class="md-body" id="int-streaming-body">${
            state.interviewStreamingText
              ? markdown.renderMarkdown(interviewEngine.parseStageDirective(state.interviewStreamingText).cleanText)
              : `<div class="loading-row"><span class="spinner" aria-hidden="true"></span><span>Thinking...</span></div>`
          }</div>
        </article>`
      : "";

    const showVoiceControls = session.inputMode === "voice";
    const isRec = state.voiceState === "recording";
    const isReq = state.voiceState === "requesting";
    const isTrans = state.voiceState === "transcribing";

    const voiceBarHtml = showVoiceControls
      ? `
        <div class="voice-bar">
          <div class="voice-status" id="voice-timer-label">
            ${
              isRec
                ? `<span class="rec-dot" aria-hidden="true"></span><span>Recording ${timer.formatDuration(state.voiceElapsedSec * 1000)} / ${timer.formatDuration(maxRec * 1000)}</span>`
                : isReq
                  ? `<span class="spinner" aria-hidden="true"></span><span>Requesting mic permission...</span>`
                  : isTrans
                    ? `<span class="spinner" aria-hidden="true"></span><span>Transcribing via Groq Whisper...</span>`
                    : groqReady
                      ? `<span>Push-to-talk ready (max ${maxRec}s · Groq Whisper)</span>`
                      : `<span>Groq key missing — use typed input below</span>`
            }
          </div>
          <button type="button" class="btn-record ${isRec ? "recording" : ""}" id="btn-voice-ptt" ${isReq || isTrans || (!groqReady && !isRec) ? "disabled" : ""}>
            ${isRec ? "Stop" : isTrans ? "Working..." : "Record"}
          </button>
        </div>
        ${state.voiceError ? `<div class="voice-error">${esc(state.voiceError)}</div>` : ""}
      `
      : "";

    panel.innerHTML = `
      <div class="interview-shell">
        <div class="interview-topbar">
          <div class="interview-topbar-row" style="margin-bottom:6px">
            <div class="stage-indicator" style="gap:7px">
              <button type="button" class="int-icon-btn" id="int-back-btn" aria-label="Back to Interview setup" title="Back">${backArrowSvg()}</button>
              <div style="min-width:0">
                <div class="stage-name" title="${esc(session.title)}">${esc(session.title)}</div>
                <div style="font-size:10.5px;color:var(--text-muted)">${esc(capitalize(session.persona))} &middot; ${esc(session.language)} &middot; <span style="color:${isPaused ? "var(--medium)" : "var(--accent-bright)"}">${isPaused ? "Paused" : "Active"}</span></div>
              </div>
            </div>
            <span class="interview-timer-inline ${isOut ? "timed_out" : isWarn ? "warning" : ""}" id="interview-timer-inline">${timer.formatDuration(remaining)}</span>
          </div>
          <div class="interview-controls">
            <div class="btn-row" style="flex-wrap:nowrap">
              <button type="button" class="btn btn-ghost btn-sm" id="int-timer-toggle">${isPaused ? "Resume" : "Pause"}</button>
              ${
                speechSupported
                  ? `<button type="button" class="int-icon-btn ${speakOn ? "active" : ""}" id="int-tts-toggle" aria-label="${speakOn ? "Mute interviewer voice" : "Unmute interviewer voice"}" title="${speakOn ? "Interviewer voice: On (click to mute)" : "Interviewer voice: Muted (click to speak aloud)"}">${speakerSvg(speakOn)}</button>`
                  : `<span class="badge">TTS N/A</span>`
              }
            </div>
            <div class="btn-row" style="flex-wrap:nowrap">
              <button type="button" class="btn btn-primary btn-sm" id="int-end-feedback" ${state.interviewLoading ? "disabled" : ""}>End &amp; Feedback</button>
            </div>
          </div>
        </div>

        <div class="interview-messages" id="int-msg-list">
          ${msgsHtml}
          ${loadingHtml}
        </div>

        <form class="composer" id="int-composer">
          <div class="chip-row" style="margin-bottom:6px">
            <button type="button" class="chip" id="int-chip-review" ${state.interviewLoading ? "disabled" : ""}>Review my code</button>
            <button type="button" class="chip" data-int-chip="Let me think out loud: ">Think out loud</button>
            <button type="button" class="chip" data-int-chip="Could you clarify this constraint? ">Ask clarification</button>
          </div>
          ${voiceBarHtml}
          ${state.voiceDraftFromStt ? `<div class="interview-draft-note">Transcript ready — review or edit before sending.</div>` : ""}
          <div class="composer-row">
            <textarea class="composer-input" id="int-input" rows="2" placeholder="${
              showVoiceControls
                ? "Record above or type your response... (Enter to send)"
                : "Type your response... (Enter to send)"
            }">${esc(state.voiceDraft)}</textarea>
            ${
              state.interviewLoading
                ? `<button type="button" class="btn btn-danger" id="int-stop-btn">Stop</button>`
                : `<button type="submit" class="btn btn-primary" id="int-send" ${isRec || isTrans ? "disabled" : ""}>Send</button>`
            }
          </div>
        </form>
      </div>
    `;

    // Back button opens theme-consistent exit confirmation modal (never uses window.history.back)
    qs("#int-back-btn").addEventListener("click", () => {
      state.interviewModal = { kind: "leave" };
      renderModal();
    });

    const stopGen = qs("#int-stop-gen");
    if (stopGen) stopGen.addEventListener("click", stopInterviewStreamOnly);
    const stopBtn = qs("#int-stop-btn");
    if (stopBtn) stopBtn.addEventListener("click", stopInterviewStreamOnly);

    const retryErr = qs("#int-retry-err");
    if (retryErr && state.lastInterviewRetry) {
      retryErr.addEventListener("click", () => {
        const retry = state.lastInterviewRetry;
        // Remove trailing error bubble before retrying
        if (session.messages.length && session.messages[session.messages.length - 1].role === "error") {
          session.messages.pop();
        }
        submitInterviewTurn({
          userMessage: retry.userMessage,
          reviewRequested: retry.reviewRequested,
          skipUserEcho: true,
        });
      });
    }

    const retryTrunc = qs("#int-retry-trunc");
    if (retryTrunc && state.lastInterviewRetry) {
      retryTrunc.addEventListener("click", () => {
        const retry = state.lastInterviewRetry;
        if (session.messages.length && session.messages[session.messages.length - 1].truncated) {
          session.messages.pop();
        }
        submitInterviewTurn({
          userMessage: retry.userMessage,
          reviewRequested: retry.reviewRequested,
          skipUserEcho: true,
        });
      });
    }

    qs("#int-timer-toggle").addEventListener("click", async () => {
      if (state.timerState && state.timerState.status === "running") {
        await handlePauseTimer();
        session.status = "paused";
        await persistInterviewSession(session, "paused");
      } else if (state.timerState && state.timerState.status === "paused") {
        await handleResumeTimer();
        session.status = "active";
        await persistInterviewSession(session, "active");
      } else {
        await handleStartTimer();
        session.status = "active";
        await persistInterviewSession(session, "active");
      }
      renderInterview();
    });

    const ttsToggle = qs("#int-tts-toggle");
    if (ttsToggle) {
      ttsToggle.addEventListener("click", async () => {
        try {
          const nextVal = !(state.settings.interview && state.settings.interview.speakResponses);
          state.settings = await storage.saveSettings({
            interview: { ...(state.settings.interview || {}), speakResponses: nextVal },
          });
          if (state.interviewSession) state.interviewSession.speakResponses = nextVal;
          const sc = ensureSpeechController();
          if (sc) sc.setEnabled(nextVal); // immediately calls stop() when muted, never touches mic
          if (state.activeTab === "interview" && state.interviewActive) renderInterview();
        } catch (err) {
          showToast((err && err.message) || "Could not update interviewer voice setting.", "error", 3000);
        }
      });
    }

    qs("#int-end-feedback").addEventListener("click", () => finishInterviewSession("completed"));

    qs("#int-chip-review").addEventListener("click", () => {
      if (state.interviewLoading) return;
      submitInterviewTurn({ reviewRequested: true });
    });

    panel.querySelectorAll("[data-int-chip]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const ta = qs("#int-input");
        if (!ta) return;
        const val = chip.getAttribute("data-int-chip") || "";
        ta.value = val;
        state.voiceDraft = val;
        ta.focus();
      });
    });

    const pttBtn = qs("#btn-voice-ptt");
    if (pttBtn) {
      pttBtn.addEventListener("click", async () => {
        const rec = ensureVoiceRecorder();
        if (!rec) return;
        if (rec.getState() === "recording") {
          rec.stop();
        } else {
          if (speechCtrl) speechCtrl.stop();
          await rec.start();
        }
      });
    }

    const ta = qs("#int-input");
    ta.addEventListener("input", () => {
      state.voiceDraft = ta.value;
    });
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        qs("#int-composer").dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });

    qs("#int-composer").addEventListener("submit", (e) => {
      e.preventDefault();
      const text = ta.value.trim();
      if (!text || state.interviewLoading || state.voiceState === "recording" || state.voiceState === "transcribing") {
        return;
      }
      state.voiceDraft = "";
      state.voiceDraftFromStt = false;
      ta.value = "";
      submitInterviewTurn({ userMessage: text });
    });

    const listEl = qs("#int-msg-list");
    if (listEl) listEl.scrollTop = listEl.scrollHeight;
  }

  function renderInterviewReport(panel, session) {
    const esc = markdown.escapeHTML;
    const elapsedMs = state.timerState && state.timerState.slug === session.slug
      ? timer.getElapsedMs(state.timerState)
      : Math.max(0, Number(session.savedElapsedMs) || (session.endedAt || Date.now()) - session.startedAt);
    panel.innerHTML = `
      <div class="panel-scroll">
        <div class="card">
          <div class="card-title">
            <div style="display:flex;align-items:center;gap:7px">
              <button type="button" class="int-icon-btn" id="rep-back-btn" aria-label="Back to Interview setup" title="Back">${backArrowSvg()}</button>
              <span>Interview Feedback</span>
            </div>
            <span class="badge ${statusBadgeClass(session.status)}">${formatStatusLabel(session.status)}</span>
          </div>
          <div class="context-meta" style="margin-bottom:8px">
            <span class="badge ${diffBadgeClass(session.difficulty)}">${esc(session.difficulty || "Unknown")}</span>
            <span class="badge">${esc(capitalize(session.persona))}</span>
            <span class="badge">${esc(session.language)}</span>
            <span class="badge">${timer.formatDuration(elapsedMs)}</span>
          </div>
          <div class="report-disclaimer">
            AI-generated practice feedback based strictly on observed session evidence — not a validated hiring assessment.
            ${session.isCodePartial ? "Note: editor code extraction was partial." : ""}
            ${session.saveTranscript ? "Summary + transcript saved locally." : "Summary saved locally (transcript not stored)."}
          </div>
          ${
            state.interviewLoading
              ? `<div class="loading-row"><span class="spinner" aria-hidden="true"></span><span>Generating feedback report...</span></div>`
              : `<div class="md-body">${markdown.renderMarkdown(session.reportMarkdown)}</div>`
          }
          <div class="btn-row" style="margin-top:12px">
            <button type="button" class="btn btn-sm" id="rep-copy">Copy Report</button>
            <button type="button" class="btn btn-primary btn-sm" id="rep-new">New Interview</button>
            <button type="button" class="btn btn-ghost btn-sm" id="rep-history">Interview History</button>
          </div>
        </div>
      </div>
    `;

    qs("#rep-back-btn").addEventListener("click", () => {
      state.interviewSession = null;
      state.interviewActive = false;
      renderHeader();
      renderInterview();
    });
    qs("#rep-copy").addEventListener("click", async () => {
      const ok = await copyText(session.reportMarkdown);
      showToast(ok ? "Feedback report copied." : "Copy failed.", ok ? "success" : "error", 2000);
    });
    qs("#rep-new").addEventListener("click", () => {
      state.interviewSession = null;
      startInterviewSession();
    });
    qs("#rep-history").addEventListener("click", () => {
      state.interviewSession = null;
      state.interviewActive = false;
      switchTab("progress");
    });
  }

  function scheduleInterviewStreamPaint() {
    if (interviewRafId != null) return;
    interviewRafId = requestAnimationFrame(() => {
      interviewRafId = null;
      const bodyEl = qs("#int-streaming-body");
      if (bodyEl && state.interviewLoading) {
        const clean = interviewEngine.parseStageDirective(state.interviewStreamingText).cleanText;
        bodyEl.innerHTML = markdown.renderMarkdown(clean);
        const listEl = qs("#int-msg-list");
        if (listEl) listEl.scrollTop = listEl.scrollHeight;
      }
    });
  }

  async function executeInterviewAI(action, opts = {}) {
    if (state.interviewLoading) return;
    const session = state.interviewSession;
    if (!session) return;

    refreshExtractedContext(true);
    const ctx = getEffectiveContext();
    const effectiveCtx = { ...ctx, language: session.language || ctx.language };

    const reqPayload = {
      action,
      context: effectiveCtx,
      settings: state.settings,
      history: opts.history || [],
      userMessage: opts.userMessage || "",
      meta: opts.meta || {},
      forceNew: true,
    };

    state.interviewLoading = true;
    state.interviewStreamingText = "";
    const reqId = `int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeInterviewRequestId = reqId;
    renderInterview();

    let settled = false;
    const clearWatchdog = () => {
      if (interviewWatchdogTimer) {
        clearTimeout(interviewWatchdogTimer);
        interviewWatchdogTimer = null;
      }
    };

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      if (interviewRafId != null) {
        cancelAnimationFrame(interviewRafId);
        interviewRafId = null;
      }
      activeInterviewRequestId = null;
      state.interviewLoading = false;
      state.interviewStreamingText = "";
      if (typeof opts.onDone === "function") opts.onDone(res);
    };

    // Safety watchdog guarantees loading state always terminates even if SW suspends
    const watchdogMs = action === ACTIONS.INTERVIEW_FEEDBACK ? 32000 : 28000;
    interviewWatchdogTimer = setTimeout(() => {
      if (settled) return;
      const partial = state.interviewStreamingText || "";
      if (streamPort) {
        try {
          streamPort.postMessage({ type: "cancel", requestId: reqId });
        } catch (_) {
          // Ignore
        }
      }
      finish(
        partial.trim()
          ? { ok: true, content: partial.trim(), truncated: true, error: "Response timed out midway." }
          : { ok: false, error: "Request timed out. Please retry — your conversation is saved." },
      );
    }, watchdogMs);

    const port = ensureStreamPort();
    if (port && action !== ACTIONS.INTERVIEW_FEEDBACK) {
      const onMsg = (msg) => {
        if (!msg || msg.requestId !== reqId) return;
        if (msg.type === "chunk") {
          state.interviewStreamingText = msg.text || "";
          scheduleInterviewStreamPaint();
          return;
        }
        if (msg.type === "done") {
          port.onMessage.removeListener(onMsg);
          finish({ ...msg, ok: true });
          return;
        }
        if (msg.type === "stopped") {
          port.onMessage.removeListener(onMsg);
          finish({ ...msg, ok: false, stopped: true });
          return;
        }
        if (msg.type === "error") {
          port.onMessage.removeListener(onMsg);
          finish({ ok: false, error: msg.error });
        }
      };
      port.onMessage.addListener(onMsg);
      try {
        port.postMessage({ type: "start", requestId: reqId, payload: reqPayload });
        return;
      } catch (_) {
        port.onMessage.removeListener(onMsg);
      }
    }

    const res = await sendRuntimeMessage({ type: T.AI_REQUEST, payload: reqPayload });
    finish(res);
  }

  function submitInterviewTurn({ userMessage = "", reviewRequested = false, skipUserEcho = false }) {
    const session = state.interviewSession;
    if (!session || state.interviewLoading) return;

    refreshExtractedContext(true);
    const ctx = getEffectiveContext();
    const change = interviewEngine.computeCodeChangeSummary(session.lastCodeSnapshot, ctx.code);
    session.lastCodeSnapshot = ctx.code || "";
    session.isCodePartial = Boolean(ctx.isCodePartial);

    const userText = reviewRequested
      ? "Please review my current code."
      : String(userMessage || "").trim();
    if (!userText && !skipUserEcho) return;

    state.lastInterviewRetry = { userMessage: userText, reviewRequested };

    if (!skipUserEcho) {
      session.messages.push({
        id: `im-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: "user",
        content: userText,
        stage: session.stage,
        timestamp: Date.now(),
      });
      session.turnsCount++;
    }

    const historyForModel = session.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(0, skipUserEcho ? undefined : -1);

    const wasResumed = Boolean(session.resumed);
    if (session.resumed) session.resumed = false;

    executeInterviewAI(ACTIONS.INTERVIEW_TURN, {
      history: historyForModel,
      userMessage: userText,
      meta: {
        persona: session.persona,
        language: session.language,
        stage: session.stage,
        codeChangeSummary: change.summary,
        reviewRequested,
        isResume: wasResumed,
        isCodePartial: session.isCodePartial,
        elapsedMs: timer.getElapsedMs(state.timerState),
        durationMs: state.timerState ? state.timerState.durationMs : session.durationMs,
      },
      onDone: async (res) => {
        if (state.interviewSession !== session) return;
        if (!res || (!res.ok && !res.stopped)) {
          // Restore unsent user draft only if it wasn't already echoed into messages
          if (!reviewRequested && skipUserEcho) state.voiceDraft = userText;
          session.messages.push({
            id: `im-err-${Date.now()}`,
            role: "error",
            content: (res && res.error) || "Interviewer request failed. Your conversation is preserved — click Retry.",
            timestamp: Date.now(),
          });
          showToast((res && res.error) || "Interview turn failed.", "error", 4500);
          await persistInterviewSession(session, session.status === "paused" ? "paused" : "active");
          renderInterview();
          return;
        }
        const raw = String(res.content || "").trim();
        const { cleanText, nextStage } = interviewEngine.parseStageDirective(raw);
        if (nextStage && !res.stopped && !res.truncated) {
          session.stage = interviewEngine.resolveSafeStage(session.stage, nextStage);
        }
        if (cleanText) {
          const isTruncated = Boolean(res.truncated);
          session.messages.push({
            id: `im-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: "assistant",
            content: cleanText,
            stage: session.stage,
            truncated: isTruncated,
            metaInfo: {
              provider: res.provider,
              providerLabel: res.providerLabel,
              latencyMs: res.latencyMs,
            },
            timestamp: Date.now(),
          });
          if (!isTruncated && !res.stopped) {
            state.lastInterviewRetry = null;
          }
          const sc = ensureSpeechController();
          const speakOn = Boolean(state.settings.interview && state.settings.interview.speakResponses);
          if (sc && speakOn && !res.stopped && !isTruncated) {
            sc.setEnabled(true);
            sc.speak(interviewEngine.toSpokenText(cleanText));
          }
        }
        // Auto-save after every completed conversation turn (respecting transcript consent)
        await persistInterviewSession(session, session.status === "paused" ? "paused" : "active");
        renderInterview();
      },
    });
  }

  async function finishInterviewSession(reason = "completed") {
    const session = state.interviewSession;
    if (!session || session.feedbackInFlight) return;
    if (session.feedbackGenerated) {
      state.interviewActive = false;
      renderHeader();
      renderInterview();
      return;
    }
    session.feedbackInFlight = true;
    stopInterviewMedia();
    session.status = reason;
    session.endedAt = Date.now();
    session.stage = "feedback";
    state.interviewActive = false;

    if (state.timerState && (state.timerState.status === "running" || state.timerState.status === "paused")) {
      state.timerState = reason === "timed_out"
        ? timer.markTimedOut(state.timerState)
        : timer.completeTimer(state.timerState);
      await recordSessionOnce(reason === "timed_out" ? "timed_out" : "completed");
      await storage.saveTimerForProblem(state.slug, state.timerState);
      syncBackgroundAlarm();
    }

    session.savedElapsedMs = state.timerState && state.timerState.slug === session.slug
      ? timer.getElapsedMs(state.timerState)
      : Math.max(0, session.endedAt - session.startedAt);
    session.reportMarkdown = "Generating your structured feedback report...";
    renderHeader();
    renderInterview();

    const historyForReport = session.messages.filter(
      (m) => m.role === "user" || m.role === "assistant",
    );

    executeInterviewAI(ACTIONS.INTERVIEW_FEEDBACK, {
      history: historyForReport,
      meta: {
        persona: session.persona,
        language: session.language,
        stage: session.stage,
        endReason: reason,
        isCodePartial: Boolean(session.isCodePartial),
        elapsedMs: session.savedElapsedMs,
        durationMs: session.durationMs,
      },
      onDone: async (res) => {
        session.feedbackInFlight = false;
        if (state.interviewSession !== session) return;
        const okReport = res && res.ok && res.content;
        const reportText = okReport
          ? interviewEngine.parseStageDirective(res.content).cleanText
          : `### Feedback Unavailable\n- ${(res && res.error) || "Could not generate report right now. No feedback was fabricated."}`;
        session.reportMarkdown = reportText;
        session.feedbackGenerated = Boolean(okReport);
        if (okReport && analytics && analytics.extractTopicsFromMarkdown && session.slug) {
          const recTopics = analytics.extractTopicsFromMarkdown(reportText);
          if (recTopics.length > 0) {
            storage.recordProblemTopics(session.slug, recTopics, {
              title: session.title,
              difficulty: session.difficulty,
              language: session.language,
            }).then((ana) => { if (ana) state.analyticsData = ana; }).catch(() => {});
          }
        }
        await persistInterviewSession(session, reason);
        renderInterview();
      },
    });
  }

  function isCurrentProblemRevised() {
    if (!state.slug || !Array.isArray(state.revisions)) return false;
    const key = String(state.slug).toLowerCase();
    return state.revisions.some((r) => r && String(r.slug).toLowerCase() === key);
  }

  function exitInterviewEarly() {
    state.interviewModal = { kind: "leave" };
    renderModal();
  }

  // ---------- Progress Tab (Simplified Hub + Sub-Views) ----------
  function exportAllProgressJson() {
    const exportPayload = {
      exportedAt: new Date().toISOString(),
      sessions: state.sessions,
      interviews: state.interviewHistory,
      analytics: state.analyticsData,
      journal: state.journalEntries,
      revisions: state.revisions,
    };
    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `leetai-progress-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Exported saved LeetAI data.", "success", 2200);
  }

  function renderProgress() {
    const panel = qs("#panel-progress");
    if (!panel) return;
    if (state.progressView === "revisions") {
      renderProgressRevisions(panel);
      return;
    }
    if (state.progressView === "interviews") {
      renderProgressInterviews(panel);
      return;
    }
    renderProgressHome(panel);
  }

  function renderProgressHome(panel) {
    const esc = markdown.escapeHTML;
    const metrics = analytics.computeDashboardMetrics({
      sessions: state.sessions,
      interviews: state.interviewHistory,
      analytics: state.analyticsData,
    });
    const topicStats = analytics.computeTopicAnalytics({
      analytics: state.analyticsData,
      journal: state.journalEntries,
    });
    const mistakeSuggestions = analytics.extractMistakeSuggestions({
      interviews: state.interviewHistory,
      messages: state.messages,
      activeContext: getEffectiveContext(),
      existingJournal: state.journalEntries,
    });

    // Evidence-backed Focus Areas — hidden completely when insufficient data exists
    const focusItems = [];
    const seenFocus = new Set();
    for (const t of topicStats) {
      if (t.status === "needs_focus") {
        const line = `${t.topic} (${t.problemsCount} problem${t.problemsCount === 1 ? "" : "s"}, ${t.acceptedCount} accepted)`;
        const key = t.topic.toLowerCase();
        if (!seenFocus.has(key)) {
          seenFocus.add(key);
          focusItems.push(line);
        }
      }
      if (focusItems.length >= 2) break;
    }
    for (const sg of mistakeSuggestions) {
      const cleaned = String(sg.mistake || "").trim();
      const key = cleaned.toLowerCase().slice(0, 50);
      if (cleaned && !seenFocus.has(key)) {
        seenFocus.add(key);
        focusItems.push(cleaned);
      }
      if (focusItems.length >= 4) break;
    }

    const focusHtml = focusItems.length
      ? `<div class="card">
          <div class="card-title"><span>Focus Areas</span></div>
          <ul class="focus-list">
            ${focusItems.map((item) => `<li>${esc(item)}</li>`).join("")}
          </ul>
        </div>`
      : "";

    const maxDiff = Math.max(
      1,
      metrics.byDifficulty.Easy,
      metrics.byDifficulty.Medium,
      metrics.byDifficulty.Hard,
    );

    const pendingRevCount = state.revisions.filter((r) => r && !r.completed).length;
    const resumableCount = state.interviewHistory.filter(
      (it) => it && (it.status === "paused" || it.status === "active"),
    ).length;

    panel.innerHTML = `
      <div class="panel-scroll">
        <div class="stats-grid">
          <div class="stat-card">
            <div class="stat-val">${metrics.uniqueProblemsPracticed}</div>
            <div class="stat-label">Problems Practiced</div>
          </div>
          <div class="stat-card">
            <div class="stat-val">${metrics.solvedProblems}</div>
            <div class="stat-label">Accepted Solutions</div>
          </div>
          <div class="stat-card">
            <div class="stat-val">${timer.formatMinutesShort(metrics.totalActiveMs)}</div>
            <div class="stat-label">Active Practice Time</div>
          </div>
          <div class="stat-card">
            <div class="stat-val">${metrics.completedInterviews}</div>
            <div class="stat-label">Completed Interviews</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title"><span>By Difficulty</span></div>
          ${["Easy", "Medium", "Hard"]
            .map(
              (d) => `
                <div class="bar-row">
                  <span>${d}</span>
                  <div class="bar-track"><div class="bar-fill ${d.toLowerCase()}" style="width:${(metrics.byDifficulty[d] / maxDiff) * 100}%"></div></div>
                  <span style="text-align:right;font-family:var(--mono)">${metrics.byDifficulty[d]}</span>
                </div>
              `,
            )
            .join("")}
          ${metrics.byDifficulty.Unknown > 0 ? `<div class="field-hint" style="margin-top:4px">${metrics.byDifficulty.Unknown} practiced problem${metrics.byDifficulty.Unknown === 1 ? "" : "s"} with unknown difficulty.</div>` : ""}
        </div>

        ${focusHtml}

        <button type="button" class="nav-card" id="prog-open-revisions">
          <div>
            <div class="nav-card-title">Revision List</div>
            <div class="nav-card-sub">${state.revisions.length === 0 ? "Bookmark problems with ★ in Mentor" : `${pendingRevCount} pending · ${state.revisions.length} saved`}</div>
          </div>
          <div class="nav-card-right">
            <span class="badge">${state.revisions.length}</span>
            <span aria-hidden="true">&#8250;</span>
          </div>
        </button>

        <button type="button" class="nav-card" id="prog-open-interviews">
          <div>
            <div class="nav-card-title">Interview History</div>
            <div class="nav-card-sub">${state.interviewHistory.length === 0 ? "No mock interviews recorded yet" : resumableCount > 0 ? `${resumableCount} resumable · ${state.interviewHistory.length} total` : `${state.interviewHistory.length} saved interview${state.interviewHistory.length === 1 ? "" : "s"}`}</div>
          </div>
          <div class="nav-card-right">
            <span class="badge">${state.interviewHistory.length}</span>
            <span aria-hidden="true">&#8250;</span>
          </div>
        </button>
      </div>
    `;

    const openRevs = qs("#prog-open-revisions");
    if (openRevs) {
      openRevs.addEventListener("click", () => {
        state.progressView = "revisions";
        state.confirmClearRevisions = false;
        renderProgress();
      });
    }
    const openInts = qs("#prog-open-interviews");
    if (openInts) {
      openInts.addEventListener("click", () => {
        state.progressView = "interviews";
        state.confirmClearInterviews = false;
        renderProgress();
      });
    }
  }

  function renderProgressRevisions(panel) {
    const esc = markdown.escapeHTML;
    const revListHtml = state.revisions.length
      ? state.revisions
          .slice(0, 50)
          .map(
            (r) => `<div class="rev-item ${r.completed ? "completed" : ""}">
              <div class="rev-head">
                <div>
                  <div class="rev-title">${esc(r.title)}</div>
                  <div class="history-meta">
                    <span class="badge ${diffBadgeClass(r.difficulty)}">${esc(r.difficulty || "Unknown")}</span>
                    ${r.completed ? `<span class="badge badge-easy">Revised</span>` : `<span class="badge badge-medium">Pending</span>`}
                    ${(r.topics || []).slice(0, 3).map((t) => `<span>${esc(t)}</span>`).join(" &middot; ")}
                  </div>
                </div>
                <div class="btn-row" style="flex-wrap:nowrap">
                  <a class="btn btn-ghost btn-sm" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" title="Open on LeetCode">Open &#8599;</a>
                  <button type="button" class="btn btn-ghost btn-sm" data-rev-toggle="${esc(r.slug)}">${r.completed ? "Undo" : "Done"}</button>
                  <button type="button" class="btn btn-danger btn-sm" data-rev-del="${esc(r.slug)}" aria-label="Remove revision">&times;</button>
                </div>
              </div>
              ${r.notes ? `<div class="rev-note">${esc(r.notes)}</div>` : ""}
            </div>`,
          )
          .join("")
      : `<div class="empty-state" style="padding:18px 10px"><p>No problems saved for revision yet. Click the star (&#9734;) next to any problem title in Mentor to bookmark it.</p></div>`;

    panel.innerHTML = `
      <div class="panel-scroll">
        <div class="subview-head">
          <div class="subview-title">
            <button type="button" class="int-icon-btn" id="prog-back-btn" aria-label="Back to Progress" title="Back">${backArrowSvg()}</button>
            <span>Revision List (${state.revisions.length})</span>
          </div>
          <button type="button" class="btn btn-danger btn-sm" id="rev-clear" ${state.revisions.length === 0 ? "disabled" : ""}>${state.confirmClearRevisions ? "Confirm?" : "Clear All"}</button>
        </div>
        ${revListHtml}
      </div>
    `;

    const backBtn = qs("#prog-back-btn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        state.progressView = "home";
        state.confirmClearRevisions = false;
        renderProgress();
      });
    }
    panel.querySelectorAll("[data-rev-toggle]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.revisions = await storage.toggleRevisionCompleted(btn.dataset.revToggle);
          renderProgress();
        } catch (err) {
          showToast((err && err.message) || "Could not update revision status.", "error", 2500);
        }
      });
    });
    panel.querySelectorAll("[data-rev-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.revisions = await storage.deleteRevision(btn.dataset.revDel);
          showToast("Removed from Revision List.", "info", 1800);
          renderProgress();
        } catch (err) {
          showToast((err && err.message) || "Could not remove revision.", "error", 2500);
        }
      });
    });
    const revClearBtn = qs("#rev-clear");
    if (revClearBtn) {
      revClearBtn.addEventListener("click", async () => {
        if (!state.confirmClearRevisions) {
          state.confirmClearRevisions = true;
          renderProgress();
          return;
        }
        await storage.clearRevisions();
        state.revisions = [];
        state.confirmClearRevisions = false;
        showToast("Revision List cleared.", "info", 1800);
        renderProgress();
      });
    }
  }

  function renderProgressInterviews(panel) {
    const esc = markdown.escapeHTML;
    const listHtml = state.interviewHistory.length
      ? state.interviewHistory
          .slice(0, 50)
          .map((item) => {
            const isOpen = state.expandedInterviewId === item.id;
            const viewMode = state.historyViewMode[item.id] || (item.transcriptSaved ? "conversation" : "feedback");
            const dateStr = new Date(item.createdAt || Date.now()).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
            });
            const isUnfinished = item.status === "paused" || item.status === "active";
            return `
              <div class="history-item">
                <div class="history-head">
                  <div>
                    <div class="history-title">${esc(item.title)}</div>
                    <div class="history-meta">
                      <span class="badge ${diffBadgeClass(item.difficulty)}">${esc(item.difficulty || "Unknown")}</span>
                      <span class="badge ${statusBadgeClass(item.status)}">${formatStatusLabel(item.status)}</span>
                      <span>${esc(item.language || "C++")}</span>
                      <span>&middot;</span>
                      <span>${esc(capitalize(item.persona))}</span>
                      <span>&middot;</span>
                      <span>${timer.formatDuration(item.elapsedMs)}</span>
                      <span>&middot;</span>
                      <span>${esc(dateStr)}</span>
                    </div>
                  </div>
                </div>
                <div class="btn-row" style="margin-top:7px">
                  <button type="button" class="btn btn-ghost btn-sm" data-hist-conv="${esc(item.id)}">View Conversation</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-hist-fb="${esc(item.id)}">View Feedback</button>
                  ${isUnfinished ? `<button type="button" class="btn btn-primary btn-sm" data-hist-resume="${esc(item.id)}">Resume</button>` : ""}
                  <button type="button" class="btn btn-danger btn-sm" data-hist-del="${esc(item.id)}" aria-label="Delete interview">Delete</button>
                </div>
                ${
                  isOpen
                    ? `<div class="history-detail">
                        ${
                          viewMode === "conversation"
                            ? item.transcriptSaved && Array.isArray(item.transcript) && item.transcript.length
                              ? `<div class="hist-chat-list">
                                  ${item.transcript
                                    .map(
                                      (t) => `<div class="hist-bubble ${t.role === "user" ? "user" : "assistant"}">
                                        <div class="hist-bubble-role">${t.role === "user" ? "You" : "Interviewer"}</div>
                                        <div>${t.role === "user" ? esc(t.content).replace(/\n/g, "<br />") : markdown.renderMarkdown(t.content)}</div>
                                      </div>`,
                                    )
                                    .join("")}
                                </div>`
                              : `<div class="field-hint">Conversation transcript was not saved for this session. Enable <strong>Save transcript locally</strong> in Interview setup to store and view full chat history.</div>`
                            : `<div class="md-body">${markdown.renderMarkdown(item.summaryMarkdown || "No feedback report generated yet.")}</div>`
                        }
                      </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")
      : `<div class="empty-state" style="padding:18px 10px"><p>No interviews yet. Start a mock interview in the Interview tab to build your history.</p></div>`;

    panel.innerHTML = `
      <div class="panel-scroll">
        <div class="subview-head">
          <div class="subview-title">
            <button type="button" class="int-icon-btn" id="prog-back-btn" aria-label="Back to Progress" title="Back">${backArrowSvg()}</button>
            <span>Interview History (${state.interviewHistory.length})</span>
          </div>
          <div class="btn-row" style="flex-wrap:nowrap">
            <button type="button" class="btn btn-ghost btn-sm" id="prog-export">Export</button>
            <button type="button" class="btn btn-danger btn-sm" id="prog-int-clear" ${state.interviewHistory.length === 0 ? "disabled" : ""}>${state.confirmClearInterviews ? "Confirm?" : "Clear All"}</button>
          </div>
        </div>
        ${listHtml}
      </div>
    `;

    const backBtn = qs("#prog-back-btn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        state.progressView = "home";
        state.confirmClearInterviews = false;
        renderProgress();
      });
    }
    const exportBtn = qs("#prog-export");
    if (exportBtn) exportBtn.addEventListener("click", exportAllProgressJson);

    panel.querySelectorAll("[data-hist-conv]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.histConv;
        const already = state.expandedInterviewId === id && state.historyViewMode[id] === "conversation";
        state.expandedInterviewId = already ? null : id;
        state.historyViewMode[id] = "conversation";
        renderProgress();
      });
    });

    panel.querySelectorAll("[data-hist-fb]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.histFb;
        const already = state.expandedInterviewId === id && state.historyViewMode[id] === "feedback";
        state.expandedInterviewId = already ? null : id;
        state.historyViewMode[id] = "feedback";
        renderProgress();
      });
    });

    panel.querySelectorAll("[data-hist-resume]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.histResume;
        const found = state.interviewHistory.find((it) => it && it.id === id);
        if (found) resumeInterviewRecord(found);
      });
    });

    panel.querySelectorAll("[data-hist-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const id = btn.dataset.histDel;
          state.interviewHistory = await storage.deleteInterview(id);
          if (state.expandedInterviewId === id) state.expandedInterviewId = null;
          showToast("Interview deleted.", "info", 1800);
          renderProgress();
        } catch (err) {
          showToast((err && err.message) || "Could not delete interview.", "error", 2500);
        }
      });
    });

    const clearIntsBtn = qs("#prog-int-clear");
    if (clearIntsBtn) {
      clearIntsBtn.addEventListener("click", async () => {
        if (!state.confirmClearInterviews) {
          state.confirmClearInterviews = true;
          renderProgress();
          return;
        }
        await storage.clearInterviews();
        state.interviewHistory = [];
        state.expandedInterviewId = null;
        state.confirmClearInterviews = false;
        showToast("Interview history cleared.", "info", 2000);
        renderProgress();
      });
    }
  }

  // ---------- Settings Tab ----------
  function renderSettings() {
    const panel = qs("#panel-settings");
    if (!panel) return;
    const esc = markdown.escapeHTML;
    const s = state.settings;
    const statuses = (state.apiStatus && state.apiStatus.providers) || {};
    const anyReady = constants.PROVIDER_ORDER.some(
      (pid) => statuses[pid] && statuses[pid].configured,
    );

    const renderKeyStatus = (pid) => {
      const st = statuses[pid] || { status: "not_set", message: "" };
      if (st.status === "connected") {
        return `<span><span class="status-dot ok"></span>Connected</span>`;
      }
      if (st.status === "ready") {
        return `<span><span class="status-dot ok"></span>${st.source === "local_config" ? "config.js" : "Ready"}</span>`;
      }
      if (st.status === "rate_limited") {
        return `<span><span class="status-dot warn"></span>Rate limited</span>`;
      }
      if (st.status === "consent_required") {
        return `<span><span class="status-dot warn"></span>Consent needed</span>`;
      }
      if (st.status === "invalid_key") {
        return `<span><span class="status-dot err"></span>Invalid key</span>`;
      }
      if (st.status === "unavailable") {
        return `<span><span class="status-dot warn"></span>Unavailable</span>`;
      }
      return `<span><span class="status-dot"></span>Not set</span>`;
    };

    const renderProviderField = (pid, subtitle, isPaid) => {
      const pCfg = constants.PROVIDERS[pid];
      const saved = (s.providers && s.providers[pid]) || { apiKey: "" };
      const st = statuses[pid] || {};
      const errNote =
        st.status === "invalid_key" || st.status === "unavailable" || st.status === "consent_required"
          ? `<div class="field-hint" style="color:${st.status === "invalid_key" ? "var(--danger)" : "var(--medium)"}">${esc(st.message || "")}</div>`
          : "";

      return `
        <div class="provider-card" data-provider-card="${pid}">
          <div class="provider-head">
            <div>
              <span class="provider-name">${esc(pCfg.label)}${isPaid ? ` <span class="badge badge-medium" style="margin-left:4px">Paid · Optional</span>` : ""}</span>
              <div class="field-hint">${esc(subtitle)}</div>
            </div>
            <span style="font-size:10.5px;color:var(--text-secondary)">${renderKeyStatus(pid)}</span>
          </div>

          <div class="field">
            <div class="input-group">
              <input class="input" id="key-${pid}" type="${state.showKeys[pid] ? "text" : "password"}" placeholder="${esc(
                st.source === "local_config"
                  ? "Using local config.js (override here)"
                  : `Paste ${pCfg.shortLabel} API key (${pCfg.keyPlaceholder})`,
              )}" value="${esc(saved.apiKey || "")}" autocomplete="off" aria-label="${esc(pCfg.label)} API Key" />
              <button type="button" class="btn btn-ghost btn-sm" data-toggle-key="${pid}">${state.showKeys[pid] ? "Hide" : "Show"}</button>
            </div>
            ${errNote}
            ${
              isPaid
                ? `<label class="consent-row" for="set-openai-consent">
                    <input type="checkbox" id="set-openai-consent" ${s.allowPaidOpenAI ? "checked" : ""} />
                    <span>I understand OpenAI is a paid API and consent to LeetAI using it.</span>
                  </label>`
                : `<div class="quick-key-foot">
                    <a class="md-link" href="${esc(pCfg.docsUrl)}" target="_blank" rel="noopener noreferrer">Get free ${esc(pCfg.shortLabel)} key &#8599;</a>
                  </div>`
            }
          </div>
        </div>
      `;
    };

    panel.innerHTML = `
      <div class="panel-scroll">
        <form id="settings-form">
          <div class="card">
            <div class="card-title">
              <span>API Connections</span>
              <span class="badge ${anyReady ? "badge-easy" : "badge-medium"}">${anyReady ? "Connected" : "Setup Needed"}</span>
            </div>
            <div class="free-tier-note">
              Add one or both free keys once. LeetAI automatically selects the fastest, best-suited option for each mentor action.
            </div>
            ${renderProviderField("gemini", "Recommended free tier · hints, debugging & chat", false)}
            ${renderProviderField("groq", "Recommended free tier · fast reviews, next steps & tests", false)}
            ${renderProviderField("openai", "Only used if you add a key and enable consent below", true)}

            <button type="button" class="btn btn-primary" id="btn-save-connect" style="width:100%;margin-top:4px" ${state.connecting ? "disabled" : ""}>
              ${state.connecting ? "Connecting &amp; Checking..." : "Save &amp; Connect"}
            </button>
          </div>

          <div class="card">
            <div class="card-title"><span>Mentoring Preferences</span></div>

            <div class="field">
              <label for="set-lang">Preferred Language</label>
              <select class="select" id="set-lang">
                ${constants.LANGUAGES.map(
                  (l) => `<option value="${esc(l)}" ${s.preferredLanguage === l ? "selected" : ""}>${esc(l)}</option>`,
                ).join("")}
              </select>
            </div>

            <div class="grid-2">
              <div class="field">
                <label for="set-hint-depth">Hint Depth</label>
                <select class="select" id="set-hint-depth">
                  <option value="gentle" ${s.hintDepth === "gentle" ? "selected" : ""}>Gentle</option>
                  <option value="balanced" ${s.hintDepth === "balanced" ? "selected" : ""}>Balanced</option>
                  <option value="detailed" ${s.hintDepth === "detailed" ? "selected" : ""}>Detailed</option>
                </select>
              </div>
              <div class="field">
                <label for="set-length">Response Length</label>
                <select class="select" id="set-length">
                  <option value="concise" ${s.responseLength === "concise" ? "selected" : ""}>Concise (Default)</option>
                  <option value="standard" ${s.responseLength === "standard" ? "selected" : ""}>Balanced</option>
                  <option value="indepth" ${s.responseLength === "indepth" ? "selected" : ""}>Detailed</option>
                </select>
              </div>
            </div>

            <div class="grid-2">
              <div class="field">
                <label for="set-style">Teaching Style</label>
                <select class="select" id="set-style">
                  <option value="socratic" ${s.teachingStyle === "socratic" ? "selected" : ""}>Socratic</option>
                  <option value="direct" ${s.teachingStyle === "direct" ? "selected" : ""}>Direct Coach</option>
                  <option value="visual" ${s.teachingStyle === "visual" ? "selected" : ""}>Visual &amp; Analogies</option>
                  <option value="technical" ${s.teachingStyle === "technical" ? "selected" : ""}>Concise Technical</option>
                </select>
              </div>
              <div class="field">
                <label for="set-strict">Interviewer Strictness</label>
                <select class="select" id="set-strict">
                  <option value="supportive" ${s.interviewerStrictness === "supportive" ? "selected" : ""}>Supportive</option>
                  <option value="balanced" ${s.interviewerStrictness === "balanced" ? "selected" : ""}>Balanced</option>
                  <option value="strict" ${s.interviewerStrictness === "strict" ? "selected" : ""}>Strict FAANG</option>
                </select>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-title"><span>Timer Defaults (Minutes)</span></div>
            <div class="grid-3">
              <div class="field">
                <label for="set-t-easy">Easy</label>
                <input class="input" id="set-t-easy" type="number" min="1" max="180" value="${s.timers.easy}" />
              </div>
              <div class="field">
                <label for="set-t-med">Medium</label>
                <input class="input" id="set-t-med" type="number" min="1" max="180" value="${s.timers.medium}" />
              </div>
              <div class="field">
                <label for="set-t-hard">Hard</label>
                <input class="input" id="set-t-hard" type="number" min="1" max="180" value="${s.timers.hard}" />
              </div>
            </div>
            <div class="toggle-row">
              <div>
                <div class="toggle-label">Auto-start timer</div>
                <div class="toggle-sub">Begin countdown when loading a problem</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="set-autostart" ${s.autoStartTimer ? "checked" : ""} />
                <span class="switch-slider"></span>
              </label>
            </div>
          </div>

          <div class="card">
            <div class="card-title"><span>Conversation History</span></div>
            <div class="toggle-row">
              <div>
                <div class="toggle-label">Save conversation history</div>
                <div class="toggle-sub">Persist chats &amp; hints per problem across refreshes</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="set-save-hist" ${s.saveHistory ? "checked" : ""} />
                <span class="switch-slider"></span>
              </label>
            </div>
            <div class="btn-row" style="margin-top:8px">
              <button type="button" class="btn btn-ghost btn-sm" id="set-export-data">Export Data</button>
              <button type="button" class="btn btn-danger btn-sm" id="set-clear-chats">
                ${state.confirmClearChats ? "Confirm Clear All Chats?" : "Clear Saved Chats"}
              </button>
            </div>
          </div>

          <div class="btn-row" style="justify-content:space-between;margin-top:12px">
            <button type="button" class="btn btn-ghost btn-sm" id="set-reset">Reset Defaults</button>
            <button type="submit" class="btn btn-primary" id="set-save">Save Preferences</button>
          </div>
        </form>
      </div>
    `;

    function readDraftFromForm() {
      const providers = {};
      for (const pid of constants.PROVIDER_ORDER) {
        const keyInput = qs(`#key-${pid}`);
        providers[pid] = {
          apiKey: keyInput ? keyInput.value.trim() : "",
        };
      }
      const consentEl = qs("#set-openai-consent");
      const langEl = qs("#set-lang");
      const hintDepthEl = qs("#set-hint-depth");
      const lengthEl = qs("#set-length");
      const styleEl = qs("#set-style");
      const strictEl = qs("#set-strict");
      const tEasyEl = qs("#set-t-easy");
      const tMedEl = qs("#set-t-med");
      const tHardEl = qs("#set-t-hard");
      const autoStartEl = qs("#set-autostart");
      const saveHistEl = qs("#set-save-hist");
      return {
        preferredLanguage: langEl ? langEl.value : state.settings.preferredLanguage,
        hintDepth: hintDepthEl ? hintDepthEl.value : state.settings.hintDepth,
        responseLength: lengthEl ? lengthEl.value : state.settings.responseLength,
        teachingStyle: styleEl ? styleEl.value : state.settings.teachingStyle,
        interviewerStrictness: strictEl ? strictEl.value : state.settings.interviewerStrictness,
        timers: {
          easy: Number(tEasyEl ? tEasyEl.value : state.settings.timers.easy) || 15,
          medium: Number(tMedEl ? tMedEl.value : state.settings.timers.medium) || 30,
          hard: Number(tHardEl ? tHardEl.value : state.settings.timers.hard) || 45,
        },
        autoStartTimer: autoStartEl ? autoStartEl.checked : Boolean(state.settings.autoStartTimer),
        saveHistory: saveHistEl ? saveHistEl.checked : Boolean(state.settings.saveHistory),
        allowPaidOpenAI: consentEl ? consentEl.checked : Boolean(state.settings.allowPaidOpenAI),
        providers,
      };
    }

    function stashDraftInState() {
      const draft = readDraftFromForm();
      Object.assign(state.settings, draft);
    }

    panel.querySelectorAll("[data-toggle-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.toggleKey;
        stashDraftInState();
        state.showKeys[pid] = !state.showKeys[pid];
        renderSettings();
      });
    });

    qs("#btn-save-connect").addEventListener("click", async () => {
      if (state.connecting) return;
      const draft = readDraftFromForm();
      state.settings = { ...state.settings, ...draft };
      state.connecting = true;
      renderSettings();

      const res = await sendRuntimeMessage({
        type: T.SAVE_AND_CONNECT,
        payload: {
          providers: draft.providers,
          allowPaidOpenAI: draft.allowPaidOpenAI,
        },
      });

      state.connecting = false;
      if (res && res.ok) {
        state.settings.connectionStatus = res.statuses || {};
        state.apiStatus = {
          ok: true,
          configured: res.configured,
          providers: res.providers || {},
          allowPaidOpenAI: draft.allowPaidOpenAI,
        };
        if (res.connectedCount > 0) {
          showToast(
            `Connected ${res.connectedCount} provider${res.connectedCount === 1 ? "" : "s"}. You're ready to go!`,
            "success",
            3200,
          );
        } else {
          showToast("Keys saved. Check status badges above to fix any issues.", "warning", 4000);
        }
      } else {
        showToast((res && res.error) || "Could not validate API keys.", "error", 4000);
      }
      renderSettings();
    });

    qs("#settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const draft = readDraftFromForm();
      state.settings = await storage.saveSettings(draft);

      if (state.timerState && state.timerState.status === "idle") {
        state.timerState.durationMs = timer.getDurationForDifficulty(
          state.timerState.difficulty,
          state.settings.timers,
        );
        await storage.saveTimerForProblem(state.slug, state.timerState);
      }

      await refreshApiStatus();
      updateTimerDisplayOnly();
      showToast("Preferences saved.", "success", 2400);
      renderSettings();
    });

    const setExportBtn = qs("#set-export-data");
    if (setExportBtn) setExportBtn.addEventListener("click", exportAllProgressJson);

    qs("#set-clear-chats").addEventListener("click", async () => {
      if (!state.confirmClearChats) {
        state.confirmClearChats = true;
        renderSettings();
        return;
      }
      await storage.clearAllConversations();
      state.messages = [];
      state.confirmClearChats = false;
      showToast("All saved conversations cleared.", "info", 2200);
      renderSettings();
    });

    qs("#set-reset").addEventListener("click", async () => {
      const savedProviders = {};
      for (const pid of constants.PROVIDER_ORDER) {
        if (state.settings.providers && state.settings.providers[pid]?.apiKey) {
          savedProviders[pid] = { apiKey: state.settings.providers[pid].apiKey };
        }
      }
      const savedConsent = state.settings.allowPaidOpenAI;
      const savedConn = state.settings.connectionStatus;
      const fresh = await storage.resetSettings();
      state.settings = await storage.saveSettings({
        providers: { ...fresh.providers, ...savedProviders },
        allowPaidOpenAI: savedConsent,
        connectionStatus: savedConn,
      });
      showToast("Preferences reset to defaults (API connections kept).", "info", 2600);
      renderAll();
    });
  }

  // ---------- AI Execution (Streaming + Stop Generating) ----------
  function ensureStreamPort() {
    if (streamPort) return streamPort;
    try {
      streamPort = chrome.runtime.connect({ name: "leetai-stream" });
      streamPort.onDisconnect.addListener(() => {
        streamPort = null;
        if (state.loading && activeRequestId) {
          state.loading = false;
          state.streamingText = "";
          activeRequestId = null;
          renderMentor();
        }
        if (state.interviewLoading && activeInterviewRequestId) {
          state.interviewLoading = false;
          state.interviewStreamingText = "";
          activeInterviewRequestId = null;
          if (state.activeTab === "interview") renderInterview();
        }
      });
    } catch (_) {
      streamPort = null;
    }
    return streamPort;
  }

  function stopGenerating() {
    if (!state.loading || !activeRequestId) return;
    if (streamPort) {
      try {
        streamPort.postMessage({ type: "cancel", requestId: activeRequestId });
      } catch (_) {
        // Ignore closed port
      }
    }
  }

  function scheduleStreamPaint() {
    if (streamRafId != null) return;
    streamRafId = requestAnimationFrame(() => {
      streamRafId = null;
      const bodyEl = qs("#streaming-body");
      if (bodyEl && state.loading) {
        bodyEl.innerHTML = markdown.renderMarkdown(state.streamingText);
        const chatList = qs("#chat-list");
        if (chatList) chatList.scrollTop = chatList.scrollHeight;
      }
    });
  }

  function finalizeStreamResult(action, opts, res) {
    if (streamRafId != null) {
      cancelAnimationFrame(streamRafId);
      streamRafId = null;
    }
    activeRequestId = null;
    state.loading = false;
    state.streamingText = "";
    state.streamingLabel = "";

    if (!res || (!res.ok && !res.stopped)) {
      const errMsg = (res && res.error) || "Something went wrong calling the AI provider.";
      appendMessage({ role: "error", content: errMsg });
      showToast(errMsg, "error", 5500);
      renderMentor();
      return;
    }

    const metaInfo = {
      provider: res.provider,
      providerLabel: res.providerLabel,
      latencyMs: res.latencyMs,
      cached: Boolean(res.cached),
      stopped: Boolean(res.stopped),
    };

    const requestSnapshot = {
      action,
      opts: { label: opts.label, userMessage: opts.userMessage, meta: opts.meta, copyToClipboard: opts.copyToClipboard },
    };

    const finalText = String(res.content || "").trim();
    if (!finalText) {
      showToast("Generation stopped.", "info", 1800);
      renderMentor();
      return;
    }

    if (!res.stopped && typeof opts.onHintSuccess === "function") {
      opts.onHintSuccess(finalText);
    }

    // Track meaningful AI assistance locally (no extra API call)
    if (!res.stopped && state.slug && analytics && analytics.ASSISTANCE_ACTIONS.includes(action)) {
      const c = getEffectiveContext();
      const extractedTopics =
        action === ACTIONS.GET_HINT ? analytics.extractTopicsFromMarkdown(finalText) : [];
      const mergedTopics = analytics.mergeTopics(c.topics || [], extractedTopics);
      storage.recordAssistance(state.slug, action, {
        title: c.title,
        difficulty: c.difficulty,
        language: c.language,
        topics: mergedTopics,
      }).then((ana) => {
        if (ana) state.analyticsData = ana;
      }).catch(() => {});
    }

    if (opts.copyToClipboard && !res.stopped) {
      copyText(finalText).then((copied) => {
        showToast(
          copied ? "Runnable C++ code copied to clipboard!" : "Generated code — click Copy inside card.",
          copied ? "success" : "warning",
          3500,
        );
      });
      appendMessage({
        role: "assistant",
        label: opts.label || "Runnable C++ File",
        content:
          "**Generated runnable C++ file (copying to clipboard):**\n\n```cpp\n" +
          finalText +
          "\n```",
        metaInfo,
        request: requestSnapshot,
      });
    } else {
      appendMessage({
        role: "assistant",
        label: opts.label || constants.TASK_LABELS[action] || "LeetAI",
        content: finalText,
        metaInfo,
        request: requestSnapshot,
      });
      if (res.stopped) showToast("Generation stopped.", "info", 1800);
    }

    persistConversationIfEnabled();
    renderMentor();
  }

  async function executeAI(action, opts = {}) {
    if (state.loading) return;
    refreshExtractedContext(true);
    const ctx = getEffectiveContext();

    if (action === ACTIONS.COPY_WITH_MAIN && !ctx.code.trim()) {
      showToast("No code found in editor. Write code or paste it in Edit Context first.", "warning");
      return;
    }

    lastRetry = { action, opts };

    // Automatically capture visible LeetCode error / failed test-case context for Analyze Code & Chat
    let resolvedMeta = opts.meta ? { ...opts.meta } : {};
    let hasAutoDebug = false;
    if (
      (action === ACTIONS.ANALYZE_CODE || action === ACTIONS.CHAT) &&
      extractor.extractDebugInfo &&
      !resolvedMeta.debug
    ) {
      const found = extractor.extractDebugInfo();
      if (found && (found.errorOutput || found.failedTestCase || found.actualOutput || found.expectedOutput)) {
        resolvedMeta.debug = found;
        hasAutoDebug = true;
      }
    }

    if (!opts.skipUserEcho) {
      if (opts.userMessage) {
        appendMessage({ role: "user", content: opts.userMessage });
      } else if (action === ACTIONS.GET_HINT) {
        state.hintsUsed++;
        appendMessage({ role: "user", content: `Get Hint (${ctx.title})` });
      } else if (action === ACTIONS.NEXT_LINE) {
        state.hintsUsed++;
        appendMessage({ role: "user", content: "Suggest my immediate next step" });
      } else if (action === ACTIONS.ANALYZE_CODE) {
        appendMessage({
          role: "user",
          content: `Analyze my ${ctx.language} code${hasAutoDebug ? " (with captured error / test result)" : ""}`,
        });
      } else if (action === ACTIONS.TEST_CASES) {
        appendMessage({ role: "user", content: "Generate diverse test cases" });
      } else if (action === ACTIONS.COPY_WITH_MAIN) {
        appendMessage({ role: "user", content: "Generate runnable C++ file with main()" });
      } else if (action === ACTIONS.SESSION_FEEDBACK) {
        appendMessage({ role: "user", content: "Request post-session feedback" });
      }
    }

    const historyForModel = state.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(0, -1);

    const reqPayload = {
      action,
      context: ctx,
      settings: state.settings,
      history: historyForModel,
      userMessage: opts.userMessage || "",
      meta: resolvedMeta,
      forceNew: Boolean(opts.forceNew),
    };

    state.loading = true;
    state.streamingText = "";
    state.streamingLabel = opts.label || constants.TASK_LABELS[action] || "LeetAI";
    const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    activeRequestId = reqId;
    renderMentor();

    const port = ensureStreamPort();
    if (port && action !== ACTIONS.COPY_WITH_MAIN) {
      const onMsg = (msg) => {
        if (!msg || msg.requestId !== reqId) return;
        if (msg.type === "chunk") {
          state.streamingText = msg.text || "";
          scheduleStreamPaint();
          return;
        }
        if (msg.type === "done") {
          port.onMessage.removeListener(onMsg);
          finalizeStreamResult(action, opts, { ...msg, ok: true });
          return;
        }
        if (msg.type === "stopped") {
          port.onMessage.removeListener(onMsg);
          finalizeStreamResult(action, opts, { ...msg, ok: false, stopped: true });
          return;
        }
        if (msg.type === "error") {
          port.onMessage.removeListener(onMsg);
          finalizeStreamResult(action, opts, { ok: false, error: msg.error });
        }
      };
      port.onMessage.addListener(onMsg);
      try {
        port.postMessage({ type: "start", requestId: reqId, payload: reqPayload });
        return;
      } catch (_) {
        port.onMessage.removeListener(onMsg);
        // Fall through to non-streaming request
      }
    }

    const res = await sendRuntimeMessage({ type: T.AI_REQUEST, payload: reqPayload });
    finalizeStreamResult(action, opts, res);
  }

  function appendMessage({ role, content, label, metaInfo, request }) {
    state.messages.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role,
      content,
      label: label || "",
      metaInfo: metaInfo || null,
      request: request || null,
      timestamp: Date.now(),
    });
    if (state.messages.length > constants.MAX_MESSAGES_PER_PROBLEM) {
      state.messages = state.messages.slice(-constants.MAX_MESSAGES_PER_PROBLEM);
    }
  }

  function persistConversationIfEnabled() {
    if (!state.settings.saveHistory || !state.slug) return;
    const clean = state.messages.filter((m) => m.role === "user" || m.role === "assistant");
    storage.saveConversation(state.slug, clean).catch(() => {});
  }

  // ---------- Interview & Timer Actions ----------
  async function startInterviewSession() {
    stopInterviewMedia();
    refreshExtractedContext(true);
    const ctx = getEffectiveContext();
    const prefs = state.settings.interview || constants.DEFAULT_SETTINGS.interview;
    const diffKnown = ["Easy", "Medium", "Hard"].includes(ctx.difficulty);
    const durationMs =
      prefs.durationMode === "custom"
        ? Math.max(5, Math.min(120, Number(prefs.customDurationMin) || 30)) * 60 * 1000
        : timer.getDurationForDifficulty(diffKnown ? ctx.difficulty : "Medium", state.settings.timers);

    state.interviewSession = interviewEngine.createInterviewSession({
      slug: state.slug,
      title: ctx.title,
      difficulty: ctx.difficulty || "",
      language: ctx.language || state.settings.preferredLanguage || "C++",
      persona: prefs.persona || "realistic",
      inputMode: prefs.inputMode || "text",
      speakResponses: Boolean(prefs.speakResponses),
      saveTranscript: Boolean(prefs.saveTranscript),
      durationMs,
      initialCode: ctx.code || "",
    });
    state.interviewActive = true;
    state.voiceDraft = "";
    state.voiceDraftFromStt = false;
    state.voiceError = "";

    const sc = ensureSpeechController();
    if (sc) sc.setEnabled(state.interviewSession.speakResponses);

    // Reuse existing timer engine — never create a duplicate timer
    if (!state.timerState) {
      state.timerState = timer.createTimerState({
        slug: state.slug,
        title: ctx.title,
        difficulty: diffKnown ? ctx.difficulty : "Medium",
        mode: "interview",
        durationMs,
      });
    } else {
      state.timerState = timer.resetTimer(state.timerState, durationMs);
    }
    state.timerState = timer.startTimer(state.timerState);
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();

    state.activeTab = "interview";
    renderTabs();
    renderHeader();
    renderInterview();

    executeInterviewAI(ACTIONS.INTERVIEW_START, {
      meta: {
        persona: state.interviewSession.persona,
        language: state.interviewSession.language,
        stage: "introduction",
        elapsedMs: 0,
        durationMs,
      },
      onDone: async (res) => {
        const session = state.interviewSession;
        if (!session) return;
        if (!res || (!res.ok && !res.stopped)) {
          session.messages.push({
            id: `im-err-${Date.now()}`,
            role: "error",
            content: (res && res.error) || "Could not start the interview. Check your API connection in Settings.",
            timestamp: Date.now(),
          });
          showToast((res && res.error) || "Could not start interview.", "error", 4500);
          renderInterview();
          return;
        }
        const { cleanText, nextStage } = interviewEngine.parseStageDirective(res.content || "");
        if (nextStage && !res.stopped) {
          session.stage = interviewEngine.resolveSafeStage(session.stage, nextStage);
        }
        if (cleanText) {
          session.messages.push({
            id: `im-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: "assistant",
            content: cleanText,
            stage: session.stage,
            truncated: Boolean(res.truncated),
            metaInfo: {
              provider: res.provider,
              providerLabel: res.providerLabel,
              latencyMs: res.latencyMs,
            },
            timestamp: Date.now(),
          });
          const sp = ensureSpeechController();
          const speakOn = Boolean(state.settings.interview && state.settings.interview.speakResponses);
          if (sp && speakOn && !res.stopped && !res.truncated) {
            sp.setEnabled(true);
            sp.speak(interviewEngine.toSpokenText(cleanText));
          }
        }
        await persistInterviewSession(session, "active");
        renderInterview();
      },
    });
  }

  function syncBackgroundAlarm() {
    if (!state.slug || !state.timerState) return;
    if (state.timerState.status === "running") {
      const when = Date.now() + timer.getRemainingMs(state.timerState);
      sendRuntimeMessage({
        type: T.SET_ALARM,
        payload: { slug: state.slug, when, title: state.timerState.title },
      });
    } else {
      sendRuntimeMessage({ type: T.CLEAR_ALARM, payload: { slug: state.slug } });
    }
  }

  async function recordSessionOnce(status) {
    if (!state.timerState || state.timerState.sessionRecorded) return;
    state.timerState.sessionRecorded = true;
    const ctx = getEffectiveContext();
    await storage.addSession({
      slug: state.slug,
      title: ctx.title || state.timerState.title,
      difficulty: state.timerState.difficulty || ctx.difficulty || "Medium",
      mode: state.interviewActive ? "interview" : "practice",
      language: ctx.language || state.settings.preferredLanguage,
      status,
      durationMs: state.timerState.durationMs,
      elapsedMs: timer.getElapsedMs(state.timerState),
      hintsUsed: state.hintsUsed,
      completedAt: Date.now(),
    });
    state.sessions = await storage.getSessions();
  }

  async function handleStartTimer() {
    state.timerState = timer.startTimer(state.timerState);
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();
    showToast("Timer started.", "success", 1800);
    renderHeader();
    renderActivePanel();
  }

  async function handlePauseTimer() {
    state.timerState = timer.pauseTimer(state.timerState);
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();
    showToast("Timer paused.", "info", 1800);
    renderHeader();
    renderActivePanel();
  }

  async function handleResumeTimer() {
    state.timerState = timer.resumeTimer(state.timerState);
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();
    showToast("Timer resumed.", "success", 1800);
    renderHeader();
    renderActivePanel();
  }

  async function handleResetTimer() {
    const ctx = getEffectiveContext();
    const diff = (state.timerState && state.timerState.difficulty) || ctx.difficulty || "Medium";
    const dur = timer.getDurationForDifficulty(diff, state.settings.timers);
    state.timerState = timer.resetTimer(state.timerState, dur);
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();
    showToast("Timer reset.", "info", 1800);
    renderHeader();
    renderActivePanel();
  }

  async function handleCompleteSession() {
    state.timerState = timer.completeTimer(state.timerState);
    await recordSessionOnce("completed");
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();
    showToast("Session completed and saved to Progress!", "success", 3500);
    renderHeader();
    renderActivePanel();
  }

  async function handleTimeoutReached() {
    if (!state.timerState || state.timerState.status === "timed_out") return;
    state.timerState = timer.markTimedOut(state.timerState);
    await recordSessionOnce("timed_out");
    await storage.saveTimerForProblem(state.slug, state.timerState);
    syncBackgroundAlarm();
    sendRuntimeMessage({
      type: T.NOTIFY,
      payload: {
        title: "LeetAI Timer Complete",
        body: `Time is up for "${state.timerState.title || state.slug}". Review your solution or request feedback anytime.`,
      },
    });
    showToast("Time's up! Review your solution or get feedback.", "warning", 5000);
    if (state.interviewActive && state.interviewSession) {
      finishInterviewSession("timed_out");
      return;
    }
    stopInterviewMedia();
    renderHeader();
    renderActivePanel();
  }

  function startTickLoop() {
    if (tickInterval) clearInterval(tickInterval);
    tickInterval = setInterval(() => {
      tickCount++;
      // Reliable Accepted submission detection (throttled to every 2s, zero extra timers)
      if (tickCount % 4 === 0 && state.slug && extractor.detectAcceptedSubmission && lastAcceptedSlug !== state.slug) {
        if (extractor.detectAcceptedSubmission()) {
          lastAcceptedSlug = state.slug;
          const c = getEffectiveContext();
          const elapsed = state.timerState ? timer.getElapsedMs(state.timerState) : 0;
          storage.recordAcceptedSubmission(state.slug, {
            title: c.title,
            difficulty: c.difficulty,
            language: c.language,
            topics: c.topics || [],
            elapsedMs: elapsed,
          }).then((res) => {
            if (res && res.data) state.analyticsData = res.data;
            if (res && res.newlySolved) {
              showToast("Accepted detected — recorded in Progress!", "success", 3200);
            }
          }).catch(() => {});
        }
      }
      if (!state.timerState) return;
      if (state.timerState.status === "running" && timer.isTimedOut(state.timerState)) {
        handleTimeoutReached();
        return;
      }
      updateTimerDisplayOnly();
    }, 500);
  }

  // ---------- Problem Lifecycle & SPA Navigation ----------
  async function activateProblem(slug) {
    if (cancelWaitReady) {
      cancelWaitReady();
      cancelWaitReady = null;
    }

    if (state.interviewActive && state.interviewSession && state.interviewSession.status === "active") {
      const prevSession = state.interviewSession;
      stopInterviewMedia();
      prevSession.status = "paused";
      if (state.timerState && state.timerState.slug === prevSession.slug && state.timerState.status === "running") {
        state.timerState = timer.pauseTimer(state.timerState);
        storage.saveTimerForProblem(prevSession.slug, state.timerState).catch(() => {});
      }
      if (state.timerState && state.timerState.slug === prevSession.slug) {
        prevSession.savedElapsedMs = timer.getElapsedMs(state.timerState);
        prevSession.savedRemainingMs = timer.getRemainingMs(state.timerState);
      }
      persistInterviewSession(prevSession, "paused").catch(() => {});
    } else {
      stopInterviewMedia();
    }
    // Every newly opened problem starts closed with only the floating LeetAI button visible
    state.slug = slug;
    state.isOpen = false;
    state.activeTab = "mentor";
    state.context = null; // Clear previous problem context so stale difficulty/title never lingers
    state.manualOverride = null;
    state.showContextDrawer = false;
    state.interviewActive = false;
    state.interviewSession = null;
    state.interviewModal = null;
    state.voiceDraft = "";
    state.voiceDraftFromStt = false;
    state.voiceError = "";
    state.hintsUsed = 0;
    state.loading = false;
    lastAcceptedSlug = "";
    updateOpenState();
    renderAll();

    cancelWaitReady = navigation.waitForProblemReady(async () => {
      if (state.slug !== slug) return;
      const ctx = extractor.extractProblemContext(state.settings.preferredLanguage);
      state.context = ctx;

      let savedTimer = await storage.getTimerForProblem(slug);
      const diff = (ctx && ctx.difficulty) || "Medium";
      if (!savedTimer) {
        savedTimer = timer.createTimerState({
          slug,
          title: (ctx && ctx.title) || extractor.slugToTitle(slug),
          difficulty: diff,
          mode: "practice",
          durationMs: timer.getDurationForDifficulty(diff, state.settings.timers),
        });
        if (state.settings.autoStartTimer) {
          savedTimer = timer.startTimer(savedTimer);
        }
        await storage.saveTimerForProblem(slug, savedTimer);
      } else if (savedTimer.status === "running" && timer.isTimedOut(savedTimer)) {
        savedTimer = timer.markTimedOut(savedTimer);
        state.timerState = savedTimer;
        await recordSessionOnce("timed_out");
        await storage.saveTimerForProblem(slug, savedTimer);
      } else if (savedTimer.status === "timed_out" && !savedTimer.sessionRecorded) {
        state.timerState = savedTimer;
        await recordSessionOnce("timed_out");
        await storage.saveTimerForProblem(slug, savedTimer);
      }

      state.timerState = savedTimer;
      state.interviewActive = false;
      syncBackgroundAlarm();

      if (state.settings.saveHistory) {
        state.messages = await storage.getConversation(slug);
      } else {
        state.messages = [];
      }

      setTimeout(() => {
        if (state.slug === slug && !state.manualOverride?.active) {
          const updated = extractor.extractProblemContext(state.settings.preferredLanguage);
          if (updated && (updated.code || updated.description || updated.difficulty)) {
            const diffChanged = updated.difficulty && updated.difficulty !== (state.context && state.context.difficulty);
            state.context = updated;
            if (diffChanged && state.timerState && state.timerState.status === "idle") {
              state.timerState.difficulty = updated.difficulty;
              state.timerState.durationMs = timer.getDurationForDifficulty(updated.difficulty, state.settings.timers);
              storage.saveTimerForProblem(slug, state.timerState).catch(() => {});
              updateTimerDisplayOnly();
            }
            if (state.activeTab === "mentor") renderMentor();
          }
        }
      }, 900);

      renderAll();
    });
  }

  function handleUrlChange(url) {
    const slug = extractor.getSlugFromUrl(url);
    if (!slug) {
      state.slug = null;
      updateOpenState();
      return;
    }
    if (slug !== state.slug) activateProblem(slug);
  }

  function capitalize(s) {
    const str = String(s || "");
    return str ? str.charAt(0).toUpperCase() + str.slice(1) : "";
  }

  // ---------- Popup & Background Message Listener ----------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === T.URL_CHANGED) {
      handleUrlChange(message.payload && message.payload.url);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === T.TOGGLE_SIDEBAR) {
      if (state.slug) {
        const next =
          message.payload && typeof message.payload.open === "boolean"
            ? message.payload.open
            : !state.isOpen;
        setSidebarOpen(next);
        sendResponse({ ok: true, isOpen: state.isOpen });
      } else {
        sendResponse({ ok: false, error: "Not on a LeetCode problem page." });
      }
      return false;
    }

    if (message.type === T.OPEN_SIDEBAR_TAB) {
      if (state.slug) {
        setSidebarOpen(true);
        if (message.payload && message.payload.tab) switchTab(message.payload.tab);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "Not on a LeetCode problem page." });
      }
      return false;
    }

    if (message.type === T.START_INTERVIEW) {
      if (state.slug) {
        setSidebarOpen(true);
        switchTab("interview");
        startInterviewSession();
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "Not on a LeetCode problem page." });
      }
      return false;
    }

    if (message.type === T.GET_PAGE_STATE) {
      const ctx = getEffectiveContext();
      sendResponse({
        ok: true,
        isProblemPage: Boolean(state.slug),
        slug: state.slug,
        title: ctx ? ctx.title : "",
        difficulty: ctx ? ctx.difficulty : "",
        language: ctx ? ctx.language : "",
        interviewActive: state.interviewActive,
        isOpen: state.isOpen,
        timer: state.timerState
          ? {
              status: state.timerState.status,
              remainingMs: timer.getRemainingMs(state.timerState),
              formatted: timer.formatDuration(timer.getRemainingMs(state.timerState)),
            }
          : null,
      });
      return false;
    }

    if (message.type === T.TIMER_TIMEOUT) {
      const payload = message.payload || {};
      if (payload.slug && payload.slug === state.slug && payload.timer) {
        state.timerState = payload.timer;
        recordSessionOnce("timed_out").then(() => {
          showToast("Time's up! Review your solution or get feedback.", "warning", 5000);
          if (state.interviewActive && state.interviewSession) {
            finishInterviewSession("timed_out");
          } else {
            stopInterviewMedia();
            renderHeader();
            renderActivePanel();
          }
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // ---------- Initialize ----------
  async function init() {
    state.settings = await storage.getSettings();
    state.sessions = await storage.getSessions();
    state.interviewHistory = await storage.getInterviews();
    state.analyticsData = await storage.getAnalytics();
    state.journalEntries = await storage.getJournalEntries();
    state.revisions = await storage.getRevisions();
    // Always start closed and default to the Mentor tab on load (never auto-restore previous open/tab state)
    state.activeTab = "mentor";
    state.isOpen = false;

    await mountUI();
    refreshApiStatus();
    startTickLoop();

    navWatcher = navigation.createNavigationWatcher(handleUrlChange);
    handleUrlChange(location.href);

    window.addEventListener("beforeunload", () => {
      if (state.interviewActive && state.interviewSession && state.interviewSession.status === "active") {
        // Persist paused state synchronously best-effort before unload
        pauseInterviewSession({ silent: true, keepActiveView: true });
      } else {
        stopInterviewMedia();
      }
      if (navWatcher) navWatcher.destroy();
      if (tickInterval) clearInterval(tickInterval);
    });
  }

  init().catch((err) => {
    console.error("[LeetAI] Initialization error:", err);
  });
})(typeof globalThis !== "undefined" ? globalThis : self);
