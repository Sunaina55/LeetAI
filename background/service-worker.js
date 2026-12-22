"use strict";

importScripts(
  "../shared/constants.js",
  "../shared/storage.js",
  "../shared/prompts.js",
  "../shared/response-cache.js",
  "../shared/providers/errors.js",
  "../shared/providers/gemini.js",
  "../shared/providers/groq.js",
  "../shared/providers/openai.js",
  "../shared/model-router.js",
  "../shared/api-provider.js",
);

const {
  constants,
  storage,
  prompts,
  responseCache,
  apiProvider,
  modelRouter,
  adapters,
  providerErrors,
} = self.LeetAI;
const ALARM_PREFIX = "leetai-timer:";

// In-flight dedup & cancellation registry
const inFlightRequests = new Map();
const activeStreams = new Map(); // requestId -> AbortController
let inFlightTranscription = false;

// Fast in-memory LRU cache for repeatable tasks (cleared on Save & Connect)
const cache = responseCache.createResponseCache({ ttlMs: 10 * 60 * 1000, maxEntries: 50 });

let localConfigChecked = false;
let localConfigKeys = { gemini: "", groq: "", openai: "" };

function extractConfigVar(text, varName) {
  if (!text || !varName) return "";
  const re = new RegExp(`(?:const|let|var)\\s+${varName}\\s*=\\s*["']([^"']+)["']`);
  const match = text.match(re);
  if (!match || !match[1]) return "";
  const val = match[1].trim();
  if (/your_.*_api_key/i.test(val)) return "";
  return val;
}

async function getOptionalLocalKeys() {
  if (localConfigChecked) return localConfigKeys;
  localConfigChecked = true;
  try {
    const url = chrome.runtime.getURL("config.js");
    const res = await fetch(url);
    if (!res.ok) return localConfigKeys;
    const text = await res.text();
    for (const pid of constants.PROVIDER_ORDER) {
      const varName = constants.PROVIDERS[pid] && constants.PROVIDERS[pid].configVarName;
      if (varName) localConfigKeys[pid] = extractConfigVar(text, varName);
    }
  } catch (_) {
    // Optional local file missing or inaccessible
  }
  return localConfigKeys;
}

async function resolveAllProviders(overrideProviders) {
  const settings = await storage.getSettings();
  const localKeys = await getOptionalLocalKeys();
  const providerKeys = {};
  const sources = {};

  for (const pid of constants.PROVIDER_ORDER) {
    const saved = (settings.providers && settings.providers[pid]) || {};
    const override = overrideProviders && overrideProviders[pid];
    const savedKey = (
      override && typeof override.apiKey === "string" ? override.apiKey : saved.apiKey || ""
    ).trim();

    if (savedKey) {
      providerKeys[pid] = savedKey;
      sources[pid] = "settings";
    } else if (localKeys[pid]) {
      providerKeys[pid] = localKeys[pid];
      sources[pid] = "local_config";
    } else {
      providerKeys[pid] = "";
      sources[pid] = "none";
    }
  }

  return { providerKeys, sources, settings };
}

function getTaskParams(action, responseLength, meta) {
  const isDetailed = responseLength === "indepth";
  const isBalanced = responseLength === "standard";
  const lengthBoost = isDetailed ? 1.8 : isBalanced ? 1.3 : 1.0;

  let baseTokens = (constants.TASK_TOKEN_LIMITS && constants.TASK_TOKEN_LIMITS[action]) || 550;
  if (action === "get_hint" && Number(meta && meta.hintLevel) >= 3) {
    baseTokens = 480;
  }
  const timeoutMs = (constants.TASK_TIMEOUTS_MS && constants.TASK_TIMEOUTS_MS[action]) || 15000;

  const tempMap = {
    copy_with_main: 0.1,
    next_line: 0.2,
    analyze_code: 0.2,
    debug_code: 0.2,
    test_cases: 0.2,
    get_hint: 0.3,
    session_feedback: 0.3,
    interview_start: 0.4,
    interview_turn: 0.45,
    interview_feedback: 0.25,
    chat: 0.35,
  };

  return {
    temperature: tempMap[action] != null ? tempMap[action] : 0.35,
    maxTokens: action === "copy_with_main" ? baseTokens : Math.round(baseTokens * lengthBoost),
    timeoutMs,
  };
}

