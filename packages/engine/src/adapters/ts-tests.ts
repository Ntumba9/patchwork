import ts from "typescript";
import type { TestCallFact } from "../types.js";

const SUITES = new Set(["describe", "suite", "context", "xdescribe", "fdescribe"]);
const TESTS = new Set(["it", "test", "specify", "xit", "xtest", "fit"]);
const SKIPPERS = new Set(["xdescribe", "xit", "xtest"]);
/** Modifiers after the base name: `it.only`, `describe.skip`, `test.each`, `test.describe`. */
const MODIFIERS = new Set(["only", "skip", "todo", "concurrent", "serial", "parallel", "fails", "failing", "sequential", "each", "for", "runIf", "skipIf"]);

interface Callee {
  base: string;
  kind: "suite" | "test";
  skipped: boolean;
  /** `.each(table)(name, fn)` shape: the call is the outer call of a call expression. */
  each: boolean;
}

function calleeOf(expr: ts.Expression): Callee | undefined {
  let each = false;
  let cur: ts.Expression = expr;
  // describe.each(table)(...): the callee is itself a call
  if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && (cur.expression.name.text === "each" || cur.expression.name.text === "for")) {
    each = true;
    cur = cur.expression.expression;
    const chain = chainOf(cur);
    return chain ? classify(chain, each) : undefined;
  }
  const chain = chainOf(cur);
  return chain ? classify(chain, each) : undefined;
}

function chainOf(expr: ts.Expression): string[] | undefined {
  const parts: string[] = [];
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur)) {
    parts.unshift(cur.name.text);
    cur = cur.expression;
  }
  if (!ts.isIdentifier(cur)) return undefined;
  parts.unshift(cur.text);
  return parts;
}

function classify(chain: string[], each: boolean): Callee | undefined {
  const [head, ...mods] = chain;
  if (!head) return undefined;
  let kind: "suite" | "test" | undefined;
  if (SUITES.has(head)) kind = "suite";
  else if (TESTS.has(head)) kind = "test";
  else return undefined;
  let skipped = SKIPPERS.has(head);
  let suiteMod = false;
  for (const m of mods) {
    if (m === "describe") {
      suiteMod = true;
      continue;
    }
    if (!MODIFIERS.has(m)) return undefined;
    if (m === "skip" || m === "todo" || m === "skipIf") skipped = true;
  }
  if (suiteMod) kind = "suite";
  return { base: head, kind, skipped, each };
}

function literalName(arg: ts.Expression | undefined): string | undefined {
  if (!arg) return undefined;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  return undefined;
}

/**
 * Finds describe/it/test calls with their nesting. Recognises the shapes shared by Jest, Vitest, Mocha, node:test and
 * Playwright: modifiers (`.only`, `.skip`, `.each(table)(...)`, `test.describe`), and function-valued second arguments.
 * A call counts only if it has a callback or is a todo/skip declaration, so unrelated helpers named `test` are mostly excluded.
 */
export function collectTestCalls(sf: ts.SourceFile): TestCallFact[] {
  const out: TestCallFact[] = [];
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const visit = (node: ts.Node, parent: number | undefined) => {
    if (ts.isCallExpression(node)) {
      const callee = calleeOf(node.expression);
      if (callee) {
        const nameArg = node.arguments[0];
        const hasFn = node.arguments.some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        const name = literalName(nameArg);
        const declaration = callee.skipped && node.arguments.length >= 1;
        if (nameArg && (hasFn || declaration) && (name !== undefined || callee.each || (hasFn && !ts.isSpreadElement(nameArg) && !ts.isArrowFunction(nameArg) && !ts.isFunctionExpression(nameArg)))) {
          const fact: TestCallFact = {
            name: name ?? "<dynamic>",
            kind: callee.kind,
            line: lineOf(node.getStart(sf)),
            endLine: lineOf(Math.max(node.getStart(sf), node.getEnd() - 1)),
            ...(parent !== undefined ? { parent } : {}),
            ...(callee.skipped ? { skipped: true } : {}),
            ...(name === undefined ? { dynamicName: true } : {}),
          };
          out.push(fact);
          const index = out.length - 1;
          for (const arg of node.arguments) visit(arg, callee.kind === "suite" ? index : parent);
          return;
        }
      }
    }
    ts.forEachChild(node, (c) => visit(c, parent));
  };
  visit(sf, undefined);
  return out;
}
