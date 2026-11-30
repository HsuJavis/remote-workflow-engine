// The names a workflow script binds itself (const/let/var, function and class names, parameters,
// catch parameters — destructuring included). A primitive whose name the script binds is that
// script's own helper, not the sandbox global, so registration leaves it alone (see the registry's
// `shadowable`). A script that cannot be parsed binds nothing here: every check then applies as if
// the names were the globals.
import { parse } from 'acorn';

type Node = Record<string, unknown>;

function patternNames(p: unknown, out: Set<string>): void {
  if (p === null || typeof p !== 'object') return;
  const n = p as Node;
  switch (n['type']) {
    case 'Identifier': out.add(n['name'] as string); return;
    case 'ObjectPattern': for (const prop of (n['properties'] as Node[]) ?? []) patternNames(prop['type'] === 'RestElement' ? prop['argument'] : prop['value'], out); return;
    case 'ArrayPattern': for (const el of (n['elements'] as unknown[]) ?? []) patternNames(el, out); return;
    case 'AssignmentPattern': patternNames(n['left'], out); return;
    case 'RestElement': patternNames(n['argument'], out); return;
  }
}

function walk(node: unknown, visit: (n: Node) => void): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const c of node) walk(c, visit); return; }
  const n = node as Node;
  if (typeof n['type'] !== 'string') return;
  visit(n);
  for (const [k, v] of Object.entries(n)) if (k !== 'type' && k !== 'start' && k !== 'end' && v !== null && typeof v === 'object') walk(v, visit);
}

export function scriptBindings(script: string): Set<string> {
  const out = new Set<string>();
  let ast: unknown;
  try {
    // `export const meta` needs module syntax; a top-level return/await is how scripts are written
    ast = parse(script, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  } catch {
    return out;
  }
  walk(ast, (n) => {
    switch (n['type']) {
      case 'VariableDeclarator': patternNames(n['id'], out); break;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        if (n['id']) patternNames(n['id'], out);
        for (const p of (n['params'] as unknown[]) ?? []) patternNames(p, out);
        break;
      case 'ClassDeclaration':
      case 'ClassExpression': if (n['id']) patternNames(n['id'], out); break;
      case 'CatchClause': if (n['param']) patternNames(n['param'], out); break;
    }
  });
  return out;
}