function simpleHash(str) {
  return responseCache.hashString(str);
}

function showNotification(title, message) {
  if (!chrome.notifications || !chrome.notifications.create) return;
  try {
    chrome.notifications.create(
      `leetai-${Date.now()}`,
      {
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon128.png"),
        title: title || "LeetAI",
        message: message || "",
        priority: 2,
      },
      () => {
        void chrome.runtime.lastError;
      },
    );
  } catch (_) {
    // Non-fatal
  }
}

async function broadcastToLeetCodeTabs(message) {
  try {
    const tabs = await chrome.tabs.query({ url: "https://leetcode.com/*" });
    for (const tab of tabs) {
      if (tab.id != null) chrome.tabs.sendMessage(tab.id, message).catch(() => {});
    }
  } catch (_) {
    // Ignore
  }
}

async function validateSingleProvider(pid, apiKey, source, allowPaidOpenAI) {
  const pCfg = constants.PROVIDERS[pid];
  if (!apiKey) return { status: "not_set", message: "Not connected", source: "none" };
  if (pCfg.paid && !allowPaidOpenAI) {
    return {
      status: "consent_required",
      message: "Key saved — confirm paid API consent to activate",
      source,
    };
  }
  const adapter = adapters[pid];
  if (!adapter) return { status: "unavailable", message: "Adapter unavailable", source };

  const start = Date.now();
  try {
    await adapter.send({
      model: pCfg.defaultModel,
      apiKey,
      messages: [{ role: "user", content: "OK" }],
      temperature: 0,
      maxTokens: 12,
      timeoutMs: 10000,
    });
    modelRouter.recordModelSuccess(pid, pCfg.defaultModel);
    return { status: "connected", message: "Connected", source, latencyMs: Date.now() - start };
  } catch (err) {
    const code = err && err.code ? err.code : "UNKNOWN";
    modelRouter.recordModelFailure(pid, pCfg.defaultModel, code, err && err.retryAfterMs);
    if (code === "AUTH") return { status: "invalid_key", message: "Invalid API key", source };
    if (code === "RATE_LIMIT") {
      return { status: "rate_limited", message: "Connected (rate limited right now)", source };
    }
    return { status: "unavailable", message: (err && err.userMessage) || "Could not connect", source };
  }
}

async function handleSaveAndConnect(payload) {
  const incomingProviders = (payload && payload.providers) || {};
  const allowPaidOpenAI = Boolean(payload && payload.allowPaidOpenAI);

  await storage.saveSettings({ providers: incomingProviders, allowPaidOpenAI });
  modelRouter.resetModelHealth();
  cache.clear();

  const resolved = await resolveAllProviders(null);
  const statuses = {};

  await Promise.all(
    constants.PROVIDER_ORDER.map(async (pid) => {
      statuses[pid] = await validateSingleProvider(
        pid,
        resolved.providerKeys[pid],
        resolved.sources[pid],
        allowPaidOpenAI,
      );
    }),
  );

  await storage.saveSettings({ connectionStatus: statuses });

  const connectedCount = Object.values(statuses).filter(
    (s) => s.status === "connected" || s.status === "rate_limited",
  ).length;

  return {
    ok: true,
    configured: connectedCount > 0,
    connectedCount,
    statuses,
    providers: buildProvidersSummary(resolved, statuses, allowPaidOpenAI),
  };
}

