import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import ts from 'typescript';

// 解析语法树，覆盖import、export、require与动态import，避免只检查package.json。
function assertCoreBoundary(root: string): void {
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts'))) {
    const source = ts.createSourceFile(file, readFileSync(resolve(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    function checkImport(specifier: string): void {
      assert.match(specifier, /^\.\.?\//, `${file}: core must use local imports`);
      const target = resolve(root, file, '..', specifier);
      const within = relative(root, target);
      assert.ok(!within.startsWith('..') && !isAbsolute(within), `${file}: import escapes core`);
    }
    function visit(node: ts.Node): void {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        checkImport(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        assert.fail(`${file}: dynamic loading is forbidden in core`);
      }
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        checkImport(node.argument.literal.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
test('core contains no framework, Node, ORM or adapter imports', () => {
  const root = resolve('packages/tenant-core/src');
  assert.ok(readdirSync(root).length > 0);
  assertCoreBoundary(root);
  const manifest = JSON.parse(readFileSync('packages/tenant-core/package.json', 'utf8'));
  assert.deepEqual(manifest.dependencies ?? {}, {});
});
