(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const constants =
    LeetAI.constants ||
    (typeof require === "function" ? require("../constants.js") : null);
  const errors =
    LeetAI.providerErrors ||
    (typeof require === "function" ? require("./errors.js") : null);

  const PROVIDER_ID = "groq";
  const PROVIDER_LABEL = "Groq";
  const ENDPOINT =
    (constants.PROVIDERS.groq && constants.PROVIDERS.groq.endpoint) ||
    "https://api.groq.com/openai/v1/chat/completions";
  const MODELS_ENDPOINT =
    (constants.PROVIDERS.groq && constants.PROVIDERS.groq.modelsEndpoint) ||
    "https://api.groq.com/openai/v1/models";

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
      String(model || "").trim() || constants.PROVIDERS.groq.defaultModel;

    if (!key) {
      throw new errors.ProviderError(
        "No Groq API key configured. Add it in LeetAI → Settings.",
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
      let usage = null;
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
            const delta =
              chunk &&
              Array.isArray(chunk.choices) &&
              chunk.choices[0] &&
              chunk.choices[0].delta &&
              chunk.choices[0].delta.content;
            if (delta) {
              const filtered = thinkFilter.push(delta);
              if (filtered) {
                fullText += filtered;
                if (typeof onChunk === "function") onChunk(filtered, fullText);
              }
            }
            if (chunk && chunk.usage) {
              usage = {
                promptTokens: chunk.usage.prompt_tokens || 0,
                completionTokens: chunk.usage.completion_tokens || 0,
                totalTokens: chunk.usage.total_tokens || 0,
              };
            }
          },
          signal,
        );
      } catch (err) {
        if (signal && signal.aborted) {
          return {
            content: fullText.trim(),
            provider: PROVIDER_ID,
            providerLabel: PROVIDER_LABEL,
            model: resolvedModel,
            usage,
            aborted: true,
          };
        }
        throw err;
      }
      const tail = thinkFilter.flush();
      if (tail) {
        fullText += tail;
        if (typeof onChunk === "function") onChunk(tail, fullText);
      }
      if (signal && signal.aborted) {
        return {
          content: fullText.trim(),
          provider: PROVIDER_ID,
          providerLabel: PROVIDER_LABEL,
          model: resolvedModel,
          usage,
          aborted: true,
        };
      }
      const finalText = fullText.trim();
      if (!finalText) {
        throw new errors.ProviderError(
          `${PROVIDER_LABEL} returned an empty response for "${chosenModel}".`,
          { code: "EMPTY_RESPONSE", retryable: true, provider: PROVIDER_ID, model: chosenModel },
        );
      }
      return {
        content: finalText,
        provider: PROVIDER_ID,
        providerLabel: PROVIDER_LABEL,
        model: resolvedModel,
        usage,
      };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }

    const rawContent =
      data &&
      Array.isArray(data.choices) &&
      data.choices[0] &&
      data.choices[0].message &&
      data.choices[0].message.content;

    const cleaned = errors.stripThinkingBlocks(rawContent);
    if (!cleaned) {
      const msg = `${PROVIDER_LABEL} returned an empty response for "${chosenModel}". Try retrying or another model.`;
      throw new errors.ProviderError(msg, {
        code: "EMPTY_RESPONSE",
        retryable: true,
        provider: PROVIDER_ID,
        model: chosenModel,
        userMessage: msg,
      });
    }

    if (typeof onChunk === "function") onChunk(cleaned, cleaned);

    const usage = data && data.usage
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
      usage,
    };
  }

  async function listModels({ apiKey, timeoutMs = 15000, fetchImpl }) {
    const key = String(apiKey || "").trim();
    if (!key) {
      throw new errors.ProviderError(
        "Enter a Groq API key first to verify accessible models.",
        { code: "NO_KEY", retryable: false, provider: PROVIDER_ID },
      );
    }

    const response = await errors.fetchWithTimeout(
      fetchImpl,
      MODELS_ENDPOINT,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
      },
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
      .filter(
        (id) =>
          typeof id === "string" &&
          !constants.RETIRED_MODELS.has(id) &&
          !/whisper|tts|playai|guard|orpheus/i.test(id),
      )
      .sort();
  }

  const adapter = {
    id: PROVIDER_ID,
    label: PROVIDER_LABEL,
    send,
    listModels,
  };

  LeetAI.adapters = LeetAI.adapters || {};
  LeetAI.adapters.groq = adapter;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = adapter;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
