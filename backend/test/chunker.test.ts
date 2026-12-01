import { describe, expect, it } from "vitest";
import { chunkDocument, chunkText, loadCorpus, parseFrontMatter } from "../src/rag/chunker.js";
import { testSettings } from "./helpers.js";

describe("parseFrontMatter", () => {
  it("extracts metadata and body, tolerating CRLF", () => {
    const { meta, body } = parseFrontMatter("---\r\ntitle: Refunds\r\ntier: pro\r\n---\r\n# Doc\r\nBody");
    expect(meta).toEqual({ title: "Refunds", tier: "pro" });
    expect(body).toBe("# Doc\nBody");
  });
});

describe("chunkDocument", () => {
  it("splits on headings and records the section path", () => {
    const body = `# Title\n\n## Plans\n\n${"Plan text. ".repeat(40)}\n\n### Upgrades\n\n${"Upgrade text. ".repeat(40)}`;
    const chunks = chunkDocument("doc", "Doc", "all", body);
    expect(chunks.map((c) => c.section)).toEqual(["Plans", "Plans > Upgrades"]);
    expect(chunkText(chunks[1])).toMatch(/^Doc > Plans > Upgrades\n\n/);
  });

  it("merges small sibling sections so tiny chunks don't dilute retrieval", () => {
    const body = "## Billing\n\n### A\n\nShort.\n\n### B\n\nAlso short.";
    const chunks = chunkDocument("doc", "Doc", "all", body);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].body).toContain("B:\nAlso short.");
  });

  it("windows oversized sections with overlap and respects max size", () => {
    const paras = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ${"lorem ipsum dolor ".repeat(12)}`);
    const chunks = chunkDocument("doc", "Doc", "all", `## Long\n\n${paras.join("\n\n")}`, { maxChars: 600, minChars: 100, overlapChars: 120 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.body.length).toBeLessThanOrEqual(600 + 120 + 2);
    const firstTail = chunks[0].body.slice(-40);
    expect(chunks[1].body).toContain(firstTail.slice(firstTail.indexOf(" ") + 1));
  });
});

describe("policy corpus", () => {
  it("loads every policy doc with tier metadata", () => {
    const chunks = loadCorpus(testSettings().policiesDir);
    const docs = new Set(chunks.map((c) => c.docId));
    expect(docs.size).toBe(11);
    expect(new Set(chunks.map((c) => c.tier))).toEqual(new Set(["all", "free", "pro", "enterprise"]));
    for (const c of chunks) {
      expect(c.body.trim().length).toBeGreaterThan(40);
      expect(c.body.length).toBeLessThanOrEqual(1800);
    }
  });
});
