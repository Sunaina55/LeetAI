(function (root) {
  "use strict";

  const LeetAI = (root.LeetAI = root.LeetAI || {});

  function pickMimeType(MediaRecorderCtor) {
    if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
      return "audio/webm";
    }
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",
      "audio/ogg;codecs=opus",
      "audio/ogg",
    ];
    for (const mime of candidates) {
      try {
        if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
      } catch (_) {
        // Ignore unsupported check error
      }
    }
    return "audio/webm";
  }

  function extensionForMime(mimeType) {
    const m = String(mimeType || "").toLowerCase();
    if (m.includes("mp4") || m.includes("m4a")) return "m4a";
    if (m.includes("ogg")) return "ogg";
    if (m.includes("wav")) return "wav";
    return "webm";
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      if (typeof FileReader !== "function") {
        reject(new Error("FileReader is unavailable in this browser."));
        return;
      }
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || "");
        const comma = res.indexOf(",");
        resolve(comma >= 0 ? res.slice(comma + 1) : res);
      };
      reader.onerror = () => reject(new Error("Failed to read recorded audio."));
      reader.readAsDataURL(blob);
    });
  }

  function mapMicError(err) {
    const name = err && err.name ? String(err.name) : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Microphone permission denied. Allow mic access in your browser or continue typing below.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No microphone detected on this device. You can continue with typed answers.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "Microphone is busy in another app. Close it or continue typing below.";
    }
    if (name === "SecurityError") {
      return "Microphone access is blocked on this page. Use typed input instead.";
    }
    return (err && err.message) || "Unable to access microphone. Use typed input instead.";
  }

  /**
   * Push-to-talk recorder using browser MediaRecorder.
   * - Never starts automatically.
   * - Enforces maxRecordingSec hard cap.
   * - Always releases all microphone tracks when stopped or destroyed.
   */
  function createVoiceRecorder(opts = {}) {
    const maxSec = Math.max(10, Number(opts.maxRecordingSec) || 90);
    const maxBytes = Math.max(100000, Number(opts.maxAudioBytes) || 5 * 1024 * 1024);
    const onStateChange = typeof opts.onStateChange === "function" ? opts.onStateChange : () => {};
    const onTick = typeof opts.onTick === "function" ? opts.onTick : () => {};
    const onAudioReady = typeof opts.onAudioReady === "function" ? opts.onAudioReady : () => {};
    const onError = typeof opts.onError === "function" ? opts.onError : () => {};

    let mediaStream = null;
    let recorder = null;
    let chunks = [];
    let state = "idle"; // idle | requesting | recording | transcribing | error
    let startedAt = 0;
    let timerId = null;
    let discarded = false;

    function setState(next, message) {
      state = next;
      onStateChange(next, message || "");
    }

    function releaseTracks() {
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
      if (mediaStream) {
        try {
          mediaStream.getTracks().forEach((t) => t.stop());
        } catch (_) {
          // Ignore
        }
        mediaStream = null;
      }
    }

    function isSupported() {
      return Boolean(
        typeof navigator !== "undefined" &&
          navigator.mediaDevices &&
          typeof navigator.mediaDevices.getUserMedia === "function" &&
          typeof MediaRecorder === "function",
      );
    }

    async function start() {
      if (state === "recording" || state === "requesting" || state === "transcribing") return false;
      if (!isSupported()) {
        const msg = "Audio recording is not supported in this browser. Use typed input instead.";
        setState("error", msg);
        onError(msg);
        return false;
      }

      discarded = false;
      chunks = [];
      setState("requesting");

      try {
        const getUserMedia = opts.getUserMediaImpl
          ? opts.getUserMediaImpl
          : (c) => navigator.mediaDevices.getUserMedia(c);
        mediaStream = await getUserMedia({ audio: true });
      } catch (err) {
        releaseTracks();
        const msg = mapMicError(err);
        setState("error", msg);
        onError(msg);
        return false;
      }

      if (discarded) {
        releaseTracks();
        setState("idle");
        return false;
      }

      const RecorderCtor = opts.MediaRecorderImpl || MediaRecorder;
      const mimeType = pickMimeType(RecorderCtor);
      try {
        recorder = new RecorderCtor(mediaStream, mimeType ? { mimeType } : undefined);
      } catch (_) {
        try {
          recorder = new RecorderCtor(mediaStream);
        } catch (err2) {
          releaseTracks();
          const msg = mapMicError(err2);
          setState("error", msg);
          onError(msg);
          return false;
        }
      }

      recorder.ondataavailable = (ev) => {
        if (ev && ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      recorder.onerror = () => {
        releaseTracks();
        recorder = null;
        const msg = "Recording error occurred. Please try again or type your answer.";
        setState("error", msg);
        onError(msg);
      };

      recorder.onstop = async () => {
        const usedMime = (recorder && recorder.mimeType) || mimeType || "audio/webm";
        const collected = chunks.slice();
        chunks = [];
        recorder = null;
        releaseTracks();

        if (discarded) {
          setState("idle");
          return;
        }

        const blob = new Blob(collected, { type: usedMime });
        if (!blob.size || blob.size < 200) {
          const msg = "Recording was too short or silent. Hold longer or type your answer.";
          setState("error", msg);
          onError(msg);
          return;
        }
        if (blob.size > maxBytes) {
          const msg = `Recording exceeded ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit. Try a shorter answer.`;
          setState("error", msg);
          onError(msg);
          return;
        }

        try {
          setState("transcribing");
          const audioBase64 = await blobToBase64(blob);
          onAudioReady({
            audioBase64,
            mimeType: usedMime,
            fileName: `answer.${extensionForMime(usedMime)}`,
            byteSize: blob.size,
            durationSec: Math.max(1, Math.round((Date.now() - startedAt) / 1000)),
          });
        } catch (err) {
          const msg = (err && err.message) || "Failed to prepare recorded audio.";
          setState("error", msg);
          onError(msg);
        }
      };

      startedAt = Date.now();
      recorder.start(250);
      setState("recording");
      onTick(0, maxSec);

      timerId = setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        onTick(elapsed, maxSec);
        if (elapsed >= maxSec) stop();
      }, 250);

      return true;
    }

    function stop() {
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
      if (recorder && recorder.state && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch (_) {
          releaseTracks();
          recorder = null;
          setState("idle");
        }
        return;
      }
      if (state === "requesting") {
        discarded = true;
      }
      releaseTracks();
      if (state !== "transcribing") setState("idle");
    }

    function cancel() {
      discarded = true;
      chunks = [];
      if (recorder && recorder.state && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch (_) {
          // Ignore
        }
      }
      recorder = null;
      releaseTracks();
      setState("idle");
    }

    function finishTranscription() {
      if (state === "transcribing") setState("idle");
    }

    return {
      isSupported,
      getState: () => state,
      getMaxSeconds: () => maxSec,
      start,
      stop,
      cancel,
      finishTranscription,
      destroy: cancel,
    };
  }

  /**
   * Browser SpeechSynthesis wrapper with graceful voice fallback and instant stop.
   */
  function createSpeechController(opts = {}) {
    let enabled = Boolean(opts.enabled);
    let speaking = false;
    const onChange = typeof opts.onChange === "function" ? opts.onChange : () => {};

    function getSynth() {
      if (opts.synthImpl) return opts.synthImpl;
      return typeof window !== "undefined" && window.speechSynthesis
        ? window.speechSynthesis
        : null;
    }

    function isSupported() {
      return Boolean(getSynth() && typeof SpeechSynthesisUtterance === "function");
    }

    function chooseVoice(synth) {
      try {
        const voices = typeof synth.getVoices === "function" ? synth.getVoices() : [];
        if (!Array.isArray(voices) || voices.length === 0) return null;
        return (
          voices.find((v) => v && /^en[-_](US|GB|IN)/i.test(v.lang || "") && v.localService) ||
          voices.find((v) => v && /^en/i.test(v.lang || "")) ||
          voices[0] ||
          null
        );
      } catch (_) {
        return null;
      }
    }

    function stop() {
      const synth = getSynth();
      if (synth && typeof synth.cancel === "function") {
        try {
          synth.cancel();
        } catch (_) {
          // Ignore
        }
      }
      if (speaking) {
        speaking = false;
        onChange(false);
      }
    }

    function speak(text) {
      const clean = String(text || "").trim();
      if (!enabled || !clean) return false;
      const synth = getSynth();
      if (!synth || typeof SpeechSynthesisUtterance !== "function") return false;

      stop();
      try {
        const utter = new SpeechSynthesisUtterance(clean);
        utter.rate = 1.02;
        utter.pitch = 1.0;
        const voice = chooseVoice(synth);
        if (voice) utter.voice = voice;
        utter.onstart = () => {
          speaking = true;
          onChange(true);
        };
        utter.onend = () => {
          speaking = false;
          onChange(false);
        };
        utter.onerror = () => {
          speaking = false;
          onChange(false);
        };
        synth.speak(utter);
        return true;
      } catch (_) {
        speaking = false;
        onChange(false);
        return false;
      }
    }

    return {
      isSupported,
      isEnabled: () => enabled,
      isSpeaking: () => speaking,
      setEnabled(val) {
        enabled = Boolean(val);
        if (!enabled) stop();
      },
      speak,
      stop,
    };
  }

  LeetAI.voice = {
    createVoiceRecorder,
    createSpeechController,
    mapMicError,
    pickMimeType,
    extensionForMime,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = LeetAI.voice;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
