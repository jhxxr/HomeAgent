import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import * as ts from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';

const layers = {
  shared: new Set(['shared']),
  runtime: new Set(['runtime', 'shared']),
  runner: new Set(['runner', 'shared']),
  server: new Set(['server', 'runtime', 'shared']),
};

/** Parse with the pinned TypeScript 7 API; type-only imports count as dependencies. */
export function architectureProblems(files) {
  const problems = [];
  const directory = mkdtempSync(path.join(os.tmpdir(), 'homeagent-architecture-'));
  const api = new API({ cwd: directory });
  let snapshot;
  try {
    const sourceFiles = [...files].filter(([file]) => /^src\/.*\.[cm]?tsx?$/.test(file.replaceAll('\\', '/')));
    if (!sourceFiles.length) return problems;
    for (const [file, text] of sourceFiles) {
      const absolute = path.join(directory, file);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, text);
    }
    const config = path.join(directory, 'tsconfig.json');
    writeFileSync(config, JSON.stringify({ compilerOptions: { noLib: true, noResolve: true, types: [] }, files: sourceFiles.map(([file]) => file) }));
    snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project) throw new Error('Architecture parser could not load its source files');
    for (const [filename] of sourceFiles) {
      const file = filename.replaceAll('\\', '/');
      const layer = file.split('/')[1];
      const source = project.program.getSourceFile(path.join(directory, filename));
      if (!source) throw new Error(`Architecture parser could not load ${file}`);
      const report = (node, message) => problems.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${message}`);
      const inspectModule = node => {
        if (!node || !ts.isStringLiteralLikeNode(node)) return;
        const name = node.text;
        if (name === 'node-pty' || name.startsWith('node-pty/')) report(node, 'PTY dependencies bypass the JSON/RPC harness boundary');
        if (['server', 'runtime', 'shared'].includes(layer) && /^(?:node:)?child_process(?:\/|$)/.test(name)) report(node, 'process execution belongs to the Runner');
        if (/^(?:file:|[A-Za-z]:[\\/]|\/|#|src\/)/.test(name)) report(node, 'local dependencies must use relative imports so layer boundaries can be checked');
        if (name.startsWith('.')) {
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), name));
          if (!target.startsWith('src/') || !layers[layer]?.has(target.split('/')[1])) report(node, `forbidden dependency ${layer} -> ${target}`);
        }
      };
      const visit = node => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) inspectModule(node.moduleSpecifier);
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) inspectModule(node.moduleReference.expression);
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) inspectModule(node.argument.literal);
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
          if (node.arguments.length !== 1 || !ts.isStringLiteralLikeNode(node.arguments[0])) report(node, 'module loading requires a literal path so dependency boundaries can be checked');
          else inspectModule(node.arguments[0]);
        }
        node.forEachChild(visit);
      };
      visit(source);
    }
    return problems;
  } finally {
    snapshot?.dispose();
    api.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
