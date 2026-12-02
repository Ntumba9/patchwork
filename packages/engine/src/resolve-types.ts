export type ModuleTarget =
  | { kind: "file"; path: string; rule: string; confidence: "CONFIRMED" | "INFERRED" }
  /** A Python namespace package directory: resolvable, but with no module file of its own. */
  | { kind: "package-dir"; dotted: string }
  | { kind: "external"; name: string; builtin: boolean }
  | { kind: "unresolved"; reason: string };

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function joinPath(...parts: string[]): string {
  const out: string[] = [];
  for (const part of parts.join("/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}
