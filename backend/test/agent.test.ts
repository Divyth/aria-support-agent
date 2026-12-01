import { describe, expect, it } from "vitest";
import { LLMUnavailable } from "../src/llm/resilience.js";
import type { StreamEvent } from "../src/llm/gemini.js";
import { ScriptedLLM, buildHarness, collect, ofType } from "./helpers.js";

const today = new Date("2026-11-25T12:00:00Z");

describe("Agent multi-step tool orchestration", () => {
  it("runs verify -> tier -> contract -> docs -> confirm -> action across turns", async () => {
    const llm = new ScriptedLLM(
      [
        { text: "Happy to help with a refund. What's your account email and support PIN?" },
        { calls: [{ name: "verify_identity", args: { email: "alice@example.com", pin: "1234" } }] },
        { calls: [{ name: "get_subscription_tier" }, { name: "get_contract_status" }] },
        { calls: [{ name: "search_support_docs", args: { query: "Pro monthly refund eligibility window" } }] },
        { text: "Thanks Alice. You're eligible for a full $40 refund of invoice INV-88121. Shall I process it?" },
        { calls: [{ name: "execute_action", args: { action: "issue_refund", user_confirmed: true } }] },
        { text: "Done! Your $40 refund is on its way." },
      ],
      [{ verdict: "no_claims", confidence: 0.9 }, { verdict: "supported", confidence: 0.92 }, { verdict: "supported", confidence: 0.9 }],
    );
    const { agent, store } = await buildHarness(llm);

    const t1 = await collect(agent.runTurn({ message: "I want a refund", modality: "text", today }));
    const sessionId = ofType(t1, "session")[0].sessionId;
    expect(ofType(t1, "done")[0].state.verified).toBe(false);

    const t2 = await collect(agent.runTurn({ sessionId, message: "alice@example.com, PIN 1234", modality: "text", today }));
    const toolSteps = ofType(t2, "step").filter((s) => s.kind === "tool" && s.status !== "running");
    expect(toolSteps.map((s) => [s.name, s.status])).toEqual([
      ["verify_identity", "ok"],
      ["get_subscription_tier", "ok"],
      ["get_contract_status", "ok"],
      ["search_support_docs", "ok"],
    ]);
    expect(ofType(t2, "step").find((s) => s.name === "verify_identity" && s.status === "running")?.args).toEqual({
      email: "alice@example.com",
      pin: "••••",
    });
    const retrieval = ofType(t2, "retrieval")[0];
    expect(retrieval.tiers).toEqual(["all", "pro"]);
    const done2 = ofType(t2, "done")[0];
    expect(done2.state).toMatchObject({ verified: true, customerName: "Alice Chen", tier: "pro", contractStatus: "active" });
    expect(done2.summary.toolCalls).toBe(4);
    expect(done2.citations.length).toBeGreaterThan(0);

    // Function results are fed back to the model on the next step.
    const lastContents = llm.requests[4].contents;
    expect(lastContents.at(-1)?.parts?.[0].functionResponse?.name).toBe("search_support_docs");

    const t3 = await collect(agent.runTurn({ sessionId, message: "Yes please", modality: "text", today }));
    const action = ofType(t3, "step").find((s) => s.name === "execute_action" && s.status === "ok");
    expect(action?.result).toMatchObject({ ok: true, status: "success", amount: 40 });

    const session = store.get(sessionId)!;
    expect(session.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(store.listTraces(sessionId)).toHaveLength(3);
  });

  it("feeds tool failures back to the model instead of crashing", async () => {
    const llm = new ScriptedLLM([
      { calls: [{ name: "get_contract_status" }] },
      { text: "I need to verify your identity first. What's your email and PIN?" },
    ]);
    const { agent } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "What's my contract status?", modality: "text", today }));
    const step = ofType(events, "step").find((s) => s.name === "get_contract_status" && s.status !== "running");
    expect(step).toMatchObject({ status: "error", result: { error_code: "identity_not_verified" } });
    expect(ofType(events, "done")[0].text).toContain("verify your identity");
  });
});

