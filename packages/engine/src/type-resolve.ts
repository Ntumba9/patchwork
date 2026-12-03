import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Worker as NodeWorker } from "node:worker_threads";
import ts from "typescript";

/**
 * Type-aware resolution of member calls and constructors, using the TypeScript compiler's type checker over an
 * in-memory program built from the commit's blobs. Nothing is read from disk except the compiler's own lib files,
 * and no repository code runs.
 *
 * What it resolves with CONFIRMED confidence: a call `x.m()` whose receiver has one statically known class (or a class
 * that inherits m), `new C()` to an explicit constructor, `super(...)`, `super.m()`, `this.m()`, and the same through
 * imports, aliases and factory functions, because the checker follows all of them.
 * What stays INFERRED: union receivers, calls that may dispatch to an overriding method in a subclass or an implementing class,
 * and calls on values typed `any` or `unknown`, which are matched by method name only when few methods share the name.
 * An interface member call is attached to the interface, and its implementers are listed as possible targets.
 */

export interface TypeFile {
  path: string;
  text: string;
}

export interface TypeRef {
  fromPath: string;
  line: number;
  toPath: string;
  /** Qualified name of the target symbol (`Class.method`, `Class.constructor`, or the interface name). */
  toQualifiedName: string;
  use: "call" | "new";
  rule: string;
  confidence: "CONFIRMED" | "INFERRED";
  note: string;
}

export interface DynamicCall {
  fromPath: string;
  line: number;
  name: string;
}

export interface TypeResolutionStats {
  enabled: boolean;
  files: number;
  calls: number;
  confirmed: number;
  inferred: number;
  untypedReceivers: number;
  /** Calls whose possible overrides exceeded the fan-out limit and were left unresolved. */
  wideDispatches: number;
  durationMs: number;
  /** Why type resolution did not run or was partial. */
  note?: string;
}

export interface WideDispatch {
  fromPath: string;
  line: number;
  name: string;
  /** Lower bound on the number of overriding methods the call can dispatch to. */
  targets: number;
}

export interface TypeResolution {
  refs: TypeRef[];
  dynamicCalls: DynamicCall[];
  /** Calls that dispatch to more overriding methods than the fan-out limit; their targets are not all tracked. */
  wideDispatches: WideDispatch[];
  stats: TypeResolutionStats;
}

export interface TypeLimits {
  /** Skip type resolution when more files than this would be loaded. Default 1500. */
  maxFiles?: number;
  /** Skip when the combined source size exceeds this. Default 12 MB. */
  maxBytes?: number;
  /** Maximum overriding methods tracked per call. Above this the call is reported as a wide dispatch instead. Default 5. */
  maxOverrideTargets?: number;
  /** Heap limit for the isolated resolver, in MB of old space. Default 512. */
  maxMemoryMb?: number;
  /** Wall clock limit for the isolated resolver. Default 60000 ms. */
  maxDurationMs?: number;
}

const libCache = new Map<string, ts.SourceFile | null>();

function readLib(name: string, lang: ts.ScriptTarget): ts.SourceFile | undefined {
  const key = `${lang}:${name}`;
  if (!libCache.has(key)) {
    try {
      libCache.set(key, ts.createSourceFile(name, readFileSync(name, "utf8"), lang, false));
    } catch {
      libCache.set(key, null);
    }
  }
  return libCache.get(key) ?? undefined;
}

function compilerOptions(configText: string | undefined): ts.CompilerOptions {
  let raw: Record<string, unknown> = {};
  if (configText) {
    const parsed = ts.parseConfigFileTextToJson("tsconfig.json", configText);
    const co = (parsed.config as { compilerOptions?: Record<string, unknown> } | undefined)?.compilerOptions;
    if (co) raw = co;
  }
  const converted = ts.convertCompilerOptionsFromJson(raw, "/").options;
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    ...converted,
    noEmit: true,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true,
    types: [],
    composite: false,
    incremental: false,
    declaration: false,
    allowImportingTsExtensions: true,
    // paths are resolved against the virtual root
    ...(converted.baseUrl ? { baseUrl: "/" + String(converted.baseUrl).replace(/^\/+/, "") } : {}),
  };
}

const NO_RESOLUTION = (note: string, files = 0): TypeResolution => ({ refs: [], dynamicCalls: [], wideDispatches: [], stats: { enabled: false, files, calls: 0, confirmed: 0, inferred: 0, untypedReceivers: 0, wideDispatches: 0, durationMs: 0, note } });

