# LeetAI — AI Coding Mentor & Mock Interview Extension

**LeetAI** is a zero-build **Manifest V3** Chrome extension that adds a collapsible, resizable AI coding mentor and technical mock-interview sidebar to LeetCode problem pages. It uses an isolated Shadow DOM with a charcoal & golden-orange (`#FFA116`) theme, deterministic multi-provider routing, persistent timers, push-to-talk voice interviews, and local evidence-based progress analytics.

> **Branch note:** The original v1 extension is preserved untouched on `main`. All current development lives on `leetai-v2`.

---

## Key Features

### Mentor Tab (Default on Open)
- **Floating launcher button:** Opens closed on every newly opened LeetCode problem with only the glowing **LeetAI** button visible; always opens to the **Mentor** tab.
- **Get Hint:** Approach-based hints (`Possible Topics`, `Brute Force`, `Better`, `Optimal` when applicable), 2–3 short bullets per approach, compact topic pills, and side-by-side plain-text `Time` / `Space` badges.
- **Next Step:** Concise 1–2 sentence immediate next logical step based on your current code.
- **Analyze Code:** Correctness, edge cases, exact Time & Space complexity, plus automatic capture of visible LeetCode compile/runtime errors and failed test cases.
- **Test Cases:** Diverse constraint-grounded test cases flagging unverified outputs.
- **Copy with Main:** Preserves your existing C++ solution, wraps it with headers/helpers/`int main()`, strips Markdown fences, and copies to clipboard.
- **Context-Aware Chat:** Streaming responses, **Stop** generating button, safe Markdown & syntax highlighting, copy/regenerate/retry controls, and prompt-injection data boundaries.
- **Revision Bookmark (`☆` / `★`):** Mark the current problem for later revision right from the problem header.
- **Manual Context Override:** Edit title, difficulty, language, description, constraints, or code when automatic extraction is incomplete.

### Interview Tab (Turn-Based Text & Voice Mock Interviews)
- **Setup:** Duration (auto from problem difficulty or custom 5–120 min), interviewer persona (`Friendly`, `Realistic`, `Strict`), programming language, answer mode (`Text` / `Voice Push-to-Talk`), and opt-in **Save transcript locally**.
- **Adaptive Flow:** Natural SDE interviewer conversation that skips/revisits topics organically without rigid stage counters or manual Next Stage buttons; never reveals complete solutions during the interview.
- **Push-to-Talk STT:** Browser `MediaRecorder` (explicit mic permission, 90 s clip limit, 5 MB cap) transcribed via **Groq Whisper** (`whisper-large-v3-turbo` with automatic fallback to `whisper-large-v3`). Transcripts land in an editable textbox before sending, with instant typed fallback if mic/STT fails.
- **Independent Interviewer Voice (TTS):** Single speaker/mute icon inside the active interview header using free browser `SpeechSynthesis` (defaults to **muted**, persists preference, stops immediately when muted, independent of the microphone).
- **Pause, Auto-Save & Resume:** Internal back arrow opens a confirmation modal (`Continue Interview`, `Save & Resume Later`, `End & Get Feedback`). Closing the sidebar or navigating away safely pauses the timer and saves session state. Returning to an unfinished interview shows **Resume Interview** with the exact saved remaining time.
- **Grounded Feedback Report:** 7 concise sections (`Problem Solving & Approach`, `Code Correctness`, `Complexity & Edge Cases`, `Communication`, `Strengths`, `Areas to Improve`, `Recommended Practice Topics`) stating **Insufficient evidence** when data is missing.

