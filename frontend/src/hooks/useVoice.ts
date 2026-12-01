import { useCallback, useEffect, useRef, useState } from "react";
import { splitSentences, toSpeech, words } from "../lib/format";

// Minimal typings for the Web Speech API (not in TypeScript's DOM lib).
interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [i: number]: SpeechRecognitionResultLike };
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const voiceSupported = typeof window !== "undefined" && !!recognitionCtor() && "speechSynthesis" in window;

/**
 * How long after the agent stops talking we still treat matching words as its own echo. Speech
 * recognition only finalises a transcript after ~1.5-2s of silence, so echo of the agent's last
 * sentence routinely arrives *after* it has stopped speaking; this has to outlast that delay.
 */
const ECHO_GRACE_MS = 4000;
/** Overlap with the agent's own words that counts as echo while it is (or just was) speaking. */
const ECHO_OVERLAP = 0.7;
/**
 * A plain overlap ratio cannot separate echo from a real reply, because real replies quote the
 * agent: "yes please issue that refund now" scores the same as the echo "your plan renew". They
 * differ in where they start. Echo is the agent's own sentence, so it opens on one of her words;
 * a reply of our own almost always opens on a word she did not just say ("yes", "stop", "what
 * about..."). So a moderate overlap counts as echo only when the first word is hers too.
 */
const LEAD_ECHO_OVERLAP = 0.5;
/**
 * A near-total match is echo whenever it arrives: a caller does not spontaneously recite the
 * sentence the agent just said. Applied for longer, to catch transcripts the recogniser held on to.
 */
const STRONG_ECHO_OVERLAP = 0.85;
const STRONG_ECHO_WINDOW_MS = 12_000;
/** Words the user must say (that are not the agent's echo) before we treat it as a barge-in. */
const BARGE_IN_MIN_WORDS = 2;
/**
 * Speakers leak the agent's first words into the mic immediately, and a mis-transcribed opening
 * ("I see you are Alice" -> "I see you or AI") can score below the echo threshold and read as a
 * barge-in. Ignore barge-ins for this long after speech starts; a real interruption continues past
 * it and is caught on the next recognition result.
 */
const BARGE_IN_GRACE_MS = 1200;

export interface VoiceCallbacks {
  /** A finished user utterance. */
  onUtterance(text: string): void;
  /** The user started talking over the agent (while it was thinking or speaking). */
  onBargeIn(): void;
  /** Whether the agent is currently busy (thinking) — speech during this time is a barge-in. */
  isAgentBusy(): boolean;
}

