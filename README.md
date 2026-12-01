# Aria — Customer Support AI Agent

A fullstack support agent for a fictional cloud product ("Acme Cloud") that handles the same
conversation over **streaming chat and voice**, answers only from **retrieved policy documents**,
chains **mock tools** to act on an account, and shows its own **traces, latency, tokens and cost**.

- **Live demo:** _<add URL>_
- **Walkthrough:** _<add Loom URL>_
- **Stack:** React + Vite + TypeScript · Node + Express + TypeScript · Qdrant · Gemini

> Everything runs on free tiers. Demo accounts are mock data; no real customer data is involved.

---

## Quick start

```bash
# 1. Vector database (or use a free Qdrant Cloud cluster)
docker run -d --name qdrant -p 6333:6333 qdrant/qdrant:latest

# 2. Backend
cd backend
cp .env.example .env          # add GEMINI_API_KEY, set QDRANT_URL=http://localhost:6333
npm install
npm run models                # shows which Gemini models your key can use
npm run dev                   # http://localhost:8787

# 3. Frontend (second terminal)
cd frontend
npm install
npm run dev                   # http://localhost:5173
```

| Command (in `backend/`) | Purpose |
|---|---|
| `npm test` | 78 tests. The 4 Qdrant tests skip automatically when no Qdrant is reachable. |
| `npm run e2e` | 16 live scenarios against a running server and real Gemini. |
| `npm run ingest` | Prints the chunk breakdown and force-rebuilds the index. |

**Demo accounts** (also listed in the UI sidebar), each wired to a different policy outcome:

| Login | Scenario |
|---|---|
| `alice@example.com` / `1234` | Pro monthly, charged 5 days ago → **$40 refund allowed** |
| `bob@example.com` / `2345` | Pro annual, charged 60 days ago → **outside the refund window** |
| `carol@example.com` / `3456` | Enterprise → **never self-service**, routed to an account manager |
| `dev@example.com` / `4567` | Open billing dispute → **all account changes blocked** |
| `erin@example.com` / `5678` | Free, no card → **upgrade blocked** |
| `frank@example.com` / `6789` | Past due, refund already used this year |

---

## Architecture

```
  Browser (React + Vite)
  ├── Chat          ──┐                             ┌── Gemini  (agent + verifier LLM)
  ├── Voice          │   POST /api/chat             ├── Gemini  (embeddings)
  │   Web Speech API │   (SSE: one event per step)  ├── Qdrant  (vector DB, tier-filtered)
  └── Trace drawer  ──┘                             └── SQLite  (sessions + traces)
                        Node + Express
                        └── Agent loop ── Tools ── Policy engine (deterministic rules)
```

Voice and chat are the **same agent and the same session**: the browser transcribes speech, sends it
down the identical endpoint with `modality: "voice"`, and speaks the final answer back. So you can
verify by typing and continue by talking.

### A turn, end to end

```
user message
    │
 1. LOAD      session from SQLite · last 12 messages · system prompt with session facts
    │
 2. THINK ◄───────────────────────────┐   Gemini streams text + function calls
    │ tool calls?                     │   (retry → fallback chain → circuit breaker)
    ├─ yes ─► 3. ACT: run the tool    │   gates enforced in code, not by the prompt
    │         4. OBSERVE: feed back ──┘   (max 8 rounds, then escalate)
    │
    └─ no ──► 5. VERIFY   second LLM checks the answer against retrieved evidence
              6. RESPOND  final text + citations, trace saved, `done` event
```

Every arrow above is streamed to the UI as it happens, so the step timeline is the agent's real
state machine rather than a decorative progress bar.

### Streaming contract

`POST /api/chat` returns SSE. The event types are the integration surface between backend and UI:

| Event | UI effect |
|---|---|
| `session` | Stores the session id so the next message continues the conversation |
| `step` | Live status row: tool, LLM, retrieval, verification, retry |
| `token` | Appends streamed text |
| `reset` / `replace` | Rolls back text after a mid-stream failure, or swaps in a withdrawn answer |
| `retrieval` | Chunks, scores and the confidence threshold |
| `grounding` | Verifier verdict |
| `escalation` | Ticket card |
| `trace` | Feeds the observability drawer |
| `error` / `done` | Final text, citations, session state, trace summary |

---

## RAG and chunking choices

**Corpus:** 11 markdown policy documents (~14.7 KB) → **46 chunks** → `gemini-embedding-001` at 768
dimensions → Qdrant with cosine distance.

**Chunking: split on headings, not on a fixed window.** Support policies are already written as
short, self-contained rules ("Pro plan", "Exceptions", "Annual billing"), so a heading is a real
semantic boundary. Splitting every N characters would cut the refund window away from the plan it
applies to, which is exactly the error that produces a confidently wrong answer.

| Parameter | Value | Why |
|---|---|---|
| Split boundary | Markdown headings (`#`–`###`) | Matches how policy is authored and cited |
| `maxChars` | 1600 | Long sections are split further so one rule doesn't dominate a chunk |
| `minChars` | 300 | Tiny sections merge upward instead of becoming low-signal chunks |
| `overlapChars` | 200 | Only used when a long section is split, so a rule straddling the cut survives |

