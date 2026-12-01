import { createHash } from "node:crypto";
import type { Part } from "@google/genai";
import { Agent } from "../src/agent/orchestrator.js";
import type { AgentEvent } from "../src/agent/events.js";
import { loadSettings, type Settings } from "../src/config.js";
import { SessionStore } from "../src/infra/sessionStore.js";
import type { EmbedTask, JsonResult, LLMClient, StreamEvent, StreamRequest } from "../src/llm/gemini.js";
import { Retriever } from "../src/rag/retriever.js";
import type { GroundingVerdict } from "../src/rag/verifier.js";
import { MemoryVectorStore } from "../src/rag/vectorStore.js";
import { ToolExecutor } from "../src/tools/registry.js";

export function testSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...loadSettings({}),
    geminiApiKey: "test-key",
    sessionDbPath: ":memory:",
    embeddingCachePath: "",
    toolMinLatencyMs: 0,
    toolMaxLatencyMs: 1,
    retrievalMinScore: 0.25,
    ...overrides,
  };
}

const DIM = 512;

/** Deterministic bag-of-words embedding so retrieval tests need no API. */
export async function fakeEmbed(texts: string[], _task?: EmbedTask): Promise<number[][]> {
  return texts.map((t) => {
    const v = new Array<number>(DIM).fill(0);
    for (const word of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      if (word.length < 3) continue;
      const h = createHash("md5").update(word).digest().readUInt32LE(0);
      v[h % DIM] += 1;
    }
    return v;
  });
}

export type ScriptTurn =
  | { text?: string; calls?: Array<{ name: string; args?: Record<string, unknown> }> }
  | Error
  | ((req: StreamRequest) => AsyncGenerator<StreamEvent>);

export class ScriptedLLM implements LLMClient {
  readonly configured = true;
  readonly requests: StreamRequest[] = [];
  readonly verifierPrompts: string[] = [];

  constructor(
    private readonly turns: ScriptTurn[],
    private readonly verdicts: Array<Partial<GroundingVerdict> | Error> = [],
  ) {}

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    this.requests.push({ ...req, contents: structuredClone(req.contents) });
    const turn = this.turns.shift();
    if (!turn) throw new Error("ScriptedLLM: script exhausted");
    if (turn instanceof Error) throw turn;
    if (typeof turn === "function") {
      yield* turn(req);
      return;
    }
    const parts: Part[] = [];
    if (turn.text) {
      for (const piece of turn.text.match(/\S+\s*/g) ?? []) {
        parts.push({ text: piece });
        yield { type: "text", text: piece };
      }
    }
    const functionCalls = (turn.calls ?? []).map((c, i) => ({ id: `call-${i}`, name: c.name, args: c.args ?? {} }));
    parts.push(...functionCalls.map((functionCall) => ({ functionCall })));
    yield {
      type: "done",
      result: {
        model: "fake-flash",
        parts,
        text: turn.text ?? "",
        functionCalls,
        tokensIn: 100,
        tokensOut: 20,
        latencyMs: 5,
        firstTokenMs: 2,
        attempts: [{ model: "fake-flash", ok: true }],
      },
    };
  }

  async generateJson<T>(req: { prompt: string; parse: (v: unknown) => T }): Promise<JsonResult<T>> {
    this.verifierPrompts.push(req.prompt);
    const next = this.verdicts.shift() ?? { verdict: "supported", confidence: 0.95 };
    if (next instanceof Error) throw next;
    return { model: "fake-lite", value: req.parse({ unsupported_claims: [], reasoning: "", ...next }), tokensIn: 50, tokensOut: 10 };
  }

  embed(texts: string[], task: EmbedTask) {
    return fakeEmbed(texts, task);
  }
}

export async function buildHarness(llm: LLMClient, overrides: Partial<Settings> = {}) {
  const settings = testSettings(overrides);
  const store = new SessionStore(":memory:");
  const retriever = new Retriever(settings, { embed: fakeEmbed }, new MemoryVectorStore());
  await retriever.ensureIndex();
  const tools = new ToolExecutor(settings, retriever);
  const agent = new Agent(settings, llm, store, tools);
  return { settings, store, retriever, tools, agent };
}

export async function collect(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

export function ofType<T extends AgentEvent["type"]>(events: AgentEvent[], type: T) {
  return events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
}