export function resolveTypes(files: TypeFile[], configs: ReadonlyMap<string, string>, limits: TypeLimits = {}): TypeResolution {
  const started = performance.now();
  const maxFiles = limits.maxFiles ?? 1500;
  const maxBytes = limits.maxBytes ?? 12 * 1024 * 1024;
  const maxOverrideTargets = limits.maxOverrideTargets ?? 5;
  if (files.length === 0) return NO_RESOLUTION("no TypeScript or JavaScript files");
  if (files.length > maxFiles) return NO_RESOLUTION(`${files.length} files exceed the type resolution limit of ${maxFiles}`, files.length);
  const bytes = files.reduce((n, f) => n + f.text.length, 0);
  if (bytes > maxBytes) return NO_RESOLUTION(`${(bytes / 1048576).toFixed(1)} MB of source exceeds the type resolution limit of ${(maxBytes / 1048576).toFixed(0)} MB`, files.length);

  const options = compilerOptions(configs.get("tsconfig.json"));
  const virtual = new Map<string, string>(files.map((f) => [`/${f.path}`, f.text]));
  const dirs = new Set<string>(["/"]);
  for (const p of virtual.keys()) for (let d = dirname(p); d !== "/" && !dirs.has(d); d = dirname(d)) dirs.add(d);
  const libDir = dirname(ts.getDefaultLibFilePath(options));
  const isLib = (n: string) => n.startsWith(libDir);

  const host: ts.CompilerHost = {
    getSourceFile: (name, lang) => {
      const text = virtual.get(name);
      if (text !== undefined) return ts.createSourceFile(name, text, lang, true);
      return isLib(name) ? readLib(name, typeof lang === "number" ? lang : lang.languageVersion) : undefined;
    },
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    fileExists: (n) => virtual.has(n) || (isLib(n) && readLib(n, ts.ScriptTarget.ES2022) !== undefined),
    readFile: (n) => virtual.get(n),
    directoryExists: (d) => dirs.has(d.replace(/\/$/, "") || "/"),
    getCanonicalFileName: (n) => n,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };

  let program: ts.Program;
  try {
    program = ts.createProgram({ rootNames: [...virtual.keys()], options, host });
  } catch (e) {
    return NO_RESOLUTION(`type program could not be created: ${(e as Error).message}`, files.length);
  }
  const checker = program.getTypeChecker();
  const inRepo = (sf: ts.SourceFile) => virtual.has(sf.fileName);
  const repoPath = (sf: ts.SourceFile) => sf.fileName.slice(1);

  // Class and interface declarations at the top level of repository files, with their inheritance edges.
  type Decl = ts.ClassDeclaration | ts.InterfaceDeclaration;
  const keyOf = (d: Decl) => `${d.getSourceFile().fileName}#${d.name?.text ?? ""}`;
  const declByKey = new Map<string, Decl>();
  const children = new Map<string, Set<string>>();
  const topLevel = (d: ts.Node): d is Decl => (ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)) && !!d.name && ts.isSourceFile(d.parent) && virtual.has(d.getSourceFile().fileName);
  const declOfType = (t: ts.Type): Decl | undefined => (t.symbol?.declarations ?? []).find(topLevel);
  for (const sf of program.getSourceFiles()) {
    if (!inRepo(sf)) continue;
    for (const st of sf.statements) if (topLevel(st)) declByKey.set(keyOf(st), st);
  }
  for (const d of declByKey.values()) {
    for (const clause of d.heritageClauses ?? []) {
      for (const expr of clause.types) {
        const base = declOfType(checker.getTypeAtLocation(expr.expression));
        if (!base) continue;
        const set = children.get(keyOf(base)) ?? new Set<string>();
        set.add(keyOf(d));
        children.set(keyOf(base), set);
      }
    }
  }
  const descendants = (key: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>([key]);
    const queue = [key];
    while (queue.length) {
      for (const c of children.get(queue.shift() as string) ?? []) if (!seen.has(c)) { seen.add(c); out.push(c); queue.push(c); }
    }
    return out;
  };
  const ownMember = (d: Decl, name: string): ts.Node | undefined =>
    (d.members as ts.NodeArray<ts.Node>).find((m) => (ts.isMethodDeclaration(m) || ts.isMethodSignature(m)) && m.name && ts.isIdentifier(m.name) && m.name.text === name);

  const refs: TypeRef[] = [];
  const dynamicCalls: DynamicCall[] = [];
  const wideDispatches: WideDispatch[] = [];
  const wideSeen = new Set<string>();
  const seen = new Set<string>();
  const stats = { calls: 0, confirmed: 0, inferred: 0, untyped: 0, wide: 0 };
  const push = (r: TypeRef) => {
    const k = `${r.fromPath}|${r.line}|${r.toPath}|${r.toQualifiedName}|${r.rule}`;
    if (seen.has(k)) return;
    seen.add(k);
    refs.push(r);
    if (r.confidence === "CONFIRMED") stats.confirmed++;
    else stats.inferred++;
  };

  const memberOwner = (d: ts.Declaration): { owner: Decl; member: string } | undefined => {
    const p = d.parent;
    if (!p || !topLevel(p)) return undefined;
    const isMember = ts.isMethodDeclaration(d) || ts.isMethodSignature(d) || ts.isGetAccessorDeclaration(d) || ts.isSetAccessorDeclaration(d) || (ts.isPropertyDeclaration(d) && !!d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)));
    const name = (d as ts.NamedDeclaration).name;
    if (!isMember || !name || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) return undefined;
    const prefix = ts.isGetAccessorDeclaration(d) ? "get " : ts.isSetAccessorDeclaration(d) ? "set " : "";
    return { owner: p, member: prefix + name.text };
  };

  const visit = (sf: ts.SourceFile) => {
    const path = repoPath(sf);
    const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const walk = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        stats.calls++;
        const pa = node.expression;
        const sym = checker.getSymbolAtLocation(pa.name);
        const recvType = checker.getTypeAtLocation(pa.expression);
        const decls = sym?.declarations ?? [];
        if (!sym || decls.length === 0) {
          if (recvType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
            stats.untyped++;
            dynamicCalls.push({ fromPath: path, line: lineOf(node), name: pa.name.text });
          }
        } else {
          const owners = decls.map(memberOwner).filter((x): x is { owner: Decl; member: string } => x !== undefined);
          const union = recvType.isUnion() || owners.length > 1;
          const recvDecls = (recvType.isUnion() ? recvType.types : [recvType]).map(declOfType).filter((d): d is Decl => d !== undefined);
          const superCall = pa.expression.kind === ts.SyntaxKind.SuperKeyword;
          for (const { owner, member } of owners) {
            const isInterface = ts.isInterfaceDeclaration(owner);
            push({
              fromPath: path,
              line: lineOf(node),
              toPath: repoPath(owner.getSourceFile()),
              toQualifiedName: isInterface ? owner.name!.text : `${owner.name!.text}.${member}`,
              use: "call",
              rule: superCall ? "super-call" : union ? "union-type-member" : isInterface ? "interface-member-call" : "type-resolved-method",
              confidence: union ? "INFERRED" : "CONFIRMED",
              note: union ? `call to ${pa.name.text} on a union type; any of ${owners.map((o) => o.owner.name!.text).join(", ")} may run` : isInterface ? `call to ${owner.name!.text}.${member} (interface member)` : `${owner.name!.text}.${member} resolved from the receiver's static type`,
            });
          }
          // dynamic dispatch: a subclass or implementer of the receiver's static type may override the method.
          // Up to maxOverrideTargets overriding classes are listed; above that the call is recorded as a wide
          // dispatch instead, because listing hundreds of targets is noise, not precision.
          if (!superCall) {
            const roots = recvDecls.length ? recvDecls : owners.map((o) => o.owner);
            const done = new Set<string>();
            const found: ts.ClassDeclaration[] = [];
            let overflow = false;
            outer: for (const root of roots) {
              for (const key of descendants(keyOf(root))) {
                const d = declByKey.get(key);
                if (!d || done.has(key) || !ts.isClassDeclaration(d)) continue;
                const m = ownMember(d, pa.name.text);
                if (!m) continue;
                done.add(key);
                found.push(d);
                if (found.length > maxOverrideTargets) {
                  overflow = true;
                  break outer;
                }
              }
            }
            if (overflow) {
              const k = `${path}|${lineOf(node)}|${pa.name.text}`;
              if (!wideSeen.has(k)) {
                wideSeen.add(k);
                stats.wide++;
                wideDispatches.push({ fromPath: path, line: lineOf(node), name: pa.name.text, targets: found.length });
              }
            } else {
              for (const d of found) push({ fromPath: path, line: lineOf(node), toPath: repoPath(d.getSourceFile()), toQualifiedName: `${d.name!.text}.${pa.name.text}`, use: "call", rule: "possible-override", confidence: "INFERRED", note: `${d.name!.text} overrides ${pa.name.text}; the receiver may be an instance of it (dynamic dispatch)` });
            }
          }
        }
      } else if (ts.isNewExpression(node) || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword)) {
        const sig = checker.getResolvedSignature(node);
        const decl = sig?.declaration;
        if (decl && ts.isConstructorDeclaration(decl) && topLevel(decl.parent)) {
          const cls = decl.parent as ts.ClassDeclaration;
          push({ fromPath: path, line: lineOf(node), toPath: repoPath(cls.getSourceFile()), toQualifiedName: `${cls.name!.text}.constructor`, use: "new", rule: ts.isNewExpression(node) ? "type-resolved-constructor" : "super-constructor", confidence: "CONFIRMED", note: `${cls.name!.text} constructor` });
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
  };

  for (const sf of program.getSourceFiles()) if (inRepo(sf) && !sf.isDeclarationFile) visit(sf);
  refs.sort((a, b) => a.fromPath.localeCompare(b.fromPath) || a.line - b.line || a.toQualifiedName.localeCompare(b.toQualifiedName) || a.rule.localeCompare(b.rule));
  return {
    refs,
    dynamicCalls,
    wideDispatches,
    stats: { enabled: true, files: files.length, calls: stats.calls, confirmed: stats.confirmed, inferred: stats.inferred, untypedReceivers: stats.untyped, wideDispatches: stats.wide, durationMs: Math.round(performance.now() - started) },
  };
}