export function useVoice(callbacks: VoiceCallbacks) {
  const [active, setActive] = useState(false);
  const [interim, setInterim] = useState("");
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);

  const cb = useRef(callbacks);
  cb.current = callbacks;

  const activeRef = useRef(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const speakingRef = useRef(false);
  const spokenWords = useRef<Set<string>>(new Set());
  const speechEndedAt = useRef(0);
  const speechStartedAt = useRef(0);
  const speakToken = useRef(0);
  const bargedIn = useRef(false);

  /** Speakers leak the agent's voice into the mic; ignore transcripts that are mostly the agent's own words. */
  const isEcho = useCallback((heard: string) => {
    if (spokenWords.current.size === 0) return false;
    const sinceSpeech = Date.now() - speechEndedAt.current;
    const recentlySpeaking = speakingRef.current || sinceSpeech < ECHO_GRACE_MS;
    const w = words(heard);
    if (w.length === 0) return recentlySpeaking;
    const overlap = w.filter((x) => spokenWords.current.has(x)).length / w.length;
    if (recentlySpeaking) {
      if (overlap >= ECHO_OVERLAP) return true;
      return overlap >= LEAD_ECHO_OVERLAP && spokenWords.current.has(w[0]);
    }
    // Late transcript: only a near-perfect match is still assumed to be the agent's own voice.
    return sinceSpeech < STRONG_ECHO_WINDOW_MS && overlap >= STRONG_ECHO_OVERLAP;
  }, []);

  const stopSpeaking = useCallback(() => {
    speakToken.current++;
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    if (speakingRef.current) speechEndedAt.current = Date.now();
    speakingRef.current = false;
    setSpeaking(false);
  }, []);

  const speak = useCallback(
    (text: string) => {
      const clean = toSpeech(text);
      if (!clean || !("speechSynthesis" in window)) return;
      stopSpeaking();
      const token = ++speakToken.current;
      const synth = window.speechSynthesis;
      const voices = synth.getVoices();
      const voice =
        voices.find((v) => /en-US/i.test(v.lang) && /natural|google us english|samantha|aria|jenny/i.test(v.name)) ??
        voices.find((v) => /^en/i.test(v.lang));

      spokenWords.current = new Set(words(clean));
      speakingRef.current = true;
      speechStartedAt.current = Date.now();
      setSpeaking(true);
      // Queue sentence by sentence: Chrome silently stops long utterances after ~15 s.
      const sentences = splitSentences(clean);
      sentences.forEach((sentence, i) => {
        const u = new SpeechSynthesisUtterance(sentence);
        if (voice) u.voice = voice;
        u.lang = voice?.lang ?? "en-US";
        u.rate = 1.05;
        if (i === sentences.length - 1) {
          u.onend = u.onerror = () => {
            if (speakToken.current !== token) return;
            speakingRef.current = false;
            speechEndedAt.current = Date.now();
            setSpeaking(false);
          };
        }
        synth.speak(u);
      });
    },
    [stopSpeaking],
  );

  const teardown = useCallback(() => {
    activeRef.current = false;
    const rec = recRef.current;
    recRef.current = null;
    if (rec) {
      rec.onend = null;
      rec.onresult = null;
      rec.onerror = null;
      try {
        rec.abort();
      } catch {
        // already stopped
      }
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void ctxRef.current?.close().catch(() => undefined);
    ctxRef.current = null;
    setAnalyser(null);
  }, []);

  const stop = useCallback(() => {
    teardown();
    stopSpeaking();
    setActive(false);
    setInterim("");
  }, [teardown, stopSpeaking]);

  const start = useCallback(async () => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setError("Voice needs the Web Speech API. Please use Chrome or Edge.");
      return;
    }
    setError(null);
    try {
      // Echo cancellation keeps the agent's own voice (from the speakers) out of the mic as much as possible.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      streamRef.current = stream;
      const ctx = new AudioContext();
      ctxRef.current = ctx;
      const node = ctx.createAnalyser();
      node.fftSize = 1024;
      node.smoothingTimeConstant = 0.75;
      ctx.createMediaStreamSource(stream).connect(node);
      setAnalyser(node);
    } catch {
      setError("Microphone access was blocked. Allow the microphone in your browser to use voice.");
      teardown();
      return;
    }

    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";

    rec.onresult = (e) => {
      let finalText = "";
      let interimText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interimText += r[0].transcript;
      }
      const heard = (finalText || interimText).trim();
      if (!heard || isEcho(heard)) return;

      // Barge-in: the user talks over the agent while it is thinking or speaking. While it is
      // speaking, the opening grace window keeps the agent's own leaked first words from counting.
      const canBargeIn = speakingRef.current
        ? Date.now() - speechStartedAt.current > BARGE_IN_GRACE_MS
        : cb.current.isAgentBusy();
      if (!bargedIn.current && words(heard).length >= BARGE_IN_MIN_WORDS && canBargeIn) {
        bargedIn.current = true;
        stopSpeaking();
        cb.current.onBargeIn();
      }

      setInterim(interimText.trim());
      if (finalText.trim()) {
        bargedIn.current = false;
        setInterim("");
        cb.current.onUtterance(finalText.trim());
      }
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        setError("Speech recognition was blocked by the browser.");
        teardown();
        setActive(false);
        return;
      }
      if (e.error === "network") setError("Speech recognition lost its network connection; retrying…");
    };
    // Chrome ends continuous recognition after silence or ~60 s; keep it alive while voice mode is on.
    rec.onend = () => {
      if (!activeRef.current) return;
      try {
        rec.start();
      } catch {
        // start() throws if already started
      }
    };

    recRef.current = rec;
    activeRef.current = true;
    setActive(true);
    try {
      rec.start();
    } catch {
      // already started
    }
  }, [isEcho, stopSpeaking, teardown]);

  useEffect(() => () => stop(), [stop]);

  return { supported: voiceSupported, active, interim, speaking, error, analyser, start, stop, speak, stopSpeaking };
}