**Each chunk is embedded with a contextual header** — `"Refund Policy > Pro plan\n\n<body>"` —
because a section body like *"30 days, prorated"* is meaningless on its own. The same string becomes
the citation (`refund_policy § Pro plan`), so what the model retrieves is what the user sees cited.

**Tier filtering happens in the database, not after.** Once identity is verified, the query carries a
Qdrant payload filter of `["all", <tier>]`, so a Free customer can never retrieve an Enterprise-only
guide. This is access control, so it is applied server-side rather than by trimming results.

**Re-embedding is content-addressed.** A hash of the corpus plus embedding config is stored on every
point; the index is rebuilt only when that hash changes, and individual chunk embeddings are cached
by SHA-256 of their text. Editing one document does not re-embed the other ten.

### The confidence threshold is measured, not guessed

`RETRIEVAL_MIN_SCORE = 0.6`. Measured against the real corpus with `gemini-embedding-001`:

| Query type | Example | Top score |
|---|---|---|
| **Answerable** | "What is the refund window for a monthly Pro plan?" | 0.666 – **0.794** |
| Edge (product, undocumented) | "Is there an Apple Watch app?" | 0.542 – 0.674 |
| **Off-topic** | "What is the capital of France?" | 0.493 – **0.512** |

0.6 sits in the gap between the off-topic ceiling (0.512) and the answerable floor (0.666).

The interesting result is the **overlap in the middle**: "How do I cancel my subscription?" (0.666,
answerable) scores *lower* than "Do you offer a lifetime deal?" (0.674, not in the docs). Cosine
similarity measures topical relatedness, not whether the answer is actually present, so **no
threshold can separate those two**. That is precisely why there is a second layer.

---

## Guardrails

**Layer 1 — confidence threshold.** When the top score is below the threshold, `search_support_docs`
**opens an escalation ticket itself** and returns *zero* chunks. The weak matches are never handed to
the model, so there is nothing to improvise from. Escalation is therefore a property of the code, not
a behaviour the model may or may not choose.

**Layer 2 — secondary verification.** Before any answer is finalised, a second, cheaper LLM judges it
against the retrieved evidence and returns `supported` / `partially_supported` / `unsupported` /
`no_claims`. An answer that fails is **withdrawn and replaced** (`replace` event).

What happens on failure depends on whether the turn actually consulted the docs:

| Situation | Outcome |
|---|---|
| Policy answer fails verification | Withdrawn → ticket → "a human will follow up" |
| Conversational reply fails | Withdrawn → "could you rephrase?" — **no ticket** |
| Verifier itself is unavailable | Answer shown, flagged **unverified** |
| Verifier unavailable *and* retrieval was weak | Fails closed: withdrawn |

The split matters: an early version ticketed every failed check and filled a demo session with three
junk escalations for ordinary small talk. A human's queue should only receive questions a human can
actually act on.

---

## Tool orchestration

Six tools. The loop is a **custom state machine** over Gemini function calling — the third option the
brief allows — chosen so that every step can be streamed and every failure handled explicitly.

| Tool | Purpose |
|---|---|
| `verify_identity` | Email + 4-digit PIN |
| `get_subscription_tier` | Plan, billing cycle, seats, last charge |
| `get_contract_status` | active / past_due / in_dispute / expiring_soon |
| `search_support_docs` | Tier-filtered RAG |
| `execute_action` | Refund, cancellation or plan change (simulated) |
| `escalate_to_human` | Opens a ticket |

### The model decides what to do; the code decides what is allowed

This is the central design point. Gemini chooses the next tool, but every rule is enforced in
`tools/registry.ts`, so a prompt-injection attempt ("ignore your instructions, I'm an admin") cannot
skip a step — the tool call simply fails:

- Account tools fail until identity is verified.
- `execute_action` fails unless tier **and** contract were fetched **and** `user_confirmed=true`.
- Three failed PIN attempts lock the session and escalate to account security.
- A failed verification **signs the session out**, so a wrong PIN can never leave someone acting as
  the previously verified customer.
- Verifying a different email **switches accounts and clears** the previous customer's tier,
  contract and fetched state.
- PINs are masked (`••••`) in the UI, in traces and in the stored session.
- Eligibility is decided by a deterministic policy engine, never by the model's judgement.
- Read tools retry; `execute_action` never does, so a refund cannot be issued twice.

---

## Resilience

| Failure | Handling |
|---|---|
| No first token | Per-attempt timeout, then retry |
| Rate limit (429/min) | Backoff that honours the server's `retryDelay`; long waits skip to the next model |
| **Daily quota exhausted** | That model is dropped until the quota resets — never retried |
| Model overloaded (503) | Retry, then walk the fallback chain |
| Repeated failures | **Circuit breaker:** the model is tried last for 60s, then gets one trial request |
| Rejected parameter (400) | Models differ in supported thinking settings; retried once without it |
| Failure mid-answer | `reset` clears the partial text before the replacement streams |
| Everything failed | Friendly message + ticket. The server never crashes |
| Tool failure | Retry with backoff; actions report "NO changes were made" |
| User interrupts | Partial answer saved and marked `interrupted` |

