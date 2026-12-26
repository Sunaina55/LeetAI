"use strict";

(function () {
  const { constants, storage } = window.LeetAI;
  const T = constants.MESSAGE_TYPES;

  let activeTabId = null;
  let pageState = null;

  const el = (id) => document.getElementById(id);

  function setStatus(text) {
    const box = el("status-msg");
    if (!text) {
      box.classList.add("hidden");
      box.textContent = "";
      return;
    }
    box.textContent = text;
    box.classList.remove("hidden");
  }

  function formatMinutesShort(ms) {
    const mins = Math.round((Number(ms) || 0) / 60000);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }

  function diffClass(diff) {
    const d = String(diff || "").toLowerCase();
    if (d === "easy") return "badge-easy";
    if (d === "medium") return "badge-medium";
    if (d === "hard") return "badge-hard";
    return "";
  }

  function sendToTab(tabId, msg) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res);
      });
    });
  }

  async function init() {
    // 1. API status from background service worker
    chrome.runtime.sendMessage({ type: T.GET_API_STATUS }, (res) => {
      const pill = el("api-status");
      if (chrome.runtime.lastError || !res || !res.ok) {
        pill.textContent = "Offline";
        pill.className = "api-pill warn";
        return;
      }
      if (res.configured) {
        const readyIds = res.providers
          ? Object.keys(res.providers).filter((pid) => res.providers[pid] && res.providers[pid].configured)
          : [res.provider];
        pill.textContent =
          readyIds.length > 1
            ? `${readyIds.length} Ready`
            : `${(constants.PROVIDERS[readyIds[0]] && constants.PROVIDERS[readyIds[0]].shortLabel) || res.provider} Ready`;
        pill.className = "api-pill ok";
      } else {
        pill.textContent = "Key Needed";
        pill.className = "api-pill warn";
      }
    });

    // 2. Stored stats
    const sessions = await storage.getSessions();
    const stats = storage.computeStats(sessions);
    el("stat-solved").textContent = String(stats.completed);
    el("stat-streak").textContent = `${stats.streak}d`;
    el("stat-time").textContent = formatMinutesShort(stats.totalElapsedMs);

    // 3. Query active tab
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    activeTabId = tab && tab.id;

    const isLeetCode = Boolean(tab && tab.url && tab.url.startsWith("https://leetcode.com/"));
    if (isLeetCode && activeTabId != null) {
      pageState = await sendToTab(activeTabId, { type: T.GET_PAGE_STATE });
    }

    const toggleBtn = el("btn-toggle-sidebar");
    const interviewBtn = el("btn-open-interview");
    const settingsBtn = el("btn-open-settings");
    const goLeetBtn = el("btn-open-leetcode");

    if (pageState && pageState.ok && pageState.isProblemPage) {
      el("problem-title").textContent = pageState.title || pageState.slug;
      const meta = el("problem-meta");
      meta.innerHTML = "";
      if (pageState.difficulty) {
        const b = document.createElement("span");
        b.className = `badge ${diffClass(pageState.difficulty)}`;
        b.textContent = pageState.difficulty;
        meta.appendChild(b);
      }
      if (pageState.language) {
        const l = document.createElement("span");
        l.className = "badge";
        l.textContent = pageState.language;
        meta.appendChild(l);
      }

      if (pageState.timer) {
        el("timer-card").classList.remove("hidden");
        el("timer-val").textContent = pageState.timer.formatted || "00:00";
        const stateLabels = {
          idle: "Ready",
          running: "Running",
          paused: "Paused",
          completed: "Completed",
          timed_out: "Time's Up",
        };
        el("timer-state").textContent = stateLabels[pageState.timer.status] || "Ready";
        if (pageState.timer.status === "running") {
          el("timer-state").className = "badge badge-accent";
        }
      }

      const intBtn = el("btn-start-interview");
      if (intBtn) {
        intBtn.classList.remove("hidden");
        intBtn.addEventListener("click", async () => {
          await sendToTab(activeTabId, { type: T.START_INTERVIEW });
          window.close();
        });
      }

      toggleBtn.textContent = pageState.isOpen ? "Collapse LeetAI Sidebar" : "Open LeetAI Sidebar";
      toggleBtn.addEventListener("click", async () => {
        const res = await sendToTab(activeTabId, { type: T.TOGGLE_SIDEBAR });
        if (res && res.ok) {
          window.close();
        } else {
          setStatus("Refresh the LeetCode tab to connect LeetAI.");
        }
      });

      interviewBtn.addEventListener("click", async () => {
        await sendToTab(activeTabId, { type: T.OPEN_SIDEBAR_TAB, payload: { tab: "interview" } });
        window.close();
      });

      settingsBtn.addEventListener("click", async () => {
        await sendToTab(activeTabId, { type: T.OPEN_SIDEBAR_TAB, payload: { tab: "settings" } });
        window.close();
      });
    } else {
      el("problem-title").textContent = isLeetCode
        ? "Open any LeetCode problem to launch LeetAI"
        : "Not on a LeetCode problem page";
      const meta = el("problem-meta");
      const info = document.createElement("span");
      info.className = "badge";
      info.textContent = isLeetCode ? "leetcode.com" : "Navigate to /problems/...";
      meta.appendChild(info);

      toggleBtn.classList.add("hidden");
      interviewBtn.classList.add("hidden");
      settingsBtn.classList.add("hidden");
      goLeetBtn.classList.remove("hidden");
      goLeetBtn.addEventListener("click", () => {
        chrome.tabs.create({ url: "https://leetcode.com/problemset/" });
        window.close();
      });
    }
  }

  init().catch((err) => {
    setStatus(err && err.message ? err.message : "Failed to initialize popup.");
  });
})();
