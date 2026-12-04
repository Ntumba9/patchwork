import { builtinModules } from "node:module";
import ts from "typescript";
import { basename, dirname, joinPath, type ModuleTarget } from "./resolve-types.js";

const ROOT = "/__repo__";
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
const CODE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

const abs = (p: string) => (p ? `${ROOT}/${p}` : ROOT);
const rel = (a: string) => (a === ROOT ? "" : a.startsWith(`${ROOT}/`) ? a.slice(ROOT.length + 1) : undefined);

function packageNameOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
}

/**
 * Resolves TypeScript and JavaScript module specifiers against the files of one snapshot,
 * using the TypeScript module resolution algorithm with the repository's own tsconfig and
 * package.json files. Nothing outside the snapshot is read and no configuration code is executed.
 */
export class TsResolver {
  private readonly dirs = new Set<string>([""]);
  private readonly optionCache = new Map<string, { options: ts.CompilerOptions; configPath?: string }>();
  private readonly workspacePackages = new Map<string, string>();
  private readonly host: ts.ModuleResolutionHost;

  constructor(
    private readonly files: ReadonlySet<string>,
    private readonly jsonText: ReadonlyMap<string, string>,
  ) {
    for (const f of files) {
      let d = dirname(f);
      while (d && !this.dirs.has(d)) {
        this.dirs.add(d);
        d = dirname(d);
      }
    }
    for (const [path, text] of jsonText) {
      if (basename(path) !== "package.json") continue;
      try {
        const name = (JSON.parse(text) as { name?: unknown }).name;
        if (typeof name === "string" && !this.workspacePackages.has(name)) this.workspacePackages.set(name, dirname(path));
      } catch {
        // malformed package.json: the package is simply not a workspace package
      }
    }
    this.host = {
      fileExists: (f) => {
        const r = rel(f);
        return r !== undefined && files.has(r);
      },
      readFile: (f) => {
        const r = rel(f);
        return r === undefined ? undefined : jsonText.get(r);
      },
      directoryExists: (d) => {
        const r = rel(d);
        return r !== undefined && this.dirs.has(r);
      },
      realpath: (p) => p,
      getCurrentDirectory: () => ROOT,
      useCaseSensitiveFileNames: true,
    };
  }

