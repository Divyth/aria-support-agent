import fs from "node:fs";
import path from "node:path";

export interface Chunk {
  id: string;
  docId: string;
  title: string;
  section: string;
  tier: string;
  body: string;
}

export const chunkSource = (c: Pick<Chunk, "docId" | "section">) => `${c.docId} § ${c.section}`;

// Contextual header: embedding "title > section" with the body makes short sections
// ("Eligibility", "Exceptions") retrievable for what they are actually about.
export const chunkText = (c: Chunk) => `${c.title} > ${c.section}\n\n${c.body}`;

export interface ChunkOptions {
  maxChars: number;
  minChars: number;
  overlapChars: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxChars: 1600, minChars: 300, overlapChars: 200 };

const HEADING = /^(#{1,3})\s+(.*\S)\s*$/;

export function parseFrontMatter(raw: string): { meta: Record<string, string>; body: string } {
  const text = raw.replace(/\r\n/g, "\n");
  if (!text.startsWith("---")) return { meta: {}, body: text };
  const end = text.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of text.slice(3, end).trim().split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { meta, body: text.slice(end + 4).replace(/^\n+/, "") };
}

function splitSections(body: string): Array<{ section: string; text: string }> {
  const sections: Array<{ section: string; text: string }> = [];
  const stack: string[] = [];
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join("\n").trim();
    if (text) sections.push({ section: stack.join(" > ") || "Overview", text });
    lines = [];
  };
  for (const line of body.split("\n")) {
    const m = HEADING.exec(line);
    if (m && m[1].length >= 2) {
      flush();
      const level = m[1].length - 2;
      stack.splice(level, stack.length - level, m[2]);
    } else if (!m) {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

function overlapTail(text: string, overlapChars: number): string {
  if (overlapChars <= 0) return "";
  const tail = text.slice(-overlapChars);
  const space = tail.indexOf(" ");
  return space >= 0 && space < tail.length - 1 ? tail.slice(space + 1) : tail;
}

function windowText(text: string, { maxChars, overlapChars }: ChunkOptions): string[] {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const windows: string[] = [];
  let current = "";
  for (let para of paragraphs) {
    while (para.length > maxChars) {
      let cut = para.lastIndexOf(" ", maxChars);
      if (cut < maxChars / 2) cut = maxChars;
      if (current) {
        windows.push(current);
        current = "";
      }
      windows.push(para.slice(0, cut).trim());
      para = para.slice(cut).trim();
    }
    if (current && current.length + para.length + 2 > maxChars) {
      windows.push(current);
      const tail = overlapTail(current, overlapChars);
      current = tail ? `${tail}\n\n${para}` : para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current) windows.push(current);
  return windows;
}

export function chunkDocument(
  docId: string,
  title: string,
  tier: string,
  body: string,
  opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS,
): Chunk[] {
  const merged: Array<{ section: string; text: string }> = [];
  for (const { section, text } of splitSections(body)) {
    const prev = merged.at(-1);
    const sameParent = prev && prev.section.split(" > ")[0] === section.split(" > ")[0];
    if (prev && sameParent && prev.text.length < opts.minChars) {
      prev.text = `${prev.text}\n\n${section.split(" > ").at(-1)}:\n${text}`;
    } else {
      merged.push({ section, text });
    }
  }
  const chunks: Chunk[] = [];
  for (const { section, text } of merged) {
    for (const piece of windowText(text, opts)) {
      chunks.push({ id: `${docId}#${chunks.length}`, docId, title, section, tier, body: piece });
    }
  }
  return chunks;
}

export function loadCorpus(policiesDir: string): Chunk[] {
  const files = fs
    .readdirSync(policiesDir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  return files.flatMap((file) => {
    const { meta, body } = parseFrontMatter(fs.readFileSync(path.join(policiesDir, file), "utf8"));
    const docId = path.basename(file, ".md");
    return chunkDocument(docId, meta.title ?? docId, (meta.tier ?? "all").toLowerCase(), body);
  });
}
