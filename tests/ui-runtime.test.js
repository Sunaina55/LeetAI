"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : "";
  }
  return attrs;
}

class MockElement {
  constructor(tag = "div", attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.id = attrs.id || "";
    this.dataset = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = v;
      }
    }
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.style = { cssText: "", width: "", display: "", pointerEvents: "" };
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.value = attrs.value || "";
    this.checked = "checked" in attrs;
    this.disabled = "disabled" in attrs;
    this.textContent = "";
    this._innerHTML = "";
    this._classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...c) => c.forEach((x) => this._classes.add(x)),
      remove: (...c) => c.forEach((x) => this._classes.delete(x)),
      toggle: (c, force) => {
        const add = force !== undefined ? Boolean(force) : !this._classes.has(c);
        if (add) this._classes.add(c);
        else this._classes.delete(c);
        return add;
      },
      contains: (c) => this._classes.has(c),
    };
  }

  get className() {
    return Array.from(this._classes).join(" ");
  }
  set className(val) {
    this._classes = new Set(String(val || "").split(/\s+/).filter(Boolean));
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(html) {
    this._innerHTML = String(html || "");
    this.children = [];
    const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
    const voidTags = new Set(["input", "br", "hr", "img", "meta", "link", "line", "polygon", "polyline", "path"]);
    const stack = [this];
    let m;
    while ((m = tagRe.exec(this._innerHTML)) !== null) {
      const full = m[0];
      const tag = m[1].toLowerCase();
      if (full.startsWith("</")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const rawAttrs = m[2] || "";
      const isSelf = m[3] === "/" || voidTags.has(tag);
      const el = new MockElement(tag, parseAttrs(rawAttrs));
      el.parentElement = stack[stack.length - 1];
      stack[stack.length - 1].children.push(el);
      if (!isSelf) stack.push(el);
    }
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    return child;
  }
  attachShadow() {
    const sr = new MockElement("#shadow-root");
    this.shadowRoot = sr;
    return sr;
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "id") this.id = String(v);
  }
  setPointerCapture() {}
  focus() {}
  select() {}
  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSimpleSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    const event = typeof ev === "string" ? { type: ev } : { ...ev };
    event.target = event.target || this;
    event.currentTarget = this;
    event.preventDefault = event.preventDefault || (() => {});
    const list = this.listeners.get(event.type) || [];
    for (const fn of list) {
      fn(event);
    }
    return true;
  }
  click() {
    this.dispatchEvent({ type: "click" });
  }
  allDescendants() {
    const out = [];
    const visit = (node) => {
      for (const ch of node.children) {
        out.push(ch);
        visit(ch);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    return this.allDescendants().filter((el) => matchesSimpleSelector(el, sel));
  }
}

function matchesSimpleSelector(el, sel) {
  const s = String(sel || "").trim();
  if (s.startsWith("#")) return el.id === s.slice(1);
  if (s.startsWith(".")) return el.classList.contains(s.slice(1));
  const attrM = s.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
  if (attrM) {
    if (!(attrM[1] in el.attrs)) return false;
    return attrM[2] !== undefined ? el.attrs[attrM[1]] === attrM[2] : true;
  }
  return el.tagName === s.toUpperCase();
}

function createHarness(initialStorage = {}) {
  const storageData = JSON.parse(JSON.stringify(initialStorage));
  const unhandledErrors = [];
  const docBody = new MockElement("body");
  const elementsById = new Map();
  const runtimeMessageListeners = [];

  const portListeners = [];
  const mockPort = {
    name: "leetai-stream",
    onMessage: {
      addListener: (fn) => portListeners.push(fn),
      removeListener: (fn) => {
        const idx = portListeners.indexOf(fn);
        if (idx >= 0) portListeners.splice(idx, 1);
      },
    },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      if (msg && msg.type === "start") {
        setTimeout(() => {
          const payload = msg.payload || {};
          const content =
            payload.action === "interview_start"
              ? "Hi! Confirming Two Sum in C++. Any questions before we start?"
              : "Good thought! What is the time complexity of that approach?";
          for (const fn of [...portListeners]) {
            fn({ type: "done", requestId: msg.requestId, content, provider: "groq", providerLabel: "Groq", latencyMs: 420 });
          }
        }, 5);
      }
    },
  };

  let speechCancelCount = 0;
  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "https://leetcode.com/problems/two-sum/", pathname: "/problems/two-sum/" },
    addEventListener: () => {},
    history: { pushState: () => {}, replaceState: () => {} },
    speechSynthesis: {
      getVoices: () => [],
      speak: () => {},
      cancel: () => {
        speechCancelCount++;
      },
    },
  };

  const sandbox = {
    console,
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    URL,
    Blob,
    Event: class Event { constructor(type) { this.type = type; } },
    SpeechSynthesisUtterance: class SpeechSynthesisUtterance { constructor(text) { this.text = text; } },
    location: mockWindow.location,
    window: mockWindow,
    history: mockWindow.history,
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      body: docBody,
      getElementById: (id) => elementsById.get(id) || docBody.querySelector(`#${id}`),
      createElement: (tag) => new MockElement(tag),
      querySelector: (sel) => docBody.querySelector(sel),
      querySelectorAll: (sel) => docBody.querySelectorAll(sel),
      execCommand: () => true,
    },
    fetch: async () => ({ ok: true, text: async () => "" }),
    chrome: {
      runtime: {
        lastError: null,
        getURL: (p) => `chrome-extension://test/${p}`,
        connect: () => mockPort,
        onMessage: { addListener: (fn) => runtimeMessageListeners.push(fn) },
        sendMessage: (msg, cb) => {
          const reply = (() => {
            if (msg.type === "LEETAI_GET_API_STATUS") {
              return { ok: true, configured: true, provider: "groq", providers: { groq: { configured: true, status: "connected" }, gemini: { configured: false, status: "not_set" }, openai: { configured: false, status: "not_set" } } };
            }
            if (msg.type === "LEETAI_AI_REQUEST" && msg.payload?.action === "interview_feedback") {
              return { ok: true, content: "### Problem Solving & Approach\n- Good start.\n### Code Correctness\n- Insufficient evidence.\n### Recommended Practice Topics\n- Hash Map", provider: "groq", providerLabel: "Groq", latencyMs: 550 };
            }
            return { ok: true };
          })();
          if (typeof cb === "function") setTimeout(() => cb(reply), 0);
        },
      },
      storage: {
        local: {
          get: (keys, cb) => {
            const out = {};
            for (const k of keys) if (k in storageData) out[k] = storageData[k];
            cb(out);
          },
          set: (obj, cb) => {
            Object.assign(storageData, JSON.parse(JSON.stringify(obj)));
            if (cb) cb();
          },
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  // Track root host element created during mountUI
  const origAppend = docBody.appendChild.bind(docBody);
  docBody.appendChild = (el) => {
    if (el.id) elementsById.set(el.id, el);
    return origAppend(el);
  };

  const ctx = vm.createContext(sandbox);
  for (const rel of [
    "shared/constants.js",
    "shared/storage.js",
    "shared/markdown.js",
    "shared/interview-engine.js",
    "shared/analytics.js",
    "content/extractor.js",
    "content/navigation.js",
    "content/timer.js",
    "content/voice.js",
    "content/content.js",
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    vm.runInContext(code, ctx, { filename: rel });
  }

  const getShadow = () => {
    const host = elementsById.get("leetai-shadow-host");
    return host ? host.shadowRoot : null;
  };
  const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

  return {
    sandbox,
    getShadow,
    tick,
    storageData,
    unhandledErrors,
    getSpeechCancelCount: () => speechCancelCount,
    sendRuntimeEvent: (msg) => {
      for (const fn of runtimeMessageListeners) fn(msg, {}, () => {});
    },
    getHostCount: () => docBody.children.filter((c) => c.id === "leetai-shadow-host").length,
  };
}

describe("Runtime Content Script UI Interactions (Simulated Shadow DOM)", () => {
  it("initializes, switches to Interview setup, starts, toggles speaker icon, saves & resumes, opens Progress & Settings with zero null errors", async () => {
    const h = createHarness();
    await h.tick(80);
    const sr = h.getShadow();
    assert.ok(sr, "Shadow DOM must mount");

    // Open sidebar and switch to Interview tab
    sr.querySelector("#fab").click();
    await h.tick(30);
    const intTab = sr.querySelectorAll(".tab-btn").find((b) => b.dataset.tab === "interview");
    assert.ok(intTab, "Interview tab must exist");
    intTab.click();
    await h.tick(60);

    // Setup assertions: NO old speak toggle, YES transcript & autostart toggles
    assert.equal(sr.querySelector("#int-speak-toggle"), null, "removed setup speech toggle must not exist");
    const txToggle = sr.querySelector("#int-transcript-toggle");
    assert.ok(txToggle, "transcript toggle must exist");
    txToggle.checked = true;
    txToggle.dispatchEvent({ type: "change", target: txToggle, currentTarget: txToggle });
    await h.tick(20);

    const autoStart = sr.querySelector("#p-autostart");
    assert.ok(autoStart, "autostart toggle must exist");
    autoStart.checked = false;
    autoStart.dispatchEvent({ type: "change", target: autoStart, currentTarget: autoStart });
    await h.tick(20);

    // Start Interview — previously crashed if stale checkbox ref remained
    const launchBtn = sr.querySelector("#btn-launch-interview");
    assert.ok(launchBtn, "Start Interview button must exist");
    launchBtn.click();
    await h.tick(50);

    // Active interview must render back button, single speaker icon, NO 1/8 stage UI
    assert.ok(sr.querySelector("#int-back-btn"), "internal back arrow must render");
    assert.ok(sr.querySelector("#int-tts-toggle"), "single speaker icon must render");
    assert.equal(sr.querySelector("#int-next-stage"), null, "manual Next Stage must be gone");

    // Toggle AI speech icon ON then OFF (mute) — verifies preference persists & speech stops cleanly
    sr.querySelector("#int-tts-toggle").click();
    await h.tick(25);
    assert.equal(h.storageData.leetai_settings.interview.speakResponses, true);
    sr.querySelector("#int-tts-toggle").click();
    await h.tick(25);
    assert.equal(h.storageData.leetai_settings.interview.speakResponses, false);
    assert.ok(h.getSpeechCancelCount() >= 1, "muting must call speechSynthesis.cancel()");

    // Submit a candidate answer
    const ta = sr.querySelector("#int-input");
    ta.value = "I'll use a hash map to store complements.";
    ta.dispatchEvent({ type: "input" });
    sr.querySelector("#int-composer").dispatchEvent({ type: "submit" });
    await h.tick(50);

    // Click back arrow -> Save & Resume Later
    sr.querySelector("#int-back-btn").click();
    await h.tick(15);
    assert.ok(sr.querySelector("#modal-save-later"), "exit confirmation modal must appear");
    sr.querySelector("#modal-save-later").click();
    await h.tick(40);

    // Setup now shows Resume Interview button
    assert.ok(sr.querySelector("#btn-resume-interview"), "Resume Interview button must appear");
    sr.querySelector("#btn-resume-interview").click();
    await h.tick(40);
    assert.ok(sr.querySelector("#int-back-btn"), "resuming returns to active interview");

    // End & Get Feedback
    sr.querySelector("#int-end-feedback").click();
    await h.tick(50);
    assert.ok(sr.querySelector("#rep-history"), "report view must render");

    // Open Progress tab -> verify simplified overview cards and clickable sub-views
    const progTab = sr.querySelectorAll(".tab-btn").find((b) => b.dataset.tab === "progress");
    progTab.click();
    await h.tick(35);
    assert.ok(sr.querySelector("#prog-open-revisions"), "Revision List card must render in Progress");
    assert.ok(sr.querySelector("#prog-open-interviews"), "Interview History card must render in Progress");
    assert.equal(sr.querySelector("#mj-new-btn"), null, "Manual Mistake Journal must be removed from Progress");
    assert.equal(sr.querySelector("#prog-clear"), null, "Recent Sessions must be removed from Progress");
    assert.equal(sr.querySelector(".assist-grid"), null, "AI Assistance counters must be removed from Progress");
    assert.equal(sr.querySelectorAll(".stat-card").length, 4, "Progress overview must show exactly 4 summary cards");

    // Open Revision List sub-view and go back
    sr.querySelector("#prog-open-revisions").click();
    await h.tick(20);
    assert.ok(sr.querySelector("#rev-clear"), "Revision List sub-view must render");
    sr.querySelector("#prog-back-btn").click();
    await h.tick(20);
    assert.ok(sr.querySelector("#prog-open-interviews"));

    // Open Interview History sub-view and verify controls
    sr.querySelector("#prog-open-interviews").click();
    await h.tick(20);
    assert.ok(sr.querySelector("#prog-int-clear"), "Interview History sub-view must render Clear All");
    assert.ok(sr.querySelector("#prog-export"), "Interview History sub-view must render Export");
    sr.querySelector("#prog-back-btn").click();
    await h.tick(20);

    // Open Settings tab -> verify export control & form submit work cleanly with zero null checkbox errors
    const setTab = sr.querySelectorAll(".tab-btn").find((b) => b.dataset.tab === "settings");
    setTab.click();
    await h.tick(35);
    assert.ok(sr.querySelector("#set-export-data"), "Settings must include Export Data control");
    assert.ok(sr.querySelector("#settings-form"), "Settings form must render");
    sr.querySelector("#settings-form").dispatchEvent({ type: "submit" });
    await h.tick(40);
    assert.equal(h.storageData.leetai_settings.interview.saveTranscript, true, "saved transcript setting preserved");
  });

  it("opens closed on newly loaded problems, defaults to Mentor tab, preserves paused interviews, and prevents duplicates on navigation", async () => {
    const h = createHarness({
      leetai_settings: {
        sidebar: { isOpen: true, activeTab: "interview", width: 420 },
      },
      leetai_interviews: [
        {
          id: "int-paused-1",
          slug: "two-sum",
          title: "Two Sum",
          difficulty: "Easy",
          language: "C++",
          persona: "realistic",
          inputMode: "text",
          durationMs: 900000,
          elapsedMs: 180000,
          remainingMs: 720000,
          status: "paused",
          transcriptSaved: true,
          transcript: [{ role: "user", content: "Using a hash map" }],
          createdAt: Date.now() - 10000,
        },
      ],
      leetai_timers: {
        "two-sum": {
          slug: "two-sum",
          title: "Two Sum",
          difficulty: "Easy",
          durationMs: 900000,
          startedAt: null,
          accumulatedMs: 180000,
          status: "paused",
        },
      },
    });

    await h.tick(80);
    const sr = h.getShadow();
    assert.ok(sr, "Shadow DOM must mount");
    assert.equal(h.getHostCount(), 1, "only one floating host allowed");

    // Closed by default even when previous session had isOpen=true
    assert.equal(sr.querySelector("#sidebar").classList.contains("open"), false, "sidebar must stay closed by default");
    assert.equal(sr.querySelector("#sidebar").getAttribute("aria-hidden"), "true");

    // Opening via floating button must show Mentor tab by default (not previously saved Interview tab)
    sr.querySelector("#fab").click();
    await h.tick(25);
    assert.equal(sr.querySelector("#sidebar").classList.contains("open"), true);
    const mentorTab = sr.querySelectorAll(".tab-btn").find((b) => b.dataset.tab === "mentor");
    const interviewTab = sr.querySelectorAll(".tab-btn").find((b) => b.dataset.tab === "interview");
    assert.equal(mentorTab.getAttribute("aria-selected"), "true", "Mentor tab must be selected by default");
    assert.equal(interviewTab.getAttribute("aria-selected"), "false");

    // Switching to Interview tab preserves unfinished interview & paused timer
    interviewTab.click();
    await h.tick(35);
    assert.ok(sr.querySelector("#btn-resume-interview"), "unfinished paused interview must be resumable");
    assert.equal(h.storageData.leetai_timers["two-sum"].status, "paused", "paused timer must remain paused");

    // Navigating to another LeetCode problem closes sidebar, resets to Mentor, and avoids duplicates
    h.sendRuntimeEvent({
      type: "LEETAI_URL_CHANGED",
      payload: { url: "https://leetcode.com/problems/merge-k-sorted-lists/" },
    });
    await h.tick(80);
    assert.equal(h.getHostCount(), 1, "no duplicate floating button or sidebar on navigation");
    assert.equal(sr.querySelector("#sidebar").classList.contains("open"), false, "sidebar closes on new problem navigation");
    assert.equal(sr.querySelectorAll(".tab-btn").find((b) => b.dataset.tab === "mentor").getAttribute("aria-selected"), "true");
    assert.equal(h.storageData.leetai_timers["two-sum"].status, "paused", "previous problem paused timer preserved");
  });
});
