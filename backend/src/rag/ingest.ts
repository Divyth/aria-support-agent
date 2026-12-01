import { loadSettings } from "../config.js";
import { GeminiLLM } from "../llm/gemini.js";
import { loadCorpus } from "./chunker.js";
import { Retriever } from "./retriever.js";
import { createVectorStore } from "./factory.js";

const settings = loadSettings();
const chunks = loadCorpus(settings.policiesDir);
for (const c of chunks) {
  console.log(`${c.id.padEnd(34)} tier=${c.tier.padEnd(11)} ${String(c.body.length).padStart(5)} chars  ${c.section}`);
}
const store = createVectorStore(settings);
const retriever = new Retriever(settings, new GeminiLLM(settings), store);
const { count } = await retriever.ensureIndex(true);
console.log(`\nIndexed ${count} chunks into ${store.kind} store`);