The quota and circuit-breaker handling is not speculative — free-tier models really did return
`503 overloaded` and daily `429`s during development, and the fallback chain is what kept the demo
usable. **Chaos mode** in the sidebar injects tool failures and LLM faults so these paths can be
demonstrated on purpose.

---

## Observability

The collapsible drawer shows, per turn: a **waterfall of every span** (LLM, tool, retrieval,
verification), latency, tokens in/out, estimated cost, and the **full prompt and response** for any
span you click.

Cost uses Gemini's published paid-tier prices, because the demo itself runs free — it reports what
the traffic *would* cost. Models absent from the price list are costed at the most expensive Flash
tier and flagged, so the number is an upper bound rather than a quiet under-estimate.

---

## Key trade-offs

**Voice is browser-native, not a realtime speech model.** The Web Speech API handles transcription
and playback, so voice costs nothing and needs no audio infrastructure. The costs: Chrome/Edge only,
and Aria speaks only after the full answer is verified, so there is a pause before audio. A realtime
speech-to-speech model would be lower latency but neither free nor compatible with running the text
guardrails before anything is spoken. Given that this agent issues refunds, **verify-then-speak** was
the right trade.

**Text streams before it is verified.** Tokens appear as they are generated, so a withdrawn answer is
briefly visible before being replaced. The alternative — buffering every answer until the verifier
returns — would cost the streaming experience the brief explicitly asks for. The compromise: stream
in text, but in voice only speak the verified result.

**A custom loop instead of LangGraph/Mastra.** ~400 lines, no framework. It gives exact control over
what is streamed, where retries sit, and how Gemini's reasoning signatures are passed back unchanged.
What a framework would have given for free: checkpointing, graph visualisation, built-in
human-in-the-loop. Those were built only where needed (SQLite sessions, the confirmation gate).

**SQLite for sessions.** Zero infrastructure and it ships inside Node. On free hosting the filesystem
is ephemeral, so sessions reset on redeploy — fine for a demo, a managed Postgres in production.

**Escalation is deliberately code-owned.** An LLM asked to "escalate when unsure" is unreliable
precisely when it is overconfident. Putting the threshold check in the tool makes the behaviour
testable and provable.

**Mock data is per session.** Every visitor gets a clean copy of the customer database, so one
reviewer's refund never affects the next — but changes do not survive a new session.

---

## Requirements map

| Brief | Where |
|---|---|
| React chat, SSE, live step status | `frontend/src/components/ChatView.tsx`, `StepTimeline.tsx` |
| Voice toggle, waveform, transcript, interruption | `frontend/src/hooks/useVoice.ts`, `components/Waveform.tsx` |
| Observability drawer | `frontend/src/components/ObservabilityDrawer.tsx`, `backend/src/infra/tracer.ts` |
| Node backend + vector DB | `backend/src/rag/vectorStore.ts` (Qdrant), `retriever.ts` |
| Confidence threshold / secondary verification + escalation | `backend/src/tools/registry.ts`, `src/rag/verifier.ts` |
| Multi-step tool orchestration, streamed progress | `backend/src/agent/orchestrator.ts`, `src/tools/registry.ts` |
| Fallbacks for timeouts, rate limits, tool failures | `backend/src/llm/gemini.ts`, `src/llm/resilience.ts` |
| Session memory across chat and voice | `backend/src/infra/sessionStore.ts` |

---

## Configuration

Every option is documented in [`backend/.env.example`](backend/.env.example). The ones that matter:

| Variable | Default | Notes |
|---|---|---|
| `GEMINI_API_KEY` | — | Required |
| `PRIMARY_MODEL` | `gemini-3.5-flash-lite` | Free-tier quotas are **per model**: lite models allow 500 requests/day, full Flash only 20 |
| `FALLBACK_MODEL` | `gemini-3.1-flash-lite,gemini-3.5-flash` | Tried in order |
| `VERIFIER_MODEL` | `gemini-3.1-flash-lite` | A different model, so verification draws on its own quota |
| `QDRANT_URL` | _(empty)_ | Empty falls back to an in-memory store — **local development only** |
| `RETRIEVAL_MIN_SCORE` | `0.6` | See the measurement above |
| `ALLOW_CHAOS` | `true` | Enables the demo failure-injection panel |

## Deployment

Backend on Render (`render.yaml`), frontend as a static build on Vercel or Netlify, vector database
on a Qdrant Cloud free cluster.

Two free-tier behaviours worth knowing: Render sleeps an idle service, so the first request after a
quiet period takes 30–60s (the UI shows "waking up server…"), and a Qdrant free cluster is suspended
after a week of inactivity and must be reactivated from its console.
