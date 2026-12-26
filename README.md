# LeetAI - AI Coding Mentor & Interview Simulator

A **Manifest V3 Chrome extension** that embeds an AI coding mentor, voice-enabled mock interviewer, and progress tracker directly inside LeetCode problem pages — built with zero external build tools, Shadow DOM isolation, and deterministic multi-model routing.

---

## Tech Stack

![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-FFA116?style=flat-square&logo=googlechrome&logoColor=171717)
![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-1d232a?style=flat-square&logo=javascript&logoColor=FFA116)
![Shadow DOM](https://img.shields.io/badge/UI-Shadow%20DOM%20%2B%20CSS-1d232a?style=flat-square)
![Gemini](https://img.shields.io/badge/LLM-Google%20Gemini-1d232a?style=flat-square&logo=googlegemini&logoColor=FFA116)
![Groq](https://img.shields.io/badge/LLM%20%2B%20STT-Groq%20%26%20Whisper-1d232a?style=flat-square)
![Node Test](https://img.shields.io/badge/Tests-70%2F70%20Passing-2ea043?style=flat-square&logo=nodedotjs&logoColor=white)
[![License](https://img.shields.io/badge/License-MIT-2ea043?style=flat-square)](LICENSE)


---

## Key Features

### AI Coding Mentor

- **Approach-Based Hints:** Structured `Possible Topics`, `Brute Force`, `Better`, and `Optimal` hints with compact topic tags and plain-text complexity badges.
- **Next Step & Code Analysis:** Targeted 1–2 sentence guidance, correctness/complexity reviews, and automatic capture of visible LeetCode errors or failed test cases.
- **Test Cases & Copy with Main:** Constraint-grounded edge cases and runnable C++ wrappers preserving the user's solution.
- **Context-Aware Chat:** SSE token streaming with a **Stop** button, syntax-highlighted Markdown, safe LaTeX-to-text conversion, and prompt-injection data boundaries.
- **Closed by Default:** Shows only the floating **LeetAI** button on new problem pages and always opens to the **Mentor** tab.

### Multi-Model AI Integration

- **Deterministic Routing:** Routes tasks internally across **Google Gemini** and **Groq** (plus optional consent-gated **OpenAI**) with zero extra LLM calls for model selection.
- **Resilience:** Bounded task timeouts, health-based cooldowns, automatic fallback, truncation recovery (`finish_reason` detection), LRU response caching, and live streaming.

### Voice-Based Mock Interviews

- **Natural Turn-Based Flow:** Adaptive SDE interviewer (`Friendly`, `Realistic`, or `Strict`) that asks one follow-up at a time without revealing solutions or forcing rigid stage scripts.
- **Push-to-Talk STT:** Browser `MediaRecorder` transcribed via **Groq Whisper** (`whisper-large-v3-turbo` → `whisper-large-v3` fallback) into an editable draft with instant typed fallback.
- **Independent TTS:** Single speaker/mute icon inside active interviews using free browser `SpeechSynthesis` (defaults to muted).
- **Pause, Resume & Feedback:** Exit confirmation modal (`Continue`, `Save & Resume Later`, `End & Get Feedback`), persistent timer recovery, and a grounded 7-section feedback report.

### Personalized Progress Analytics

- **Clean Overview:** Tracks `Problems Practiced`, `Accepted Solutions` (strict submission verdict detection), `Active Practice Time`, `Completed Interviews`, and Easy/Medium/Hard distribution.
- **Focus Areas:** Surfaces concise evidence-backed suggestions from code analysis and interview feedback; hidden when data is insufficient.
- **Compact Sub-Views:** Clickable **Revision List** (paired with the Mentor star bookmark) and **Interview History** (view conversations, feedback, resume, export, and delete).

---

## System Architecture & Data Flow

```mermaid
flowchart LR
  LC["LeetCode Page"] --> EX["content/extractor.js"]
  EX --> CS["content/content.js\n(Shadow DOM UI, Timer, Voice)"]
  CS --> SH["shared/interview-engine.js\nshared/analytics.js\nshared/markdown.js"]
  CS <--> ST["chrome.storage.local"]
  CS <-->|"Port: leetai-stream\n& runtime messages"| SW["background/service-worker.js\n(Dedup, Cache, Recovery)"]
  SW --> MR["shared/model-router.js"]
  MR --> G["Gemini"]
  MR --> Q["Groq (LLM + Whisper)"]
  MR --> O["OpenAI (Opt-In)"]
```

- All external API requests execute inside `background/service-worker.js` — never in content scripts.
- Untrusted page/user inputs are delimited (`<problem_data>`, `<user_code>`, `<error_output>`) and rendered through an escaping Markdown sanitizer.

---

## Installation & Setup

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this repository folder.
3. Open any LeetCode problem page and click the floating **LeetAI** button.
4. Go to **Settings → API Connections**, add a free key, and click **Save & Connect**:
   - **Google Gemini:** [Google AI Studio](https://aistudio.google.com/app/apikey)
   - **Groq** _(also powers Whisper voice transcription)_: [Groq Console](https://console.groq.com/keys)
   - **OpenAI** _(optional, paid)_: only active when a key is saved **and** paid API consent is checked.

---

## Testing & Reliability

```bash
node --test tests/core.test.js tests/phase2.test.js tests/latency.test.js tests/interview.test.js tests/ui-runtime.test.js tests/analytics.test.js
```

| Check                                             | Result                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------- |
| Automated unit, router, STT & Shadow DOM tests    | **70 / 70 passed** (24 suites, `1.69 s`)                                  |
| Extension integrity & secret scan                 | Passed (CSS braces balanced, 0 missing DOM refs, 0 `eval`/`new Function`) |
| Live Groq timings (`openai/gpt-oss-20b` / `120b`) | Hint `1098 ms` · Interview Turn `778 ms` · Feedback `1311 ms`             |
| Latency optimization benchmark (prior Groq run)   | Avg TTFT `1996 ms` → `778 ms` · Max tail `11931 ms` → `2121 ms`           |

### Privacy & Known Limitations

- **Local-first privacy:** All data lives in `chrome.storage.local`. Raw microphone audio is **never saved**; interview transcripts are stored **only** if `Save transcript locally` is enabled.
- **No auto-submissions:** LeetAI never submits solutions on LeetCode.
- **Manual verification:** Real microphone permissions, live Whisper audio clips, OS `SpeechSynthesis` voices, and live LeetCode DOM changes require testing directly in Chrome.
- **Scope limits:** Voice STT requires a Groq key; very long virtualized Monaco editors may expose only visible lines (`isCodePartial`); legacy v1 root files remain unused while `manifest.json` loads `background/`, `shared/`, `content/`, `popup/`, and `icons/`.

---


## Contributions & Feedback

Contributions, suggestions, and feedback are always welcome!
Feel free to open an issue or submit a pull request to help improve LeetAI.

## Contact

**Sakshi | IIT (BHU) Varanasi**

For queries, feedback, or collaboration, feel free to connect:

- [GitHub](https://github.com/Sunaina55)
- [Email](mailto:sakshi55.dnb@gmail.com)

## License

This project is licensed under the [MIT License](LICENSE).

---