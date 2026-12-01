import Markdown from "react-markdown";
import type { ChatMsg } from "../hooks/useAgent";
import { linkCitations } from "../lib/format";
import { MicIcon } from "./icons";
import { Evidence, Notices, Tickets } from "./Insights";
import { StepTimeline } from "./StepTimeline";

function ModalityTag({ modality }: { modality: "text" | "voice" }) {
  if (modality !== "voice") return null;
  return (
    <span className="inline-flex items-center gap-0.5 text-[10px] font-medium uppercase tracking-wide text-indigo-400" title="Sent by voice">
      <MicIcon width={10} height={10} /> voice
    </span>
  );
}

export function MessageItem({ msg }: { msg: ChatMsg }) {
  if (msg.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] text-right">
          <ModalityTag modality={msg.modality} />
          <div className="mt-0.5 whitespace-pre-wrap rounded-2xl rounded-br-md bg-indigo-600 px-4 py-2.5 text-left text-[15px] text-white shadow-sm">
            {msg.text}
          </div>
        </div>
      </div>
    );
  }

  const streaming = msg.status === "streaming";
  const thinking = streaming && !msg.text;

  return (
    <div className="flex gap-3">
      <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500 to-violet-500 text-xs font-bold text-white">
        A
      </div>
      <div className="min-w-0 max-w-[90%] flex-1">
        <div className="mb-1 flex items-center gap-2 text-xs text-slate-500">
          <span className="font-semibold text-slate-700">Aria</span>
          <ModalityTag modality={msg.modality} />
          {msg.status === "interrupted" && <span className="rounded bg-slate-200 px-1.5 text-[10px] uppercase text-slate-600">interrupted</span>}
          {msg.restored && <span className="text-slate-400">· from session history</span>}
        </div>

        <StepTimeline steps={msg.steps} live={streaming} />

        <div className="rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-2.5 text-[15px] shadow-sm">
          {thinking ? (
            <span className="inline-flex items-center gap-1 py-1 text-slate-400">
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400 [animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400 [animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-400" />
            </span>
          ) : msg.text ? (
            <div className={`prose-chat ${streaming ? "caret" : ""}`}>
              <Markdown
                components={{
                  a: ({ href, children }) =>
                    href?.startsWith("#cite:") ? (
                      <span className="mx-0.5 inline-flex items-center rounded bg-indigo-50 px-1.5 py-px align-baseline text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-200">
                        {children}
                      </span>
                    ) : (
                      <a href={href} target="_blank" rel="noreferrer" className="text-indigo-600 underline">
                        {children}
                      </a>
                    ),
                }}
              >
                {linkCitations(msg.text)}
              </Markdown>
            </div>
          ) : (
            <span className="text-slate-400 italic">{msg.status === "interrupted" ? "(stopped before replying)" : "(no reply)"}</span>
          )}
        </div>

        <Notices notices={msg.notices} />
        <Tickets tickets={msg.tickets} />
        <Evidence msg={msg} />
        {msg.citations.length > 0 && !msg.retrievals.length && (
          <div className="mt-1.5 text-[11px] text-slate-500">Sources: {msg.citations.join(" · ")}</div>
        )}
      </div>
    </div>
  );
}
