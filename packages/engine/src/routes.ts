import type { FileRecord, SnapshotAnalysis } from "./types.js";

export interface Route {
  method: string;
  path: string;
  file: string;
  line: number;
  framework: "express" | "fastify" | "flask" | "fastapi";
  /** Handler symbol id for Python routes, where the route is a decorator. */
  handler?: string;
}

const JS_FRAMEWORKS: [RegExp, Route["framework"]][] = [
  [/^express$/, "express"],
  [/^fastify$|^@fastify\//, "fastify"],
];
const PY_FRAMEWORKS: [RegExp, Route["framework"]][] = [
  [/^flask$/, "flask"],
  [/^fastapi$/, "fastapi"],
];

function frameworkOf(rec: FileRecord, table: [RegExp, Route["framework"]][]): Route["framework"] | undefined {
  for (const imp of rec.facts?.imports ?? []) for (const [re, name] of table) if (re.test(imp.specifier)) return name;
  return undefined;
}

const DECORATOR = /^([A-Za-z_][\w]*)\.(route|get|post|put|delete|patch|head|options)\(\s*(['"])(\/[^'"]*|)\3\s*(?:,(.*))?\)$/s;

/**
 * Routes from Express and Fastify call registrations, and Flask and FastAPI decorators. A file contributes routes only
 * if it imports the framework, so `cache.get("/x")` in an unrelated file is not an endpoint. Routes registered through
 * variables, loops, `use` mounting or prefixes are not resolved, and their effective path is not known.
 */
export function discoverRoutes(snapshot: SnapshotAnalysis): Route[] {
  const out: Route[] = [];
  for (const rec of snapshot.files) {
    if (!rec.facts || rec.facts.status === "failed") continue;
    if (rec.language === "typescript" || rec.language === "javascript") {
      const fw = frameworkOf(rec, JS_FRAMEWORKS);
      if (!fw) continue;
      for (const r of rec.facts.routes ?? []) out.push({ method: r.method, path: r.path, file: rec.path, line: r.line, framework: fw });
    } else if (rec.language === "python") {
      const fw = frameworkOf(rec, PY_FRAMEWORKS);
      if (!fw) continue;
      for (const s of rec.facts.symbols) {
        if (s.kind !== "function" && s.kind !== "method") continue;
        for (const d of s.decorators ?? []) {
          const m = DECORATOR.exec(d.trim());
          if (!m) continue;
          const [, , verb, , path, rest] = m;
          if (verb === "route") {
            const methods = /methods\s*=\s*[\[(]([^\])]*)[\])]/.exec(rest ?? "");
            const list = methods ? [...methods[1]!.matchAll(/['"]([A-Za-z]+)['"]/g)].map((x) => x[1]!.toUpperCase()) : ["GET"];
            for (const method of list) out.push({ method, path: path!, file: rec.path, line: s.startLine, framework: fw, handler: s.id });
          } else out.push({ method: verb!.toUpperCase(), path: path!, file: rec.path, line: s.startLine, framework: fw, handler: s.id });
        }
      }
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.method.localeCompare(b.method));
}
