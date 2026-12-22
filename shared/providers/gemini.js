(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const constants =
    LeetAI.constants ||
    (typeof require === "function" ? require("../constants.js") : null);
  const errors =
    LeetAI.providerErrors ||
    (typeof require === "function" ? require("./errors.js") : null);

  const PROVIDER_ID = "gemini";
  const PROVIDER_LABEL = "Google Gemini";
  const BASE_URL =
    (constants.PROVIDERS.gemini && constants.PROVIDERS.gemini.endpointBase) ||
    "https://generativelanguage.googleapis.com/v1beta";

  /**
   * Translates OpenAI-style messages into Gemini REST generateContent payload:
   * - Combines system messages into systemInstruction.
   * - Maps assistant -> model, user -> user.
   * - Merges consecutive same-role messages (Gemini requires alternating turns).
   */
  function toGeminiPayload(messages, { temperature = 0.4, maxTokens = 1200 } = {}) {
    const systemParts = [];
    const contents = [];

    for (const msg of Array.isArray(messages) ? messages : []) {
      if (!msg || !msg.content) continue;
      const text = String(msg.content);
      if (msg.role === "system") {
        systemParts.push({ text });
        continue;
      }
      const role = msg.role === "assistant" ? "model" : "user";
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts.push({ text });
      } else {
        contents.push({ role, parts: [{ text }] });
      }
    }

    if (contents.length === 0) {
      contents.push({ role: "user", parts: [{ text: "Hello" }] });
    }
    // Gemini expects conversation to begin with a user turn
    if (contents[0].role !== "user") {
      contents.unshift({ role: "user", parts: [{ text: "Please respond based on the context." }] });
    }

    const body = {
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
      },
    };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: systemParts };
    }
    return body;
  }

  function extractGeminiText(data, preserveWhitespace = false) {
    const cand = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    if (!cand) return { text: "", finishReason: "" };
    const parts = cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    // Strictly skip thinking/thought parts so internal reasoning never leaks into output
    const answerParts = parts.filter((p) => p && typeof p.text === "string" && !p.thought);
    const joined = answerParts.map((p) => p.text).join("");
    const text = preserveWhitespace ? joined : joined.trim();
    return { text, finishReason: cand.finishReason || "" };
  }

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
      String(model || "").trim() || constants.PROVIDERS.gemini.defaultModel;

    if (!key) {
      throw new errors.ProviderError(
        "No Google Gemini API key configured. Add it in LeetAI → Settings.",
        { code: "NO_KEY", retryable: false, provider: PROVIDER_ID, model: chosenModel },
      );
    }

    const cleanModel = chosenModel.replace(/^models\//, "");
    const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    const url = `${BASE_URL}/models/${encodeURIComponent(cleanModel)}:${action}`;
    const body = toGeminiPayload(messages, { temperature, maxTokens });

    const response = await errors.fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": key,
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
      PROVIDER_ID,
      PROVIDER_LABEL,
      cleanModel,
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
        model: cleanModel,
      });
    }

    const ct =
      response.headers && typeof response.headers.get === "function"
        ? response.headers.get("content-type") || ""
        : "";
    if (stream && ct.includes("text/event-stream") && response.body) {
      const thinkFilter = errors.createThinkFilter();
      let fullText = "";
      let finishReason = "";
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
            const { text, finishReason: chunkFinish } = extractGeminiText(chunk, true);
            if (chunkFinish) finishReason = chunkFinish;
            if (text) {
              const filtered = thinkFilter.push(text);
              if (filtered) {
                fullText += filtered;
                if (typeof onChunk === "function") onChunk(filtered, fullText);
              }
            }
            if (chunk && chunk.usageMetadata) {
              usage = {
                promptTokens: chunk.usageMetadata.promptTokenCount || 0,
                completionTokens: chunk.usageMetadata.candidatesTokenCount || 0,
                totalTokens: chunk.usageMetadata.totalTokenCount || 0,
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
            model: cleanModel,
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
          model: cleanModel,
          usage,
          aborted: true,
        };
      }
      const finalText = fullText.trim();
      if (!finalText) {
        throw new errors.ProviderError(`${PROVIDER_LABEL} returned an empty response.`, {
          code: "EMPTY_RESPONSE",
          retryable: true,
          provider: PROVIDER_ID,
          model: cleanModel,
        });
      }
      return {
        content: finalText,
        provider: PROVIDER_ID,
        providerLabel: PROVIDER_LABEL,
        model: cleanModel,
        finishReason,
        truncated: finishReason === "MAX_TOKENS",
        usage,
      };
    }

    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      data = null;
    }

    const { text, finishReason } = extractGeminiText(data);
    const cleaned = errors.stripThinkingBlocks(text);
    if (!cleaned) {
      const reason =
        finishReason === "SAFETY"
          ? "Response was blocked by Gemini safety filters. Try rephrasing."
          : `${PROVIDER_LABEL} returned an empty response for "${cleanModel}".`;
      throw new errors.ProviderError(reason, {
        code: "EMPTY_RESPONSE",
        retryable: finishReason !== "SAFETY",
        provider: PROVIDER_ID,
        model: cleanModel,
        userMessage: reason,
      });
    }

    if (typeof onChunk === "function") onChunk(cleaned, cleaned);

    const usageMeta = data && data.usageMetadata;
    const usage = usageMeta
      ? {
          promptTokens: usageMeta.promptTokenCount || 0,
          completionTokens: usageMeta.candidatesTokenCount || 0,
          totalTokens: usageMeta.totalTokenCount || 0,
        }
      : null;

    return {
      content: cleaned,
      provider: PROVIDER_ID,
      providerLabel: PROVIDER_LABEL,
      model: cleanModel,
      finishReason,
      truncated: finishReason === "MAX_TOKENS",
      usage,
    };
  }

  async function listModels({ apiKey, timeoutMs = 15000, fetchImpl }) {
    const key = String(apiKey || "").trim();
    if (!key) {
      throw new errors.ProviderError(
        "Enter a Google Gemini API key first to verify accessible models.",
        { code: "NO_KEY", retryable: false, provider: PROVIDER_ID },
      );
    }

    const response = await errors.fetchWithTimeout(
      fetchImpl,
      `${BASE_URL}/models`,
      {
        method: "GET",
        headers: { "x-goog-api-key": key },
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

    const rawModels = (data && Array.isArray(data.models) ? data.models : []);
    return rawModels
      .filter(
        (m) =>
          m &&
          m.name &&
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes("generateContent"),
      )
      .map((m) => String(m.name).replace(/^models\//, ""))
      .filter((id) => !constants.RETIRED_MODELS.has(id) && id.includes("gemini"));
  }

  const adapter = {
    id: PROVIDER_ID,
    label: PROVIDER_LABEL,
    send,
    listModels,
    toGeminiPayload,
    extractGeminiText,
  };

  LeetAI.adapters = LeetAI.adapters || {};
  LeetAI.adapters.gemini = adapter;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = adapter;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
