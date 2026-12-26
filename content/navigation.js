(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  function createNavigationWatcher(onNavigate) {
    let lastUrl = location.href;
    let pollId = null;
    let observer = null;
    let debounceId = null;
    let stopped = false;

    function checkUrl(candidateUrl) {
      if (stopped) return;
      const current = candidateUrl || location.href;
      if (current === lastUrl) return;
      const prev = lastUrl;
      lastUrl = current;
      onNavigate(current, prev);
    }

    function scheduleCheck() {
      if (debounceId) return;
      debounceId = setTimeout(() => {
        debounceId = null;
        checkUrl();
      }, 120);
    }

    function onPopState() {
      checkUrl();
    }

    function onHashChange() {
      checkUrl();
    }

    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);

    // Observe DOM mutations on title/root because Next.js SPA updates them on route change
    observer = new MutationObserver(scheduleCheck);
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
    });

    // Low-overhead fallback check (catches pushState inside page main world)
    pollId = setInterval(() => checkUrl(), 600);

    return {
      notifyExternalUrl(url) {
        checkUrl(url);
      },
      destroy() {
        stopped = true;
        window.removeEventListener("popstate", onPopState);
        window.removeEventListener("hashchange", onHashChange);
        if (observer) observer.disconnect();
        if (pollId) clearInterval(pollId);
        if (debounceId) clearTimeout(debounceId);
      },
    };
  }

  /**
   * Waits for the LeetCode problem page DOM elements to hydrate without relying
   * on a single fragile fixed timeout.
   */
  function waitForProblemReady(callback, options = {}) {
    const timeoutMs = options.timeoutMs || 15000;
    const isReady = () =>
      Boolean(
        document.querySelector('[data-track-load="description_content"]') ||
          document.querySelector('[data-cy="question-title"]') ||
          document.querySelector(".text-title-large"),
      );

    if (isReady()) {
      callback(true);
      return () => {};
    }

    let done = false;
    let observer = null;
    let timer = null;

    function finish(found) {
      if (done) return;
      done = true;
      if (observer) observer.disconnect();
      if (timer) clearTimeout(timer);
      callback(found);
    }

    observer = new MutationObserver(() => {
      if (isReady()) finish(true);
    });
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
    });

    timer = setTimeout(() => finish(isReady()), timeoutMs);

    return () => finish(false);
  }

  LeetAI.navigation = {
    createNavigationWatcher,
    waitForProblemReady,
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
