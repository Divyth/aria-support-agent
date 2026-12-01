import { useMemo, useState } from "react";
import type { TurnTrace } from "../hooks/useAgent";
import { fmtCost, fmtMs, fmtTokens } from "../lib/format";
import type { Span } from "../lib/types";
import { ChevronIcon, XIcon } from "./icons";

const SPAN_COLOR: Record<Span["kind"], string> = {
  llm: "bg-violet-500",
  tool: "bg-sky-500",
  retrieval: "bg-emerald-500",
  verify: "bg-amber-500",
  system: "bg-rose-500",
};

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2" title={hint}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{label}</div>
      <div className="font-mono text-sm font-semibold text-slate-800">{value}</div>
    </div>
  );
}

export function ObservabilityDrawer({ traces, onClose }: { traces: TurnTrace[]; onClose: () => void }) {
  const totals = useMemo(() => {
    const done = traces.filter((t) => t.summary);
    const sum = (f: (t: TurnTrace) => number) => done.reduce((n, t) => n + f(t), 0);
    return {
      turns: traces.length,
      tokensIn: sum((t) => t.summary!.tokensIn),
      tokensOut: sum((t) => t.summary!.tokensOut),
      cost: sum((t) => t.summary!.costUsd),
      avgLatency: done.length ? sum((t) => t.summary!.latencyMs) / done.length : 0,
      llmCalls: sum((t) => t.summary!.llmCalls),
      toolCalls: sum((t) => t.summary!.toolCalls),
    };
  }, [traces]);

  const ordered = useMemo(() => traces.slice().reverse(), [traces]);

  return (
    <aside className="flex h-full flex-col bg-slate-50">
      <div className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-800">Observability</h2>
          <p className="text-[11px] text-slate-500">Prompt traces, latency, tokens and cost per turn</p>
        </div>
        <button type="button" onClick={onClose} className="rounded-md p-1 text-slate-500 hover:bg-slate-100" aria-label="Close observability drawer">
          <XIcon />
        </button>
      </div>

      <div className="grid grid-cols-3 gap-2 border-b border-slate-200 p-3">
        <Stat label="Turns" value={String(totals.turns)} />
        <Stat label="Avg latency" value={fmtMs(totals.avgLatency)} />
        <Stat label="Est. cost" value={fmtCost(totals.cost)} hint="What these calls would cost at paid-tier list prices (the demo runs on the free tier)" />
        <Stat label="Tokens in" value={fmtTokens(totals.tokensIn)} />
        <Stat label="Tokens out" value={fmtTokens(totals.tokensOut)} />
        <Stat label="LLM / tools" value={`${totals.llmCalls} / ${totals.toolCalls}`} />
      </div>

      <div className="scrollbar-thin flex-1 space-y-2 overflow-y-auto p-3">
        {ordered.length === 0 && <p className="py-10 text-center text-xs text-slate-400">Send a message to see its trace here.</p>}
        {ordered.map((t, i) => (
          <TurnCard key={t.turnId} trace={t} index={traces.length - i} defaultOpen={i === 0} />
        ))}
      </div>
    </aside>
  );
}

