(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const constants =
    LeetAI.constants ||
    (typeof require === "function" ? require("./constants.js") : null);
  const errors =
    LeetAI.providerErrors ||
    (typeof require === "function" ? require("./providers/errors.js") : null);

  // In-memory model health tracker (circuit breaker for temporarily failing/unavailable models)
  const modelHealth = new Map(); // key: "provider::model" -> { fails, cooldownUntil, lastErrorCode }

  function healthKey(provider, model) {
    return `${provider}::${model}`;
  }

  function recordModelSuccess(provider, model) {
    modelHealth.delete(healthKey(provider, model));
  }

  function recordModelFailure(provider, model, errorCode, retryAfterMs, nowMs) {
    if (errorCode === "ABORTED") return; // Never penalize model for user pressing Stop
    const now = nowMs != null ? nowMs : Date.now();
    const key = healthKey(provider, model);
    const prev = modelHealth.get(key) || { fails: 0, cooldownUntil: 0, lastErrorCode: "" };
    const fails = prev.fails + 1;

    let cooldownMs = 0;
    if (errorCode === "MODEL_NOT_FOUND") {
      cooldownMs = 10 * 60 * 1000;
    } else if (errorCode === "AUTH") {
      cooldownMs = 5 * 60 * 1000;
    } else if (errorCode === "RATE_LIMIT") {
      cooldownMs = retryAfterMs > 0 ? Math.max(retryAfterMs, 15000) : 30000;
    } else if (errorCode === "TIMEOUT" || errorCode === "SERVER") {
      cooldownMs = fails >= 2 ? 60000 : 25000;
    } else if (fails >= 2) {
      cooldownMs = 45000;
    }

    modelHealth.set(key, {
      fails,
      cooldownUntil: cooldownMs > 0 ? now + cooldownMs : prev.cooldownUntil,
      lastErrorCode: errorCode || "UNKNOWN",
    });
  }

  function isModelCoolingDown(provider, model, nowMs) {
    const now = nowMs != null ? nowMs : Date.now();
    const entry = modelHealth.get(healthKey(provider, model));
    return Boolean(entry && entry.cooldownUntil > now);
  }

  function resetModelHealth() {
    modelHealth.clear();
  }

  function getModelHealthSnapshot() {
    return Object.fromEntries(modelHealth.entries());
  }

  function getAdapters() {
    if (LeetAI.adapters && LeetAI.adapters.gemini && LeetAI.adapters.groq) {
      return LeetAI.adapters;
    }
    if (typeof require === "function") {
      return {
        gemini: require("./providers/gemini.js"),
        groq: require("./providers/groq.js"),
        openai: require("./providers/openai.js"),
      };
    }
    return LeetAI.adapters || {};
  }

  function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function computeBackoffMs(attempt, baseDelayMs, retryAfterMs) {
    if (retryAfterMs > 0) return Math.min(2000, retryAfterMs);
    const exp = baseDelayMs * Math.pow(2, attempt);
    const jitter = Math.floor(Math.random() * 80);
    return Math.min(1500, exp + jitter);
  }

  /**
   * Builds a deterministic, deduplicated candidate chain for a task.
   * - Level 1-2 hints route to fast responsive models (FAST_HINT_ROUTE).
   * - Level 3-4 hints, debugging, and code analysis use heavier models.
   * - Strictly excludes paid OpenAI unless allowPaidOpenAI === true.
   * - Zero LLM calls are ever made to pick models.
   */
  function buildCandidateChain({ task, hintLevel, providerKeys, allowPaidOpenAI = false, nowMs }) {
    const keys = providerKeys || {};
    const isQuickHint =
      task === "get_hint" && Number(hintLevel || 1) <= 2 && Array.isArray(constants.FAST_HINT_ROUTE);
    const defaults = isQuickHint
      ? constants.FAST_HINT_ROUTE
      : constants.TASK_ROUTES[task] || constants.TASK_ROUTES.chat;

    const eligible = [];
    const seen = new Set();

    const pushIfEligible = (provider, model) => {
      if (!constants.PROVIDERS[provider]) return;
      if (!keys[provider]) return;
      if (constants.PROVIDERS[provider].paid && !allowPaidOpenAI) return;
      if (constants.RETIRED_MODELS.has(model)) return;
      const sig = healthKey(provider, model);
      if (seen.has(sig)) return;
      seen.add(sig);
      eligible.push({ provider, model });
    };

    for (const entry of defaults) {
      pushIfEligible(entry.provider, entry.model);
    }

    for (const pid of constants.PROVIDER_ORDER) {
      if (constants.PROVIDERS[pid]) {
        pushIfEligible(pid, constants.PROVIDERS[pid].defaultModel);
      }
    }

    const healthy = eligible.filter((c) => !isModelCoolingDown(c.provider, c.model, nowMs));
    const cooled = eligible.filter((c) => isModelCoolingDown(c.provider, c.model, nowMs));
    return healthy.length > 0 ? [...healthy, ...cooled] : eligible;
  }

  function summarizeFailures(task, attempts, providerKeys, allowPaidOpenAI) {
    const taskLabel = constants.TASK_LABELS[task] || task;
    if (!attempts || attempts.length === 0) {
      if (providerKeys && providerKeys.openai && !allowPaidOpenAI && !providerKeys.gemini && !providerKeys.groq) {
        return "OpenAI key is saved, but paid API consent is not enabled. Open Settings and confirm consent, or add a free Gemini/Groq key.";
      }
      return `Connect a Google Gemini or Groq API key in LeetAI → Settings to use ${taskLabel}.`;
    }
    const last = attempts[attempts.length - 1];
    if (attempts.length === 1) return last.errorMessage || `${taskLabel} failed.`;
    return `Unable to reach your connected AI providers right now. ${last.errorMessage}`;
  }

  /**
   * Executes a task across its predefined chain with:
   * - Fast fallback (0 retries on a failing model when another healthy candidate exists)
   * - Bounded task-specific timeouts
   * - Optional SSE streaming (onStart / onChunk) with TTFT measurement
   * - Clean AbortSignal cancellation (Stop Generating)
   */
  async function routeTask({
    task,
    hintLevel,
    messages,
    providerKeys,
    allowPaidOpenAI = false,
    temperature = 0.35,
    maxTokens,
    timeoutMs,
    maxRetries,
    baseDelayMs = 200,
    stream = false,
    signal,
    onStart,
    onChunk,
    adaptersOverride,
    fetchImpl,
    sleepImpl,
    nowImpl,
  }) {
    const adapters = adaptersOverride || getAdapters();
    const sleep = sleepImpl || defaultSleep;
    const now = nowImpl || (() => Date.now());

    const resolvedTimeout =
      timeoutMs != null
        ? timeoutMs
        : (constants.TASK_TIMEOUTS_MS && constants.TASK_TIMEOUTS_MS[task]) || 15000;
    const resolvedMaxTokens =
      maxTokens != null
        ? maxTokens
        : (constants.TASK_TOKEN_LIMITS && constants.TASK_TOKEN_LIMITS[task]) || 600;

    const chain = buildCandidateChain({
      task,
      hintLevel,
      providerKeys,
      allowPaidOpenAI,
      nowMs: now(),
    });

    if (chain.length === 0) {
      const msg = summarizeFailures(task, [], providerKeys, allowPaidOpenAI);
      throw new errors.ProviderError(msg, { code: "NO_KEY", retryable: false, userMessage: msg });
    }

    const attempts = [];
    const totalStart = now();

    for (let i = 0; i < chain.length; i++) {
      if (signal && signal.aborted) {
        throw new errors.ProviderError("Generation stopped by user.", {
          code: "ABORTED",
          retryable: false,
          userMessage: "Generation stopped.",
        });
      }

      const candidate = chain[i];
      const adapter = adapters[candidate.provider];
      if (!adapter || typeof adapter.send !== "function") continue;

      const apiKey = providerKeys[candidate.provider];
      // Fast fallback: when backup candidates exist, don't burn time retrying a sluggish model!
      const retriesAllowed =
        maxRetries != null ? maxRetries : chain.length > 1 ? 0 : 1;

      for (let attempt = 0; attempt <= retriesAllowed; attempt++) {
        const start = now();
        let ttftMs = null;
        let startedNotified = false;
        let emittedAny = false;

        try {
          const result = await adapter.send({
            model: candidate.model,
            apiKey,
            messages,
            temperature,
            maxTokens: resolvedMaxTokens,
            timeoutMs: resolvedTimeout,
            fetchImpl,
            signal,
            stream,
            onChunk: stream
              ? (delta, full) => {
                  if (!startedNotified) {
                    startedNotified = true;
                    ttftMs = Math.max(0, now() - totalStart);
                    if (typeof onStart === "function") {
                      onStart({
                        provider: candidate.provider,
                        providerLabel:
                          constants.PROVIDERS[candidate.provider]?.shortLabel || candidate.provider,
                        model: candidate.model,
                        ttftMs,
                        fallbackUsed: i > 0,
                      });
                    }
                  }
                  emittedAny = true;
                  if (typeof onChunk === "function") onChunk(delta, full, ttftMs);
                }
              : undefined,
          });

          if (result.aborted) {
            return {
              content: result.content,
              provider: result.provider || candidate.provider,
              providerLabel:
                result.providerLabel ||
                constants.PROVIDERS[candidate.provider]?.shortLabel ||
                candidate.provider,
              model: result.model || candidate.model,
              task,
              fallbackUsed: i > 0,
              latencyMs: Math.max(0, now() - totalStart),
              ttftMs: ttftMs != null ? ttftMs : Math.max(0, now() - totalStart),
              aborted: true,
              usage: result.usage || null,
              attempts,
            };
          }

          recordModelSuccess(candidate.provider, candidate.model);
          const latencyMs = Math.max(0, now() - start);
          attempts.push({
            provider: candidate.provider,
            model: result.model || candidate.model,
            ok: true,
            latencyMs,
            ttftMs,
            retried: attempt > 0,
          });

          const firstFailure = attempts.find((a) => !a.ok);
          return {
            content: result.content,
            provider: result.provider || candidate.provider,
            providerLabel:
              result.providerLabel ||
              constants.PROVIDERS[candidate.provider]?.shortLabel ||
              candidate.provider,
            model: result.model || candidate.model,
            task,
            fallbackUsed: i > 0,
            fallbackReason: firstFailure
              ? `${firstFailure.provider}/${firstFailure.model} (${firstFailure.errorCode})`
              : null,
            finishReason: result.finishReason || "",
            truncated: Boolean(result.truncated),
            latencyMs: Math.max(0, now() - totalStart),
            ttftMs: ttftMs != null ? ttftMs : Math.max(0, now() - totalStart),
            aborted: false,
            usage: result.usage || null,
            attempts,
          };
        } catch (err) {
          const pErr =
            err instanceof errors.ProviderError
              ? err
              : new errors.ProviderError((err && err.message) || "Unexpected provider error.", {
                  code: "UNKNOWN",
                  retryable: false,
                  provider: candidate.provider,
                  model: candidate.model,
                });

          // Never retry or fall back if user pressed Stop or partial text already streamed
          if (pErr.code === "ABORTED" || (signal && signal.aborted)) {
            throw new errors.ProviderError("Generation stopped by user.", {
              code: "ABORTED",
              retryable: false,
              userMessage: "Generation stopped.",
            });
          }

          recordModelFailure(
            candidate.provider,
            candidate.model,
            pErr.code,
            pErr.retryAfterMs,
            now(),
          );

          attempts.push({
            provider: candidate.provider,
            model: candidate.model,
            ok: false,
            errorCode: pErr.code,
            errorMessage: pErr.userMessage || pErr.message,
            latencyMs: Math.max(0, now() - start),
            retried: attempt > 0,
          });

          if (emittedAny) {
            throw pErr;
          }

          const canRetry = pErr.retryable && attempt < retriesAllowed;
          if (canRetry) {
            const delay = computeBackoffMs(attempt, baseDelayMs, pErr.retryAfterMs);
            await sleep(delay);
            continue;
          }
          break;
        }
      }
    }

    const summary = summarizeFailures(task, attempts, providerKeys, allowPaidOpenAI);
    const lastCode = attempts.length ? attempts[attempts.length - 1].errorCode : "UNKNOWN";
    throw new errors.ProviderError(summary, {
      code: lastCode,
      retryable: false,
      userMessage: summary,
    });
  }

  LeetAI.modelRouter = {
    buildCandidateChain,
    routeTask,
    summarizeFailures,
    computeBackoffMs,
    recordModelSuccess,
    recordModelFailure,
    isModelCoolingDown,
    resetModelHealth,
    getModelHealthSnapshot,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.modelRouter;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
