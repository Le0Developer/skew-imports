import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { loadStandards } from './generator/model.mjs';
import { SkewEmitter, generateFactories } from './generator/skew.mjs';
import { generateJavascript, javascriptTypes } from './generator/javascript.mjs';
import { generateGlobals, generateContexts } from './generator/conveniences.mjs';
import { generateExposed } from './generator/exposure.mjs';

const root = new URL('../', import.meta.url);
const overrides = JSON.parse(await readFile(new URL('tools/overrides.json', root), 'utf8'));
const javascriptSchema = JSON.parse(await readFile(new URL('tools/javascript.json', root), 'utf8'));
overrides.provided = javascriptTypes(javascriptSchema);
const javascript = generateJavascript(javascriptSchema);
const model = await loadStandards();
for (const source of overrides.roots) {
  if (!model.sources.some(([name]) => name === source)) throw new Error(`Unknown source in roots: ${source}`);
}
const emitter = new SkewEmitter(model, overrides);
emitter.emit();
const { factories } = generateFactories(model, overrides);
const contexts = generateContexts(emitter, overrides.contexts);
const globals = generateGlobals(emitter);
const exposed = generateExposed(model, { ...overrides, roots: [...emitter.roots] });
const inputs = {};
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
for (const name of ['@webref/idl', '@webref/elements', '@webref/css', 'webidl2']) {
  const pkg = JSON.parse(await readFile(new URL(`node_modules/${name}/package.json`, root), 'utf8'));
  if (pkg.version !== manifest.devDependencies[name]) throw new Error(`Install pinned dependency ${name}@${manifest.devDependencies[name]} before generating`);
  inputs[name] = pkg.version;
}
const covered = new Set(emitter.coverage.map(member => member.id));
const expectedMembers = new Map();
for (const definition of emitter.selected.values()) {
  for (const member of emitter.members(definition.name)) {
    expectedMembers.set(member.id, member);
    if (!covered.has(member.id)) throw new Error(`Uncovered standard member: ${member.id}`);
  }
}
const usedSources = new Set([...overrides.roots, ...[...emitter.selected.values()].map(d => d.primary.source), ...[...expectedMembers.values()].map(m => m.source)]);

const coverage = {
  inputs,
  generatedFiles: ['html5/standard.sk', 'html5/elements.sk', 'html5/browser.sk', 'html5/javascript.sk'],
  javascript: { source: javascriptSchema.source, schemaHash: createHash('sha256').update(JSON.stringify(javascriptSchema)).digest('hex'), types: javascript.types, members: javascript.members },
  contexts: contexts.manifest,
  globals: globals.bindings,
  webContexts: exposed.contexts,
  sourceHashes: Object.fromEntries(model.sources.filter(([source]) => usedSources.has(source)).map(([source, ast]) => [source, createHash('sha256').update(JSON.stringify(ast)).digest('hex')])),
  scope: overrides.roots,
  resolvedSources: [...emitter.roots].sort(),
  // Every root declaration is inventoried, including aliases and mixins.
  declarations: [...model.definitions.values()].filter(d => emitter.selected.has(d.name) || (overrides.provided.includes(d.name) && d.declarations.some(n => usedSources.has(n.source)))).map(d => {
    const provided = emitter.provided.has(d.name);
    const binding = d.type === 'typedef' && !provided ? emitter.type(d.primary.idlType) : emitter.name(d.name);
    const representation = provided ? 'generated JavaScript import'
      : d.type === 'interface mixin' ? (emitter.mixinViews.has(d.name) ? 'non-constructible mixin view' : 'included members')
      : d.type === 'typedef' ? (emitter.unions.has(binding) ? 'identity-view union' : 'expanded in signatures')
      : d.type === 'enum' ? 'string constants' : 'declaration';
    return { name: d.name, kind: d.type, representation, binding };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  unions: Object.fromEntries([...emitter.unions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  expectedMemberCount: expectedMembers.size,
  coveredMemberCount: new Set(emitter.coverage.map(m => m.id)).size,
  opaqueInterfaces: [...emitter.selected.values()].filter(d => ['interface', 'callback interface'].includes(d.type) && emitter.members(d.name).length && !emitter.coverage.some(m => m.owner === d.name)).map(d => d.name),
  members: emitter.coverage,
};
const outputs = new Map([
  ['html5/standard.sk', exposed.standard],
  ['html5/elements.sk', exposed.elements],
  ['html5/browser.sk', exposed.globals],
  ['html5/javascript.sk', javascript.source],
  ['tools/element-factories.json', JSON.stringify(factories, null, 2) + '\n'],
  ['tools/coverage.json', JSON.stringify(coverage, null, 2) + '\n'],
]);
if (process.argv.some(arg => !['--check', fileURLToPath(import.meta.url), process.execPath].includes(arg))) throw new Error('Usage: node tools/generate.mjs [--check]');
let stale = false;
for (const [path, content] of outputs) {
  const file = new URL(path, root);
  if (process.argv.includes('--check')) {
    const existing = await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (existing !== content) { console.error(`Stale generated file: ${path}`); stale = true; }
  } else {
    await writeFile(file, content);
  }
}
if (stale) process.exitCode = 1;
else console.log(`${process.argv.includes('--check') ? 'Checked' : 'Generated'} ${emitter.selected.size} definitions, ${coverage.members.length} members, and ${Object.keys(factories).length} factories.`);
