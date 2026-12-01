import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { buildDeps, initIndex } from "../src/container.js";
import { SessionStore } from "../src/infra/sessionStore.js";
import { MemoryVectorStore } from "../src/rag/vectorStore.js";
import { createApp } from "../src/server.js";
import { ScriptedLLM, testSettings } from "./helpers.js";

let server: Server | undefined;

afterEach(() => server?.close());

async function start(llm: ScriptedLLM) {
  const deps = buildDeps(testSettings(), { llm, store: new SessionStore(":memory:"), vectorStore: new MemoryVectorStore() });
  await initIndex(deps);
  server = createApp(deps).listen(0);
  await new Promise((r) => server!.once("listening", r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

function parseSse(raw: string) {
  return raw
    .split("\n\n")
    .filter((block) => block.startsWith("event:"))
    .map((block) => {
      const [eventLine, dataLine] = block.split("\n");
      return { event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) };
    });
}

describe("HTTP API", () => {
  it("streams a chat turn over SSE and persists the session", async () => {
    const base = await start(new ScriptedLLM([{ text: "Hello there!" }], [{ verdict: "no_claims", confidence: 1 }]));
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hi", modality: "text" }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = parseSse(await res.text());
    expect(events[0].event).toBe("session");
    expect(events.at(-1)).toMatchObject({ event: "done", data: { text: "Hello there!" } });
    expect(events.filter((e) => e.event === "token").map((e) => e.data.text).join("")).toBe("Hello there!");

    const sessionId = events[0].data.sessionId;
    const session = await (await fetch(`${base}/api/sessions/${sessionId}`)).json();
    expect(session.messages).toHaveLength(2);
    const traces = await (await fetch(`${base}/api/sessions/${sessionId}/traces`)).json();
    expect(traces[0].summary.llmCalls).toBe(2);
  });

  it("validates the request body", async () => {
    const base = await start(new ScriptedLLM([]));
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "" }),
    });
    expect(res.status).toBe(400);
  });

  it("reports health and the demo directory", async () => {
    const base = await start(new ScriptedLLM([]));
    const health = await (await fetch(`${base}/health`)).json();
    expect(health).toMatchObject({ status: "ok", llmConfigured: true, index: { state: "ready" } });
    const customers = await (await fetch(`${base}/api/demo/customers`)).json();
    expect(customers).toHaveLength(6);
  });
});
