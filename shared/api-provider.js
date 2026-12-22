(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});
  const constants =
    LeetAI.constants ||
    (typeof require === "function" ? require("./constants.js") : null);
  const errors =
    LeetAI.providerErrors ||
    (typeof require === "function" ? require("./providers/errors.js") : null);

  function getAdapter(providerId) {
    if (LeetAI.adapters && LeetAI.adapters[providerId]) {
      return LeetAI.adapters[providerId];
    }
    if (typeof require === "function") {
      if (providerId === "gemini") return require("./providers/gemini.js");
      if (providerId === "groq") return require("./providers/groq.js");
      if (providerId === "openai") return require("./providers/openai.js");
    }
    return null;
  }

  function normalizeError(status, payload, providerLabel) {
    return errors.normalizeHttpError({
      status,
      payload,
      provider: "",
      providerLabel: providerLabel || "AI provider",
      model: "",
    }).userMessage;
  }

  async function callChatCompletion({
    provider = "groq",
    model,
    apiKey,
    messages,
    temperature = 0.4,
    maxTokens = 1200,
    timeoutMs = 30000,
    fetchImpl,
  }) {
    const adapter = getAdapter(provider) || getAdapter("groq");
    if (!adapter) {
      throw new errors.ProviderError(`Unsupported provider "${provider}".`, {
        code: "BAD_REQUEST",
        provider,
      });
    }
    return adapter.send({
      model: model || (constants.PROVIDERS[provider] && constants.PROVIDERS[provider].defaultModel),
      apiKey,
      messages,
      temperature,
      maxTokens,
      timeoutMs,
      fetchImpl,
    });
  }

  LeetAI.apiProvider = {
    callChatCompletion,
    stripCodeFences: errors.stripCodeFences,
    stripThinkingBlocks: errors.stripThinkingBlocks,
    normalizeError,
    ProviderError: errors.ProviderError,
    getAdapter,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.apiProvider;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
