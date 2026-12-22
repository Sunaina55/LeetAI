(function (root) {
  "use strict";

  const HOST_ID = "leetai-shadow-host";
  if (document.getElementById(HOST_ID)) {
    return; // Prevent duplicate injection
  }

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const { constants, storage, markdown, extractor, navigation, timer } = LeetAI;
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
  let cancelWaitReady = null;
  let navWatcher = null;
  let lastRetry = null;
  let streamPort = null;
  let activeRequestId = null;
  let streamRafId = null;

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
            <button type="button" class="timer-pill" id="header-timer" title="Open Practice & Timer">
              <span id="header-timer-text">30:00</span>
            </button>
            <button type="button" class="icon-btn" id="btn-collapse" aria-label="Collapse LeetAI sidebar" title="Collapse (Esc)">&#10005;</button>
          </div>
        </header>

        <nav class="tabs" role="tablist" aria-label="LeetAI Sections">
          <button type="button" class="tab-btn" role="tab" data-tab="mentor" aria-selected="true">Mentor</button>
          <button type="button" class="tab-btn" role="tab" data-tab="practice" aria-selected="false">Practice</button>
          <button type="button" class="tab-btn" role="tab" data-tab="progress" aria-selected="false">Progress</button>
          <button type="button" class="tab-btn" role="tab" data-tab="settings" aria-selected="false">Settings</button>
        </nav>

        <div class="toast hidden" id="toast" role="status" aria-live="polite"></div>

        <main class="panel" id="panel-mentor"></main>
        <main class="panel hidden" id="panel-practice"></main>
        <main class="panel hidden" id="panel-progress"></main>
        <main class="panel hidden" id="panel-settings"></main>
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
    qs("#header-timer").addEventListener("click", () => switchTab("practice"));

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
      if (e.key === "Escape") setSidebarOpen(false);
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
        const found = state.messages.find((m) => m.id === msgId);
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
    if (state.isOpen) refreshExtractedContext(true);
    updateOpenState();
    renderAll();
    storage.saveSettings({ sidebar: { isOpen: state.isOpen } }).catch(() => {});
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
    if (!["mentor", "practice", "progress", "settings"].includes(tab)) return;
    state.activeTab = tab;
    state.confirmClearProgress = false;
    state.confirmClearChats = false;
    storage.saveSettings({ sidebar: { activeTab: tab } }).catch(() => {});
    if (tab === "progress") {
      storage.getSessions().then((list) => {
        state.sessions = list;
        renderProgress();
      });
    }
    if (tab === "settings") refreshApiStatus();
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
    for (const name of ["mentor", "practice", "progress", "settings"]) {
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

    const lockTimer = qs("#lock-timer-val");
    if (lockTimer) lockTimer.textContent = formatted;

    const pTimer = qs("#practice-timer-display");
    if (pTimer) {
      pTimer.textContent = formatted;
      pTimer.className = "timer-display";
      if (isOut) pTimer.classList.add("timed_out");
      else if (isWarn) pTimer.classList.add("warning");
      else if (state.timerState.status === "running") pTimer.classList.add("running");
    }

    const pFill = qs("#practice-progress-fill");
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
  }

  function renderActivePanel() {
    if (state.activeTab === "mentor") renderMentor();
    else if (state.activeTab === "practice") renderPractice();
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

    const interviewBanner = isInterview
      ? `
          <div class="mode-banner">
            <div class="mode-banner-row">
              <div>
                <span class="badge badge-accent">Interview Mode</span>
                <span class="badge">${esc(capitalize(state.settings.interviewerStrictness))}</span>
              </div>
              <div class="btn-row" style="flex-wrap:nowrap">
                <button type="button" class="btn btn-primary btn-sm" id="btn-start-interview" ${state.loading ? "disabled" : ""}>
                  ${state.messages.some((m) => m.label === "Interviewer") ? "Restart" : "Start"}
                </button>
                <button type="button" class="btn btn-ghost btn-sm" id="btn-exit-interview">Exit</button>
              </div>
            </div>
            <div class="chip-row">
              <button type="button" class="chip" data-chip="Here is my initial approach: I am thinking about ">Present approach</button>
              <button type="button" class="chip" data-chip="What edge cases should I consider for my current code?">Check edge cases</button>
              <button type="button" class="chip" data-chip="Let me walk through the time and space complexity of my solution.">Explain complexity</button>
              <button type="button" class="chip" data-chip="Please wrap up the interview and give me a structured evaluation and score.">Wrap up &amp; score</button>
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
            <h3>${isInterview ? "Ready for your mock interview?" : "Ready to solve together"}</h3>
            <p>${
              isInterview
                ? "Click Start Interview above to begin a realistic technical conversation with follow-up questions."
                : "Try Get Hint, Next Step, Analyze Code, Test Cases, or Copy with Main — or ask doubts and paste errors below."
            }</p>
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

      ${interviewBanner}
      ${postSessionBanner}
      ${mainContent}

      <form class="composer" id="composer">
        <div class="composer-row">
          <textarea class="composer-input" id="composer-input" rows="1" placeholder="${
            isInterview
              ? "Respond to your interviewer... (Enter to send)"
              : "Ask a doubt, paste an error, or request help... (Enter to send)"
          }"></textarea>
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

    const startInt = qs("#btn-start-interview");
    if (startInt) {
      startInt.addEventListener("click", startInterviewSession);
    }
    const exitInt = qs("#btn-exit-interview");
    if (exitInt) {
      exitInt.addEventListener("click", () => {
        state.interviewActive = false;
        showToast("Exited Interview Mode.", "info", 1800);
        renderHeader();
        renderActivePanel();
      });
    }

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
      if (isInterview) {
        executeAI(ACTIONS.INTERVIEW_TURN, { userMessage: text, label: "Interviewer" });
      } else {
        executeAI(ACTIONS.CHAT, { userMessage: text, label: "LeetAI" });
      }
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

  // ---------- Practice Tab ----------
  function renderPractice() {
    const panel = qs("#panel-practice");
    if (!panel) return;
    const esc = markdown.escapeHTML;
    const ctx = getEffectiveContext();
    const ts = state.timerState;
    const diff = (ts && ts.difficulty) || ctx.difficulty || "Medium";
    const remaining = timer.getRemainingMs(ts);
    const ratio = ts && ts.durationMs > 0
      ? Math.min(100, (timer.getElapsedMs(ts) / ts.durationMs) * 100)
      : 0;
    const statusMap = {
      idle: "Ready",
      running: "Running",
      paused: "Paused",
      completed: "Completed",
      timed_out: "Time's Up",
    };
    const statusLabel = statusMap[(ts && ts.status) || "idle"] || "Ready";

    const timeoutBanner =
      ts && ts.status === "timed_out"
        ? `
          <div class="timeout-banner">
            <strong>Time is up for ${esc(ctx.title)}.</strong>
            <span>Review your solution or request post-session feedback.</span>
            <div class="btn-row">
              <button type="button" class="btn btn-primary btn-sm" id="p-get-feedback">Get Post-Session Feedback</button>
              <button type="button" class="btn btn-ghost btn-sm" id="p-reset-after">Reset Timer</button>
            </div>
          </div>
        `
        : "";

    panel.innerHTML = `
      <div class="panel-scroll">
        ${timeoutBanner}

        <div class="card">
          <div class="card-title">
            <span>Interview Mode</span>
            ${state.interviewActive ? `<span class="badge badge-accent">Active</span>` : ""}
          </div>
          <p class="field-hint" style="margin:0 0 10px">
            Simulate a live technical interview with clarifying questions, complexity checks, edge-case probing, and a final rubric.
          </p>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" id="p-start-interview" style="flex:1">
              ${state.interviewActive ? "Restart Interview" : "Start Interview"}
            </button>
            ${
              state.interviewActive
                ? `<button type="button" class="btn btn-ghost" id="p-exit-interview">Exit</button>`
                : ""
            }
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>Session Timer</span>
            <span class="badge ${ts && ts.status === "running" ? "badge-accent" : ts && ts.status === "timed_out" ? "badge-hard" : ""}">${esc(statusLabel)}</span>
          </div>

          <div class="timer-display ${ts && ts.status === "running" ? "running" : ts && ts.status === "timed_out" ? "timed_out" : ""}" id="practice-timer-display">
            ${timer.formatDuration(remaining)}
          </div>
          <div class="progress-track">
            <div class="progress-fill ${ts && ts.status === "timed_out" ? "timed_out" : ""}" id="practice-progress-fill" style="width:${ratio}%"></div>
          </div>

          <div class="btn-row" style="justify-content:center;margin-bottom:10px">
            ${
              ts && ts.status === "running"
                ? `<button type="button" class="btn" id="t-pause">Pause</button>`
                : ts && ts.status === "paused"
                  ? `<button type="button" class="btn btn-primary" id="t-resume">Resume</button>`
                  : `<button type="button" class="btn btn-primary" id="t-start">${ts && (ts.status === "completed" || ts.status === "timed_out") ? "Start Again" : "Start"}</button>`
            }
            <button type="button" class="btn" id="t-reset">Reset</button>
            <button type="button" class="btn btn-primary" id="t-complete" ${ts && ts.status === "completed" ? "disabled" : ""}>Complete Session</button>
          </div>

          <hr class="divider" />

          <div class="field">
            <label for="p-diff-select">Detected Difficulty (sets default timer)</label>
            <select class="select" id="p-diff-select">
              <option value="Easy" ${diff === "Easy" ? "selected" : ""}>Easy — ${state.settings.timers.easy} min</option>
              <option value="Medium" ${diff === "Medium" ? "selected" : ""}>Medium — ${state.settings.timers.medium} min</option>
              <option value="Hard" ${diff === "Hard" ? "selected" : ""}>Hard — ${state.settings.timers.hard} min</option>
            </select>
            <span class="field-hint">Customize durations anytime in Settings. Timers persist across refresh &amp; navigation.</span>
          </div>

          <div class="toggle-row">
            <div>
              <div class="toggle-label">Auto-start timer</div>
              <div class="toggle-sub">Automatically start when opening a new problem</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="p-autostart" ${state.settings.autoStartTimer ? "checked" : ""} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>
      </div>
    `;

    qs("#p-start-interview").addEventListener("click", () => {
      switchTab("mentor");
      startInterviewSession();
    });
    const exitIntBtn = qs("#p-exit-interview");
    if (exitIntBtn) {
      exitIntBtn.addEventListener("click", () => {
        state.interviewActive = false;
        showToast("Exited Interview Mode.", "info", 1800);
        renderHeader();
        renderPractice();
      });
    }

    const startBtn = qs("#t-start");
    if (startBtn) startBtn.addEventListener("click", handleStartTimer);
    const pauseBtn = qs("#t-pause");
    if (pauseBtn) pauseBtn.addEventListener("click", handlePauseTimer);
    const resumeBtn = qs("#t-resume");
    if (resumeBtn) resumeBtn.addEventListener("click", handleResumeTimer);
    qs("#t-reset").addEventListener("click", handleResetTimer);
    qs("#t-complete").addEventListener("click", handleCompleteSession);

    const feedbackBtn = qs("#p-get-feedback");
    if (feedbackBtn) {
      feedbackBtn.addEventListener("click", () => {
        switchTab("mentor");
        executeAI(ACTIONS.SESSION_FEEDBACK, {
          label: "Post-Session Feedback",
          meta: {
            mode: state.interviewActive ? "interview" : "practice",
            status: "timed_out",
            elapsedMs: timer.getElapsedMs(state.timerState),
            durationMs: state.timerState ? state.timerState.durationMs : 0,
          },
        });
      });
    }
    const resetAfter = qs("#p-reset-after");
    if (resetAfter) resetAfter.addEventListener("click", handleResetTimer);

    qs("#p-diff-select").addEventListener("change", async (e) => {
      const newDiff = e.target.value;
      const newDur = timer.getDurationForDifficulty(newDiff, state.settings.timers);
      if (state.context) state.context.difficulty = newDiff;
      state.timerState = {
        ...state.timerState,
        difficulty: newDiff,
        durationMs: newDur,
        ...(state.timerState.status === "idle" ? { accumulatedMs: 0 } : {}),
      };
      await storage.saveTimerForProblem(state.slug, state.timerState);
      if (state.timerState.status === "running") syncBackgroundAlarm();
      updateTimerDisplayOnly();
      renderPractice();
      showToast(`Timer updated for ${newDiff} (${Math.round(newDur / 60000)} min).`, "info", 2200);
    });

    qs("#p-autostart").addEventListener("change", async (e) => {
      state.settings = await storage.saveSettings({ autoStartTimer: e.target.checked });
      showToast(e.target.checked ? "Auto-start enabled." : "Auto-start disabled.", "info", 2000);
    });
  }

  // ---------- Progress Tab ----------
  function renderProgress() {
    const panel = qs("#panel-progress");
    if (!panel) return;
    const esc = markdown.escapeHTML;
    const stats = storage.computeStats(state.sessions);
    const filtered = state.sessions.filter((s) => {
      if (state.progressFilter === "completed") return s.status === "completed";
      if (state.progressFilter === "timed_out") return s.status === "timed_out";
      return true;
    });

    const maxDiff = Math.max(1, stats.byDifficulty.Easy, stats.byDifficulty.Medium, stats.byDifficulty.Hard);

    const sessionsHtml = filtered.length
      ? filtered
          .slice(0, 40)
          .map((s) => {
            const dateStr = new Date(s.completedAt || Date.now()).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
            });
            return `
              <div class="session-item">
                <div class="session-top">
                  <span class="session-title">${esc(s.title)}</span>
                  <span class="badge ${s.status === "completed" ? "badge-easy" : "badge-hard"}">
                    ${s.status === "completed" ? "Completed" : "Timed Out"}
                  </span>
                </div>
                <div class="session-meta">
                  <span class="badge ${diffBadgeClass(s.difficulty)}">${esc(s.difficulty)}</span>
                  <span>${timer.formatDuration(s.elapsedMs)}</span>
                  <span>&middot;</span>
                  <span>${esc(s.language || "C++")}</span>
                  <span>&middot;</span>
                  <span>${esc(dateStr)}</span>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="empty-state" style="padding:14px 8px"><p>No matching practice sessions yet. Complete a session in Practice to track progress.</p></div>`;

    panel.innerHTML = `
      <div class="panel-scroll">
        <div class="stats-grid">
          <div class="stat-card">
            <div class="stat-val">${stats.completed}</div>
            <div class="stat-label">Completed Sessions</div>
          </div>
          <div class="stat-card">
            <div class="stat-val">${stats.streak}d</div>
            <div class="stat-label">Active Streak</div>
          </div>
          <div class="stat-card">
            <div class="stat-val">${timer.formatMinutesShort(stats.totalElapsedMs)}</div>
            <div class="stat-label">Total Practice Time</div>
          </div>
          <div class="stat-card">
            <div class="stat-val">${stats.total > 0 ? timer.formatMinutesShort(stats.avgElapsedMs) : "0m"}</div>
            <div class="stat-label">Avg Session Time</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title"><span>By Difficulty</span></div>
          ${["Easy", "Medium", "Hard"]
            .map(
              (d) => `
                <div class="bar-row">
                  <span>${d}</span>
                  <div class="bar-track"><div class="bar-fill ${d.toLowerCase()}" style="width:${(stats.byDifficulty[d] / maxDiff) * 100}%"></div></div>
                  <span style="text-align:right;font-family:var(--mono)">${stats.byDifficulty[d]}</span>
                </div>
              `,
            )
            .join("")}
        </div>

        <div class="card">
          <div class="card-title">
            <span>Recent Sessions (${filtered.length})</span>
            <div class="btn-row">
              <button type="button" class="btn btn-ghost btn-sm" id="prog-export" ${state.sessions.length === 0 ? "disabled" : ""}>Export</button>
              <button type="button" class="btn btn-danger btn-sm" id="prog-clear" ${state.sessions.length === 0 ? "disabled" : ""}>
                ${state.confirmClearProgress ? "Confirm?" : "Clear"}
              </button>
            </div>
          </div>

          <div class="chip-row" style="margin-bottom:9px">
            ${[
              ["all", "All"],
              ["completed", "Completed"],
              ["timed_out", "Timed Out"],
            ]
              .map(
                ([k, lbl]) =>
                  `<button type="button" class="chip" data-filter="${k}" style="${
                    state.progressFilter === k
                      ? "border-color:var(--accent);color:var(--accent-bright);background:var(--accent-dim)"
                      : ""
                  }">${lbl}</button>`,
              )
              .join("")}
          </div>

          ${sessionsHtml}
        </div>
      </div>
    `;

    panel.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.progressFilter = btn.dataset.filter;
        renderProgress();
      });
    });

    qs("#prog-export").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state.sessions, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `leetai-progress-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Exported session history JSON.", "success", 2400);
    });

    qs("#prog-clear").addEventListener("click", async () => {
      if (!state.confirmClearProgress) {
        state.confirmClearProgress = true;
        renderProgress();
        return;
      }
      await storage.clearSessions();
      state.sessions = [];
      state.confirmClearProgress = false;
      showToast("Progress history cleared.", "info", 2200);
      renderProgress();
    });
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
      return {
        preferredLanguage: qs("#set-lang").value,
        hintDepth: qs("#set-hint-depth").value,
        responseLength: qs("#set-length").value,
        teachingStyle: qs("#set-style").value,
        interviewerStrictness: qs("#set-strict").value,
        timers: {
          easy: Number(qs("#set-t-easy").value) || 15,
          medium: Number(qs("#set-t-med").value) || 30,
          hard: Number(qs("#set-t-hard").value) || 45,
        },
        autoStartTimer: qs("#set-autostart").checked,
        saveHistory: qs("#set-save-hist").checked,
        allowPaidOpenAI: consentEl ? consentEl.checked : false,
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
  function startInterviewSession() {
    state.interviewActive = true;
    state.messages = [];
    renderHeader();
    executeAI(ACTIONS.INTERVIEW_START, { label: "Interviewer" });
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
    renderHeader();
    renderActivePanel();
  }

  function startTickLoop() {
    if (tickInterval) clearInterval(tickInterval);
    tickInterval = setInterval(() => {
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

    state.slug = slug;
    state.context = null; // Clear previous problem context so stale difficulty/title never lingers
    state.manualOverride = null;
    state.showContextDrawer = false;
    state.hintsUsed = 0;
    state.loading = false;
    updateOpenState();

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
        switchTab("mentor");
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
          renderHeader();
          renderActivePanel();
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
    state.activeTab = state.settings.sidebar.activeTab || "mentor";
    state.isOpen = Boolean(state.settings.sidebar.isOpen);

    await mountUI();
    refreshApiStatus();
    startTickLoop();

    navWatcher = navigation.createNavigationWatcher(handleUrlChange);
    handleUrlChange(location.href);

    window.addEventListener("beforeunload", () => {
      if (navWatcher) navWatcher.destroy();
      if (tickInterval) clearInterval(tickInterval);
    });
  }

  init().catch((err) => {
    console.error("[LeetAI] Initialization error:", err);
  });
})(typeof globalThis !== "undefined" ? globalThis : self);
