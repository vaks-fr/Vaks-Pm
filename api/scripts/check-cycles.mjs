#!/usr/bin/env node
/**
 * Garde-fou anti-cycles entre modules de `api/src` (un dossier de premier
 * niveau = un module). Compare l'état courant à une référence enregistrée
 * (`cycles-baseline.json`) et échoue si :
 *   - une NOUVELLE paire de modules se dépend mutuellement (A → B et B → A) ;
 *   - le plus grand bloc cyclique (composante fortement connexe) GROSSIT.
 * Les imports `import type` sont ignorés : ils disparaissent à la compilation
 * et ne créent pas de cycle à l'exécution. Les tests sont ignorés.
 *
 * Usage :
 *   npm run check:cycles             vérifie
 *   npm run check:cycles -- --update réécrit la référence (après une amélioration)
 *
 * Zéro dépendance : parse les imports relatifs avec une regex.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, '..', 'src');
const BASELINE = path.join(here, 'cycles-baseline.json');
const update = process.argv.includes('--update');

const modules = fs
  .readdirSync(SRC, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== 'generated')
  .map((d) => d.name);
const known = new Set(modules);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== '__tests__' && e.name !== 'generated') walk(p, out);
    } else if (p.endsWith('.ts') && !p.endsWith('.spec.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const IMPORT_RE = /^\s*(?:import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm;
const edges = new Map(); // module -> Set(module)
for (const m of modules) {
  edges.set(m, new Set());
  for (const file of walk(path.join(SRC, m))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(IMPORT_RE)) {
      if (match[1]) continue; // import type
      const target = path.relative(SRC, path.resolve(path.dirname(file), match[2])).split(path.sep)[0];
      if (target && target !== m && known.has(target)) edges.get(m).add(target);
    }
  }
}

const mutual = [];
for (const [a, outs] of edges) for (const b of outs) if (a < b && edges.get(b).has(a)) mutual.push(`${a} <-> ${b}`);
mutual.sort();

// Tarjan : composantes fortement connexes.
let index = 0;
const stack = [], onStack = new Set(), idx = new Map(), low = new Map(), sccs = [];
function strong(v) {
  idx.set(v, index); low.set(v, index); index++;
  stack.push(v); onStack.add(v);
  for (const w of edges.get(v)) {
    if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
    else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
  }
  if (low.get(v) === idx.get(v)) {
    const c = [];
    let w;
    do { w = stack.pop(); onStack.delete(w); c.push(w); } while (w !== v);
    if (c.length > 1) sccs.push(c.sort());
  }
}
for (const m of modules) if (!idx.has(m)) strong(m);
const largest = sccs.reduce((a, c) => (c.length > a.length ? c : a), []);

const current = { largestCycle: largest.length, mutualPairs: mutual };

if (update || !fs.existsSync(BASELINE)) {
  fs.writeFileSync(BASELINE, JSON.stringify(current, null, 2) + '\n');
  console.log(`Baseline written: largest cycle ${largest.length} modules, ${mutual.length} mutual pairs.`);
  process.exit(0);
}

const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
const added = mutual.filter((p) => !base.mutualPairs.includes(p));
const removed = base.mutualPairs.filter((p) => !mutual.includes(p));
let failed = false;

if (added.length) {
  failed = true;
  console.error('New mutual dependencies between modules (forbidden):');
  for (const p of added) console.error(`  + ${p}`);
}
if (largest.length > base.largestCycle) {
  failed = true;
  console.error(`Largest module cycle grew: ${base.largestCycle} -> ${largest.length} modules.`);
}
console.log(`Largest cycle: ${largest.length} modules (baseline ${base.largestCycle}). Mutual pairs: ${mutual.length} (baseline ${base.mutualPairs.length}).`);
if (!failed && (removed.length || largest.length < base.largestCycle)) {
  console.log('Improvement detected — run `npm run check:cycles -- --update` to lock it in.');
  for (const p of removed) console.log(`  - ${p}`);
}
process.exit(failed ? 1 : 0);