describe("Grounding guardrail", () => {
  it("retracts an unsupported policy answer and escalates with a ticket", async () => {
    const llm = new ScriptedLLM(
      [
        { calls: [{ name: "search_support_docs", args: { query: "how long is data retained after cancellation" } }] },
        { text: "Your data is kept forever, and every plan has a 90-day money-back guarantee!" },
      ],
      [{ verdict: "unsupported", confidence: 0.9, unsupported_claims: ["90-day money-back guarantee"] }],
    );
    const { agent, store } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "How long do you keep my data, and is there a guarantee?", modality: "text", today }));
    expect(ofType(events, "grounding")[0]).toMatchObject({ action: "retracted", unsupportedClaims: ["90-day money-back guarantee"] });
    const replace = ofType(events, "replace")[0];
    expect(replace.reason).toBe("grounding_failed");
    const ticket = ofType(events, "escalation")[0].ticket;
    expect(replace.text).toContain(ticket.id);
    const done = ofType(events, "done")[0];
    expect(done).toMatchObject({ escalated: true, text: replace.text });
    const sessionId = ofType(events, "session")[0].sessionId;
    expect(store.get(sessionId)!.messages.at(-1)?.content).toBe(replace.text);
  });

  it("retracts an ungrounded answer WITHOUT a ticket when the turn never consulted the docs", async () => {
    // Guards against junk escalations: a conversational reply that fails the check is not a human's problem.
    const llm = new ScriptedLLM(
      [{ text: "Sure, all plans include a 90-day money-back guarantee!" }],
      [{ verdict: "unsupported", confidence: 0.9, unsupported_claims: ["90-day money-back guarantee"] }],
    );
    const { agent } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "Do you offer a money-back guarantee?", modality: "text", today }));
    const replace = ofType(events, "replace")[0];
    expect(replace.reason).toBe("grounding_failed_no_evidence");
    expect(replace.text).not.toContain("90-day");
    expect(ofType(events, "escalation")).toHaveLength(0);
    expect(ofType(events, "done")[0].escalated).toBe(false);
  });

  it("passes the verifier the retrieved policy text as evidence", async () => {
    const llm = new ScriptedLLM([
      { calls: [{ name: "search_support_docs", args: { query: "how long is data retained after cancellation" } }] },
      { text: "Data is kept for 30 days after cancellation." },
    ]);
    const { agent } = await buildHarness(llm);
    await collect(agent.runTurn({ message: "How long do you keep my data after I cancel?", modality: "text", today }));
    expect(llm.verifierPrompts[0]).toMatch(/POLICY \[.*§.*\]/);
    expect(llm.verifierPrompts[0]).toContain("retained for 30 days");
  });

  it("escalates an out-of-scope question when retrieval falls below the confidence threshold", async () => {
    const llm = new ScriptedLLM([
      { calls: [{ name: "search_support_docs", args: { query: "lifetime deal unlimited storage ninetynine" } }] },
      { text: "I can't confirm that from our documentation, so I've passed it to a human agent." },
    ]);
    const { agent } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "Do you offer a lifetime deal?", modality: "text", today }));

    const retrieval = ofType(events, "retrieval")[0];
    expect(retrieval.confident).toBe(false);
    // The ticket is opened by the tool, so a low-confidence question escalates whatever the model does next.
    const ticket = ofType(events, "escalation")[0].ticket;
    expect(ticket.reason).toBe("low_confidence_retrieval");
    expect(ofType(events, "done")[0].escalated).toBe(true);

    // Weak matches must not reach the model or the verifier as usable policy evidence.
    const toolStep = ofType(events, "step").find((s) => s.name === "search_support_docs" && s.status === "ok");
    expect(toolStep?.result).toMatchObject({ confident: false, escalated: true, results: [] });
    expect(llm.verifierPrompts[0]).not.toMatch(/POLICY \[/);
  });

  it("fails open with an 'unverified' flag when the verifier itself is down", async () => {
    const llm = new ScriptedLLM([{ text: "Hi! How can I help?" }], [new LLMUnavailable("rate_limit", "quota")]);
    const { agent } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "hello", modality: "text", today }));
    expect(ofType(events, "grounding")[0].action).toBe("unverified");
    expect(ofType(events, "done")[0].text).toBe("Hi! How can I help?");
  });
});