function buildProvidersSummary(resolved, connectionStatus, allowPaidOpenAI) {
  const summary = {};
  for (const pid of constants.PROVIDER_ORDER) {
    const hasKey = Boolean(resolved.providerKeys[pid]);
    const paidBlocked = constants.PROVIDERS[pid].paid && !allowPaidOpenAI;
    const savedStatus = (connectionStatus && connectionStatus[pid]) || null;
    summary[pid] = {
      configured: hasKey && !paidBlocked,
      hasKey,
      paidBlocked,
      source: resolved.sources[pid],
      status: savedStatus
        ? savedStatus.status
        : !hasKey
          ? "not_set"
          : paidBlocked
            ? "consent_required"
            : "ready",
      message: savedStatus ? savedStatus.message : "",
    };
  }
  return summary;
}

async function executeRoutedAI({ payload, sender, stream, signal, onStart, onChunk }) {
  const { action } = payload || {};
  if (!action) throw new providerErrors.ProviderError("Missing AI action.", { code: "BAD_REQUEST" });

  const ctx = payload.context || {};
  const meta = payload.meta || {};
  const hintLevel = Number(meta.hintLevel) || 0;
  const resolved = await resolveAllProviders(null);
  const activeSettings = payload.settings || resolved.settings;

  const isCacheable = constants.CACHEABLE_TASKS.has(action) && !payload.forceNew;
  const cacheKey = isCacheable
    ? cache.buildKey({ action, context: ctx, settings: activeSettings, meta })
    : "";

  if (cacheKey) {
    const cached = cache.get(cacheKey);
    if (cached) {
      if (stream && typeof onStart === "function") {
        onStart({
          provider: cached.provider,
          providerLabel: cached.providerLabel,
          model: cached.model,
          ttftMs: 1,
          cached: true,
        });
      }
      if (stream && typeof onChunk === "function") {
        onChunk(cached.content, cached.content, 1);
      }
      return { ...cached, ok: true, cached: true, latencyMs: 1, ttftMs: 1 };
    }
  }

  const messages = prompts.buildMessages(action, {
    context: ctx,
    settings: activeSettings,
    history: payload.history || [],
    userMessage: payload.userMessage || "",
    meta,
  });

  const { temperature, maxTokens, timeoutMs } = getTaskParams(
    action,
    activeSettings.responseLength,
    meta,
  );

  const effectiveRouteTask =
    action === "interview_turn" && meta && meta.reviewRequested ? "analyze_code" : action;

  let result = await modelRouter.routeTask({
    task: effectiveRouteTask,
    hintLevel,
    messages,
    providerKeys: resolved.providerKeys,
    allowPaidOpenAI: Boolean(resolved.settings.allowPaidOpenAI),
    temperature,
    maxTokens,
    timeoutMs,
    stream,
    signal,
    onStart,
    onChunk,
  });

  // Single bounded truncation recovery for interview replies & feedback
  if (
    result.truncated &&
    !result.aborted &&
    !(signal && signal.aborted) &&
    (action === "interview_start" ||
      action === "interview_turn" ||
      action === "interview_feedback")
  ) {
    try {
      const boostedMax = Math.min(2800, Math.round(maxTokens * 1.8));
      const recovered = await modelRouter.routeTask({
        task: action === "interview_feedback" ? "interview_feedback" : "analyze_code",
        hintLevel,
        messages,
        providerKeys: resolved.providerKeys,
        allowPaidOpenAI: Boolean(resolved.settings.allowPaidOpenAI),
        temperature: Math.max(0.15, temperature - 0.1),
        maxTokens: boostedMax,
        timeoutMs: Math.max(timeoutMs, 18000),
        stream: false,
        signal,
      });
      if (recovered && recovered.content) {
        result = recovered;
      }
    } catch (_) {
      // Preserve partial text with truncated flag so UI offers Retry
    }
  }

  const content =
    action === "copy_with_main"
      ? apiProvider.stripCodeFences(result.content)
      : result.content;

  const responsePayload = {
    ok: true,
    content,
    provider: result.provider,
    providerLabel: result.providerLabel,
    model: result.model,
    task: action,
    fallbackUsed: result.fallbackUsed,
    finishReason: result.finishReason || "",
    truncated: Boolean(result.truncated),
    latencyMs: result.latencyMs,
    ttftMs: result.ttftMs,
    aborted: Boolean(result.aborted),
    cached: false,
  };

  if (cacheKey && !result.aborted && content) {
    cache.set(cacheKey, responsePayload, ctx.slug || "");
  }

  return responsePayload;
}

