import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

function filesBelow(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(path) : /\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

/** Static source boundaries; this does not claim to sandbox approved shell commands or prove runtime egress. */
export function checkArchitecture(root) {
  const runtime = resolve(root, 'packages/runtime/src');
  const server = resolve(root, 'apps/server/src');
  const permittedRuntime = new Set(['node:crypto', 'openai', 'zod', 'ajv']);
  const errors = [];
  const files = [...filesBelow(runtime), ...filesBelow(server)];
  for (const file of files) {
    const ownedRuntime = file.startsWith(runtime + sep);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const fail = message => { errors.push(`${relative(root, file)}: ${message}`); };
    function edge(specifier) {
      if (ownedRuntime) {
        if (specifier.startsWith('.')) {
          if (!resolve(dirname(file), specifier).startsWith(runtime + sep)) fail(`runtime import leaves its package: ${specifier}`);
        } else if (!permittedRuntime.has(specifier)) fail(`runtime dependency is not an approved port implementation: ${specifier}`);
      } else if (/(?:^|\/)(?:fixture-backend|fake-host|host)(?:\.[cm]?[jt]s)?$/.test(specifier)
        || /@deepseek-ai\/(?:dsh-agent|dsh-core|dsh-llm|dsh-bundle|dsh-host)/.test(specifier)) {
        fail(`production imports a fixture or upstream execution module: ${specifier}`);
      }
    }
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
        if (ts.isStringLiteral(node.moduleSpecifier)) edge(node.moduleSpecifier.text);
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        const expression = node.moduleReference.expression;
        if (expression && ts.isStringLiteral(expression)) edge(expression.text);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        const specifier = node.arguments[0];
        if (specifier && ts.isStringLiteralLike(specifier)) edge(specifier.text);
        else fail('computed module loading needs an explicit reviewed boundary');
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return { files: files.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkArchitecture(root);
  console.log(`Architecture boundaries passed (${result.files} source files).`);
}
