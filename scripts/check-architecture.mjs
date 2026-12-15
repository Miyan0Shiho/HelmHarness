import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

function filesBelow(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(path) : /\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

/**
 * Static source boundaries enforcing the HelmHarness directed acyclic package graph:
 *   packages/contracts -> (zod only)
 *   packages/runtime   -> (@helmharness/contracts, node:crypto, openai, zod, ajv)
 *   apps/server        -> (@helmharness/contracts, @helmharness/runtime, server deps; NEVER apps/web)
 *   apps/web           -> (@helmharness/contracts, browser deps; NEVER apps/server, packages/runtime, node:*)
 */
export function checkArchitecture(root) {
  const contracts = resolve(root, 'packages/contracts/src');
  const runtime = resolve(root, 'packages/runtime/src');
  const server = resolve(root, 'apps/server/src');
  const web = resolve(root, 'apps/web/src');

  const permittedContracts = new Set(['zod']);
  const permittedRuntime = new Set(['node:crypto', 'openai', 'zod', 'ajv', '@helmharness/contracts']);
  const errors = [];
  const files = [
    ...filesBelow(contracts),
    ...filesBelow(runtime),
    ...filesBelow(server),
    ...filesBelow(web),
  ];

  for (const file of files) {
    const ownedContracts = file.startsWith(contracts + sep);
    const ownedRuntime = file.startsWith(runtime + sep);
    const ownedServer = file.startsWith(server + sep);
    const ownedWeb = file.startsWith(web + sep);

    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const fail = message => { errors.push(`${relative(root, file)}: ${message}`); };

    function edge(specifier) {
      if (ownedContracts) {
        if (specifier.startsWith('.')) {
          if (!resolve(dirname(file), specifier).startsWith(contracts + sep)) {
            fail(`contracts import leaves its package: ${specifier}`);
          }
        } else if (!permittedContracts.has(specifier)) {
          fail(`contracts dependency is not permitted: ${specifier}`);
        }
        return;
      }

      if (ownedRuntime) {
        if (specifier.startsWith('.')) {
          if (!resolve(dirname(file), specifier).startsWith(runtime + sep)) {
            fail(`runtime import leaves its package: ${specifier}`);
          }
        } else if (!permittedRuntime.has(specifier)) {
          fail(`runtime dependency is not an approved port implementation: ${specifier}`);
        }
        return;
      }

      if (ownedServer) {
        if (specifier.startsWith('.')) {
          const target = resolve(dirname(file), specifier);
          if (target.startsWith(resolve(root, 'apps/web') + sep)) {
            fail(`server must not import from apps/web (use @helmharness/contracts): ${specifier}`);
          }
        }
        if (/(?:^|\/)(?:fixture-backend|fake-host|host)(?:\.[cm]?[jt]s)?$/.test(specifier)
          || /@deepseek-ai\/(?:dsh-agent|dsh-core|dsh-llm|dsh-bundle|dsh-host)/.test(specifier)) {
          fail(`production imports a fixture or upstream execution module: ${specifier}`);
        }
        return;
      }

      if (ownedWeb) {
        if (specifier.startsWith('node:')) {
          fail(`web frontend must not import Node built-in: ${specifier}`);
        }
        if (specifier === '@helmharness/runtime' || specifier === '@helmharness/server') {
          fail(`web frontend must not import server/runtime package directly: ${specifier}`);
        }
        if (specifier.startsWith('.')) {
          const target = resolve(dirname(file), specifier);
          if (target.startsWith(resolve(root, 'apps/server') + sep)
            || target.startsWith(resolve(root, 'packages/runtime') + sep)) {
            fail(`web frontend import leaves apps/web into server/runtime: ${specifier}`);
          }
        }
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
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'process'
        && node.expression.name.text === 'getBuiltinModule') {
        fail('process.getBuiltinModule is disallowed outside audited host layers');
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
