import { useEffect, useRef } from "react";
import type { ChatMsg } from "../hooks/useAgent";
import { MessageItem } from "./MessageItem";

const STARTERS = [
  "What's your refund policy for monthly Pro plans?",
  "I'd like a refund for my last charge.",
  "How do I cancel my subscription?",
  "Can you write me a Python script?",
];

export function ChatView({ messages, restoring, onStarter }: { messages: ChatMsg[]; restoring: boolean; onStarter: (text: string) => void }) {
  const endRef = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  // Auto-scroll while streaming, unless the user scrolled up to read.
  useEffect(() => {
    if (pinned.current) endRef.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  return (
    <div ref={scroller} onScroll={onScroll} className="scrollbar-thin flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
        {restoring ? (
          <div className="py-20 text-center text-sm text-slate-400">Restoring your session…</div>
        ) : messages.length === 0 ? (
          <div className="py-12 text-center">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-500 text-2xl font-bold text-white shadow-lg">
              A
            </div>
            <h2 className="text-xl font-semibold text-slate-800">Hi, I'm Aria from Acme Cloud support</h2>
            <p className="mx-auto mt-2 max-w-md text-sm text-slate-500">
              Ask about plans, billing or policies, or sign in with a demo account to request a refund, cancellation or plan change. Type, or switch
              to voice with the mic.
            </p>
            <div className="mx-auto mt-6 grid max-w-xl gap-2 sm:grid-cols-2">
              {STARTERS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => onStarter(s)}
                  className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-left text-sm text-slate-600 shadow-sm transition hover:border-indigo-300 hover:text-indigo-700"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => <MessageItem key={m.id} msg={m} />)
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}
