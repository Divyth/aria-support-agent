import { z } from "zod";

export const GroundingVerdictSchema = z.object({
  verdict: z.enum(["supported", "partially_supported", "unsupported", "no_claims"]),
  confidence: z.number().min(0).max(1),
  unsupported_claims: z.array(z.string()).default([]),
  reasoning: z.string().default(""),
});

export type GroundingVerdict = z.infer<typeof GroundingVerdictSchema>;

export const GROUNDING_JSON_SCHEMA = z.toJSONSchema(GroundingVerdictSchema, { io: "input" });

const PROMPT = `You are a strict grounding auditor for a customer-support assistant.
Decide whether the ASSISTANT ANSWER is fully supported by the EVIDENCE (policy excerpts, tool
results, verified session facts, and TRANSCRIPT lines quoting recent turns of this conversation).
Use only the evidence, never outside knowledge.

Verdicts:
- "supported": every factual claim (policies, prices, timelines, eligibility, account data,
  actions performed) is directly backed by the evidence. Paraphrasing and simple arithmetic
  on evidence values (e.g. dates, sums) count as supported. A statement about what the customer
  asked or was told earlier in this conversation is supported when the TRANSCRIPT lines show it.
- "partially_supported": some claims are backed, at least one is not.
- "unsupported": the key claims are not backed by the evidence, or contradict it.
- "no_claims": the answer makes no factual claims, e.g. a greeting, asking for the user's
  email/PIN, a clarifying question, asking the user to confirm an action, a polite refusal of an
  out-of-scope request, or saying it cannot confirm something and is escalating.

confidence is your certainty in the verdict (0-1). List each unsupported claim briefly.`;

export function buildVerifierPrompt(question: string, answer: string, evidence: string[]): string {
  const rendered = evidence.length ? evidence.map((e, i) => `[${i + 1}] ${e}`).join("\n\n") : "(no evidence)";
  return `${PROMPT}\n\nUSER QUESTION:\n${question}\n\nEVIDENCE:\n${rendered}\n\nASSISTANT ANSWER:\n${answer}`;
}

export function groundingPassed(v: GroundingVerdict, minConfidence: number): boolean {
  if (v.verdict === "no_claims") return true;
  return v.verdict === "supported" && v.confidence >= minConfidence;
}
