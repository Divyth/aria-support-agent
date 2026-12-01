import { StopIcon, XIcon } from "./icons";
import { Waveform, type WavePhase } from "./Waveform";

interface Props {
  analyser: AnalyserNode | null;
  phase: WavePhase;
  interim: string;
  statusLabel: string | null;
  agentText: string;
  error: string | null;
  onInterrupt: () => void;
  onEnd: () => void;
}

const PHASE_LABEL: Record<WavePhase, string> = {
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
};

export function VoicePanel({ analyser, phase, interim, statusLabel, agentText, error, onInterrupt, onEnd }: Props) {
  return (
    <div className="mx-auto mb-3 max-w-3xl rounded-2xl border border-indigo-200 bg-gradient-to-b from-indigo-50 to-white p-4 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-indigo-700">
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-indigo-400 opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-indigo-500" />
          </span>
          Voice mode · {PHASE_LABEL[phase]}
          {phase === "thinking" && statusLabel && <span className="font-normal text-slate-500">— {statusLabel}…</span>}
        </div>
        <div className="flex gap-2">
          {phase !== "listening" && (
            <button
              type="button"
              onClick={onInterrupt}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <StopIcon width={12} height={12} /> Interrupt
            </button>
          )}
          <button
            type="button"
            onClick={onEnd}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-700"
          >
            <XIcon width={12} height={12} /> End voice
          </button>
        </div>
      </div>

      <Waveform analyser={analyser} phase={phase} />

      <div className="space-y-1 text-sm">
        <p className="min-h-5 text-slate-700">
          <span className="font-semibold text-indigo-600">You: </span>
          {interim ? <span className="italic">{interim}</span> : <span className="text-slate-400">{phase === "listening" ? "say something…" : "…"}</span>}
        </p>
        {phase !== "listening" && agentText && (
          <p className="line-clamp-2 text-slate-500">
            <span className="font-semibold text-violet-600">Aria: </span>
            {agentText}
          </p>
        )}
      </div>
      {error && <p className="mt-2 text-xs text-rose-600">{error}</p>}
      <p className="mt-2 text-[11px] text-slate-400">Talk over Aria at any time to interrupt. Headphones give the cleanest barge-in.</p>
    </div>
  );
}
