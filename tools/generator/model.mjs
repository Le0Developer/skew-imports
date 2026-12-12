import { listAll as listIdl } from '@webref/idl';
import { listAll as listElements } from '@webref/elements';
import { listAll as listCss } from '@webref/css';
import { parse } from 'webidl2';

// Keep a plain, serializable standards model independent of the Skew emitter.
// No compatibility filtering: the target is standards coverage, not Baseline.
export function mergeDefinitions(sources) {
  const definitions = new Map();
  const includes = [];
  for (const [source, ast] of sources) {
    for (const node of ast) {
      if (node.type === 'includes') {
        includes.push({ ...node, source });
        continue;
      }
      if (!node.name) throw new Error(`Unnamed ${node.type} in ${source}`);
      let definition = definitions.get(node.name);
      if (!definition) {
        definition = { name: node.name, type: node.type, declarations: [], members: [], includes: [] };
        definitions.set(node.name, definition);
      }
      if (definition.type !== node.type) throw new Error(`Conflicting definitions: ${node.name}`);
      if (!node.partial) {
        if (definition.primary) throw new Error(`Duplicate primary definition: ${node.name}`);
        definition.primary = { ...node, source };
      }
      definition.declarations.push({ ...node, source });
      for (const [index, member] of (node.members ?? []).entries()) {
        definition.members.push({ ...member, declarationExtAttrs: node.extAttrs ?? [], source, id: `${source}:${node.name}:${definition.declarations.length - 1}:${index}` });
      }
    }
  }
  // Legacy constructor aliases are also used as type names by dependent specs.
  for (const definition of [...definitions.values()]) {
    for (const attribute of definition.primary?.extAttrs ?? []) {
      if (attribute.name !== 'LegacyWindowAlias') continue;
      const aliases = Array.isArray(attribute.rhs.value) ? attribute.rhs.value.map(value => value.value) : [attribute.rhs.value];
      for (const name of aliases) {
        if (definitions.has(name)) throw new Error(`Duplicate legacy alias: ${name}`);
        const primary = { type: 'typedef', name, idlType: { idlType: definition.name }, extAttrs: [], source: definition.primary.source };
        definitions.set(name, { name, type: 'typedef', primary, declarations: [primary], members: [], includes: [] });
      }
    }
  }
  for (const include of includes) {
    if (!definitions.has(include.target) || !definitions.has(include.includes)) {
      throw new Error(`Unresolved include ${include.target} includes ${include.includes}`);
    }
    definitions.get(include.target).includes.push(include);
  }
  return definitions;
}

export function typeNames(type, names = new Set()) {
  if (!type) return names;
  if (Array.isArray(type)) {
    for (const child of type) typeNames(child, names);
  } else if (typeof type.idlType === 'string') {
    names.add(type.idlType);
  } else {
    typeNames(type.idlType, names);
  }
  return names;
}

export function references(node) {
  const names = typeNames(node.idlType);
  if (node.inheritance) names.add(node.inheritance);
  for (const arg of node.arguments ?? []) typeNames(arg.idlType, names);
  for (const member of node.members ?? []) for (const name of references(member)) names.add(name);
  return names;
}

export function effectiveMembers(definitions, name, rootSources, stack = []) {
  if (stack.includes(name)) throw new Error(`Mixin cycle: ${[...stack, name].join(' -> ')}`);
  const definition = definitions.get(name);
  if (!definition) throw new Error(`Unknown definition: ${name}`);
  const sources = new Set([...rootSources, definition.primary?.source]);
  const members = definition.members.filter(m => sources.has(m.source));
  for (const include of definition.includes.filter(i => sources.has(i.source))) {
    members.push(...effectiveMembers(definitions, include.includes, rootSources, [...stack, name]));
  }
  return members;
}

export async function loadStandards() {
  const files = await listIdl();
  const sources = await Promise.all(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(async ([name, file]) => {
    const text = await file.text();
    // JSON serialization discards parser internals but preserves all IDL data.
    return [name, JSON.parse(JSON.stringify(parse(text, { sourceName: name })))];
  }));
  const css = await listCss();
  const properties = [...new Set(css.properties.flatMap(property => property.styleDeclaration ?? [property.name, property.name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())]))].sort();
  sources.push(['css-properties', [{ type: 'interface', name: 'CSSStyleProperties', partial: true, members: properties.map(name => ({ type: 'attribute', name, readonly: false, idlType: { idlType: 'DOMString' } })) }]]);
  return { definitions: mergeDefinitions(sources), sources, elements: (await listElements()).html.elements };
}