function TurnCard({ trace, index, defaultOpen }: { trace: TurnTrace; index: number; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [selected, setSelected] = useState<string | null>(null);
  const s = trace.summary;
  const end = Math.max(s?.latencyMs ?? 0, ...trace.spans.map((x) => x.startMs + (x.durationMs ?? 0)), 1);

  return (
    <div className="rounded-lg border border-slate-200 bg-white">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-start gap-2 p-2.5 text-left">
        <ChevronIcon className={`mt-0.5 shrink-0 text-slate-400 transition-transform ${open ? "rotate-90" : ""}`} width={12} height={12} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-semibold text-slate-400">#{index}</span>
            {trace.modality === "voice" && <span className="text-[10px] font-semibold uppercase text-indigo-500">voice</span>}
            {trace.live && <span className="animate-pulse text-[10px] font-semibold uppercase text-emerald-600">live</span>}
            <span className="truncate text-xs font-medium text-slate-700">{trace.userText || "(turn)"}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-[11px] text-slate-500">
            <span>{s ? fmtMs(s.latencyMs) : "…"}</span>
            {s && (
              <>
                <span>
                  {fmtTokens(s.tokensIn)}↑ {fmtTokens(s.tokensOut)}↓
                </span>
                <span>{fmtCost(s.costUsd)}</span>
                <span>
                  {s.llmCalls} llm · {s.toolCalls} tool
                </span>
              </>
            )}
          </div>
        </div>
      </button>

      {open && (
        <div className="border-t border-slate-100 px-2.5 pb-2.5 pt-2">
          {trace.spans.length === 0 && <p className="text-xs text-slate-400">Waiting for spans…</p>}
          <ul className="space-y-1">
            {trace.spans.map((span) => (
              <li key={span.id}>
                <button
                  type="button"
                  onClick={() => setSelected((cur) => (cur === span.id ? null : span.id))}
                  className={`w-full rounded px-1 py-0.5 text-left hover:bg-slate-50 ${selected === span.id ? "bg-slate-50" : ""}`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className={`truncate font-mono ${span.status === "error" ? "text-rose-600" : "text-slate-700"}`}>
                      {span.name}
                      {span.model && <span className="text-slate-400"> · {span.model}</span>}
                    </span>
                    <span className="shrink-0 font-mono text-slate-500">{fmtMs(span.durationMs)}</span>
                  </div>
                  <div className="relative mt-0.5 h-1.5 rounded bg-slate-100">
                    <div
                      className={`absolute h-1.5 rounded ${SPAN_COLOR[span.kind]} ${span.status === "error" ? "opacity-50" : ""} ${span.durationMs == null ? "animate-pulse" : ""}`}
                      style={{
                        left: `${(span.startMs / end) * 100}%`,
                        width: `${Math.max(0.8, ((span.durationMs ?? end - span.startMs) / end) * 100)}%`,
                      }}
                    />
                  </div>
                </button>
                {selected === span.id && <SpanDetail span={span} />}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function SpanDetail({ span }: { span: Span }) {
  const meta = Object.keys(span.meta ?? {}).length ? JSON.stringify(span.meta, null, 2) : null;
  return (
    <div className="mt-1 space-y-2 rounded-md border border-slate-200 bg-slate-50 p-2 text-[11px]">
      <div className="flex flex-wrap gap-x-3 font-mono text-slate-600">
        <span>status: {span.status}</span>
        <span>start: +{fmtMs(span.startMs)}</span>
        {span.model && (
          <>
            <span>tokens: {span.tokensIn} in / {span.tokensOut} out</span>
            <span title={span.meta?.costApprox ? "This model is not on Gemini's published price list; costed at the highest Flash rate (upper bound)." : undefined}>
              cost: {fmtCost(span.costUsd)}
              {span.meta?.costApprox ? " (upper bound)" : ""}
            </span>
          </>
        )}
      </div>
      {span.error && <Block title="Error" text={span.error} tone="error" />}
      {span.input && <Block title={span.kind === "llm" || span.kind === "verify" ? "Prompt" : "Input"} text={span.input} />}
      {span.output && <Block title="Output" text={span.output} />}
      {meta && <Block title="Meta" text={meta} />}
    </div>
  );
}

function Block({ title, text, tone }: { title: string; text: string; tone?: "error" }) {
  return (
    <div>
      <div className="mb-0.5 font-semibold text-slate-500">{title}</div>
      <pre
        className={`scrollbar-thin max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border bg-white p-2 font-mono text-[10.5px] leading-relaxed ${
          tone === "error" ? "border-rose-200 text-rose-700" : "border-slate-200 text-slate-700"
        }`}
      >
        {text}
      </pre>
    </div>
  );
}
