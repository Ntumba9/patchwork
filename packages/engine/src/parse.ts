import { extractPython } from "./adapters/python.js";
import { extractTypeScript } from "./adapters/typescript.js";
import type { Language, ParseResult } from "./types.js";

export interface ParseInput {
  /** Caller-chosen unique key, returned in the result map. */
  key: string;
  path: string;
  language: Language;
  text: string;
}

/**
 * Parses every input. A failure in one file is recorded for that file only.
 * TypeScript and JavaScript run in-process; Python runs in an isolated helper process.
 */
export async function parseFiles(inputs: ParseInput[]): Promise<Map<string, ParseResult>> {
  const results = new Map<string, ParseResult>();
  const python: ParseInput[] = [];
  for (const input of inputs) {
    if (input.language === "typescript" || input.language === "javascript") {
      try {
        results.set(input.key, extractTypeScript(input.path, input.text));
      } catch (e) {
        results.set(input.key, {
          status: "failed",
          symbols: [],
          imports: [],
          exports: [],
          diagnostics: [{ line: 1, message: `extractor error: ${(e as Error).message}` }],
        });
      }
    } else if (input.language === "python") {
      python.push(input);
    }
  }
  if (python.length > 0) {
    const out = await extractPython(python.map((p) => ({ key: p.key, path: p.path, text: p.text })));
    for (const [k, v] of out) results.set(k, v);
  }
  return results;
}

export function decodeSource(buf: Buffer): { text: string; binary: boolean } {
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return { text: "", binary: true };
  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, binary: false };
}
