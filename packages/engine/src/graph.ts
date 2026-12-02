import type { Language, SymbolKind } from "./types.js";

export type Confidence = "CONFIRMED" | "INFERRED" | "UNRESOLVED";

export type NodeKind = "file" | "symbol" | "external" | "unknown";

export interface GraphNode {
  id: string;
  kind: NodeKind;
  label: string;
  path?: string;
  language?: Language;
  symbolKind?: SymbolKind;
  qualifiedName?: string;
  exported?: boolean;
  startLine?: number;
  endLine?: number;
  /** Containing class symbol id for methods. */
  parent?: string;
  /** External: true for standard library or runtime built-ins. */
  builtin?: boolean;
}

export type EdgeKind =
  | "DEFINES"
  | "IMPORTS"
  | "IMPORTS_EXTERNAL"
  | "IMPORTS_SYMBOL"
  | "REFERENCES"
  | "EXTENDS"
  | "IMPLEMENTS"
  | "UNRESOLVED";

export interface Evidence {
  path: string;
  line: number;
  note?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  confidence: Confidence;
  /** Name of the analysis rule that produced the edge. */
  rule: string;
  evidence: Evidence[];
  /** Number of source locations that support the edge, which may exceed evidence.length. */
  count: number;
  meta?: { typeOnly?: boolean; lazy?: boolean; use?: string; uses?: string[]; reason?: string; names?: string[] };
}

export type Direction = "out" | "in";

export interface TraversalHit {
  id: string;
  depth: number;
  /** Edge that first reached this node. */
  via: GraphEdge;
  /** Node the traversal came from. */
  from: string;
}

export interface TraversalOptions {
  direction: Direction;
  maxDepth?: number;
  edgeFilter?: (edge: GraphEdge) => boolean;
}

export interface ValidationIssue {
  code: "dangling-edge" | "duplicate-edge" | "missing-evidence" | "bad-span" | "orphan-symbol" | "bad-parent";
  message: string;
}

export class DependencyGraph {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges: GraphEdge[] = [];
  /**
   * Summary of type-checker member resolution, present only when the graph was built with type information.
   * Absent means instance calls (obj.method()) were not resolved: a Python graph, resolution turned off,
   * or a repository over the size limit.
   */
  typeResolution?: {
    enabled: boolean;
    /** Calls on values typed any or unknown that could not be resolved statically. */
    dynamicCalls: { path: string; line: number; name: string }[];
    /** Calls that can dispatch to more overriding methods than the fan-out limit; their targets are not all tracked. */
    wideDispatches: { path: string; line: number; name: string; targets: number }[];
    /** Why resolution did not run or was partial. */
    note?: string;
  };
  private readonly outIndex = new Map<string, GraphEdge[]>();
  private readonly inIndex = new Map<string, GraphEdge[]>();
  private readonly edgeKeys = new Map<string, GraphEdge>();

  addNode(node: GraphNode): void {
    if (!this.nodes.has(node.id)) this.nodes.set(node.id, node);
  }

