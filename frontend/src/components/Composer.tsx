import { type KeyboardEvent, useEffect, useRef } from "react";
import { MicIcon, SendIcon, StopIcon } from "./icons";

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onStop: () => void;
  busy: boolean;
  voiceActive: boolean;
  voiceSupported: boolean;
  onToggleVoice: () => void;
  disabledReason: string | null;
}

export function Composer({ value, onChange, onSend, onStop, busy, voiceActive, voiceSupported, onToggleVoice, disabledReason }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onSend();
    }
  };

  return (
    <div className="mx-auto max-w-3xl">
      <div className="flex items-end gap-2 rounded-2xl border border-slate-300 bg-white p-2 shadow-sm focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-100">
        <button
          type="button"
          onClick={onToggleVoice}
          disabled={!voiceSupported}
          title={voiceSupported ? (voiceActive ? "End voice mode" : "Start voice mode") : "Voice needs Chrome or Edge (Web Speech API)"}
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition ${
            voiceActive ? "bg-indigo-600 text-white shadow-inner" : "bg-slate-100 text-slate-600 hover:bg-indigo-50 hover:text-indigo-600"
          } disabled:cursor-not-allowed disabled:opacity-40`}
          aria-pressed={voiceActive}
          aria-label="Toggle voice mode"
        >
          <MicIcon width={18} height={18} />
        </button>
        <textarea
          ref={ref}
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKey}
          maxLength={2000}
          placeholder={voiceActive ? "Voice is on. You can still type…" : "Message Aria…"}
          className="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-1 py-2 text-[15px] outline-none placeholder:text-slate-400"
        />
        {busy ? (
          <button
            type="button"
            onClick={onStop}
            title="Stop the reply"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-800 text-white hover:bg-slate-700"
            aria-label="Stop"
          >
            <StopIcon width={16} height={16} />
          </button>
        ) : null}
        <button
          type="button"
          onClick={onSend}
          disabled={!value.trim() || !!disabledReason}
          title={disabledReason ?? "Send (Enter)"}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-slate-300"
          aria-label="Send"
        >
          <SendIcon width={16} height={16} />
        </button>
      </div>
      <p className="mt-1.5 text-center text-[11px] text-slate-400">
        Demo with mock accounts. Answers come from Acme Cloud policy docs and are fact-checked against them by a second model.
      </p>
    </div>
  );
}
