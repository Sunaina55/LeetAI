(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  const KNOWN_LANGUAGES = [
    "C++",
    "Python3",
    "Python",
    "Java",
    "JavaScript",
    "TypeScript",
    "C#",
    "C",
    "Go",
    "Rust",
    "Kotlin",
    "Swift",
    "Ruby",
    "PHP",
    "Scala",
    "Dart",
    "MySQL",
    "PostgreSQL",
  ];

  const MODE_ID_TO_LANG = {
    cpp: "C++",
    python: "Python3",
    java: "Java",
    javascript: "JavaScript",
    typescript: "TypeScript",
    csharp: "C#",
    c: "C",
    go: "Go",
    rust: "Rust",
    kotlin: "Kotlin",
    swift: "Swift",
    ruby: "Ruby",
    php: "PHP",
    scala: "Scala",
    dart: "Dart",
    sql: "MySQL",
  };

  function getSlugFromUrl(urlStr) {
    try {
      const url = new URL(urlStr || (typeof location !== "undefined" ? location.href : ""));
      const match = url.pathname.match(/^\/problems\/([^/?#]+)/);
      return match ? match[1].toLowerCase() : null;
    } catch (_) {
      return null;
    }
  }

  function isProblemPage(urlStr) {
    return Boolean(getSlugFromUrl(urlStr));
  }

  function slugToTitle(slug) {
    if (!slug) return "";
    return slug
      .split("-")
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  }

  function extractTitle(slug) {
    const selectors = [
      '[data-cy="question-title"]',
      ".text-title-large a",
      ".text-title-large",
      `a[href^="/problems/${slug || ""}"]`,
    ];
    for (const sel of selectors) {
      if (!sel || sel.endsWith('/problems/"]')) continue;
      const el = document.querySelector(sel);
      if (el && el.innerText && el.innerText.trim()) {
        const text = el.innerText.trim().split("\n")[0].trim();
        if (text.length > 0 && text.length < 180) return text;
      }
    }
    return slugToTitle(slug);
  }

  function normalizeDifficultyText(raw) {
    const t = String(raw || "").trim().toLowerCase();
    if (t === "easy") return "Easy";
    if (t === "medium") return "Medium";
    if (t === "hard") return "Hard";
    return "";
  }

  function isExcludedContainer(el) {
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(
      el.closest('aside, [role="dialog"], [role="listbox"], nav, footer, .next-problem-list'),
    );
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.offsetParent === null && typeof getComputedStyle === "function") {
      try {
        if (getComputedStyle(el).position !== "fixed") return false;
      } catch (_) {
        // ignore
      }
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  }

  function extractDifficultyFromNextData(slug) {
    if (!slug || typeof document === "undefined") return "";
    const script = document.getElementById("__NEXT_DATA__");
    if (!script || !script.textContent) return "";
    try {
      const data = JSON.parse(script.textContent);
      // Recursively search bounded depth for question object matching current slug
      const stack = [{ node: data, depth: 0 }];
      const seen = new Set();
      while (stack.length > 0) {
        const { node, depth } = stack.pop();
        if (!node || typeof node !== "object" || depth > 12 || seen.has(node)) continue;
        seen.add(node);
        if (
          node.titleSlug &&
          String(node.titleSlug).toLowerCase() === slug &&
          node.difficulty
        ) {
          const norm = normalizeDifficultyText(node.difficulty);
          if (norm) return norm;
        }
        const vals = Array.isArray(node) ? node : Object.values(node);
        for (const v of vals) {
          if (v && typeof v === "object") stack.push({ node: v, depth: depth + 1 });
        }
      }
    } catch (_) {
      // Malformed or unavailable __NEXT_DATA__
    }
    return "";
  }

  function findTitleElement(slug) {
    const selectors = [
      '[data-cy="question-title"]',
      ".text-title-large a",
      ".text-title-large",
      slug ? `a[href^="/problems/${slug}"]` : "",
    ].filter(Boolean);
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && (el.innerText || "").trim() && isElementVisible(el)) return el;
    }
    return null;
  }

  function extractDifficulty(slug) {
    // 1. Scope strictly to the current problem's own header block around the title element.
    //    This avoids matching Similar Questions, sidebar problem lists, or collapsed drawers.
    const titleEl = findTitleElement(slug);
    if (titleEl) {
      let container = titleEl.parentElement;
      for (let depth = 0; container && depth < 5; depth++, container = container.parentElement) {
        // Stop walking if container starts encompassing multiple different problem links
        const probLinks = container.querySelectorAll
          ? container.querySelectorAll('a[href^="/problems/"]')
          : [];
        const distinctSlugs = new Set();
        for (const a of probLinks) {
          const href = (a.getAttribute && a.getAttribute("href")) || "";
          const m = href.match(/^\/problems\/([^/?#]+)/);
          if (m) distinctSlugs.add(m[1].toLowerCase());
        }
        if (distinctSlugs.size > 1) break;

        // First look for explicit semantic difficulty classes inside this header container
        const semantic = container.querySelectorAll
          ? container.querySelectorAll(
              ".text-difficulty-easy, .text-difficulty-medium, .text-difficulty-hard",
            )
          : [];
        for (const el of semantic) {
          if (!isElementVisible(el) || isExcludedContainer(el)) continue;
          const norm = normalizeDifficultyText(el.innerText || el.textContent);
          if (norm) return norm;
        }

        // Next look for exact Easy/Medium/Hard leaf badge text inside this header container
        const badges = container.querySelectorAll
          ? container.querySelectorAll("div, span")
          : [];
        for (const el of badges) {
          if (el.children && el.children.length > 0) continue;
          if (!isElementVisible(el) || isExcludedContainer(el)) continue;
          const norm = normalizeDifficultyText(el.innerText || el.textContent);
          if (norm) return norm;
        }
      }
    }

    // 2. Next.js embedded question metadata matching exact current titleSlug
    const nextDataDiff = extractDifficultyFromNextData(slug);
    if (nextDataDiff) return nextDataDiff;

    // 3. Fallback: visible semantic difficulty badge nearest the top of the problem pane
    const semanticEls = document.querySelectorAll(
      ".text-difficulty-easy, .text-difficulty-medium, .text-difficulty-hard",
    );
    const matches = [];
    for (const el of semanticEls) {
      if (!isElementVisible(el) || isExcludedContainer(el)) continue;
      const norm = normalizeDifficultyText(el.innerText || el.textContent);
      if (!norm) continue;
      const top = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect().top : 0;
      if (top >= 0 && top < 340) {
        matches.push({ diff: norm, top });
      }
    }
    if (matches.length > 0) {
      matches.sort((a, b) => a.top - b.top);
      return matches[0].diff;
    }

    // Never guess or default to Easy when detection fails
    return "";
  }

  function splitDescriptionAndConstraints(rawText) {
    const text = String(rawText || "").replace(/\u00a0/g, " ").trim();
    if (!text) return { description: "", constraints: "" };
    const idx = text.search(/\n\s*Constraints\s*:?\s*\n/i);
    if (idx === -1) return { description: text, constraints: "" };
    const description = text.slice(0, idx).trim();
    const after = text
      .slice(idx)
      .replace(/^\s*\n?\s*Constraints\s*:?\s*\n/i, "")
      .trim();
    // Trim trailing follow-up/seen-this metadata if present
    const endIdx = after.search(/\n\s*(Follow[- ]?up\s*:|Accepted\b|Submissions\b|Seen this question)/i);
    const constraints = endIdx === -1 ? after : after.slice(0, endIdx).trim();
    return { description, constraints };
  }

  function extractDescription() {
    const selectors = [
      '[data-track-load="description_content"]',
      '[data-cy="question-content"]',
      ".elfjS",
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.innerText && el.innerText.trim().length > 20) {
        return splitDescriptionAndConstraints(el.innerText);
      }
    }
    return { description: "", constraints: "" };
  }

  function extractLanguage() {
    // 1. Check LeetCode editor toolbar buttons
    const buttons = document.querySelectorAll(
      'button[id^="headlessui-listbox-button"], button[aria-haspopup="listbox"], button[aria-haspopup="menu"]',
    );
    for (const btn of buttons) {
      const text = (btn.innerText || "").trim().split("\n")[0].trim();
      if (KNOWN_LANGUAGES.includes(text)) {
        return text;
      }
    }

    // 2. Fallback: Monaco editor data-mode-id attribute
    const monaco = document.querySelector(".monaco-editor [data-mode-id]");
    if (monaco) {
      const modeId = (monaco.getAttribute("data-mode-id") || "").toLowerCase();
      if (MODE_ID_TO_LANG[modeId]) return MODE_ID_TO_LANG[modeId];
    }

    // 3. Fallback: scan editor toolbar area for exact language labels
    const editorArea = document.querySelector("#editor, [data-track-load='code_editor']");
    if (editorArea) {
      const areaBtns = editorArea.querySelectorAll("button");
      for (const btn of areaBtns) {
        const text = (btn.innerText || "").trim();
        if (KNOWN_LANGUAGES.includes(text)) return text;
      }
    }

    return "";
  }

  function extractCode() {
    // 1. Monaco editor: sort .view-line elements by their CSS `top` offset so code isn't scrambled
    const linesContainer = document.querySelector(".monaco-editor .view-lines");
    if (linesContainer) {
      const lineNodes = Array.from(linesContainer.querySelectorAll(".view-line"));
      if (lineNodes.length > 0) {
        lineNodes.sort((a, b) => {
          const topA = parseFloat(a.style.top) || 0;
          const topB = parseFloat(b.style.top) || 0;
          return topA - topB;
        });
        const code = lineNodes
          .map((node) => (node.textContent || "").replace(/\u00a0/g, " "))
          .join("\n");

        // Detect potential Monaco virtualization (tall scrollable height vs visible lines)
        const scrollable = linesContainer.closest(".lines-content");
        const scrollHeight = scrollable ? parseFloat(scrollable.style.height) || 0 : 0;
        const isPartial = scrollHeight > 0 && scrollHeight > lineNodes.length * 24 + 120;
        return { code: code.trimEnd(), isPartial, source: "monaco" };
      }
    }

    // 2. CodeMirror fallback
    const cmLines = document.querySelectorAll(".CodeMirror-line");
    if (cmLines.length > 0) {
      const code = Array.from(cmLines)
        .map((n) => (n.textContent || "").replace(/\u200b/g, ""))
        .join("\n");
      return { code: code.trimEnd(), isPartial: false, source: "codemirror" };
    }

    // 3. Textarea fallback
    const textarea = document.querySelector('textarea[data-cy="code-editor"], textarea.inputarea');
    if (textarea && textarea.value) {
      return { code: textarea.value.trimEnd(), isPartial: false, source: "textarea" };
    }

    return { code: "", isPartial: false, source: "none" };
  }

  /**
   * Attempts to capture visible compile/runtime errors or failed test case details
   * from LeetCode's Test Result panel (when open) to prefill Smart Debugger.
   */
  function extractDebugInfo() {
    let errorOutput = "";
    const errSelectors = [
      '[data-e2e-locator="console-result"] pre',
      ".font-menlo.whitespace-pre-wrap.break-all",
      ".text-red-s pre, .text-red-60 pre",
    ];
    for (const sel of errSelectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        const t = (el.innerText || "").trim();
        if (t && t.length > 5 && /error|exception|runtime|exceeded|line \d|overflow/i.test(t)) {
          errorOutput = t.slice(0, 1500);
          break;
        }
      }
      if (errorOutput) break;
    }

    let failedTestCase = "";
    let actualOutput = "";
    let expectedOutput = "";

    const resultPanel = document.querySelector('[data-e2e-locator="console-result"], #console-result');
    if (resultPanel) {
      const panelText = (resultPanel.innerText || "").trim();
      const inputMatch = panelText.match(/Input\s*\n+([\s\S]*?)(?:\n+(?:Output|Stdout|Expected)\b|$)/i);
      const outputMatch = panelText.match(/\nOutput\s*\n+([\s\S]*?)(?:\n+(?:Expected|Stdout)\b|$)/i);
      const expectedMatch = panelText.match(/\nExpected\s*\n+([\s\S]*?)(?:\n+(?:Stdout|Runtime|Memory)\b|$)/i);
      if (inputMatch) failedTestCase = inputMatch[1].trim().slice(0, 500);
      if (outputMatch) actualOutput = outputMatch[1].trim().slice(0, 500);
      if (expectedMatch) expectedOutput = expectedMatch[1].trim().slice(0, 500);
    }

    return { errorOutput, failedTestCase, actualOutput, expectedOutput };
  }

  /**
   * Reliably detects an explicit "Accepted" submission verdict in LeetCode's result panel.
   * Never guesses from generic "Accepted" stats text or page loads.
   */
  function detectAcceptedSubmission() {
    if (typeof document === "undefined") return false;
    const resultEl = document.querySelector('[data-e2e-locator="submission-result"]');
    if (!resultEl) return false;
    if (!isElementVisible(resultEl)) return false;
    const text = String(resultEl.innerText || resultEl.textContent || "").trim();
    return /^accepted$/i.test(text);
  }

  /**
   * Extracts official DSA topic tags for the current problem from __NEXT_DATA__
   * (matching exact titleSlug) or visible /tag/ links scoped out of sidebars/nav.
   */
  function extractTopics(slug) {
    if (typeof document === "undefined") return [];
    const out = [];
    const seen = new Set();
    const add = (raw) => {
      const name = String(raw || "").trim();
      if (!name || name.length > 48) return;
      const k = name.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(name);
    };

    if (slug) {
      const script = document.getElementById("__NEXT_DATA__");
      if (script && script.textContent) {
        try {
          const data = JSON.parse(script.textContent);
          const stack = [{ node: data, depth: 0 }];
          const visited = new Set();
          while (stack.length > 0) {
            const { node, depth } = stack.pop();
            if (!node || typeof node !== "object" || depth > 12 || visited.has(node)) continue;
            visited.add(node);
            if (
              node.titleSlug &&
              String(node.titleSlug).toLowerCase() === slug &&
              Array.isArray(node.topicTags)
            ) {
              for (const tag of node.topicTags) {
                if (tag && tag.name) add(tag.name);
              }
              break;
            }
            const vals = Array.isArray(node) ? node : Object.values(node);
            for (const v of vals) {
              if (v && typeof v === "object") stack.push({ node: v, depth: depth + 1 });
            }
          }
        } catch (_) {
          // Ignore malformed __NEXT_DATA__
        }
      }
    }

    if (out.length === 0) {
      const tagLinks = document.querySelectorAll('a[href^="/tag/"]');
      for (const a of tagLinks) {
        if (isExcludedContainer(a) || !isElementVisible(a)) continue;
        add(a.innerText || a.textContent);
        if (out.length >= 10) break;
      }
    }

    return out.slice(0, 10);
  }

  function extractProblemContext(preferredLanguage) {
    const slug = getSlugFromUrl();
    if (!slug) return null;

    const title = extractTitle(slug);
    const difficulty = extractDifficulty(slug);
    const { description, constraints } = extractDescription();
    const detectedLang = extractLanguage();
    const language = detectedLang || preferredLanguage || "C++";
    const { code, isPartial, source: codeSource } = extractCode();
    const topics = extractTopics(slug);

    const missing = [];
    if (!title) missing.push("title");
    if (!description) missing.push("description");
    if (!difficulty) missing.push("difficulty");
    if (!code) missing.push("code");

    return {
      slug,
      url: typeof location !== "undefined" ? location.href : "",
      title,
      difficulty: difficulty || "",
      topics,
      description,
      constraints,
      language,
      detectedLanguage: detectedLang,
      code,
      isCodePartial: isPartial,
      codeSource,
      missing,
      isComplete: Boolean(title && description),
      extractedAt: Date.now(),
    };
  }

  LeetAI.extractor = {
    KNOWN_LANGUAGES,
    getSlugFromUrl,
    isProblemPage,
    slugToTitle,
    extractDifficulty,
    extractTopics,
    detectAcceptedSubmission,
    splitDescriptionAndConstraints,
    extractDebugInfo,
    extractProblemContext,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.extractor;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