### Progress Tab (Local Evidence-Based Analytics)
- **Overview Cards:** Unique problems practiced, **Accepted** solves (only when LeetCode's explicit submission verdict says `Accepted`), completed mock interviews, active practice time, average solve time, and daily active streak. Opening a problem alone never counts as practice.
- **Difficulty & Topic Analytics:** Easy / Medium / Hard distribution plus topic stats extracted from problem metadata and existing AI outputs (`Not enough data` vs `Practicing` vs `Needs Focus`).
- **AI Assistance Tracking:** Counts for `Get Hint`, `Next Step`, `Analyze Code`, `Test Cases`, and `Mentor Chat`, listing problems that used more help (neutral framing).
- **Revision List:** Saved LeetCode problems with direct links, difficulty, topics, notes, complete/undo, and remove controls.
- **Smart Mistake Journal:** Add, edit, resolve, and delete entries; surfaces reviewable suggestions from existing code analysis and interview feedback without auto-saving.
- **Interview History:** View chronological transcripts (when transcript saving was enabled), view feedback reports, resume unfinished sessions, or delete records.
- **Recommendations & Export:** Locally computed recommendations (zero extra API calls) and full JSON export / inline-confirmed clear controls.

---

## Technology Stack

- **Runtime:** Chrome Extension Manifest V3 (zero build step, modular vanilla JavaScript & CSS)
- **UI Isolation:** Shadow DOM (`#leetai-shadow-host`) with scoped dark theme CSS
- **Storage:** `chrome.storage.local` (settings, timers, sessions, interviews, analytics, journal, revisions)
- **AI Providers:** Google Gemini REST API, Groq OpenAI-compatible API (LLM + Whisper STT), optional explicit-consent OpenAI API
- **Speech:** Browser `MediaRecorder` (STT capture) + `SpeechSynthesis` (TTS playback)
- **Tests:** Built-in Node.js test runner (`node:test` + `node:assert/strict`)

---

## Architecture & Data Flow

```mermaid
flowchart LR
  LC["LeetCode Problem Page"] --> EX["content/extractor.js\n(title, difficulty, topics, code, Accepted)"]
  EX --> CS["content/content.js\n(Shadow DOM UI, timer, voice)"]
  CS --> ENG["shared/interview-engine.js\nshared/analytics.js\nshared/markdown.js"]
  CS <--> ST["chrome.storage.local\n(shared/storage.js)"]
  CS <-->|"Port: leetai-stream\n& runtime messages"| SW["background/service-worker.js\n(dedup, cache, truncation recovery)"]
  SW --> MR["shared/model-router.js\n(deterministic routes, cooldowns, fallback)"]
  MR --> G["Gemini Adapter"]
  MR --> Q["Groq Adapter\n(LLM + Whisper STT)"]
  MR --> O["OpenAI Adapter\n(consent-gated)"]
```

- External API requests run exclusively inside [background/service-worker.js](background/service-worker.js) — never in content scripts.
- All prompt inputs from LeetCode pages and user editors are wrapped in explicit data delimiters (`<problem_data>`, `<user_code>`, `<error_output>`, `<user_message>`).
- AI-generated Markdown is escaped and sanitized before rendering inside [shared/markdown.js](shared/markdown.js), with safe plain-text conversion for accidental LaTeX math.

---

## Installation

1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select this repository directory.
3. Navigate to any LeetCode problem page (e.g., `https://leetcode.com/problems/two-sum/`).
4. Click the glowing **LeetAI** button in the bottom-right corner (or the toolbar icon).

### API Key Setup
1. Open **LeetAI → Settings → API Connections**.
2. Paste a free **Google Gemini** and/or **Groq** API key:
   - Gemini: [Google AI Studio](https://aistudio.google.com/app/apikey)
   - Groq: [Groq Console](https://console.groq.com/keys) *(also required for push-to-talk Whisper transcription)*
   - OpenAI *(optional, paid)*: strictly excluded unless you enter a key **and** check the paid API consent box.
3. Click **Save & Connect**. LeetAI validates your keys and handles model routing and fallback internally.

> **Security:** Never commit real API keys. `config.js` and `benchmark-results*.json` are listed in `.gitignore`.

---

## Privacy & Local Storage

- All settings, practice timers, session records, interview summaries, analytics, Mistake Journal entries, and Revision List items are stored locally in `chrome.storage.local`.
- **Raw microphone audio is never persisted.** During push-to-talk recording, audio is sent only to Groq Whisper for transcription and discarded.
- **Interview transcripts are opt-in** (`Save transcript locally`, off by default). When disabled, only session metadata and feedback summaries are stored; full conversation recovery and `View Conversation` require enabling it.
- Users can delete individual interviews, journal entries, revisions, or clear all stored history from the UI.
- LeetAI never automates LeetCode submissions.

---

## Testing & Verification

```bash
# Run all automated tests (unit, provider adapters, router, streaming, interview, analytics, simulated Shadow DOM)
node --test tests/core.test.js tests/phase2.test.js tests/latency.test.js tests/interview.test.js tests/ui-runtime.test.js tests/analytics.test.js

# Syntax check key modules
node --check content/content.js
node --check background/service-worker.js
node --check shared/analytics.js
```

### Verified Automated Results
- **70 / 70 automated tests passed** across 24 suites (`1392.2 ms`, 0 failed) on Node.js v26.12.1.
- **Extension integrity checks passed:** `service-worker.js` `importScripts`, `popup.html` references, CSS brace balance (`content/sidebar.css` 312/312, `popup/popup.css` 40/40), zero duplicate functions, zero missing `qs("#id")` references, zero `eval`/`new Function`, minimal MV3 permissions (`alarms`, `notifications`, `storage`, `tabs`), and clean recursive secret scan.

### Measured Live Groq Timings (Text Interview & Hints)
Measured against live Groq API using the repo's router and local key (no other providers were configured during measurement):
- **Get Hint** (`openai/gpt-oss-20b`): TTFT `864 ms`, total `1098 ms`
- **Interview Start** (`openai/gpt-oss-20b`): TTFT `784 ms`, total `835 ms` (`finish=stop`)
- **Interview Turn** (`openai/gpt-oss-20b`, optimal-first): TTFT `751 ms`, total `778 ms` (`finish=stop`)
- **Interview Feedback** (`openai/gpt-oss-120b`, 7 sections): total `1311 ms` (`finish=stop`)
- Prior Mentor optimization benchmark (saved locally, gitignored): avg TTFT reduced from `1996 ms` → `778 ms`, avg total `1996 ms` → `957 ms`, max tail `11931 ms` → `2121 ms`, cache hits `0–1 ms`.

---

## Known Limitations

- **Live browser & hardware tests** (real microphone permissions, live Groq Whisper audio recording, OS-specific `SpeechSynthesis` voices, and live LeetCode DOM changes after site updates) require manual verification inside Chrome on your device.
- **Monaco virtualization:** On very long files in LeetCode's editor, only visible/rendered DOM lines may be extracted; LeetAI flags `isCodePartial` and offers manual context editing.
- **Accepted detection:** Relies on LeetCode's visible `[data-e2e-locator="submission-result"]` verdict showing exact `"Accepted"` text while the problem tab is open.
- **Voice transcription provider:** Push-to-talk STT currently requires a connected **Groq** API key (Gemini/OpenAI-only setups continue to support full text interviews).
- **Topic metadata:** Relies on LeetCode's embedded `__NEXT_DATA__` / visible `/tag/` links and existing AI responses (`Possible Topics` / `Recommended Practice Topics`); problems opened without metadata show `Not enough data` until topics are available.
- **Legacy v1 root files:** Untouched v1 files remain at the repo root (`content.js`, `content.css`, `popup.*`, `prompt.js`) while `manifest.json` loads exclusively from `background/`, `shared/`, `content/`, `popup/`, and `icons/`.
- **Not affiliated with or endorsed by LeetCode.**
