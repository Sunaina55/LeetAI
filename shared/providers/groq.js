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
  const TRANSCRIPTION_ENDPOINT =
    (constants.PROVIDERS.groq && constants.PROVIDERS.groq.transcriptionEndpoint) ||
    "https://api.groq.com/openai/v1/audio/transcriptions";
  const DEFAULT_WHISPER_MODELS =
    (constants.PROVIDERS.groq && constants.PROVIDERS.groq.whisperModels) || [
      "whisper-large-v3-turbo",
      "whisper-large-v3",
    ];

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
        finishReason,
        truncated: finishReason === "length",
        usage,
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
      finishReason,
      truncated: finishReason === "length",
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

  function base64ToBlob(base64Str, mimeType) {
    const clean = String(base64Str || "").trim();
    if (!clean) return new Blob([], { type: mimeType || "audio/webm" });
    let bytes;
    if (typeof atob === "function") {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else if (typeof Buffer !== "undefined") {
      bytes = Uint8Array.from(Buffer.from(clean, "base64"));
    } else {
      throw new Error("Base64 decoding is unavailable in this environment.");
    }
    return new Blob([bytes], { type: mimeType || "audio/webm" });
  }

  /**
   * Transcribes audio via Groq Whisper API using FormData.
   * Automatically tries whisper-large-v3-turbo first and falls back to whisper-large-v3.
   */
  async function transcribeAudio({
    audioBase64,
    mimeType = "audio/webm",
    fileName = "answer.webm",
    apiKey,
    models,
    timeoutMs = 25000,
    fetchImpl,
    signal,
  }) {
    const key = String(apiKey || "").trim();
    if (!key) {
      throw new errors.ProviderError(
        "Connect a Groq API key in Settings to use voice transcription, or continue typing.",
        { code: "NO_KEY", retryable: false, provider: PROVIDER_ID },
      );
    }

    const maxBytes =
      (constants.PROVIDERS.groq && constants.PROVIDERS.groq.maxAudioBytes) || 5 * 1024 * 1024;
    const blob = base64ToBlob(audioBase64, mimeType);
    if (!blob || blob.size < 100) {
      throw new errors.ProviderError(
        "Recorded audio was empty or too short. Try recording again or type your answer.",
        { code: "BAD_REQUEST", retryable: false, provider: PROVIDER_ID },
      );
    }
    if (blob.size > maxBytes) {
      throw new errors.ProviderError(
        `Audio clip exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit. Keep answers concise or type instead.`,
        { code: "BAD_REQUEST", retryable: false, provider: PROVIDER_ID },
      );
    }

    const candidates = Array.isArray(models) && models.length > 0 ? models : DEFAULT_WHISPER_MODELS;
    let lastErr = null;
    const start = Date.now();

    for (const modelId of candidates) {
      const formData = new FormData();
      formData.append("file", blob, fileName || "answer.webm");
      formData.append("model", modelId);
      formData.append("response_format", "json");

      try {
        const response = await errors.fetchWithTimeout(
          fetchImpl,
          TRANSCRIPTION_ENDPOINT,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: formData,
          },
          timeoutMs,
          PROVIDER_ID,
          PROVIDER_LABEL,
          modelId,
          signal,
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
            model: modelId,
          });
        }

        const text = String((data && data.text) || "").trim();
        if (!text) {
          throw new errors.ProviderError(
            "No speech was detected in the recording. Speak closer to the mic or type your answer.",
            { code: "EMPTY_RESPONSE", retryable: false, provider: PROVIDER_ID, model: modelId },
          );
        }

        return {
          text,
          model: modelId,
          provider: PROVIDER_ID,
          providerLabel: PROVIDER_LABEL,
          latencyMs: Math.max(0, Date.now() - start),
        };
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (
          code === "ABORTED" ||
          code === "AUTH" ||
          code === "NO_KEY" ||
          code === "EMPTY_RESPONSE" ||
          code === "BAD_REQUEST"
        ) {
          throw err;
        }
        // Fallback to secondary Whisper model on MODEL_NOT_FOUND / RATE_LIMIT / SERVER / TIMEOUT
      }
    }

    throw lastErr ||
      new errors.ProviderError(
        "Voice transcription failed. Please try again or continue typing.",
        { code: "UNKNOWN", retryable: false, provider: PROVIDER_ID },
      );
  }

  const adapter = {
    id: PROVIDER_ID,
    label: PROVIDER_LABEL,
    send,
    listModels,
    transcribeAudio,
  };

  LeetAI.adapters = LeetAI.adapters || {};
  LeetAI.adapters.groq = adapter;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = adapter;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
