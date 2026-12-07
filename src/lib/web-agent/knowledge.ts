import "server-only";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import type { AgentUser } from "@/lib/agent-api/common";

/**
 * ATLAS Agent Standard §6 — Knowledge: IRIS searches Web Insight's OWN docs
 * (README, setup guide, docs/*.md) to explain how the portal works, and cites
 * the file + heading instead of guessing. Built lazily once per process; a
 * search returns bounded excerpts, never whole files. Setup / integration /
 * agent-internals docs are admin-only (they describe configuration).
 */

export interface DocChunk {
  file: string;
  heading: string;
  text: string;
  adminOnly: boolean;
}

const ADMIN_ONLY = [/^SETUP-INTEGRATIONS\.md$/i, /AGENT-API\.md$/i, /AGENT_STANDARD/i, /CONFORMANCE/i, /MCP_SERVER/i];
const EXCERPT_MAX = 1500;

let index: DocChunk[] | null = null;

function docFiles(root: string): string[] {
  const out: string[] = [];
  for (const f of ["README.md", "SETUP-INTEGRATIONS.md"]) if (existsSync(path.join(root, f))) out.push(f);
  const walk = (dir: string) => {
    if (!existsSync(path.join(root, dir))) return;
    for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (e.name.toLowerCase().endsWith(".md")) out.push(rel);
    }
  };
  walk("docs");
  return out;
}

/** Split markdown at ##/### headings into searchable chunks. PURE. */
export function chunkMarkdown(file: string, md: string, adminOnly: boolean): DocChunk[] {
  const lines = md.split(/\r?\n/);
  const chunks: DocChunk[] = [];
  let heading = file;
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) chunks.push({ file, heading, text, adminOnly });
    buf = [];
  };
  for (const line of lines) {
    const m = /^(#{1,3})\s+(.*)$/.exec(line);
    if (m) {
      flush();
      heading = m[2].trim();
    } else buf.push(line);
  }
  flush();
  return chunks;
}

function buildIndex(root = process.cwd()): DocChunk[] {
  const all: DocChunk[] = [];
  for (const f of docFiles(root)) {
    try {
      const md = readFileSync(path.join(root, f), "utf8").slice(0, 600_000);
      const base = path.posix.basename(f);
      all.push(...chunkMarkdown(f, md, ADMIN_ONLY.some((re) => re.test(base))));
    } catch {
      /* unreadable file: skip */
    }
  }
  return all;
}

export function resetKnowledge(): void {
  index = null;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);

/** Rank chunks by term frequency (heading ×3). PURE given the chunks. */
export function rankChunks(chunks: DocChunk[], question: string, limit = 5): Array<DocChunk & { score: number }> {
  const terms = [...new Set(words(question))];
  if (!terms.length) return [];
  const N = chunks.length || 1;
  const df = new Map<string, number>();
  for (const t of terms) df.set(t, chunks.filter((c) => (c.heading + " " + c.text).toLowerCase().includes(t)).length);
  return chunks
    .map((c) => {
      const h = c.heading.toLowerCase();
      const body = c.text.toLowerCase();
      let score = 0;
      for (const t of terms) {
        const d = df.get(t) ?? 0;
        if (!d) continue;
        const idf = Math.log(1 + N / d);
        const tf = (body.split(t).length - 1) + 3 * (h.split(t).length - 1);
        score += idf * Math.log(1 + tf);
      }
      return { ...c, score };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function visibleChunks(user: AgentUser | null): DocChunk[] {
  index ??= buildIndex();
  const admin = !user || user.role === "admin";
  return index.filter((c) => admin || !c.adminOnly);
}

export function searchDocs(user: AgentUser | null, question: string, limit = 5) {
  const hits = rankChunks(visibleChunks(user), question, limit);
  return {
    question,
    results: hits.map((h) => ({ source: h.file, heading: h.heading, excerpt: h.text.length > EXCERPT_MAX ? h.text.slice(0, EXCERPT_MAX) + "…" : h.text })),
    note: hits.length ? "Cite the source file and heading in your answer." : "No matching documentation — answer from product knowledge or say what you would need.",
  };
}

/** Distinct doc files this user may read (MCP resources). */
export function docFilesFor(user: AgentUser | null): string[] {
  return [...new Set(visibleChunks(user).map((c) => c.file))];
}

export function readDoc(user: AgentUser | null, file: string): string | null {
  if (!docFilesFor(user).includes(file)) return null;
  try {
    return readFileSync(path.join(process.cwd(), file), "utf8").slice(0, 600_000);
  } catch {
    return null;
  }
}
