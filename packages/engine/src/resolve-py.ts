import { PYTHON_STDLIB } from "./data-python-stdlib.js";
import { basename, dirname, type ModuleTarget } from "./resolve-types.js";

/**
 * Maps dotted module names to files for one snapshot using Python's package layout rules:
 * a directory with __init__.py is a package, and the first ancestor without one is the import root.
 * Directories without __init__.py are treated as namespace packages. Files are registered under
 * their package-based name and under their repository-relative name (minus a leading src/ or lib/).
 */
export class PythonResolver {
  private readonly modules = new Map<string, string>();
  private readonly dottedOf = new Map<string, string>();
  private readonly packageDirs = new Set<string>();
  private readonly topLevel = new Set<string>();

  constructor(files: ReadonlySet<string>) {
    const pyFiles = [...files].filter((f) => f.endsWith(".py")).sort();
    const inits = new Set(pyFiles.filter((f) => basename(f) === "__init__.py").map((f) => dirname(f)));
    const register = (dotted: string, path: string, primary: boolean) => {
      if (!dotted) return;
      if (!this.modules.has(dotted)) this.modules.set(dotted, path);
      if (primary && !this.dottedOf.has(path)) this.dottedOf.set(path, dotted);
      const parts = dotted.split(".");
      this.topLevel.add(parts[0] as string);
      for (let i = 1; i < parts.length; i++) this.packageDirs.add(parts.slice(0, i).join("."));
    };
    for (const path of pyFiles) {
      const isInit = basename(path) === "__init__.py";
      const stem = basename(path).replace(/\.py$/, "");
      // package-based name: the outermost ancestor with __init__.py is the top package; directories
      // between it and the file without __init__.py are namespace subpackages
      const ancestors: string[] = [];
      for (let d = dirname(path); d; d = dirname(d)) ancestors.push(d);
      let topIndex = -1;
      ancestors.forEach((a, i) => {
        if (inits.has(a)) topIndex = i;
      });
      const names = topIndex >= 0 ? ancestors.slice(0, topIndex + 1).reverse().map((a) => basename(a)) : [];
      const packaged = isInit ? names.join(".") : [...names, stem].join(".");
      // repository-relative name
      const pathParts = dirname(path).split("/").filter(Boolean);
      const trimmed = pathParts[0] === "src" || pathParts[0] === "lib" ? pathParts.slice(1) : pathParts;
      const repoRel = (isInit ? trimmed : [...trimmed, stem]).join(".");
      register(packaged, path, true);
      if (repoRel !== packaged) register(repoRel, path, !this.dottedOf.has(path));
      const full = (isInit ? pathParts : [...pathParts, stem]).join(".");
      if (full !== packaged && full !== repoRel) register(full, path, false);
    }
  }

  moduleFor(dotted: string): string | undefined {
    return this.modules.get(dotted);
  }

  /** The dotted name of the package a file's relative imports are anchored to. */
  packageOf(path: string): string | undefined {
    const dotted = this.dottedOf.get(path);
    if (dotted === undefined) return undefined;
    return basename(path) === "__init__.py" ? dotted : dotted.split(".").slice(0, -1).join(".");
  }

  resolve(fromPath: string, specifier: string, level: number): ModuleTarget {
    let dotted = specifier;
    if (level > 0) {
      const pkg = this.packageOf(fromPath);
      if (pkg === undefined) return { kind: "unresolved", reason: "relative import in a file outside any package" };
      const parts = pkg ? pkg.split(".") : [];
      if (level - 1 > parts.length) return { kind: "unresolved", reason: "relative import goes above the top-level package" };
      const base = parts.slice(0, parts.length - (level - 1));
      dotted = [...base, ...(specifier ? [specifier] : [])].join(".");
      if (!dotted) return { kind: "unresolved", reason: "relative import resolves to the repository root" };
    }
    const file = this.modules.get(dotted);
    if (file) return { kind: "file", path: file, rule: "py-import-resolution", confidence: "CONFIRMED" };
    if (this.packageDirs.has(dotted)) return { kind: "package-dir", dotted };
    const top = dotted.split(".")[0] as string;
    if (level === 0 && !this.topLevel.has(top)) {
      return { kind: "external", name: top, builtin: PYTHON_STDLIB.has(top) };
    }
    return { kind: "unresolved", reason: level > 0 ? "relative import target not found" : `module not found inside repository package ${top}` };
  }

  /** Dotted name for a module path, used to find submodules. */
  dottedFor(path: string): string | undefined {
    return this.dottedOf.get(path);
  }
}
