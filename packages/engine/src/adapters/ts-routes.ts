import ts from "typescript";
import type { RouteCallFact } from "../types.js";

const METHODS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "all"]);

/**
 * Finds route registrations of the shape `receiver.method("/literal/path", ...)` and `receiver.route("/path").method(...)`,
 * and the Fastify object form `receiver.route({ method, url })`. The receiver is not checked against a framework here,
 * since `cache.get("/x")` has the same shape. Route discovery decides from the file's imports whether to trust them.
 */
export function collectRouteCalls(sf: ts.SourceFile): RouteCallFact[] {
  const out: RouteCallFact[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const literal = (e: ts.Expression | undefined) => (e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : undefined);
  const receiverName = (e: ts.Expression): string | undefined => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined);
  const hasHandler = (call: ts.CallExpression) => call.arguments.slice(1).some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a) || ts.isIdentifier(a) || ts.isPropertyAccessExpression(a) || ts.isCallExpression(a));

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      const target = node.expression.expression;
      if (METHODS.has(name)) {
        const path = literal(node.arguments[0]);
        if (path !== undefined && path.startsWith("/") && hasHandler(node)) {
          // router.route("/x").get(handler)
          if (ts.isCallExpression(target) && ts.isPropertyAccessExpression(target.expression) && target.expression.name.text === "route") {
            const base = literal(target.arguments[0]);
            const recv = receiverName(target.expression.expression);
            if (base !== undefined && recv) out.push({ method: name.toUpperCase(), path: base, line: lineOf(node), receiver: recv });
          } else {
            const recv = receiverName(target);
            if (recv) out.push({ method: name.toUpperCase(), path, line: lineOf(node), receiver: recv });
          }
        }
      } else if (name === "route") {
        const arg = node.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          let method: string | undefined;
          let url: string | undefined;
          for (const p of arg.properties) {
            if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
            if (p.name.text === "method") method = literal(p.initializer)?.toUpperCase();
            if (p.name.text === "url" || p.name.text === "path") url = literal(p.initializer);
          }
          const recv = receiverName(target);
          if (method && url?.startsWith("/") && recv) out.push({ method, path: url, line: lineOf(node), receiver: recv });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
