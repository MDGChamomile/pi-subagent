import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const buildModule = new URL("../../packaging/pi-subagent/build.mjs", import.meta.url).href;
const { packageFiles }: { packageFiles: Array<[string, string]> } = await import(buildModule);

const PARENT_ENTRY = "index.ts";
const CHILD_ENTRY = "child-guard.ts";

// Every module the child process loads. Adding one widens the child's runtime
// surface, so it must be a deliberate, reviewed change to this list.
const CHILD_MODULES = [
  "budget-telemetry.ts",
  "child-guard.ts",
  "config.ts",
  "parent-liveness.ts",
  "path-policy.ts",
  "shared.ts",
  "web-arguments.ts",
];

function runtimeImports(file: string, source: string): string[] {
  const program = ts.createSourceFile(file, stripTypeScriptTypes(source), ts.ScriptTarget.Latest);
  const modules: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      assert.fail(`Dynamic import outside the static runtime module graph: ${file}`);
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.startsWith(".")) {
      modules.push(posix.join(posix.dirname(file), node.moduleSpecifier.text));
    }
    ts.forEachChild(node, visit);
  }
  visit(program);
  return modules;
}

function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...runtimeImports(file, readFileSync(new URL(file, import.meta.url), "utf8")));
  }
  return seen;
}

test("the child process loads exactly the pinned child modules", () => {
  assert.deepEqual([...closure(CHILD_ENTRY)].sort(), CHILD_MODULES);
});

test("the import graph follows side effects and re-exports but not erased types or comments", () => {
  assert.deepEqual(runtimeImports("nested/a.ts", `
    import '../side.ts'; export { f } from '../parent.ts';
    import type { T } from './types.ts'; /* import('./example.ts') */
  `), ["side.ts", "parent.ts"]);
  assert.throws(() => runtimeImports("a.ts", "void import(path)"), /Dynamic import/);
});

test("the package ships exactly the modules the parent and child load", () => {
  const loaded = new Set([...closure(PARENT_ENTRY), ...closure(CHILD_ENTRY)]);
  const packaged = packageFiles
    .map(([, destination]) => destination)
    .filter((destination) => destination.startsWith("extensions/pi-subagent/") && destination.endsWith(".ts"))
    .map((destination) => destination.slice("extensions/pi-subagent/".length));
  assert.deepEqual([...loaded].sort(), packaged.sort());
});