  private optionsFor(filePath: string): { options: ts.CompilerOptions; configPath?: string } {
    let dir = dirname(filePath);
    for (;;) {
      const cached = this.optionCache.get(dir);
      if (cached) return cached;
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        const candidate = joinPath(dir, name);
        if (this.jsonText.has(candidate)) {
          const result = this.loadConfig(candidate);
          this.optionCache.set(dir, result);
          return result;
        }
      }
      if (dir === "") break;
      dir = dirname(dir);
    }
    const fallback = { options: { allowJs: true, resolveJsonModule: true, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext } };
    this.optionCache.set("", fallback);
    return fallback;
  }

  private loadConfig(configPath: string): { options: ts.CompilerOptions; configPath: string } {
    const text = this.jsonText.get(configPath) ?? "{}";
    const parsed = ts.parseConfigFileTextToJson(abs(configPath), text);
    const parseHost: ts.ParseConfigHost = {
      useCaseSensitiveFileNames: true,
      readDirectory: () => [],
      fileExists: this.host.fileExists,
      readFile: (f) => this.host.readFile?.(f),
    };
    const config = ts.parseJsonConfigFileContent(parsed.config ?? {}, parseHost, abs(dirname(configPath)), undefined, abs(configPath));
    return { options: { allowJs: true, resolveJsonModule: true, ...config.options }, configPath };
  }

  resolve(specifier: string, fromPath: string): ModuleTarget {
    if (specifier.startsWith("node:") || (BUILTINS.has(specifier) && !specifier.startsWith("."))) {
      return { kind: "external", name: specifier.replace(/^node:/, ""), builtin: true };
    }
    const { options } = this.optionsFor(fromPath);
    const resolved = ts.resolveModuleName(specifier, abs(fromPath), options, this.host).resolvedModule;
    if (resolved) {
      const path = rel(resolved.resolvedFileName);
      if (path !== undefined && this.files.has(path) && !resolved.isExternalLibraryImport) {
        return { kind: "file", path, rule: "ts-module-resolution", confidence: "CONFIRMED" };
      }
      if (!resolved.isExternalLibraryImport && path === undefined) return { kind: "unresolved", reason: "resolved outside the repository" };
    }
    const relative = specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..";
    if (relative) {
      const exact = joinPath(dirname(fromPath), specifier);
      if (this.files.has(exact)) return { kind: "file", path: exact, rule: "exact-relative-path", confidence: "CONFIRMED" };
      // A tsconfig without a moduleResolution setting falls back to the classic algorithm, which does not resolve
      // directory imports ("../src" to src/index.ts). Bundlers and test runners do, so such imports are the norm in
      // real projects. Found on unjs/ufo, where every test imports "../src" and none was linked to the code.
      const loose = this.tryFile(exact);
      if (loose) return { kind: "file", path: loose, rule: "relative-extension-or-index-fallback", confidence: "INFERRED" };
      return { kind: "unresolved", reason: "relative import target not found" };
    }
    if (specifier.startsWith("/")) return { kind: "unresolved", reason: "absolute path import" };
    if (specifier.startsWith("#")) return { kind: "unresolved", reason: "package subpath import not resolvable" };

    const pkg = packageNameOf(specifier);
    const workspaceDir = this.workspacePackages.get(pkg);
    if (workspaceDir !== undefined) {
      const found = this.workspaceEntry(workspaceDir, specifier.slice(pkg.length + 1));
      if (found) return { kind: "file", path: found, rule: "workspace-package-entry", confidence: "INFERRED" };
      return { kind: "unresolved", reason: `workspace package ${pkg} entry not found in repository` };
    }
    const paths = options.paths;
    const aliasTarget = paths ? this.aliasFile(specifier, paths, options) : undefined;
    if (aliasTarget) return { kind: "file", path: aliasTarget, rule: "tsconfig-paths-exact", confidence: "CONFIRMED" };
    if (paths && Object.keys(paths).some((pattern) => matchesPattern(pattern, specifier))) {
      return { kind: "unresolved", reason: "matches a tsconfig paths alias but the target was not found" };
    }
    return { kind: "external", name: pkg, builtin: false };
  }

  /** tsconfig `paths` targets that are not TypeScript modules, such as images, are matched by exact file name. */
  private aliasFile(specifier: string, paths: ts.MapLike<string[]>, options: ts.CompilerOptions): string | undefined {
    const base = rel((options.pathsBasePath as string | undefined) ?? (options.baseUrl as string | undefined) ?? ROOT);
    if (base === undefined) return undefined;
    for (const [pattern, targets] of Object.entries(paths)) {
      const star = pattern.indexOf("*");
      if (star < 0 ? pattern !== specifier : !(specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1)))) continue;
      const captured = star < 0 ? "" : specifier.slice(star, specifier.length - (pattern.length - star - 1));
      for (const t of targets) {
        const candidate = joinPath(base, t.replace("*", captured));
        if (this.files.has(candidate)) return candidate;
      }
    }
    return undefined;
  }

  private tryFile(candidate: string): string | undefined {
    const variants = [candidate];
    const noExt = candidate.replace(/\.(m|c)?jsx?$/, "");
    if (noExt !== candidate) for (const e of [".ts", ".tsx", ".mts", ".cts"]) variants.push(noExt + e);
    for (const base of [candidate, candidate.replace(/\/dist\//, "/src/").replace(/\/build\//, "/src/"), candidate.replace(/\/lib\//, "/src/")]) {
      variants.push(base);
      const stem = base.replace(/\.(m|c)?jsx?$/, "").replace(/\.d\.ts$/, "");
      for (const e of CODE_EXT) variants.push(stem + e);
    }
    for (const v of variants) if (this.files.has(v)) return v;
    for (const e of CODE_EXT) if (this.files.has(`${candidate}/index${e}`)) return `${candidate}/index${e}`;
    return undefined;
  }

  private workspaceEntry(dir: string, subpath: string): string | undefined {
    const pkgJson = this.jsonText.get(joinPath(dir, "package.json"));
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(pkgJson ?? "{}") as Record<string, unknown>;
    } catch {
      // fall through to conventional locations
    }
    if (subpath) {
      return this.tryFile(joinPath(dir, subpath)) ?? this.tryFile(joinPath(dir, "src", subpath));
    }
    const candidates: string[] = [];
    const exp = json["exports"];
    const pick = (v: unknown): void => {
      if (typeof v === "string") candidates.push(v);
      else if (v && typeof v === "object") for (const k of ["types", "import", "default", "require", "module"]) pick((v as Record<string, unknown>)[k]);
    };
    if (exp && typeof exp === "object" && "." in (exp as object)) pick((exp as Record<string, unknown>)["."]);
    else pick(exp);
    for (const k of ["types", "module", "main"]) if (typeof json[k] === "string") candidates.push(json[k] as string);
    for (const c of candidates) {
      const found = this.tryFile(joinPath(dir, c));
      if (found) return found;
    }
    return this.tryFile(joinPath(dir, "src/index")) ?? this.tryFile(joinPath(dir, "index"));
  }
}

function matchesPattern(pattern: string, specifier: string): boolean {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === specifier;
  return specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
}