describe("Resilience and session memory", () => {
  it("degrades gracefully when the LLM is unavailable", async () => {
    const llm = new ScriptedLLM([new LLMUnavailable("rate_limit", "quota exhausted")]);
    const { agent } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "help", modality: "text", today }));
    expect(ofType(events, "error")[0]).toMatchObject({ kind: "rate_limit", recoverable: true });
    expect(ofType(events, "replace")[0].reason).toBe("llm_unavailable");
    expect(ofType(events, "done")[0].escalated).toBe(true);
    const llmSteps = ofType(events, "step").filter((s) => s.kind === "llm");
    expect(llmSteps.map((s) => s.status)).toEqual(["running", "error"]);
  });

  it("escalates when the agent exceeds its step budget", async () => {
    const loop = { calls: [{ name: "search_support_docs", args: { query: "refund" } }] };
    const llm = new ScriptedLLM([loop, loop, loop]);
    const { agent } = await buildHarness(llm, { maxAgentSteps: 3 });
    const events = await collect(agent.runTurn({ message: "refund?", modality: "text", today }));
    expect(ofType(events, "replace")[0].reason).toBe("step_limit");
  });

  it("persists a partial answer as interrupted when the user barges in", async () => {
    const ctrl = new AbortController();
    const slow = async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text", text: "Our refund policy says " };
      ctrl.abort();
      throw new (await import("../src/llm/resilience.js")).UserAbortError();
    };
    const llm = new ScriptedLLM([slow]);
    const { agent, store } = await buildHarness(llm);
    const events = await collect(agent.runTurn({ message: "refund policy?", modality: "voice", signal: ctrl.signal, today }));
    const done = ofType(events, "done")[0];
    expect(done.interrupted).toBe(true);
    const last = store.get(ofType(events, "session")[0].sessionId)!.messages.at(-1)!;
    expect(last).toMatchObject({ role: "assistant", content: "Our refund policy says", interrupted: true });
  });

  it("shares memory across chat and voice in the same session", async () => {
    const llm = new ScriptedLLM([{ text: "Hi Alice! What can I do for you?" }, { text: "You asked about refunds earlier." }], [
      { verdict: "no_claims", confidence: 1 },
      { verdict: "no_claims", confidence: 1 },
    ]);
    const { agent } = await buildHarness(llm);
    const t1 = await collect(agent.runTurn({ message: "Hi, it's about refunds", modality: "text", today }));
    const sessionId = ofType(t1, "session")[0].sessionId;
    await collect(agent.runTurn({ sessionId, message: "what did I ask about?", modality: "voice", today }));
    const voiceReq = llm.requests[1];
    expect(voiceReq.system).toContain("VOICE MODE");
    expect(voiceReq.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(voiceReq.contents[0].parts?.[0].text).toBe("Hi, it's about refunds");
  });

  it("emits reset so the UI can roll back text from a failed model attempt", async () => {
    const flaky = async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text", text: "partial" };
      yield { type: "reset" };
      yield { type: "retry", info: { failedModel: "a", nextModel: "b", kind: "server_error", message: "503", backoffMs: 10 } };
      yield* new ScriptedLLM([{ text: "Final answer." }]).stream({ system: "", contents: [] });
    };
    const { agent } = await buildHarness(new ScriptedLLM([flaky], [{ verdict: "no_claims", confidence: 1 }]));
    const events = await collect(agent.runTurn({ message: "hi", modality: "text", today }));
    expect(ofType(events, "reset")[0].text).toBe("");
    expect(ofType(events, "step").some((s) => s.kind === "system" && s.status === "warning" && s.label.includes("falling back to b"))).toBe(true);
    expect(ofType(events, "done")[0].text).toBe("Final answer.");
  });
});
