import { type ReactNode, useEffect, useRef, useState } from "react";
import { ChatView } from "./components/ChatView";
import { Composer } from "./components/Composer";
import { DemoPanel } from "./components/DemoPanel";
import { ActivityIcon, PlusIcon, ShieldIcon, SlidersIcon, XIcon } from "./components/icons";
import { ObservabilityDrawer } from "./components/ObservabilityDrawer";
import { VoicePanel } from "./components/VoicePanel";
import { useAgent } from "./hooks/useAgent";
import { type Connection, useHealth } from "./hooks/useHealth";
import { useVoice } from "./hooks/useVoice";
import type { Chaos, Health, SessionState } from "./lib/types";

const NO_CHAOS: Chaos = { toolFailureRate: 0, llmFault: null };

export default function App() {
  const { health, connection } = useHealth();
  const agent = useAgent();
  const [draft, setDraft] = useState("");
  const [chaos, setChaos] = useState<Chaos>(NO_CHAOS);
  const [drawerOpen, setDrawerOpen] = useState(() => typeof window !== "undefined" && window.innerWidth >= 1280);
  const [panelOpen, setPanelOpen] = useState(false);

  const chaosRef = useRef(chaos);
  chaosRef.current = chaos;
  const busyRef = useRef(agent.busy);
  busyRef.current = agent.busy;
  const voiceOnRef = useRef(false);

  const chaosOpts = () => {
    const c = chaosRef.current;
    return c.toolFailureRate > 0 || c.llmFault ? { chaos: c } : {};
  };

  const voice = useVoice({
    onUtterance: (text) => {
      void (async () => {
        const done = await agent.send(text, "voice", chaosOpts());
        // Speak only the final, guardrail-checked text (never a draft that might be retracted).
        if (done && !done.interrupted && voiceOnRef.current) voice.speak(done.text);
      })();
    },
    onBargeIn: () => {
      agent.interrupt("You interrupted Aria.");
    },
    isAgentBusy: () => busyRef.current,
  });
  voiceOnRef.current = voice.active;

  const sendText = (text: string) => {
    if (!text.trim()) return;
    voice.stopSpeaking();
    setDraft("");
    setPanelOpen(false);
    void agent.send(text, "text", chaosOpts());
  };

  const stopAll = () => {
    voice.stopSpeaking();
    agent.interrupt();
  };

  // Esc stops the agent (typing or speaking).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        voice.stopSpeaking();
        agent.interrupt();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [voice.stopSpeaking, agent.interrupt]);

  const lastAssistant = [...agent.messages].reverse().find((m) => m.role === "assistant");
  const runningStep = lastAssistant?.role === "assistant" ? lastAssistant.steps.findLast((s) => s.status === "running") : undefined;
  const phase = voice.speaking ? "speaking" : agent.busy ? "thinking" : "listening";

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-slate-200 bg-white px-4 py-2.5">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-500 font-bold text-white shadow">A</div>
        <div className="min-w-0">
          <h1 className="truncate text-sm font-semibold text-slate-800">Acme Cloud Support</h1>
          <p className="truncate text-xs text-slate-500">Aria · AI support agent</p>
        </div>
        <ConnectionPill connection={connection} health={health} />
        <div className="ml-auto flex items-center gap-2">
          <SessionBadge state={agent.session} />
          <HeaderButton onClick={() => setPanelOpen(true)} label="Demo" className="lg:hidden">
            <SlidersIcon />
          </HeaderButton>
          <HeaderButton onClick={() => { voice.stop(); agent.newSession(); }} label="New chat">
            <PlusIcon />
          </HeaderButton>
          <HeaderButton onClick={() => setDrawerOpen((o) => !o)} label="Traces" active={drawerOpen}>
            <ActivityIcon />
          </HeaderButton>
        </div>
      </header>

      {health && !health.llmConfigured && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-center text-xs text-amber-800">
          The server has no GEMINI_API_KEY configured, so replies will fall back to a safe escalation message.
        </div>
      )}

      <div className="relative flex min-h-0 flex-1">
        <aside className="scrollbar-thin hidden w-80 shrink-0 overflow-y-auto border-r border-slate-200 bg-white lg:block">
          <DemoPanel health={health} chaos={chaos} onChaos={setChaos} tickets={agent.tickets} onUse={setDraft} />
        </aside>

        {panelOpen && (
          <div className="fixed inset-0 z-40 lg:hidden">
            <div className="absolute inset-0 bg-slate-900/30" onClick={() => setPanelOpen(false)} />
            <div className="scrollbar-thin absolute inset-y-0 left-0 w-80 max-w-[90%] overflow-y-auto bg-white shadow-xl">
              <div className="flex justify-end p-2">
                <button type="button" onClick={() => setPanelOpen(false)} className="rounded-md p-1 text-slate-500 hover:bg-slate-100" aria-label="Close">
                  <XIcon />
                </button>
              </div>
              <DemoPanel
                health={health}
                chaos={chaos}
                onChaos={setChaos}
                tickets={agent.tickets}
                onUse={(t) => {
                  setDraft(t);
                  setPanelOpen(false);
                }}
              />
            </div>
          </div>
        )}

        <main className="flex min-w-0 flex-1 flex-col">
          {(chaos.toolFailureRate > 0 || chaos.llmFault) && (
            <div className="border-b border-rose-200 bg-rose-50 px-4 py-1 text-center text-xs text-rose-700">
              Chaos mode on:{chaos.toolFailureRate > 0 && ` tools fail ${chaos.toolFailureRate * 100}% of calls`}
              {chaos.llmFault && ` · primary LLM ${chaos.llmFault.replace("_", " ")}`}
            </div>
          )}
          <ChatView messages={agent.messages} restoring={agent.restoring} onStarter={sendText} />
          <div className="border-t border-slate-200 bg-slate-50/90 px-4 pb-3 pt-3 backdrop-blur">
            {voice.active && (
              <VoicePanel
                analyser={voice.analyser}
                phase={phase}
                interim={voice.interim}
                statusLabel={runningStep?.label ?? null}
                agentText={lastAssistant?.text ?? ""}
                error={voice.error}
                onInterrupt={stopAll}
                onEnd={voice.stop}
              />
            )}
            {!voice.active && voice.error && <p className="mx-auto mb-2 max-w-3xl text-center text-xs text-rose-600">{voice.error}</p>}
            <Composer
              value={draft}
              onChange={setDraft}
              onSend={() => sendText(draft)}
              onStop={stopAll}
              busy={agent.busy}
              voiceActive={voice.active}
              voiceSupported={voice.supported}
              onToggleVoice={() => (voice.active ? voice.stop() : void voice.start())}
              disabledReason={null}
            />
          </div>
        </main>

        {drawerOpen && (
          <>
            <div className="fixed inset-0 z-30 bg-slate-900/30 xl:hidden" onClick={() => setDrawerOpen(false)} />
            <div className="fixed inset-y-0 right-0 z-40 w-full max-w-md border-l border-slate-200 shadow-xl xl:static xl:z-auto xl:w-[420px] xl:max-w-none xl:shadow-none">
              <ObservabilityDrawer traces={agent.traces} onClose={() => setDrawerOpen(false)} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function HeaderButton({
  onClick,
  label,
  active,
  className = "",
  children,
}: {
  onClick: () => void;
  label: string;
  active?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
        active ? "border-indigo-200 bg-indigo-50 text-indigo-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
      } ${className}`}
    >
      {children}
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}

function ConnectionPill({ connection, health }: { connection: Connection; health: Health | null }) {
  let tone = "bg-slate-100 text-slate-600";
  let dot = "bg-slate-400 animate-pulse";
  let text = "Connecting…";
  if (connection === "online") {
    tone = "bg-emerald-50 text-emerald-700";
    dot = "bg-emerald-500";
    text = "Online";
  } else if (connection === "degraded") {
    tone = "bg-amber-50 text-amber-700";
    dot = "bg-amber-500";
    text = !health?.llmConfigured ? "LLM not configured" : health.index?.state === "error" ? "Docs index error" : "Indexing docs…";
  } else if (connection === "offline") {
    tone = "bg-rose-50 text-rose-700";
    dot = "bg-rose-500";
    text = "Server offline";
  } else {
    text = "Waking up server…";
  }
  return (
    <span className={`hidden items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium md:inline-flex ${tone}`} title={health?.index?.error ?? undefined}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {text}
    </span>
  );
}

function SessionBadge({ state }: { state: SessionState }) {
  if (state.locked) {
    return <span className="rounded-full bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 ring-1 ring-rose-200">Verification locked</span>;
  }
  if (!state.verified) {
    return <span className="hidden rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-medium text-slate-500 sm:inline">Not signed in</span>;
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-200">
      <ShieldIcon width={11} height={11} />
      {state.customerName}
      {state.tier && <span className="uppercase text-emerald-600">· {state.tier}</span>}
      {state.contractStatus && <span className="hidden text-emerald-600 md:inline">· {state.contractStatus.replace(/_/g, " ")}</span>}
    </span>
  );
}