  /** Adds an edge, merging evidence into an existing edge with the same endpoints, kind and rule. */
  addEdge(edge: Omit<GraphEdge, "count"> & { count?: number }, evidenceCap = 5): GraphEdge {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}\u0000${edge.rule}\u0000${edge.confidence}`;
    const existing = this.edgeKeys.get(key);
    if (existing) {
      existing.count += edge.count ?? edge.evidence.length;
      for (const ev of edge.evidence) {
        if (existing.evidence.length < evidenceCap && !existing.evidence.some((e) => e.path === ev.path && e.line === ev.line)) existing.evidence.push(ev);
      }
      // an edge is type-only or lazy only while every import that contributes to it is
      const typeOnly = Boolean(existing.meta?.typeOnly) && Boolean(edge.meta?.typeOnly);
      const lazy = Boolean(existing.meta?.lazy) && Boolean(edge.meta?.lazy);
      const names = new Set([...(existing.meta?.names ?? []), ...(edge.meta?.names ?? [])]);
      const uses = new Set([...(existing.meta?.uses ?? []), ...(edge.meta?.uses ?? [])]);
      const { typeOnly: _t, lazy: _l, names: _n, uses: _u, ...rest } = existing.meta ?? {};
      void _t; void _l; void _n; void _u;
      const merged = { ...rest, ...(typeOnly ? { typeOnly } : {}), ...(lazy ? { lazy } : {}), ...(names.size ? { names: [...names].sort() } : {}), ...(uses.size ? { uses: [...uses].sort() } : {}) };
      if (Object.keys(merged).length > 0) existing.meta = merged;
      else delete existing.meta;
      return existing;
    }
    const created: GraphEdge = { ...edge, count: edge.count ?? edge.evidence.length, evidence: edge.evidence.slice(0, evidenceCap) };
    this.edges.push(created);
    this.edgeKeys.set(key, created);
    push(this.outIndex, edge.from, created);
    push(this.inIndex, edge.to, created);
    return created;
  }

  outgoing(id: string): readonly GraphEdge[] {
    return this.outIndex.get(id) ?? [];
  }

  incoming(id: string): readonly GraphEdge[] {
    return this.inIndex.get(id) ?? [];
  }

  /**
   * Breadth-first traversal. `out` follows dependencies, `in` follows dependants.
   * Each hit records the edge that first reached it, so every result can be explained by a path.
   */
  traverse(starts: readonly string[], options: TraversalOptions): Map<string, TraversalHit> {
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
    const hits = new Map<string, TraversalHit>();
    const visited = new Set(starts);
    let frontier = [...starts];
    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const edge of options.direction === "out" ? this.outgoing(id) : this.incoming(id)) {
          if (options.edgeFilter && !options.edgeFilter(edge)) continue;
          const other = options.direction === "out" ? edge.to : edge.from;
          if (visited.has(other)) continue;
          visited.add(other);
          hits.set(other, { id: other, depth, via: edge, from: id });
          next.push(other);
        }
      }
      frontier = next;
    }
    return hits;
  }

  /** Edge path from a traversal start to a hit, in traversal order. */
  explain(hits: Map<string, TraversalHit>, id: string): GraphEdge[] {
    const path: GraphEdge[] = [];
    let cursor = hits.get(id);
    while (cursor) {
      path.unshift(cursor.via);
      cursor = hits.get(cursor.from);
    }
    return path;
  }

  /**
   * Strongly connected components with more than one node, or a self-loop, using an iterative
   * Tarjan so deep graphs cannot overflow the call stack.
   */
  findCycles(edgeFilter: (edge: GraphEdge) => boolean, nodeFilter: (node: GraphNode) => boolean = () => true): string[][] {
    const ids = [...this.nodes.values()].filter(nodeFilter).map((n) => n.id).sort();
    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const cycles: string[][] = [];
    let counter = 0;
    const successors = (id: string) =>
      this.outgoing(id)
        .filter(edgeFilter)
        .map((e) => e.to)
        .filter((t) => this.nodes.has(t) && nodeFilter(this.nodes.get(t) as GraphNode))
        .sort();

    for (const root of ids) {
      if (index.has(root)) continue;
      const work: { id: string; succ: string[]; i: number }[] = [{ id: root, succ: successors(root), i: 0 }];
      index.set(root, counter);
      low.set(root, counter++);
      stack.push(root);
      onStack.add(root);
      while (work.length > 0) {
        const frame = work[work.length - 1] as { id: string; succ: string[]; i: number };
        if (frame.i < frame.succ.length) {
          const next = frame.succ[frame.i++] as string;
          if (!index.has(next)) {
            index.set(next, counter);
            low.set(next, counter++);
            stack.push(next);
            onStack.add(next);
            work.push({ id: next, succ: successors(next), i: 0 });
          } else if (onStack.has(next)) {
            low.set(frame.id, Math.min(low.get(frame.id) as number, index.get(next) as number));
          }
        } else {
          work.pop();
          const parent = work[work.length - 1];
          if (parent) low.set(parent.id, Math.min(low.get(parent.id) as number, low.get(frame.id) as number));
          if (low.get(frame.id) === index.get(frame.id)) {
            const component: string[] = [];
            let member: string;
            do {
              member = stack.pop() as string;
              onStack.delete(member);
              component.push(member);
            } while (member !== frame.id);
            const selfLoop = component.length === 1 && this.outgoing(frame.id).some((e) => e.to === frame.id && edgeFilter(e));
            if (component.length > 1 || selfLoop) cycles.push(component.sort());
          }
        }
      }
    }
    return cycles.sort((a, b) => (a[0] as string).localeCompare(b[0] as string));
  }

  /** Structural checks. An empty result means the graph is internally consistent. */
  validate(): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const seen = new Set<string>();
    for (const e of this.edges) {
      if (!this.nodes.has(e.from) || !this.nodes.has(e.to)) {
        issues.push({ code: "dangling-edge", message: `${e.kind} ${e.from} -> ${e.to} references a missing node` });
      }
      const key = `${e.from}|${e.to}|${e.kind}|${e.rule}|${e.confidence}`;
      if (seen.has(key)) issues.push({ code: "duplicate-edge", message: `duplicate ${key}` });
      seen.add(key);
      if (e.evidence.length === 0) issues.push({ code: "missing-evidence", message: `${e.kind} ${e.from} -> ${e.to} has no evidence` });
    }
    for (const n of this.nodes.values()) {
      if (n.kind !== "symbol") continue;
      if ((n.startLine ?? 0) < 1 || (n.endLine ?? 0) < (n.startLine ?? 0)) issues.push({ code: "bad-span", message: `${n.id} has an invalid span` });
      if (!this.incoming(n.id).some((e) => e.kind === "DEFINES")) issues.push({ code: "orphan-symbol", message: `${n.id} is not defined by any file` });
      if (n.parent && !this.nodes.has(n.parent)) issues.push({ code: "bad-parent", message: `${n.id} has a missing parent` });
    }
    return issues;
  }

  stats(): GraphStats {
    const nodes: Record<string, number> = {};
    for (const n of this.nodes.values()) nodes[n.kind] = (nodes[n.kind] ?? 0) + 1;
    const edges: Record<string, number> = {};
    const unresolved: Record<string, number> = {};
    for (const e of this.edges) {
      const k = `${e.kind}/${e.confidence}`;
      edges[k] = (edges[k] ?? 0) + 1;
      if (e.kind === "UNRESOLVED") {
        const reason = e.meta?.reason ?? "unknown";
        unresolved[reason] = (unresolved[reason] ?? 0) + 1;
      }
    }
    return { nodes, edges, unresolvedByReason: unresolved };
  }
}

export interface GraphStats {
  nodes: Record<string, number>;
  edges: Record<string, number>;
  unresolvedByReason: Record<string, number>;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export const fileId = (path: string) => `file:${path}`;
export const symbolNodeId = (path: string, symbolId: string) => `sym:${path}#${symbolId}`;
export const externalId = (language: string, name: string) => `ext:${language}:${name}`;
export const unknownId = (path: string, line: number, spec: string) => `unk:${path}:${line}:${spec}`;
