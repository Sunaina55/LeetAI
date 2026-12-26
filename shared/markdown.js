(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  function escapeHTML(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeUrl(rawUrl) {
    const url = String(rawUrl || "").trim();
    if (/^https?:\/\//i.test(url)) return escapeHTML(url);
    return "";
  }

  const KW_COMMON = new Set([
    "if", "else", "for", "while", "do", "switch", "case", "break", "continue",
    "return", "class", "struct", "public", "private", "protected", "const",
    "static", "virtual", "override", "new", "delete", "try", "catch", "throw",
    "true", "false", "null", "nullptr", "None", "True", "False", "def", "elif",
    "import", "from", "as", "pass", "lambda", "with", "yield", "and", "or",
    "not", "in", "is", "function", "let", "var", "async", "await", "export",
    "default", "extends", "implements", "interface", "enum", "template",
    "typename", "namespace", "using", "sizeof", "auto", "fn", "mut", "pub",
    "impl", "match", "func", "range", "defer", "go", "select", "begin", "end",
  ]);

  const KW_TYPES = new Set([
    "int", "long", "short", "char", "float", "double", "bool", "boolean",
    "void", "string", "String", "vector", "unordered_map", "unordered_set",
    "map", "set", "pair", "queue", "stack", "deque", "priority_queue",
    "ListNode", "TreeNode", "size_t", "uint32_t", "int64_t", "list", "dict",
    "tuple", "Array", "Map", "Set", "Object", "number", "usize", "i32", "i64",
    "std", "cout", "cin", "endl", "Math", "Integer", "List", "HashMap", "HashSet",
  ]);

  function highlightCode(rawCode, lang) {
    const code = String(rawCode || "");
    const isPy = /^(py|python|python3)$/i.test(lang || "");
    const isSql = /^sql$/i.test(lang || "");
    // Tokenize on raw text, then escape every emitted token so zero XSS is possible.
    const pattern = isPy
      ? /(#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g
      : isSql
        ? /(--[^\n]*|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g
        : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|^\s*#\s*[a-zA-Z]+[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/gm;

    let out = "";
    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(code)) !== null) {
      if (match.index > lastIndex) {
        out += escapeHTML(code.slice(lastIndex, match.index));
      }
      const token = match[0];
      const escaped = escapeHTML(token);

      if (
        (isPy && token.startsWith("#")) ||
        (isSql && token.startsWith("--")) ||
        (!isPy && !isSql && (token.startsWith("//") || token.startsWith("/*")))
      ) {
        out += `<span class="tok-com">${escaped}</span>`;
      } else if (!isPy && !isSql && /^\s*#\s*[a-zA-Z]+/.test(token)) {
        out += `<span class="tok-pre">${escaped}</span>`;
      } else if (
        token.startsWith('"') ||
        token.startsWith("'") ||
        token.startsWith("`")
      ) {
        out += `<span class="tok-str">${escaped}</span>`;
      } else if (/^\d/.test(token)) {
        out += `<span class="tok-num">${escaped}</span>`;
      } else if (KW_TYPES.has(token)) {
        out += `<span class="tok-typ">${escaped}</span>`;
      } else if (KW_COMMON.has(token) || (isSql && KW_COMMON.has(token.toLowerCase()))) {
        out += `<span class="tok-kw">${escaped}</span>`;
      } else {
        out += escaped;
      }
      lastIndex = pattern.lastIndex;
    }
    if (lastIndex < code.length) {
      out += escapeHTML(code.slice(lastIndex));
    }
    return out;
  }

  const SUPERSCRIPTS = {
    "0": "⁰",
    "1": "¹",
    "2": "²",
    "3": "³",
    "4": "⁴",
    "5": "⁵",
    "6": "⁶",
    "7": "⁷",
    "8": "⁸",
    "9": "⁹",
    n: "ⁿ",
    N: "ⁿ",
    k: "ᵏ",
    m: "ᵐ",
  };

  function convertLatexExpr(expr) {
    let s = String(expr || "");
    // Unwrap common LaTeX wrappers
    s = s.replace(/\\mathcal\{O\}/g, "O");
    s = s.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, "$1");
    s = s.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "$1/$2");
    s = s.replace(/\\sqrt\{([^{}]*)\}/g, "√($1)");
    s = s.replace(/\\(?:left|right)\s*/g, "");
    // Operators & symbols
    s = s
      .replace(/\\times\b/g, " × ")
      .replace(/\\cdot\b/g, " · ")
      .replace(/\\leq?\b/g, " ≤ ")
      .replace(/\\geq?\b/g, " ≥ ")
      .replace(/\\neq?\b/g, " ≠ ")
      .replace(/\\approx\b/g, " ≈ ")
      .replace(/\\infty\b/g, "∞")
      .replace(/\\rightarrow\b|\\to\b/g, "→")
      .replace(/\\leftarrow\b/g, "←")
      .replace(/\\pm\b/g, "±")
      .replace(/\\notin\b/g, "∉")
      .replace(/\\in\b/g, "∈")
      .replace(/\\sum\b/g, "∑")
      .replace(/\\prod\b/g, "∏")
      .replace(/\\log\b/g, "log")
      .replace(/\\min\b/g, "min")
      .replace(/\\max\b/g, "max")
      .replace(/\\_/g, "_");
    // Simple exponents -> Unicode superscripts (e.g. n^2 -> n², O(N^{2}) -> O(N²))
    s = s.replace(/\^\{([0-9nNkm])\}/g, (_, ch) => SUPERSCRIPTS[ch] || `^${ch}`);
    s = s.replace(/\^([0-9nNkm])(?![A-Za-z0-9])/g, (_, ch) => SUPERSCRIPTS[ch] || `^${ch}`);
    // Strip stray backslashes before spaces/punctuation
    s = s.replace(/\\([ ,;:!])/g, " ");
    s = s.replace(/\s+/g, " ").trim();
    return s;
  }

  /**
   * Safely converts accidental LaTeX math delimiters in prose into readable plain text
   * WITHOUT touching currency (e.g. $5, $100.50), shell vars ($HOME), or code blocks.
   */
  function normalizeLatexText(rawText) {
    let s = String(rawText || "");
    // Explicit LaTeX delimiters \(...\) and \[...\]
    s = s.replace(/\\\(([^\n]*?)\\\)/g, (_, inner) => convertLatexExpr(inner));
    s = s.replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => convertLatexExpr(inner));
    // Single-dollar inline math ONLY when clearly mathematical (not currency like $100 or $5 and $10)
    s = s.replace(/\$([^$\n]{1,64})\$/g, (full, inner) => {
      const trimmed = inner.trim();
      if (!trimmed) return full;
      // Reject currency/price-like spans (e.g., "$5 to $10" or "$100.00")
      if (/^\d/.test(trimmed) && !/[\\^_=<>]|log\b|O\(/.test(trimmed)) return full;
      // Only convert when it contains unmistakable math/LaTeX markers
      const looksMath =
        /\\[A-Za-z]+/.test(trimmed) ||
        /\bO\s*\(/.test(trimmed) ||
        /[\^_]/.test(trimmed) ||
        /\b(?:log|min|max)\b/.test(trimmed) ||
        /^[A-Za-z]\s*([+\-*/×·≤≥≠=<>]\s*[A-Za-z0-9]+)+$/.test(trimmed);
      if (!looksMath) return full;
      return convertLatexExpr(trimmed);
    });
    return s;
  }

  function renderInline(rawText) {
    // Extract inline code spans first so code, currency, and LaTeX inside backticks are untouched
    const parts = String(rawText || "").split(/(`[^`\n]+`)/g);
    return parts
      .map((part) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
          return `<code class="md-inline-code">${escapeHTML(part.slice(1, -1))}</code>`;
        }
        const cleanMath = normalizeLatexText(part);
        let s = escapeHTML(cleanMath);
        // Safe links: only http/https
        s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
          const decoded = url.replace(/&amp;/g, "&");
          const safe = sanitizeUrl(decoded);
          if (!safe) return label;
          return `<a class="md-link" href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
        });
        // Bold + italic
        s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>");
        // Bold
        s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
        s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
        // Italic
        s = s.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
        // Strikethrough
        s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
        return s;
      })
      .join("");
  }

  function parseComplexityPair(items) {
    if (!Array.isArray(items) || items.length !== 2) return null;
    const tMatch = items[0].match(/^\*{0,2}\s*(Time(?:\s+Complexity)?)\s*:?\s*\*{0,2}\s*:?\s*(.+)$/i);
    const sMatch = items[1].match(/^\*{0,2}\s*(Space(?:\s+Complexity)?)\s*:?\s*\*{0,2}\s*:?\s*(.+)$/i);
    if (!tMatch || !sMatch) return null;
    return [
      { label: "Time", val: tMatch[2].replace(/^\*+|\*+$/g, "").trim() },
      { label: "Space", val: sMatch[2].replace(/^\*+|\*+$/g, "").trim() },
    ];
  }

  function parseInlineComplexityLine(line) {
    const m = line.match(
      /^\*{0,2}\s*Time(?:\s+Complexity)?\s*:?\s*\*{0,2}\s*:?\s*([^|]+)\|\s*\*{0,2}\s*Space(?:\s+Complexity)?\s*:?\s*\*{0,2}\s*:?\s*(.+)$/i,
    );
    if (!m) return null;
    return [
      { label: "Time", val: m[1].trim() },
      { label: "Space", val: m[2].trim() },
    ];
  }

  function renderComplexityBadges(pair) {
    return `<div class="md-complexity-row">${pair
      .map(
        (p) =>
          `<span class="md-cx-badge"><strong>${escapeHTML(p.label)}:</strong> ${renderInline(p.val)}</span>`,
      )
      .join("")}</div>`;
  }

  function renderTopicTags(topics) {
    const clean = topics
      .map((t) => String(t || "").replace(/^\*+|\*+$/g, "").trim())
      .filter(Boolean);
    if (clean.length === 0) return "";
    return `<div class="md-tags">${clean
      .map((t) => `<span class="md-tag">${renderInline(t)}</span>`)
      .join("")}</div>`;
  }

  function renderMarkdown(rawInput) {
    const text = String(rawInput == null ? "" : rawInput).replace(/\r\n/g, "\n");
    if (!text.trim()) return "";

    // Split out fenced code blocks first
    const fenceRegex = /```([a-zA-Z0-9_+#-]*)\n([\s\S]*?)```/g;
    const segments = [];
    let lastIdx = 0;
    let m;
    while ((m = fenceRegex.exec(text)) !== null) {
      if (m.index > lastIdx) {
        segments.push({ type: "text", value: text.slice(lastIdx, m.index) });
      }
      segments.push({
        type: "code",
        lang: (m[1] || "").trim().toLowerCase(),
        value: m[2].replace(/\n$/, ""),
      });
      lastIdx = fenceRegex.lastIndex;
    }
    if (lastIdx < text.length) {
      segments.push({ type: "text", value: text.slice(lastIdx) });
    }

    const htmlParts = [];
    for (const seg of segments) {
      if (seg.type === "code") {
        const langLabel = escapeHTML(seg.lang || "code");
        const highlighted = highlightCode(seg.value, seg.lang);
        const encodedCopy = escapeHTML(seg.value);
        htmlParts.push(
          `<div class="md-code-block" data-code="${encodedCopy}">` +
            `<div class="md-code-header">` +
              `<span class="md-code-lang">${langLabel}</span>` +
              `<button type="button" class="md-copy-btn" data-action="copy-code" aria-label="Copy code">Copy</button>` +
            `</div>` +
            `<pre><code>${highlighted}</code></pre>` +
          `</div>`,
        );
        continue;
      }

      const lines = seg.value.split("\n");
      let i = 0;
      let lastHeading = "";
      while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();

        if (!trimmed) {
          i++;
          continue;
        }

        // Horizontal rule
        if (/^([-*_]){3,}$/.test(trimmed)) {
          htmlParts.push('<hr class="md-hr" />');
          lastHeading = "";
          i++;
          continue;
        }

        // Heading
        const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
        if (headingMatch) {
          const level = headingMatch[1].length;
          lastHeading = headingMatch[2].replace(/\*+/g, "").trim().toLowerCase();
          htmlParts.push(
            `<h${level} class="md-h md-h${level}">${renderInline(headingMatch[2])}</h${level}>`,
          );
          i++;
          continue;
        }

        // Bold-only "Possible Topics:" header line
        const boldTopicsHdr = trimmed.match(/^\*{0,2}\s*Possible Topics\s*:?\s*\*{0,2}\s*:?\s*(.*)$/i);
        if (boldTopicsHdr) {
          lastHeading = "possible topics";
          htmlParts.push(`<h3 class="md-h md-h3">Possible Topics</h3>`);
          if (boldTopicsHdr[1] && boldTopicsHdr[1].trim()) {
            const commaTopics = boldTopicsHdr[1].split(/[,;]/).map((t) => t.trim()).filter(Boolean);
            htmlParts.push(renderTopicTags(commaTopics));
            lastHeading = "";
          }
          i++;
          continue;
        }

        // Blockquote
        if (trimmed.startsWith(">")) {
          const quoteLines = [];
          while (i < lines.length && lines[i].trim().startsWith(">")) {
            quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
            i++;
          }
          htmlParts.push(
            `<blockquote class="md-quote">${quoteLines.map(renderInline).join("<br />")}</blockquote>`,
          );
          continue;
        }

        // Unordered list (supports -, *, •)
        if (/^[-*•]\s+/.test(trimmed)) {
          const items = [];
          while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
            items.push(lines[i].trim().replace(/^[-*•]\s+/, ""));
            i++;
          }

          // Render Possible / Recommended Practice Topics list as compact pill tags
          if (
            lastHeading.includes("possible topic") ||
            lastHeading.includes("practice topic")
          ) {
            const expanded = items.flatMap((it) =>
              it.includes(",") && it.length < 120
                ? it.split(",").map((s) => s.trim()).filter(Boolean)
                : [it],
            );
            htmlParts.push(renderTopicTags(expanded));
            lastHeading = "";
            continue;
          }

          // Pull out trailing Time & Space complexity bullets into compact side-by-side badges
          let cxBadgesHtml = "";
          if (items.length >= 2) {
            const tailPair = parseComplexityPair(items.slice(-2));
            if (tailPair) {
              cxBadgesHtml = renderComplexityBadges(tailPair);
              items.splice(items.length - 2, 2);
            }
          }
          if (!cxBadgesHtml && items.length >= 1) {
            const singlePair = parseInlineComplexityLine(items[items.length - 1]);
            if (singlePair) {
              cxBadgesHtml = renderComplexityBadges(singlePair);
              items.pop();
            }
          }

          if (items.length > 0) {
            htmlParts.push(
              `<ul class="md-ul">${items.map((it) => `<li>${renderInline(it)}</li>`).join("")}</ul>`,
            );
          }
          if (cxBadgesHtml) {
            htmlParts.push(cxBadgesHtml);
          }
          continue;
        }

        // Ordered list
        if (/^\d+[.)]\s+/.test(trimmed)) {
          const items = [];
          while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
            items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ""));
            i++;
          }
          htmlParts.push(
            `<ol class="md-ol">${items.map((it) => `<li>${renderInline(it)}</li>`).join("")}</ol>`,
          );
          continue;
        }

        // Simple pipe table
        if (
          trimmed.includes("|") &&
          i + 1 < lines.length &&
          /^\|?[\s:-]+\|[\s|:-]+\|?$/.test(lines[i + 1].trim())
        ) {
          const parseRow = (r) =>
            r
              .trim()
              .replace(/^\||\|$/g, "")
              .split("|")
              .map((c) => c.trim());
          const headers = parseRow(line);
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].trim().includes("|")) {
            rows.push(parseRow(lines[i]));
            i++;
          }
          htmlParts.push(
            `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headers
              .map((h) => `<th>${renderInline(h)}</th>`)
              .join("")}</tr></thead><tbody>${rows
              .map(
                (r) =>
                  `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`,
              )
              .join("")}</tbody></table></div>`,
          );
          continue;
        }

        // Standalone inline "Time: ... | Space: ..." line -> compact badges
        const standalonePair = parseInlineComplexityLine(trimmed);
        if (standalonePair) {
          htmlParts.push(renderComplexityBadges(standalonePair));
          i++;
          continue;
        }

        // Paragraph
        const pLines = [];
        while (
          i < lines.length &&
          lines[i].trim() &&
          !/^(#{1,4}\s+|[-*•]\s+|\d+[.)]\s+|>\s?|([-*_]){3,}$)/.test(lines[i].trim())
        ) {
          pLines.push(lines[i]);
          i++;
        }
        if (lastHeading.includes("possible topic") && pLines.length === 1 && pLines[0].includes(",")) {
          htmlParts.push(renderTopicTags(pLines[0].split(",")));
          lastHeading = "";
        } else {
          htmlParts.push(
            `<p class="md-p">${pLines.map(renderInline).join("<br />")}</p>`,
          );
        }
      }
    }

    return htmlParts.join("");
  }

  LeetAI.markdown = {
    escapeHTML,
    sanitizeUrl,
    convertLatexExpr,
    normalizeLatexText,
    highlightCode,
    renderInline,
    renderMarkdown,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.markdown;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
