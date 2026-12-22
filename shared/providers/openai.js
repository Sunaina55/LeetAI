(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const constants =
    LeetAI.constants ||
    (typeof require === "function" ? require("../constants.js") : null);
  const errors =
    LeetAI.providerErrors ||
    (typeof require === "function" ? require("./errors.js") : null);

  const PROVIDER_ID = "openai";
  const PROVIDER_LABEL = "OpenAI";
  const ENDPOINT =
    (constants.PROVIDERS.openai && constants.PROVIDERS.openai.endpoint) ||
    "https://api.openai.com/v1/chat/completions";
  const MODELS_ENDPOINT =
    (constants.PROVIDERS.openai && constants.PROVIDERS.openai.modelsEndpoint) ||
    "https://api.openai.com/v1/models";

  async function send({
    model,
    apiKey,
    messages,
    temperature = 0.4,
    maxTokens = 650,
    timeoutMs = 15000,
    fetchImpl,
    signal,
    stream = false,
    onChunk,
  }) {
    const key = String(apiKey || "").trim();
    const chosenModel =
      String(model || "").trim() || constants.PROVIDERS.openai.defaultModel;

    if (!key) {
      throw new errors.ProviderError(
        "No OpenAI API key configured. Add it in LeetAI → Settings.",
        { code: "NO_KEY", retryable: false, provider: PROVIDER_ID, model: chosenModel },
      );
    }

    const response = await errors.fetchWithTimeout(
      fetchImpl,
      ENDPOINT,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: chosenModel,
          messages,
          temperature,
          max_tokens: maxTokens,
          ...(stream ? { stream: true } : {}),
        }),
      },
      timeoutMs,
      PROVIDER_ID,
      PROVIDER_LABEL,
      chosenModel,
      signal,
    );

    if (!response.ok) {
      let data = null;
      try {
        data = await response.json();
      } catch (_) {
        data = null;
      }
      throw errors.normalizeHttpError({
        status: response.status,
        payload: data,
        headers: response.headers,
        provider: PROVIDER_ID,
        providerLabel: PROVIDER_LABEL,
        model: chosenModel,
      });
    }

    const ct =
      response.headers && typeof response.headers.get === "function"
        ? response.headers.get("content-type") || ""
        : "";
    if (stream && ct.includes("text/event-stream") && response.body) {
      const thinkFilter = errors.createThinkFilter();
      let fullText = "";
      let resolvedModel = chosenModel;
      let finishReason = "";
      try {
        await errors.consumeSSEStream(
          response,
          (raw) => {
            let chunk;
            try {
              chunk = JSON.parse(raw);
            } catch (_) {
              return;
            }
            if (chunk && chunk.model) resolvedModel = chunk.model;
            const choice = chunk && Array.isArray(chunk.choices) ? chunk.choices[0] : null;
            if (choice && choice.finish_reason) finishReason = choice.finish_reason;
            const delta = choice && choice.delta && choice.delta.content;
            if (delta) {
              const filtered = thinkFilter.push(delta);
              if (filtered) {
                fullText += filtered;
                if (typeof onChunk === "function") onChunk(filtered, fullText);
              }
            }
          },
          signal,
        );
      } catch (err) {
        if (signal && signal.aborted) {
          return { content: fullText.trim(), provider: PROVIDER_ID, providerLabel: PROVIDER_LABEL, model: resolvedModel, usage: null, aborted: true };
        }
        throw err;
      }
      const tail = thinkFilter.flush();
      if (tail) {
        fullText += tail;
        if (typeof onChunk === "function") onChunk(tail, fullText);
      }
      if (signal && signal.aborted) {
        return { content: fullText.trim(), provider: PROVIDER_ID, providerLabel: PROVIDER_LABEL, model: resolvedModel, usage: null, aborted: true };
      }
      const finalText = fullText.trim();
      if (!finalText) {
        throw new errors.ProviderError(`${PROVIDER_LABEL} returned an empty response.`, {
          code: "EMPTY_RESPONSE",
          retryable: true,
          provider: PROVIDER_ID,
          model: chosenModel,
        });
      }
      return {
        content: finalText,
        provider: PROVIDER_ID,
        providerLabel: PROVIDER_LABEL,
        model: resolvedModel,
        finishReason,
        truncated: finishReason === "length",
        usage: null,
      };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }

    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const rawContent = choice && choice.message && choice.message.content;
    const finishReason = (choice && choice.finish_reason) || "";

    const cleaned = errors.stripThinkingBlocks(rawContent);
    if (!cleaned) {
      const msg = `${PROVIDER_LABEL} returned an empty response.`;
      throw new errors.ProviderError(msg, {
        code: "EMPTY_RESPONSE",
        retryable: true,
        provider: PROVIDER_ID,
        model: chosenModel,
        userMessage: msg,
      });
    }

    if (typeof onChunk === "function") onChunk(cleaned, cleaned);

    const usage =
      data && data.usage
        ? {
            promptTokens: data.usage.prompt_tokens || 0,
            completionTokens: data.usage.completion_tokens || 0,
            totalTokens: data.usage.total_tokens || 0,
          }
        : null;

    return {
      content: cleaned,
      provider: PROVIDER_ID,
      providerLabel: PROVIDER_LABEL,
      model: (data && data.model) || chosenModel,
      finishReason,
      truncated: finishReason === "length",
      usage,
    };
  }

  async function listModels({ apiKey, timeoutMs = 15000, fetchImpl }) {
    const key = String(apiKey || "").trim();
    if (!key) {
      throw new errors.ProviderError(
        "Enter an OpenAI API key first.",
        { code: "NO_KEY", retryable: false, provider: PROVIDER_ID },
      );
    }

    const response = await errors.fetchWithTimeout(
      fetchImpl,
      MODELS_ENDPOINT,
      { method: "GET", headers: { Authorization: `Bearer ${key}` } },
      timeoutMs,
      PROVIDER_ID,
      PROVIDER_LABEL,
      "",
    );

    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }

    if (!response.ok) {
      throw errors.normalizeHttpError({
        status: response.status,
        payload: data,
        headers: response.headers,
        provider: PROVIDER_ID,
        providerLabel: PROVIDER_LABEL,
        model: "",
      });
    }

    const rawModels = data && Array.isArray(data.data) ? data.data : [];
    return rawModels
      .map((m) => m && m.id)
      .filter((id) => typeof id === "string" && /^(gpt-4o|gpt-4\.1|o3|o4)/i.test(id))
      .sort();
  }

  const adapter = {
    id: PROVIDER_ID,
    label: PROVIDER_LABEL,
    send,
    listModels,
  };

  LeetAI.adapters = LeetAI.adapters || {};
  LeetAI.adapters.openai = adapter;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = adapter;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
