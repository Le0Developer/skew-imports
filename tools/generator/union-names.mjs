const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const title = name => name.split(/[^A-Za-z0-9_]+/).filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join('') || 'Value';
const integers = new Set(['byte', 'octet', 'short', 'unsigned short', 'long', 'unsigned long']);
const numbers = new Set(['float', 'unrestricted float', 'double', 'unrestricted double', 'long long', 'unsigned long long']);
const strings = new Set(['DOMString', 'USVString', 'ByteString', 'CSSOMString']);
const arrays = new Set(['sequence', 'FrozenArray', 'ObservableArray']);

// Structural identities are independent of declaration order, union-arm order,
// and the public names chosen for other unions nested in a generic type.
export function unionShape(emitter, type, callbacks = []) {
  const shapes = emitter.expand(type).map(arm => {
    if (arm.generic) {
      const name = arrays.has(arm.generic) ? 'List' : arm.generic;
      return `${name}<${arm.idlType.map(t => unionShape(emitter, t, callbacks)).join(',')}>`;
    }
    const name = arm.idlType;
    const definition = emitter.definition(name);
    let scalar;
    if (strings.has(name) || definition?.type === 'enum') scalar = 'string';
    else if (integers.has(name)) scalar = 'int';
    else if (numbers.has(name)) scalar = 'double';
    else if (name === 'boolean') scalar = 'bool';
    else if (name === 'any' || name === 'object') scalar = 'dynamic';
    else if (name === 'undefined' || name === 'void') scalar = 'JSUndefined';
    else if (name === 'bigint') scalar = 'JSBigInt';
    else if (name === 'symbol') scalar = 'JSSymbol';
    else if (name === 'Function') scalar = 'JSFunction';
    else if (name === 'WindowProxy') scalar = emitter.name('Window');
    else if (definition?.type === 'callback' && !callbacks.includes(name)) {
      const callback = definition.primary;
      const stack = [...callbacks, name];
      scalar = `fn(${callback.arguments.map(a => a.variadic ? `List<${unionShape(emitter, a.idlType, stack)}>` : a.optional ? `JSOptional<${unionShape(emitter, a.idlType, stack)}>` : unionShape(emitter, a.idlType, stack)).join(',')}) ${unionShape(emitter, callback.idlType, stack)}`;
    } else scalar = emitter.name(name);
    return arm.nullable && ['int', 'double', 'bool'].includes(scalar) ? `JSNullable<${scalar}>` : scalar;
  });
  return [...new Set(shapes)].sort(compare).join('|');
}

function alternativeName(emitter, type) {
  const arms = emitter.expand(type);
  if (arms.length > 1) {
    return [...new Map(arms.map(arm => [unionShape(emitter, arm), alternativeName(emitter, arm)]))].sort(([a], [b]) => compare(a, b)).map(([, name]) => name).join('Or');
  }
  type = arms[0];
  if (type.generic) {
    const prefix = arrays.has(type.generic) ? 'ListOf' : type.generic === 'record' ? 'RecordOf' : type.generic === 'async_sequence' ? 'AsyncIterableOf' : type.generic + 'Of';
    return prefix + type.idlType.map(t => alternativeName(emitter, t)).join('And');
  }
  const shape = unionShape(emitter, type);
  return emitter.suffix(shape).replace(/[^A-Za-z0-9_]/g, '');
}

export function planUnionNames(emitter) {
  const entries = new Map();
  function visit(type, context) {
    if (!type) return;
    if (Array.isArray(type)) {
      type.forEach(t => visit(t, context));
      return;
    }
    const arms = emitter.expand(type);
    const alternatives = new Map(arms.map(arm => [unionShape(emitter, arm), alternativeName(emitter, arm)]));
    if (alternatives.size > 1) {
      const key = unionShape(emitter, type);
      let entry = entries.get(key);
      if (!entry) {
        entry = { alternatives, contexts: new Set(), aliases: [] };
        entries.set(key, entry);
      }
      entry.contexts.add(context);
    }
    for (const arm of arms) if (arm.generic) visit(arm.idlType, context + (arrays.has(arm.generic) ? 'Item' : 'Value'));
  }
  for (const definition of emitter.selected.values()) {
    const name = emitter.name(definition.name);
    visit(definition.primary.idlType, name);
    for (const argument of definition.primary.arguments ?? []) visit(argument.idlType, name + title(argument.name));
    for (const member of emitter.members(definition.name)) {
      const context = name + title(member.name || member.type);
      visit(member.idlType, context);
      for (const argument of member.arguments ?? []) visit(argument.idlType, context + title(argument.name));
    }
  }
  for (const definition of emitter.selected.values()) {
    if (definition.type !== 'typedef') continue;
    const entry = entries.get(unionShape(emitter, definition.primary.idlType));
    if (entry) entry.aliases.push(definition);
  }
  const reserved = new Set([
    ...[...emitter.model.definitions.values()].map(d => emitter.name(d.name)),
    ...emitter.provided,
    'JSNullable', 'JSOptional', 'JSRecord', 'JSPromise', 'JSIterator', 'JSKeyValue',
  ]);
  const claimed = new Set();
  const names = new Map();
  // Allocate typedef names first, then anonymous names, so anonymous unions
  // never take the name of a standard typedef encountered later in the input.
  const ordered = [...entries].sort(([a, x], [b, y]) => Number(!x.aliases.length) - Number(!y.aliases.length) || compare(a, b));
  for (const [key, entry] of ordered) {
    entry.aliases.sort((a, b) => Number(!a.primary.idlType.union) - Number(!b.primary.idlType.union) || Number(!emitter.roots.has(a.primary.source)) - Number(!emitter.roots.has(b.primary.source)) || compare(a.name, b.name));
    const alias = entry.aliases[0];
    const alternatives = [...entry.alternatives].sort(([a], [b]) => compare(a, b)).map(([, name]) => name);
    let base = alias ? emitter.name(alias.name) : alternatives.join('Or');
    if (!alias && (alternatives.length > 3 || base.length > 96)) {
      const contexts = [...entry.contexts].sort((a, b) => a.length - b.length || compare(a, b));
      base = contexts[0] + 'Value';
    }
    // Typedefs intentionally become their wrapper classes. All other existing
    // declarations, provided imports, and previously allocated names are kept.
    const ownsName = alias && !emitter.provided.has(alias.name) && ![...emitter.model.definitions.values()].some(d => d.name !== alias.name && emitter.name(d.name) === base);
    let name = base;
    let ordinal = 1;
    while (claimed.has(name) || (!ownsName && reserved.has(name))) {
      name = base + 'Value' + (ordinal === 1 ? '' : ordinal);
      ordinal++;
    }
    claimed.add(name);
    names.set(key, name);
  }
  return names;
}