/**
 * resolveTypes in a worker thread with its own heap limit and a wall clock limit. A pathological repository (a
 * deep inheritance hierarchy exhausts the checker) kills the worker, and the caller gets an honest disabled
 * result instead of a dead process. This is the default way buildGraph resolves types.
 */
export async function resolveTypesIsolated(files: TypeFile[], configs: ReadonlyMap<string, string>, limits: TypeLimits = {}): Promise<TypeResolution> {
  if (files.length === 0) return NO_RESOLUTION("no TypeScript or JavaScript files");
  const timeoutMs = limits.maxDurationMs ?? 60_000;
  const { Worker } = await import("node:worker_threads");
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const workerUrl = new URL(`./type-resolve-worker${ext}`, import.meta.url);
  // One pooled worker at the default memory limit, reused across calls so the compiler's lib files are parsed
  // once per process, not once per graph. A custom memory limit gets a dedicated worker. A worker that errors,
  // exits or is terminated on timeout is dropped; the next call spawns a fresh one.
  let worker: NodeWorker;
  let pooledUse = false;
  if (limits.maxMemoryMb === undefined && pooledWorker !== null && !poolBusy) {
    worker = pooledWorker;
    pooledUse = true;
    poolBusy = true;
  } else {
    worker = new Worker(workerUrl, { resourceLimits: { maxOldGenerationSizeMb: limits.maxMemoryMb ?? 512 } });
    if (!pooledUse && limits.maxMemoryMb === undefined && pooledWorker === null) {
      pooledWorker = worker;
      worker.unref(); // never keep the process alive while idle
      pooledUse = true;
      poolBusy = true;
    }
  }
  const drop = () => {
    if (pooledWorker === worker) pooledWorker = null;
  };
  try {
    worker.ref();
    return await new Promise<TypeResolution>((resolve) => {
      // Every listener this call adds is removed before it settles, so a pooled worker does not
      // accumulate stale listeners across analyses (a long-lived server would otherwise grow them
      // without bound and trip MaxListenersExceededWarning).
      const timer = setTimeout(() => {
        drop();
        void worker.terminate();
        finish(NO_RESOLUTION(`type resolution exceeded the time limit of ${timeoutMs} ms and was stopped`, files.length));
      }, timeoutMs);
      const finish = (r: TypeResolution) => {
        clearTimeout(timer);
        worker.removeListener("message", onMessage);
        worker.removeListener("error", onError);
        worker.removeListener("exit", onExit);
        resolve(r);
      };
      const onMessage = (r: TypeResolution) => {
        finish(r);
      };
      const onError = (e: Error) => {
        drop();
        finish(NO_RESOLUTION(`type resolution failed in isolation: ${e.message}`, files.length));
      };
      const onExit = (code: number) => {
        drop();
        if (code !== 0) finish(NO_RESOLUTION(`type resolution worker exited with code ${code}`, files.length));
      };
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      worker.postMessage({ files, configs: [...configs], limits });
    });
  } finally {
    if (pooledUse && pooledWorker === worker) {
      poolBusy = false;
      worker.unref();
    } else if (!pooledUse) {
      void worker.terminate();
    } else {
      poolBusy = false;
    }
  }
}

let pooledWorker: NodeWorker | null = null;
let poolBusy = false;
