(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  class ProviderError extends Error {
    constructor(message, opts = {}) {
      super(message);
      this.name = "ProviderError";
      this.code = opts.code || "UNKNOWN"; // NO_KEY | AUTH | MODEL_NOT_FOUND | RATE_LIMIT | TIMEOUT | NETWORK | EMPTY_RESPONSE | SERVER | BAD_REQUEST | ABORTED
      this.status = opts.status || 0;
      this.retryable = Boolean(opts.retryable);
      this.provider = opts.provider || "";
      this.model = opts.model || "";
      this.retryAfterMs = Number(opts.retryAfterMs) || 0;
      this.userMessage = opts.userMessage || message;
    }
  }

  function parseRetryAfterMs(headers) {
    if (!headers || typeof headers.get !== "function") return 0;
    const raw = headers.get("retry-after");
    if (!raw) return 0;
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(8000, Math.round(sec * 1000));
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) {
      const delta = dateMs - Date.now();
      return delta > 0 ? Math.min(8000, delta) : 0;
    }
    return 0;
  }

  function extractApiErrorMessage(payload) {
    if (!payload || typeof payload !== "object") return "";
    if (payload.error && typeof payload.error === "object" && payload.error.message) {
      return String(payload.error.message);
    }
    if (typeof payload.error === "string") return payload.error;
    if (payload.message) return String(payload.message);
    return "";
  }

  function normalizeHttpError({ status, payload, headers, provider, providerLabel, model }) {
    const rawMsg = extractApiErrorMessage(payload).slice(0, 220);
    const retryAfterMs = parseRetryAfterMs(headers);

    if (status === 401 || status === 403) {
      const msg = `${providerLabel} rejected the API key or permissions. Verify your ${providerLabel} key in Settings.`;
      return new ProviderError(msg, {
        code: "AUTH",
        status,
        retryable: false,
        provider,
        model,
        userMessage: msg,
      });
    }

    if (status === 404) {
      const msg = `Model "${model}" is unavailable on ${providerLabel}.`;
      return new ProviderError(msg, {
        code: "MODEL_NOT_FOUND",
        status,
        retryable: false,
        provider,
        model,
        userMessage: msg,
      });
    }

    if (status === 429) {
      const msg = `${providerLabel} rate limit reached. Switching to backup if available.`;
      return new ProviderError(msg, {
        code: "RATE_LIMIT",
        status,
        retryable: true,
        provider,
        model,
        retryAfterMs,
        userMessage: msg,
      });
    }

    if (status === 400) {
      const lower = rawMsg.toLowerCase();
      const isModelIssue =
        lower.includes("decommissioned") ||
        lower.includes("deprecated") ||
        (lower.includes("model") && lower.includes("not found"));
      const msg = isModelIssue
        ? `Model "${model}" is deprecated or unsupported on ${providerLabel}.`
        : `${providerLabel} rejected the request.${rawMsg ? ` ${rawMsg}` : ""}`;
      return new ProviderError(msg, {
        code: isModelIssue ? "MODEL_NOT_FOUND" : "BAD_REQUEST",
        status,
        retryable: false,
        provider,
        model,
        userMessage: msg,
      });
    }

    if (status >= 500) {
      const msg = `${providerLabel} is temporarily unavailable (HTTP ${status}).`;
      return new ProviderError(msg, {
        code: "SERVER",
        status,
        retryable: true,
        provider,
        model,
        userMessage: msg,
      });
    }

    const msg = `${providerLabel} request failed (HTTP ${status}).${rawMsg ? ` ${rawMsg}` : ""}`;
    return new ProviderError(msg, {
      code: "UNKNOWN",
      status,
      retryable: false,
      provider,
      model,
      userMessage: msg,
    });
  }

  function stripCodeFences(text) {
    const trimmed = String(text || "").trim();
    const m = trimmed.match(/^```[a-zA-Z0-9_+#-]*\n([\s\S]*?)\n?```$/);
    return m ? m[1].trim() : trimmed;
  }

  function stripThinkingBlocks(text) {
    return String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  }

  /**
   * Incremental streaming filter that hides `<think>...</think>` scratchpad blocks
   * in real time so thinking models never flash internal tokens into the UI.
   */
  function createThinkFilter() {
    let buffer = "";
    let insideThink = false;

    return {
      push(chunk) {
        if (!chunk) return "";
        buffer += chunk;
        let out = "";

        while (buffer.length > 0) {
          if (insideThink) {
            const closeIdx = buffer.toLowerCase().indexOf("</think>");
            if (closeIdx === -1) {
              // Keep trailing tail in case closing tag is split across chunks
              if (buffer.length > 10) buffer = buffer.slice(-10);
              break;
            }
            buffer = buffer.slice(closeIdx + 8);
            insideThink = false;
          } else {
            const openIdx = buffer.toLowerCase().indexOf("<think>");
            if (openIdx === -1) {
              // Hold back possible partial "<think" prefix across chunks
              const lastLt = buffer.lastIndexOf("<");
              if (lastLt !== -1 && buffer.length - lastLt < 8 && "<think>".startsWith(buffer.slice(lastLt).toLowerCase())) {
                out += buffer.slice(0, lastLt);
                buffer = buffer.slice(lastLt);
              } else {
                out += buffer;
                buffer = "";
              }
              break;
            }
            out += buffer.slice(0, openIdx);
            buffer = buffer.slice(openIdx + 7);
            insideThink = true;
          }
        }
        return out;
      },
      flush() {
        const rest = insideThink ? "" : buffer;
        buffer = "";
        insideThink = false;
        return rest;
      },
    };
  }

  /**
   * Links an optional external AbortSignal (Stop Generating) with an internal timeout timer.
   */
  function createLinkedAbort(externalSignal, timeoutMs) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timedOut = false;

    const onExternalAbort = () => {
      if (controller && !controller.signal.aborted) {
        controller.abort();
      }
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else if (typeof externalSignal.addEventListener === "function") {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (!controller.signal.aborted) controller.abort();
          }, timeoutMs)
        : null;

    return {
      signal: controller ? controller.signal : undefined,
      wasTimedOut: () => timedOut,
      wasExternallyAborted: () => Boolean(externalSignal && externalSignal.aborted),
      cleanup: () => {
        if (timer) clearTimeout(timer);
        if (externalSignal && typeof externalSignal.removeEventListener === "function") {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      },
    };
  }

  async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, provider, providerLabel, model, externalSignal) {
    const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);
    if (!doFetch) {
      throw new ProviderError("Fetch API is not available in this environment.", {
        code: "NETWORK",
        retryable: false,
        provider,
        model,
      });
    }

    const linked = createLinkedAbort(externalSignal, timeoutMs);
    try {
      return await doFetch(url, {
        ...init,
        signal: linked.signal,
      });
    } catch (err) {
      if (linked.wasExternallyAborted()) {
        throw new ProviderError("Generation stopped by user.", {
          code: "ABORTED",
          retryable: false,
          provider,
          model,
          userMessage: "Generation stopped.",
        });
      }
      if (linked.wasTimedOut() || (err && err.name === "AbortError")) {
        const msg = `${providerLabel} timed out after ${Math.round(timeoutMs / 1000)}s.`;
        throw new ProviderError(msg, {
          code: "TIMEOUT",
          retryable: true,
          provider,
          model,
          userMessage: msg,
        });
      }
      const msg = `Network error reaching ${providerLabel}. Check your internet connection.`;
      throw new ProviderError(msg, {
        code: "NETWORK",
        retryable: true,
        provider,
        model,
        userMessage: msg,
      });
    } finally {
      linked.cleanup();
    }
  }

  /**
   * Parses Server-Sent Events (`data: ...`) from a Fetch Response ReadableStream.
   * Invokes `onData(rawPayloadString)` for each non-[DONE] event.
   */
  async function consumeSSEStream(response, onData, externalSignal) {
    if (!response.body || typeof response.body.getReader !== "function") {
      throw new Error("Streaming body unavailable");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    if (externalSignal && typeof externalSignal.addEventListener === "function") {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      while (true) {
        if (externalSignal && externalSignal.aborted) {
          await reader.cancel().catch(() => {});
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(":")) continue;
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          onData(payload);
        }
      }
      // Flush trailing line if stream ended without newline
      const tail = buffer.trim();
      if (tail.startsWith("data:")) {
        const payload = tail.slice(5).trim();
        if (payload && payload !== "[DONE]") onData(payload);
      }
    } finally {
      if (externalSignal && typeof externalSignal.removeEventListener === "function") {
        externalSignal.removeEventListener("abort", onAbort);
      }
    }
  }

  LeetAI.providerErrors = {
    ProviderError,
    parseRetryAfterMs,
    extractApiErrorMessage,
    normalizeHttpError,
    stripCodeFences,
    stripThinkingBlocks,
    createThinkFilter,
    fetchWithTimeout,
    consumeSSEStream,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.providerErrors;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
