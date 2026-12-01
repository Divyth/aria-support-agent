import { GoogleGenAI } from "@google/genai";
import { loadSettings } from "../config.js";

const { geminiApiKey } = loadSettings();
if (!geminiApiKey) {
  console.error("Set GEMINI_API_KEY in backend/.env first.");
  process.exit(1);
}
const ai = new GoogleGenAI({ apiKey: geminiApiKey });
const pager = await ai.models.list();
for await (const model of pager) {
  const actions = model.supportedActions?.join(", ") ?? "";
  if (/generateContent|embedContent/.test(actions)) console.log(`${model.name?.replace("models/", "").padEnd(40)} ${actions}`);
}
