import { SkewEmitter, generateFactories } from './skew.mjs';
import { generateGlobals, generateContexts } from './conveniences.mjs';

export const webContexts = [
  { name: 'WINDOW', exposure: ['Window'], global: 'Window' },
  { name: 'DEDICATED_WORKER', exposure: ['Worker', 'DedicatedWorker'], global: 'DedicatedWorkerGlobalScope' },
  { name: 'SHARED_WORKER', exposure: ['Worker', 'SharedWorker'], global: 'SharedWorkerGlobalScope' },
  { name: 'SERVICE_WORKER', exposure: ['Worker', 'ServiceWorker'], global: 'ServiceWorkerGlobalScope' },
];

function exposed(attributes, context) {
  const attribute = attributes?.find(a => a.name === 'Exposed');
  if (!attribute) return true;
  if (attribute.rhs.type === '*') return true;
  const value = attribute.rhs.value;
  const names = Array.isArray(value) ? value.map(v => v.value) : [value];
  return names.includes('*') || names.some(name => context.exposure.includes(name));
}

// IDL signatures may mention interfaces unavailable in the current realm,
// e.g. MessageEvent.source's WindowProxy arm. Keep only the available arms.
export function scopeModel(model, context) {
  const unavailable = new Set([...model.definitions.values()]
    .filter(d => !exposed(d.primary.extAttrs, context)).map(d => d.name));
  function type(value) {
    if (!value) return value;
    if (Array.isArray(value)) {
      const values = value.map(type);
      return values.every(Boolean) ? values : null;
    }
    if (value.union) {
      const arms = value.idlType.map(type).filter(Boolean);
      if (!arms.length) return null;
      return arms.length === 1 ? { ...arms[0], nullable: value.nullable || arms[0].nullable } : { ...value, idlType: arms };
    }
    if (Array.isArray(value.idlType)) {
      const args = type(value.idlType);
      return args ? { ...value, idlType: args } : null;
    }
    const name = value.idlType === 'WindowProxy' ? 'Window' : value.idlType;
    return unavailable.has(name) ? null : value;
  }
  function node(value) {
    if (!exposed(value.extAttrs, context) || !exposed(value.declarationExtAttrs, context)) return null;
    const idlType = type(value.idlType);
    if (value.idlType && !idlType) return null;
    const args = value.arguments?.map(node);
    if (args?.some(a => !a)) return null;
    return { ...value, ...(idlType ? { idlType } : {}), ...(args ? { arguments: args } : {}) };
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const definition of model.definitions.values()) {
      if (unavailable.has(definition.name)) continue;
      if (unavailable.has(definition.primary.inheritance) || !node(definition.primary)) {
        unavailable.add(definition.name);
        changed = true;
      }
    }
  }
  const definitions = new Map();
  for (const [name, definition] of model.definitions) {
    if (unavailable.has(name)) continue;
    definitions.set(name, {
      ...definition,
      primary: node(definition.primary),
      members: definition.members.map(node).filter(Boolean),
      includes: definition.includes.filter(i => !unavailable.has(i.includes)),
    });
  }
  return { ...model, definitions };
}

function scopeOverrides(overrides, model, original) {
  const unavailable = [...original.definitions.keys()].filter(name => !model.definitions.has(name));
  const names = new Set(unavailable.map(name => overrides.names[name] ?? name));
  const valid = text => !text.match(/[A-Za-z_][A-Za-z0-9_]*/g)?.some(name => names.has(name));
  const filter = entries => Object.fromEntries(Object.entries(entries ?? {}).map(([key, types]) => [key, types.filter(valid)]));
  return {
    ...overrides,
    callbackInputs: filter(overrides.callbackInputs),
    eventHandlers: filter(overrides.eventHandlers),
    dynamicViews: filter(overrides.dynamicViews),
    classAliases: Object.fromEntries(Object.entries(overrides.classAliases ?? {}).filter(([, target]) => model.definitions.has(target))),
  };
}

// Identical declarations are emitted once with the union of their contexts.
function assemble(groups, comment, settings = false) {
  const lines = [comment];
  if (settings) lines.push('enum WebContext {', ...webContexts.map(c => '  ' + c.name), '}', '', 'const WEB_CONTEXT WebContext = .WINDOW', '');
  lines.push('if TARGET ==.JAVASCRIPT {');
  for (const group of groups.values()) {
    lines.push('');
    if (group.contexts.length === webContexts.length) lines.push(...group.lines);
    else {
      lines.push('  if ' + group.contexts.map(name => 'WEB_CONTEXT ==.' + name).join(' || ') + ' {');
      lines.push(...group.lines.map(line => line ? '  ' + line : ''));
      lines.push('  }');
    }
  }
  lines.push('}', '');
  return lines.join('\n');
}

export function generateExposed(model, overrides) {
  const standard = new Map(), globals = new Map(), elements = new Map();
  const manifests = [];
  const add = (groups, key, lines, context) => {
    while (lines[0] === '') lines = lines.slice(1);
    const identity = key + '\n' + lines.join('\n');
    if (!groups.has(identity)) groups.set(identity, { lines, contexts: [] });
    groups.get(identity).contexts.push(context.name);
  };
  for (const context of webContexts) {
    const scoped = scopeModel(model, context);
    const settings = scopeOverrides(overrides, scoped, model);
    const emitter = new SkewEmitter(scoped, settings);
    emitter.emit();
    for (const block of emitter.blocks) add(standard, block.key, block.lines, context);
    if (scoped.definitions.has(context.global)) {
      const result = generateGlobals(emitter, context.global);
      for (const block of result.blocks) add(globals, block.key, block.lines, context);
      manifests.push({ context: context.name, global: context.global, bindings: result.bindings });
    }
    const helpers = Object.fromEntries(Object.entries(overrides.contexts ?? {}).filter(([owner]) => scoped.definitions.has(owner)));
    if (context.name === 'WINDOW') {
      const factories = generateFactories(scoped, settings);
      add(elements, 'factories', factories.source.split('\n').slice(2, -2), context);
    }
    for (const [owner, mappings] of Object.entries(helpers)) {
      const contexts = generateContexts(emitter, { [owner]: mappings });
      add(elements, 'contexts:' + owner, contexts.lines, context);
    }
  }
  return {
    standard: assemble(standard, '# Generated from WebIDL exposure sets by tools/generate.mjs; do not edit.', true),
    globals: assemble(globals, '# Generated from WebIDL global scopes by tools/generate.mjs; do not edit.'),
    elements: assemble(elements, '# Generated from element metadata and WebIDL exposure sets; do not edit.'),
    contexts: manifests,
  };
}
