(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes
  const DEFAULT_MAX_ENTRIES = 50;

  function hashString(str) {
    let h = 5381;
    const s = String(str || "");
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) + h) ^ s.charCodeAt(i);
    }
    return (h >>> 0).toString(36);
  }

  function createResponseCache({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    const store = new Map(); // key -> { value, expiresAt, slug }

    function buildKey({ action, context, settings, meta }) {
      const ctx = context || {};
      const s = settings || {};
      const m = meta || {};
      const debugPart = m.debug
        ? `${m.debug.errorOutput || ""}|${m.debug.failedTestCase || ""}|${m.debug.actualOutput || ""}|${m.debug.expectedOutput || ""}`
        : "";
      const payload = [
        action || "",
        ctx.slug || ctx.title || "",
        ctx.language || "",
        ctx.code || "",
        s.responseLength || "concise",
        s.teachingStyle || "socratic",
        s.hintDepth || "balanced",
        m.hintLevel || "",
        debugPart,
      ].join("\x1f");
      return `${action}:${ctx.slug || "p"}:${hashString(payload)}`;
    }

    function get(key, nowMs = Date.now()) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= nowMs) {
        store.delete(key);
        return null;
      }
      // Refresh LRU ordering
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    }

    function set(key, value, slug = "", nowMs = Date.now()) {
      if (store.has(key)) store.delete(key);
      store.set(key, {
        value,
        slug: slug || "",
        expiresAt: nowMs + ttlMs,
      });
      while (store.size > maxEntries) {
        const oldestKey = store.keys().next().value;
        store.delete(oldestKey);
      }
    }

    function invalidateSlug(slug) {
      if (!slug) return;
      for (const [k, entry] of store.entries()) {
        if (entry.slug === slug) store.delete(k);
      }
    }

    function clear() {
      store.clear();
    }

    function size() {
      return store.size;
    }

    return { buildKey, get, set, invalidateSlug, clear, size };
  }

  LeetAI.responseCache = {
    createResponseCache,
    hashString,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.responseCache;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