async function handleAIRequest(payload, sender) {
  const { action } = payload || {};
  const ctx = (payload && payload.context) || {};
  const tabId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : "ext";
  const dedupKey = `${tabId}:${action}:${ctx.slug || ""}:${simpleHash(
    (payload && payload.userMessage) +
      "|" +
      ((payload && payload.meta && payload.meta.hintLevel) || "") +
      "|" +
      (ctx.code || "").slice(0, 300),
  )}`;

  if (inFlightRequests.has(dedupKey) && !(payload && payload.forceNew)) {
    return inFlightRequests.get(dedupKey);
  }

  const promise = executeRoutedAI({ payload, sender, stream: false });
  inFlightRequests.set(dedupKey, promise);
  try {
    return await promise;
  } finally {
    inFlightRequests.delete(dedupKey);
  }
}

// ---------- Streaming Port (Stop Generating + Real-Time Tokens) ----------
chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== "leetai-stream") return;

  const safePost = (msg) => {
    try {
      port.postMessage(msg);
    } catch (_) {
      // Port closed
    }
  };

  port.onMessage.addListener(async (msg) => {
    if (!msg) return;

    if (msg.type === "cancel" && msg.requestId) {
      const controller = activeStreams.get(msg.requestId);
      if (controller) {
        controller.abort();
        activeStreams.delete(msg.requestId);
      }
      return;
    }

    if (msg.type === "start") {
      const requestId = msg.requestId || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const controller = new AbortController();
      activeStreams.set(requestId, controller);

      let lastText = "";
      try {
        const res = await executeRoutedAI({
          payload: msg.payload,
          sender: port.sender,
          stream: true,
          signal: controller.signal,
          onStart: (info) => {
            safePost({ type: "meta", requestId, ...info });
          },
          onChunk: (delta, full, ttftMs) => {
            lastText = full;
            safePost({ type: "chunk", requestId, delta, text: full, ttftMs });
          },
        });
        if (res.aborted) {
          safePost({ type: "stopped", requestId, content: res.content || lastText, ...res });
        } else {
          safePost({ type: "done", requestId, ...res });
        }
      } catch (err) {
        if (err && err.code === "ABORTED") {
          safePost({ type: "stopped", requestId, content: lastText });
        } else {
          const errMsg =
            err instanceof providerErrors.ProviderError
              ? err.userMessage
              : (err && err.message) || String(err);
          safePost({
            type: "error",
            requestId,
            error: errMsg,
            errorCode: (err && err.code) || "UNKNOWN",
          });
        }
      } finally {
        activeStreams.delete(requestId);
      }
    }
  });

  port.onDisconnect.addListener(() => {
    for (const [id, ctrl] of activeStreams.entries()) {
      ctrl.abort();
      activeStreams.delete(id);
    }
  });
});

