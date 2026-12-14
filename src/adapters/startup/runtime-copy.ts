import * as fs from 'node:fs';
import * as path from 'node:path';

// Node 22 on Windows can terminate the process inside recursive cpSync
// when a path contains non-ASCII characters. Copy regular files explicitly.
export function copyRuntimePath(source: string, target: string, omitModules = false): void {
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile()) {
    fs.copyFileSync(source, target);
    return;
  }
  if (!stat.isDirectory()) return;
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(source)) {
    if (omitModules && entry === 'node_modules') continue;
    if (['.git', '.DS_Store', 'coverage', 'states.json', 'states.json.lock'].includes(entry)) continue;
    copyRuntimePath(path.join(source, entry), path.join(target, entry), omitModules);
  }
}

export function runtimeDependencies(root: string): string[] {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return Object.keys(pkg.dependencies || {});
}

// npm normally hoists the installed dependencies next to the scoped package.
// Resolve only declared runtime dependencies, never the consumer's whole
// node_modules. Fall back to npm for linked or conflicting package layouts.
export function copyInstalledDependencies(root: string, target: string): boolean {
  const modules = path.join(root, 'node_modules');
  const hoisted = path.resolve(root, '../..');
  const roots = [modules];
  if (path.basename(hoisted) === 'node_modules') roots.push(hoisted);
  const selected = new Map<string, string>();
  function visit(dir: string, search: string[]): boolean {
    for (const name of runtimeDependencies(dir)) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) return false;
      const source = search.map(base => path.join(base, name))
        .find(candidate => fs.existsSync(path.join(candidate, 'package.json')));
      if (!source || !fs.lstatSync(source).isDirectory()) return false;
      if (selected.has(name)) {
        if (selected.get(name) !== source) return false;
        continue;
      }
      selected.set(name, source);
      if (!visit(source, [path.join(source, 'node_modules'), ...search])) return false;
    }
    return true;
  }
  if (!visit(root, roots)) return false;
  for (const [name, source] of selected) {
    copyRuntimePath(source, path.join(target, 'node_modules', name), true);
  }
  return true;
}
