import { useState } from "react";
import type { Step } from "../hooks/useAgent";
import { fmtMs } from "../lib/format";
import { AlertIcon, CheckIcon, ChevronIcon, SpinnerIcon, XIcon } from "./icons";

const KIND_LABEL: Record<Step["kind"], string> = {
  llm: "LLM",
  tool: "Tool",
  retrieval: "RAG",
  verify: "Guard",
  system: "System",
};

const KIND_STYLE: Record<Step["kind"], string> = {
  llm: "bg-violet-50 text-violet-700 ring-violet-200",
  tool: "bg-sky-50 text-sky-700 ring-sky-200",
  retrieval: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  verify: "bg-amber-50 text-amber-700 ring-amber-200",
  system: "bg-rose-50 text-rose-700 ring-rose-200",
};

function StatusIcon({ status }: { status: Step["status"] }) {
  switch (status) {
    case "running":
      return <SpinnerIcon className="text-indigo-500" />;
    case "ok":
      return <CheckIcon className="text-emerald-600" />;
    case "error":
      return <XIcon className="text-rose-600" />;
    case "warning":
      return <AlertIcon className="text-amber-500" />;
  }
}

export function StepTimeline({ steps, live }: { steps: Step[]; live: boolean }) {
  const [open, setOpen] = useState(true);
  if (steps.length === 0) return null;
  const total = steps.reduce((n, s) => n + (s.durationMs ?? 0), 0);
  const tools = steps.filter((s) => s.kind === "tool").length;
  const running = steps.find((s) => s.status === "running");

  return (
    <div className="mb-2 rounded-lg border border-slate-200 bg-white/70">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-500 hover:text-slate-700"
        aria-expanded={open}
      >
        <ChevronIcon className={`transition-transform ${open ? "rotate-90" : ""}`} width={12} height={12} />
        {live && running ? (
          <span className="font-medium text-indigo-600">{running.label}…</span>
        ) : (
          <span>
            {steps.length} steps · {tools} tool call{tools === 1 ? "" : "s"} · {fmtMs(total)}
          </span>
        )}
      </button>
      {open && (
        <ol className="space-y-1 px-3 pb-2">
          {steps.map((s) => (
            <li key={s.id} className="text-xs">
              <div className="flex items-start gap-2">
                <span className="mt-0.5 shrink-0">
                  <StatusIcon status={s.status} />
                </span>
                <span className={`mt-px shrink-0 rounded px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide ring-1 ${KIND_STYLE[s.kind]}`}>
                  {KIND_LABEL[s.kind]}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className={`font-medium ${s.status === "error" ? "text-rose-700" : "text-slate-700"}`}>{s.label}</span>
                    {s.kind === "tool" && <code className="font-mono text-[11px] text-slate-400">{s.name}</code>}
                    {s.durationMs != null && <span className="text-slate-400">{fmtMs(s.durationMs)}</span>}
                    {(s.attempts ?? 1) > 1 && <span className="text-amber-600">{s.attempts} attempts</span>}
                  </div>
                  {s.detail && s.status !== "warning" && <div className="text-slate-500">{s.detail}</div>}
                  {s.args && Object.keys(s.args).length > 0 && (
                    <div className="truncate font-mono text-[11px] text-slate-400" title={JSON.stringify(s.args)}>
                      {JSON.stringify(s.args)}
                    </div>
                  )}
                  {s.warnings.map((w) => (
                    <div key={w} className="text-amber-700">
                      ↻ {w}
                    </div>
                  ))}
                  {s.error && <div className="text-rose-600">{s.error}</div>}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