async function handleTranscribeAudio(payload) {
  if (inFlightTranscription) {
    return {
      ok: false,
      error: "A transcription is already in progress. Wait a moment and try again.",
      errorCode: "BUSY",
    };
  }
  const { audioBase64, mimeType, fileName } = payload || {};
  if (!audioBase64 || typeof audioBase64 !== "string") {
    return { ok: false, error: "No audio clip received.", errorCode: "BAD_REQUEST" };
  }

  inFlightTranscription = true;
  try {
    const resolved = await resolveAllProviders(null);
    const groqKey = resolved.providerKeys && resolved.providerKeys.groq;
    if (!groqKey) {
      return {
        ok: false,
        error: "Connect a Groq API key in Settings to use voice transcription, or continue typing.",
        errorCode: "NO_KEY",
      };
    }

    const result = await adapters.groq.transcribeAudio({
      audioBase64,
      mimeType: mimeType || "audio/webm",
      fileName: fileName || "answer.webm",
      apiKey: groqKey,
      timeoutMs: 25000,
    });
    return {
      ok: true,
      text: result.text,
      model: result.model,
      provider: result.provider,
      latencyMs: result.latencyMs,
    };
  } catch (err) {
    const msg =
      err instanceof providerErrors.ProviderError
        ? err.userMessage
        : (err && err.message) || "Voice transcription failed. Continue typing below.";
    return {
      ok: false,
      error: msg,
      errorCode: (err && err.code) || "UNKNOWN",
    };
  } finally {
    inFlightTranscription = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;
  const T = constants.MESSAGE_TYPES;

  if (message.type === T.TRANSCRIBE_AUDIO) {
    handleTranscribeAudio(message.payload)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          error: (err && err.message) || "Transcription failed.",
          errorCode: "UNKNOWN",
        }),
      );
    return true;
  }

  if (message.type === T.AI_REQUEST) {
    handleAIRequest(message.payload, sender)
      .then((res) => sendResponse(res))
      .catch((err) => {
        const msg =
          err instanceof providerErrors.ProviderError
            ? err.userMessage
            : err && err.message
              ? err.message
              : String(err);
        sendResponse({ ok: false, error: msg, errorCode: err && err.code ? err.code : "UNKNOWN" });
      });
    return true;
  }

  if (message.type === T.SAVE_AND_CONNECT) {
    handleSaveAndConnect(message.payload)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }),
      );
    return true;
  }

  if (message.type === T.GET_API_STATUS) {
    resolveAllProviders(null)
      .then((resolved) => {
        const allowPaid = Boolean(resolved.settings.allowPaidOpenAI);
        const providers = buildProvidersSummary(
          resolved,
          resolved.settings.connectionStatus,
          allowPaid,
        );
        const readyIds = constants.PROVIDER_ORDER.filter((pid) => providers[pid].configured);
        sendResponse({
          ok: true,
          configured: readyIds.length > 0,
          provider: readyIds[0] || "gemini",
          providers,
          allowPaidOpenAI: allowPaid,
        });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }),
      );
    return true;
  }

  if (message.type === T.SET_ALARM) {
    const { slug, when } = message.payload || {};
    if (slug && when && chrome.alarms) {
      const alarmName = `${ALARM_PREFIX}${slug}`;
      chrome.alarms.clear(alarmName, () => {
        if (when > Date.now()) chrome.alarms.create(alarmName, { when });
        sendResponse({ ok: true });
      });
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (message.type === T.CLEAR_ALARM) {
    const { slug } = message.payload || {};
    if (slug && chrome.alarms) {
      chrome.alarms.clear(`${ALARM_PREFIX}${slug}`, () => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === T.NOTIFY) {
    const { title, body } = message.payload || {};
    showNotification(title, body);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (!alarm || !alarm.name || !alarm.name.startsWith(ALARM_PREFIX)) return;
    const slug = alarm.name.slice(ALARM_PREFIX.length);
    const timer = await storage.getTimerForProblem(slug);
    if (!timer || timer.status !== "running") return;

    const now = Date.now();
    const updated = {
      ...timer,
      accumulatedMs: timer.durationMs,
      startedAt: null,
      status: "timed_out",
      completedAt: now,
      aiUnlockedAfterEnd: true,
    };
    await storage.saveTimerForProblem(slug, updated);

    showNotification(
      "LeetAI Timer Complete",
      `Time is up for "${timer.title || slug}". Review and request feedback anytime.`,
    );

    await broadcastToLeetCodeTabs({
      type: constants.MESSAGE_TYPES.TIMER_TIMEOUT,
      payload: { slug, timer: updated },
    });
  });
}

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url && changeInfo.url.startsWith("https://leetcode.com/")) {
      chrome.tabs
        .sendMessage(tabId, {
          type: constants.MESSAGE_TYPES.URL_CHANGED,
          payload: { url: changeInfo.url },
        })
        .catch(() => {});
    }
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await storage.getSettings();
  await storage.saveSettings(existing);
});
