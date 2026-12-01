export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return "…";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export function fmtTokens(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString();
}

export function fmtCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.0001) return `$${usd.toFixed(6)}`;
  if (usd < 0.01) return `$${usd.toFixed(5)}`;
  return `$${usd.toFixed(4)}`;
}

const CITATION = /\[([a-z0-9_]+ § [^\]\n]+)\]/g;

/** Turns inline citations like [refund_policy § Pro plan] into links the markdown renderer shows as chips. */
export function linkCitations(text: string): string {
  return text.replace(CITATION, (_m, src: string) => `[${src}](#cite:${encodeURIComponent(src)})`);
}

/** Plain text for speech synthesis: no markdown, no citations, no URLs. */
export function toSpeech(text: string): string {
  return text
    .replace(CITATION, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function splitSentences(text: string): string[] {
  return (text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) ?? [text]).map((s) => s.trim()).filter(Boolean);
}

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}
