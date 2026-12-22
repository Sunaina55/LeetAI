# LeetAI — Coding Mentor & Interview Prep

**LeetAI** is a Manifest V3 Chrome extension that adds a collapsible, resizable AI coding mentor sidebar to LeetCode problem pages — with a charcoal & golden-orange (`#FFA116`) theme, isolated Shadow DOM styling, persistent practice timers, mock interviews, and real progress tracking.

> **Branch note:** The original v1 extension is preserved untouched on `main`. LeetAI v2+ lives on `leetai-v2`.

---

## Simple Setup

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this repository folder.
3. Open any LeetCode problem page (e.g., `https://leetcode.com/problems/two-sum/`).
4. Click the glowing **LeetAI** button (bottom right) or the toolbar icon.
5. Open **Settings → API Connections**, paste a free **Google Gemini** and/or **Groq** API key (or optionally **OpenAI** with explicit paid API consent), and click **Save & Connect**.

LeetAI validates your keys automatically and handles everything else behind the scenes — no model names, routing dropdowns, or fallback toggles required.

---

## How Automatic Routing Works (Internal)

LeetAI maintains a centralized, deterministic routing registry in [shared/constants.js](shared/constants.js) and [shared/model-router.js](shared/model-router.js) — **never** spending an extra LLM call just to pick a model:

- **One provider configured:** automatically routes all tasks through that provider's best suitable models.
- **Both Gemini & Groq configured:** automatically routes hints, debugging, chat, and interviews to Gemini; code reviews and Copy with Main to Groq `openai/gpt-oss-120b`; fast next steps to Groq `openai/gpt-oss-20b`; test case generation to Groq `qwen/qwen3.8-27b`.
- **Optional OpenAI (paid):** strictly excluded unless a key is saved **and** you explicitly check the paid API consent box in Settings.
- **Automatic fallback & cooldowns:** temporarily skips unavailable or repeatedly failing models and falls back seamlessly to the next healthy configured option.
- **Zero-re-entry migration:** existing API keys from older settings schemas (and optional local gitignored `config.js`) migrate automatically.

---

## Mentor Features

- **Progressive Hints (1–4)** — Reveals one level at a time (Observation → Direction → DS/Algorithm → Implementation guidance).
- **Next Step** — Inspects your code and gives 1–3 concise sentences for the immediate next logical step.
- **Analyze Code** — Checks correctness, edge cases, exact Time & Space complexity; distinguishes *incomplete* vs *incorrect*; honestly confirms optimal code.
- **Smart Debugger** — Prefills visible LeetCode errors/failed test cases (or accepts manual paste); explains root cause without claiming code execution.
- **Test Case Generator** — Diverse constraint-grounded test cases with purpose and `[Unverified]` flags when uncertain.
- **Copy with Main** — Preserves your existing C++ algorithm, adds headers/helpers/`int main()`, strips Markdown fences, copies to clipboard.
- **Context-aware Chat** — Problem-specific history, concise default, prompt-injection data boundaries.
- **Practice Modes & Timers** — Learning, Timed Practice, Interview Mode, Independent Mode, auto-detected difficulty timers (15m/30m/45m), persistent timestamps & timeout notifications.
- **Progress Tracking** — Real session stats, streak, filters, JSON export, and confirm-protected clear.

---

## Running Tests & Live Benchmark

```bash
# Automated unit tests
node --test tests/core.test.js tests/phase2.test.js

# Live Easy/Medium/Hard benchmark (reads env vars or local gitignored config.js)
node scripts/benchmark.js
```

---

## Notes
- LeetAI does not automate LeetCode submissions.
- Never commit `config.js` with real API keys.
- Not affiliated with or endorsed by LeetCode.
