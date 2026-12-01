import { useState } from "react";
import type { AssistantMsg, Notice } from "../hooks/useAgent";
import { AlertIcon, ChevronIcon, DocIcon, ShieldIcon, TicketIcon } from "./icons";

const NOTICE_STYLE: Record<Notice["level"], string> = {
  info: "border-sky-200 bg-sky-50 text-sky-800",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
  error: "border-rose-200 bg-rose-50 text-rose-800",
};

export function Notices({ notices }: { notices: Notice[] }) {
  if (notices.length === 0) return null;
  return (
    <div className="mt-2 space-y-1">
      {notices.map((n, i) => (
        <div key={i} className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs ${NOTICE_STYLE[n.level]}`}>
          <AlertIcon className="mt-px shrink-0" width={13} height={13} />
          <span>{n.text}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Customer-facing reasons. A ticket's `summary` is an internal handoff note (it can name the verified
 * account, quote evidence, etc.), so it is never rendered in the chat — only in the demo sidebar.
 */
const TICKET_REASON: Record<string, string> = {
  low_confidence_retrieval: "We don't have a documented answer for this, so a support specialist will confirm it.",
  unverified_answer: "The draft answer couldn't be verified against our policies, so a specialist will confirm it.",
  agent_step_limit: "This request needs a person to finish it.",
  service_degraded: "Our assistant is having technical trouble, so a person will pick this up.",
  verification_locked: "Identity verification is locked on this session. Our account security team will help.",
};

export function Tickets({ tickets }: { tickets: AssistantMsg["tickets"] }) {
  if (tickets.length === 0) return null;
  return (
    <div className="mt-2 space-y-1">
      {tickets.map((t) => (
        <div key={t.id} className="flex items-start gap-2 rounded-md border border-orange-200 bg-orange-50 px-2.5 py-1.5 text-xs text-orange-900">
          <TicketIcon className="mt-px shrink-0" width={13} height={13} />
          <div>
            <span className="font-semibold">Escalated to a human · {t.id}</span>
            <span className="ml-1 rounded bg-orange-100 px-1 text-[10px] uppercase">{t.priority}</span>
            <div className="text-orange-800">{TICKET_REASON[t.reason] ?? "A support specialist will follow up."}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

const VERDICT_STYLE: Record<string, string> = {
  pass: "text-emerald-700 bg-emerald-50 ring-emerald-200",
  unverified: "text-amber-700 bg-amber-50 ring-amber-200",
  retracted: "text-rose-700 bg-rose-50 ring-rose-200",
};

/** RAG + guardrail evidence for one answer: what was retrieved, how confident, and the verifier verdict. */
export function Evidence({ msg }: { msg: AssistantMsg }) {
  const [open, setOpen] = useState(false);
  const { retrievals, grounding } = msg;
  if (retrievals.length === 0 && !grounding) return null;
  const top = retrievals.length ? Math.max(...retrievals.map((r) => r.topScore)) : null;
  const lowConfidence = retrievals.some((r) => !r.confident);

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {grounding && (
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ring-1 ${VERDICT_STYLE[grounding.action] ?? VERDICT_STYLE.unverified}`}
            title={grounding.reasoning}
          >
            <ShieldIcon width={11} height={11} />
            {grounding.action === "pass" ? "Grounded" : grounding.action === "retracted" ? "Retracted" : "Unverified"} · {grounding.verdict.replace(/_/g, " ")}
            {grounding.action !== "unverified" && ` · ${Math.round(grounding.confidence * 100)}%`}
          </span>
        )}
        {top != null && (
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ring-1 ${
              lowConfidence ? "bg-amber-50 text-amber-700 ring-amber-200" : "bg-slate-50 text-slate-600 ring-slate-200"
            }`}
          >
            <DocIcon width={11} height={11} />
            retrieval top score {top.toFixed(2)}
            {lowConfidence && " · below threshold"}
          </span>
        )}
        <button type="button" onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-0.5 text-slate-500 hover:text-indigo-600">
          <ChevronIcon className={`transition-transform ${open ? "rotate-90" : ""}`} width={11} height={11} />
          {open ? "Hide" : "Show"} sources & guardrail
        </button>
      </div>

      {open && (
        <div className="mt-2 space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs">
          {retrievals.map((r, i) => (
            <div key={i}>
              <div className="mb-1 flex flex-wrap items-center gap-x-2 text-slate-600">
                <span className="font-semibold">Query:</span>
                <span className="italic">“{r.query}”</span>
                <span className="text-slate-400">tiers: {r.tiers?.join(", ") ?? "all"}</span>
              </div>
              <ScoreBar score={r.topScore} threshold={r.threshold} />
              <ul className="mt-1.5 space-y-1">
                {r.chunks.map((c) => (
                  <li key={c.source} className="rounded border border-slate-200 bg-white p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-700">{c.source}</span>
                      <span className={`font-mono ${c.score >= r.threshold ? "text-emerald-600" : "text-slate-400"}`}>{c.score.toFixed(3)}</span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-slate-500">{c.preview}</p>
                  </li>
                ))}
                {r.chunks.length === 0 && <li className="text-slate-500">No chunks matched.</li>}
              </ul>
            </div>
          ))}
          {grounding && (
            <div className="border-t border-slate-200 pt-2">
              <div className="font-semibold text-slate-600">Secondary verification (LLM judge)</div>
              <p className="mt-0.5 text-slate-600">{grounding.reasoning || "—"}</p>
              {grounding.unsupportedClaims.length > 0 && (
                <ul className="mt-1 list-disc pl-4 text-rose-700">
                  {grounding.unsupportedClaims.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ScoreBar({ score, threshold }: { score: number; threshold: number }) {
  const pct = (v: number) => `${Math.max(0, Math.min(1, v)) * 100}%`;
  return (
    <div className="relative mt-5 h-2 rounded-full bg-slate-200" title={`top score ${score.toFixed(3)} vs threshold ${threshold}`}>
      <div className={`h-2 rounded-full ${score >= threshold ? "bg-emerald-500" : "bg-amber-500"}`} style={{ width: pct(score) }} />
      <div className="absolute -top-1 h-4 w-0.5 bg-slate-700" style={{ left: pct(threshold) }} />
      <span className="absolute -top-4 -translate-x-1/2 text-[10px] text-slate-500" style={{ left: pct(threshold) }}>
        threshold {threshold}
      </span>
    </div>
  );
}
