import { z } from "zod";

export const ChaosSchema = z.object({
  toolFailureRate: z.number().min(0).max(1).default(0),
  llmFault: z.enum(["timeout", "rate_limit", "server_error"]).nullable().default(null),
});

export type Chaos = z.infer<typeof ChaosSchema>;

export const NO_CHAOS: Chaos = { toolFailureRate: 0, llmFault: null };
