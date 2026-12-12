import { planUnionNames, unionShape } from './union-names.mjs';
import { effectiveMembers, references } from './model.mjs';

const strings = new Set(['DOMString', 'USVString', 'ByteString', 'CSSOMString']);
const integers = new Set(['byte', 'octet', 'short', 'unsigned short', 'long', 'unsigned long', 'long long', 'unsigned long long']);
const floats = new Set(['float', 'unrestricted float', 'double', 'unrestricted double']);
const genericArrays = new Set(['sequence', 'FrozenArray', 'ObservableArray']);
const capitalize = text => text[0].toUpperCase() + text.slice(1);
const unique = values => [...new Set(values)];
const quote = value => JSON.stringify(value);

// Keep nested generic closers visually distinct from Skew's shift operators.
function typeText(type) {
  const stack = [];
  const spaced = new Set();
  const closingRuns = new Set();
  for (let i = 0; i < type.length; i++) {
    if (type[i] === '<') stack.push(i);
    else if (type[i] === '>') {
      let end = i;
      while (type[end] === '>') end++;
      const count = end - i;
      for (let n = 0; n < count; n++) {
        const open = stack.pop();
        if (count > 1 && open !== undefined) spaced.add(open);
      }
      if (count > 1) closingRuns.add(i);
      i = end - 1;
    }
  }
  let result = '';
  for (let i = 0; i < type.length; i++) {
    if (spaced.has(i)) result += ' < ';
    else result += (closingRuns.has(i) ? ' ' : '') + type[i];
  }
  return result;
}

// Concrete helper bodies are emitted as indented blocks, not one-line stubs.
function method(signature, statement) {
  return [`    def ${signature} {`, `      ${statement}`, '    }'];
}

export class SkewEmitter {
  constructor(model, overrides) {
    this.model = model;
    this.overrides = overrides;
    this.roots = new Set(overrides.roots);
    this.provided = new Set(overrides.provided);
    this.selected = new Map();
    this.unions = new Map();
    this.coverage = [];
  }
  name(name) { return this.overrides.names[name] ?? name; }
  identifier(name) {
    name = name.replace(/[^A-Za-z0-9_]/g, '_');
    return this.overrides.reserved.includes(name) ? name + 'Value' : name;
  }
  definition(name) { return this.model.definitions.get(name); }
  members(name) { return effectiveMembers(this.model.definitions, name, this.roots); }
  select() {
    // Include complete defining specs, including their cross-interface partials
    // (for example navigator.gpu alongside the GPU context interfaces).
    let changed = true;
    while (changed) {
      changed = false;
      for (const definition of this.model.definitions.values()) {
        if (this.provided.has(definition.name) || this.selected.has(definition.name)) continue;
        if (definition.declarations.some(node => this.roots.has(node.source))) {
          if (!definition.primary) throw new Error(`Missing primary definition: ${definition.name}`);
          this.selected.set(definition.name, definition);
          changed = true;
        }
      }
      for (const definition of this.selected.values()) {
        if (!this.roots.has(definition.primary.source)) {
          this.roots.add(definition.primary.source);
          changed = true;
        }
        const refs = references({ ...definition.primary, members: this.members(definition.name) });
        for (const include of definition.includes) if (this.roots.has(include.source)) refs.add(include.includes);
        for (const name of refs) {
          if (this.selected.has(name) || this.provided.has(name)) continue;
          const referenced = this.definition(name);
          if (!referenced) continue; // Primitive names are checked by type().
          if (!referenced.primary) throw new Error(`Missing primary definition: ${name}`);
          this.selected.set(name, referenced);
          changed = true;
        }
      }
    }
  }
  expand(type, stack = []) {
    if (!type) throw new Error('Missing WebIDL type');
    if (type.union) return type.idlType.flatMap(t => this.expand({ ...t, nullable: t.nullable || type.nullable }, stack));
    if (!type.generic) {
      const def = this.definition(type.idlType);
      if (def?.type === 'typedef') {
        if (stack.includes(def.name)) throw new Error(`Cyclic typedef: ${def.name}`);
        return this.expand({ ...def.primary.idlType, nullable: type.nullable || def.primary.idlType.nullable }, [...stack, def.name]);
      }
    }
    return [type];
  }
  variants(type) {
    return unique(this.expand(type).flatMap(t => {
      const def = !t.generic && this.definition(t.idlType);
      if (genericArrays.has(t.generic)) {
        return unique([this.type(t), ...this.variants(t.idlType[0]).map(value => `List<${value}>`)]);
      }
      if (!t.generic && t.idlType === 'Function') return ['JSFunction', 'fn()'];
      if (def?.type === 'callback') return unique([this.type(t), ...(this.overrides.callbackInputs?.[def.name] ?? [])]);
      if (def?.type === 'callback interface' && def.primary.members.length === 1) {
        return unique([this.type(t), this.functionType(def.primary.members[0]), 'fn()', ...(this.overrides.callbackInputs?.[def.name] ?? [])]);
      }
      return [this.type(t)];
    }));
  }
  type(type) {
    const expanded = this.expand(type);
    if (expanded.length > 1) {
      const variants = unique(expanded.map(t => this.type(t)));
      if (variants.length === 1) return variants[0];
      // A typed identity wrapper allows heterogeneous sequences/dictionaries
      // without falling back to dynamic. Direct returns get named alternatives.
      const key = unionShape(this, type);
      const name = this.unionNames.get(key);
      if (!name) throw new Error(`Unregistered union type: ${key}`);
      if (!this.unions.has(name)) this.unions.set(name, [...variants].sort());
      return name;
    }
    type = expanded[0];
    let result;
    if (genericArrays.has(type.generic)) result = `List<${this.type(type.idlType[0])}>`;
    else if (type.generic === 'async_sequence') result = `JSAsyncIterable<${this.type(type.idlType[0])}>`;
    else if (type.generic === 'Promise') result = `JSPromise<${this.type(type.idlType[0])}>`;
    else if (type.generic === 'record') result = `JSRecord<${this.type(type.idlType[1])}>`;
    else if (type.generic) throw new Error(`Unsupported generic: ${type.generic}`);
    else {
      const name = type.idlType;
      if (strings.has(name)) result = 'string';
      else if (name === 'long long' || name === 'unsigned long long') result = 'double';
      else if (integers.has(name)) result = 'int';
      else if (floats.has(name)) result = 'double';
      else if (name === 'boolean') result = 'bool';
      else if (name === 'any' || name === 'object') result = 'dynamic';
      else if (name === 'undefined' || name === 'void') result = 'JSUndefined';
      else if (name === 'bigint') result = 'JSBigInt';
      else if (name === 'symbol') result = 'JSSymbol';
      else if (name === 'WindowProxy') result = this.name('Window');
      else if (name === 'Function') result = 'JSFunction';
      else if (this.definition(name)?.type === 'enum') result = 'string';
      else if (this.definition(name)?.type === 'callback') result = this.functionType(this.definition(name).primary);
      else if (this.definition(name) || this.provided.has(name)) result = this.name(name);
      else throw new Error(`Unresolved IDL type: ${name}`);
    }
    // Skew references already allow null. Primitive null is a different value,
    // represented as a typed view instead of silently turning it into 0/false.
    if (type.nullable && ['int', 'double', 'bool'].includes(result)) return `JSNullable<${result}>`;
    return result;
  }
  returnType(type) {
    return type ? this.type(type) : 'JSUndefined';
  }
  suffix(type) {
    const readable = ({ string: 'String', int: 'Int', double: 'Double', bool: 'Bool', dynamic: 'Value', JSUndefined: 'Undefined' })[type];
    return readable ?? type.replace(/[^A-Za-z0-9]/g, '');
  }
  guard(type, value) {
    if (type === 'dynamic') return 'true';
    const primitive = { string: 'string', int: 'number', double: 'number', bool: 'boolean', JSUndefined: 'undefined', JSBigInt: 'bigint', JSSymbol: 'symbol' }[type];
    if (type === 'int') return `dynamic.Number.isInteger(${value})`;
    if (primitive) return type === 'string' ? `(${value} == null || dynamic.typeof(${value}) == "string")` : `dynamic.typeof(${value}) == ${quote(primitive)}`;
    if (type.startsWith('fn(') || type === 'JSFunction') return `dynamic.typeof(${value}) == "function"`;
    if (type.startsWith('JSNullable<')) return `(${value} == null || ${this.guard(type.slice(11, -1), value)})`;
    if (type.startsWith('JSOptional<')) return `(dynamic.typeof(${value}) == "undefined" || ${this.guard(type.slice(11, -1), value)})`;
    if (type.startsWith('List<')) return `HTML.arrayMatches(${value}, item => ${this.guardTop(type.slice(5, -1), 'item')})`;
    if (type.startsWith('JSPromise<')) return `(${value} != null && dynamic.typeof(${value}.then) == "function")`;
    if (type.startsWith('JSRecord<')) return `(${value} == null || dynamic.typeof(${value}) == "object")`;
    if (this.unions.has(type)) return '(' + this.unions.get(type).map(arm => this.guard(arm, value)).join(' || ') + ')';
    const native = Object.entries(this.overrides.names).find(([, name]) => name === type)?.[0] ?? type;
    if (this.definition(native)?.type === 'dictionary') return `(${value} == null || dynamic.typeof(${value}) == "object")`;
    return `(${value} == null || HTML.instanceOf(${value}, ${quote(native)}))`;
  }
  guardTop(type, value) {
    const guard = this.guard(type, value);
    return guard.startsWith('(') && guard.endsWith(')') ? guard.slice(1, -1) : guard;
  }
  checkedResult(name, params, type, expression) {
    let local = 'result';
    while (params.some(p => p.name === local)) local += 'Value';
    return [`    def${name === '[]' ? '' : ' '}${name}${params.length ? '(' + this.paramString(params) + ')' : ''}${this.resultString(type)} {`, `      var ${local} dynamic = ${expression}`, `      assert(${this.guardTop(type, local)})`, ...(type === 'JSUndefined' ? [] : [`      return ${local}`]), '    }'];
  }
  annotation(name, native, indent = '    ') {
    return name === native ? [] : [`${indent}@rename(${quote(native)})`];
  }
  params(args) {
    let sets = [[]];
    const results = [];
    for (const arg of args) {
      if (arg.optional || arg.variadic) results.push(...sets);
      const types = this.variants(arg.idlType).map(type => ({ type, variadic: false }));
      if (arg.variadic) types.push({ type: `List<${this.type(arg.idlType)}>`, variadic: true });
      sets = sets.flatMap(set => types.map(type => [...set, { name: this.identifier(arg.name), ...type }]));
    }
    results.push(...sets);
    // One identity-view signature supports arbitrary explicit omissions without
    // generating 2^N overloads for APIs with many optional arguments.
    if (args.some(arg => arg.optional)) results.push(args.map(arg => ({
      name: this.identifier(arg.name),
      type: arg.variadic ? `List<${this.type(arg.idlType)}>` : arg.optional ? `JSOptional<${this.type(arg.idlType)}>` : this.type(arg.idlType),
      variadic: arg.variadic,
    })));
    return [...new Map(results.map(set => [set.map(p => p.type).join(','), set])).values()];
  }
  paramString(params) { return params.map(p => `${p.name} ${typeText(p.type)}`).join(', '); }
  resultString(type) { return type === 'JSUndefined' ? '' : ' ' + typeText(type); }
  operation(owner, member, seen) {
    const result = [];
    const constructor = member.type === 'constructor';
    let native = constructor ? 'new' : member.name;
    if (!native) native = ({ getter: '[]', setter: '[]=', deleter: 'delete', stringifier: 'toString' })[member.special];
    if (!native) throw new Error(`Unknown anonymous operation on ${owner}: ${member.special}`);
    const returns = constructor ? ['JSUndefined'] : this.variants(member.idlType ?? { idlType: 'DOMString' });
    for (const params of this.params(member.arguments ?? [])) {
      for (const ret of returns) {
        const renamed = member.bindingName ?? (['[]', '[]='].includes(native) ? native : this.identifier(native));
        const name = returns.length > 1 ? (native === '[]' ? 'item' : renamed) + 'As' + this.suffix(ret) : renamed;
        const key = name + '(' + params.map(p => p.type).join(',') + ')';
        if (seen.has(key)) continue;
        seen.add(key);
        const variadic = params.find(p => p.variadic);
        if (!member.name && member.special === 'deleter') {
          result.push(...method(`${name}(${this.paramString(params)})${this.resultString(ret)}`, `${ret === 'JSUndefined' ? '' : 'return '}dynamic.delete((self as dynamic)[${params[0].name}])`));
        } else if (!member.name && member.special === 'getter' && returns.length > 1) {
          result.push(...this.checkedResult(name, params, ret, `(self as dynamic)[${params[0].name}]`));
        } else if (variadic) {
          if (constructor) throw new Error(`Variadic native constructor needs a factory: ${owner}`);
          const fixed = params.filter(p => !p.variadic);
          const receiver = member.global ? 'dynamic.globalThis' : member.special === 'static' ? `dynamic.globalThis[${quote(owner)}]` : 'self';
          const target = member.global || member.special === 'static' ? receiver : '(self as dynamic)';
          const access = /^[A-Za-z_][A-Za-z0-9_]*$/.test(native) && !this.overrides.reserved.includes(native) ? `.${native}` : `[${quote(native)}]`;
          const signature = `${name}(${this.paramString(params)})${this.resultString(ret)}`;
          let args = variadic.name;
          const body = [];
          if (fixed.length) {
            args = 'args';
            while (params.some(p => p.name === args)) args += 'Value';
            let item = 'argument';
            while (params.some(p => p.name === item) || item === args) item += 'Value';
            body.push(`      var ${args} List<dynamic> = [${fixed.map(p => p.name).join(', ')}]`, `      for ${item} in ${variadic.name} {`, `        ${args}.append(${item})`, '      }');
          }
          const invoke = `${target}${access}.apply(${receiver}, ${args})`;
          body.push(`      ${ret === 'JSUndefined' ? '' : 'return '}${invoke}`);
          result.push(`    def ${signature} {`, ...body, '    }');
        } else if (returns.length > 1) {
          const receiver = member.global ? 'dynamic.globalThis' : member.special === 'static' ? `dynamic.globalThis[${quote(owner)}]` : '(self as dynamic)';
          result.push(...this.checkedResult(name, params, ret, `${receiver}[${quote(native)}](${params.map(p => p.name).join(', ')})`));
        } else {
          if (member.global) {
            if (result.length) result.push('');
            result.push('    @import');
          }
          result.push(...this.annotation(name, native));
          result.push(`    def${name === '[]' ? '' : ' '}${name}${params.length ? '(' + this.paramString(params) + ')' : ''}${this.resultString(ret)}`);
        }
      }
    }
    return result;
  }
  inheritedMembers(owner) {
    const base = this.definition(owner)?.primary?.inheritance;
    return base ? [...this.inheritedMembers(base), ...this.members(base)] : [];
  }
  attribute(owner, member, seen, dictionary = false) {
    const result = [];
    const native = member.name;
    const renamed = this.identifier(native);
    const variants = this.variants(member.idlType);
    const receiver = member.global ? 'dynamic.globalThis' : member.special === 'static' ? `dynamic.globalThis[${quote(owner)}]` : '(self as dynamic)';
    const inherited = member.global ? null : this.inheritedMembers(owner).filter(m => ['attribute', 'field'].includes(m.type) && m.name === native).at(-1);
    const parentTypes = inherited ? this.variants(inherited.idlType) : [];
    for (const type of variants) {
      const sameParent = parentTypes.includes(type);
      const getter = variants.length > 1 || (inherited && !sameParent) ? renamed + 'As' + this.suffix(type) : renamed;
      const getterType = dictionary && !member.required ? `JSOptional<${type}>` : type;
      if (!seen.has(getter) && !sameParent) {
        seen.add(getter);
        if (variants.length > 1) {
          result.push(...this.checkedResult(getter, [], getterType, `${receiver}[${quote(native)}]`));
          result.push(...method(`${renamed}Is${this.suffix(type)} bool`, `return ${this.guardTop(type, `${receiver}[${quote(native)}]`)}`));
        } else {
          if (member.global) result.push('    @import');
          result.push(...this.annotation(getter, native));
          result.push(`    ${member.readonly && !dictionary ? 'const' : 'var'} ${getter} ${typeText(getterType)}`);
        }
      }
      const directField = variants.length === 1 && !sameParent && getterType === type;
      if ((!member.readonly || dictionary) && !(sameParent && !inherited.readonly) && !directField) {
        const setter = inherited && !sameParent ? getter : renamed;
        const key = setter + '=(' + type + ')';
        if (!seen.has(key)) {
          seen.add(key);
          result.push(...method(`${setter}=(value ${typeText(type)})`, `${receiver}[${quote(native)}] = value`));
        }
      }
    }
    if (!member.readonly && variants.length === 1 && variants[0].startsWith('JSNullable<')) {
      const scalar = variants[0].slice(11, -1);
      result.push(...method(`${renamed}=(value ${scalar})`, `${receiver}[${quote(native)}] = value`));
    }
    const forwards = member.extAttrs?.find(a => a.name === 'PutForwards');
    const replaceable = member.extAttrs?.some(a => a.name === 'Replaceable');
    if (member.readonly && forwards) {
      const target = this.expand(member.idlType)[0].idlType;
      const field = [...this.inheritedMembers(target), ...this.members(target)].find(m => m.name === forwards.rhs.value);
      if (!field) throw new Error(`Unknown forwarded property: ${target}.${forwards.rhs.value}`);
      for (const type of this.variants(field.idlType)) result.push(...method(`${renamed}=(value ${typeText(type)})`, `${receiver}[${quote(native)}] = value`));
    } else if (member.readonly && replaceable) {
      result.push(...method(`${renamed}=(value dynamic)`, `${receiver}[${quote(native)}] = value`));
    }
    if (!member.readonly && /^(EventHandler|OnErrorEventHandler|OnBeforeUnloadEventHandler)$/.test(member.idlType.idlType)) {
      for (const type of ['fn()', 'fn(HTMLEvent)']) {
        const key = renamed + '=(' + type + ')';
        if (!seen.has(key)) {
          seen.add(key);
          result.push(...method(`${renamed}=(value ${typeText(type)})`, `${receiver}[${quote(native)}] = value`));
        }
      }
    }
    for (const type of this.overrides.eventHandlers?.[owner + '.' + member.name] ?? []) {
      result.push(...method(`${renamed}=(value ${typeText(type)})`, `${receiver}[${quote(native)}] = value`));
    }
    return result;
  }
  dynamicViews(owner, member) {
    const origin = member.id?.split(':')[1];
    const types = this.overrides.dynamicViews?.[owner + '.' + member.name] ?? this.overrides.dynamicViews?.[origin + '.' + member.name] ?? [];
    const lines = [];
    const receiver = member.global ? 'dynamic.globalThis' : '(self as dynamic)';
    for (const type of types) {
      if (member.type === 'attribute') {
        const field = `${receiver}[${quote(member.name)}]`;
        lines.push(...method(`${member.name}Is${this.suffix(type)} bool`, `return ${field} != null && ${this.guard(type, field)}`));
        lines.push(...method(`is${this.suffix(type)} bool`, `return ${member.name}Is${this.suffix(type)}`));
        lines.push(...this.checkedResult(`${member.name}As${this.suffix(type)}`, [], type, field));
      } else {
        for (const params of this.params(member.arguments ?? [])) {
          lines.push(...this.checkedResult(`${member.name}As${this.suffix(type)}`, params, type, `${receiver}.${member.name}(${params.map(p => p.name).join(', ')})`));
        }
      }
    }
    return lines;
  }
  constant(member, seen) {
    if (seen.has(member.name)) return [];
    seen.add(member.name);
    const value = member.value.type === 'string' ? quote(member.value.value) : String(member.value.value);
    return [`    const ${member.name} = ${value}`];
  }
  iterable(member) {
    // Native iterable objects are not Skew Lists. Give them typed iterator
    // access and forEach, preserving native iteration order and liveness.
    const types = member.idlType.map(t => this.type(t));
    const value = types.at(-1), key = types.length === 2 ? types[0] : member.type === 'setlike' ? value : 'int';
    const asynchronous = member.async || member.type === 'async_iterable';
    const iterator = asynchronous ? 'JSAsyncIterator' : 'JSIterator';
    const lines = [];
    for (const params of this.params(member.arguments ?? [])) {
      const argumentsText = params.length ? '(' + this.paramString(params) + ')' : '';
      if (!asynchronous || types.length === 2) lines.push(`    def entries${argumentsText} ${typeText(`${iterator}<JSKeyValue<${key}, ${value}>>`)}`, `    def keys${argumentsText} ${typeText(`${iterator}<${key}>`)}`);
      lines.push(`    def values${argumentsText} ${typeText(`${iterator}<${value}>`)}`);
    }
    if (!asynchronous) lines.push(`    def forEach(callback fn(${value}, ${key}))`, `    def forEach(callback fn(${value}, ${key}), thisArg dynamic)`);
    if (member.type === 'maplike' || member.type === 'setlike') {
      lines.push('    const size int', `    def has(key ${types[0]}) bool`);
      if (member.type === 'maplike') lines.push(`    def get(key ${types[0]}) JSOptional<${value}>`);
      if (!member.readonly) {
        lines.push('    def clear', `    def delete(key ${types[0]}) bool`);
        lines.push(member.type === 'maplike' ? `    def set(key ${types[0]}, value ${value}) ${this.name(member.owner)}` : `    def add(value ${value}) ${this.name(member.owner)}`);
      }
    }
    return lines;
  }
  functionType(member) {
    const parameters = member.arguments.map(a => a.variadic ? `List<${this.type(a.idlType)}>` : a.optional ? `JSOptional<${this.type(a.idlType)}>` : this.type(a.idlType));
    const ret = this.type(member.idlType);
    return `fn(${parameters.join(', ')})${ret === 'JSUndefined' ? '' : ' ' + ret}`;
  }
  callback(def) { return [`  type ${this.name(def.name)} = ${typeText(this.functionType(def.primary))}`]; }
  requiredFields(def) {
    return [...(def.primary.inheritance ? this.requiredFields(this.definition(def.primary.inheritance)) : []), ...this.members(def.name).filter(m => m.required)];
  }
  dictionaryFactory(def) {
    const name = this.name(def.name);
    const args = this.requiredFields(def).map(m => ({ name: this.identifier(m.name), type: this.type(m.idlType), native: m.name }));
    // Native object fields can be assigned directly on this dynamic local.
    let local = 'dictionary';
    while (args.some(arg => arg.name === local)) local += 'Value';
    return [`  namespace ${name} {`, `    def new${args.length ? '(' + this.paramString(args) + ')' : ''} ${name} {`, `      var ${local} dynamic = dynamic.Object.create(null)`, ...args.map(a => `      ${local}[${quote(a.native)}] = ${a.name}`), `      return ${local}`, '    }', '  }'];
  }
  emitDefinition(def) {
    const name = this.name(def.name);
    if (def.type === 'interface mixin' && !this.mixinViews.has(def.name)) return [];
    if (def.type === 'typedef') {
      // Union aliases name their identity views; other aliases expand structurally.
      this.type(def.primary.idlType);
      return [];
    }
    if (def.type === 'enum') {
      // IDL enums are strings at the JS boundary, never numeric Skew enums.
      const used = new Set();
      const lines = [`  namespace ${name} {`];
      for (const { value } of def.primary.values) {
        let key = value.split(/[^A-Za-z0-9]+/).filter(Boolean).map(capitalize).join('') || 'Empty';
        if (/^[0-9]/.test(key)) key = 'Value' + key;
        if (used.has(key)) throw new Error(`Enum name collision: ${name}.${key}`);
        used.add(key);
        lines.push(`    const ${key} = ${quote(value)}`);
      }
      return [...lines, '  }'];
    }
    if (def.type === 'callback') return this.callback(def);
    if (!['interface', 'interface mixin', 'dictionary', 'callback interface', 'namespace'].includes(def.type)) throw new Error(`Unhandled declaration ${def.type}`);
    const namespaceObject = def.type === 'namespace' && this.overrides.namespaceObjects?.includes(def.name);
    const namespace = def.type === 'namespace' && !namespaceObject;
    const dictionary = def.type === 'dictionary';
    const lines = [...(namespaceObject ? ['  @import', `  var ${def.name} ${name}`] : []), '  @import', ...this.annotation(name, def.name, '  '), `  ${namespace ? 'namespace' : 'class'} ${name}${def.primary.inheritance ? ' : ' + this.name(def.primary.inheritance) : ''} {`];
    const staticLines = [];
    const seen = new Set();
    for (const inherited of this.inheritedMembers(def.name)) {
      if (inherited.type !== 'operation' || !inherited.name) continue;
      const returns = this.variants(inherited.idlType ?? { idlType: 'DOMString' });
      for (const params of this.params(inherited.arguments ?? [])) {
        for (const ret of returns) {
          const name = this.identifier(inherited.name) + (returns.length > 1 ? 'As' + this.suffix(ret) : '');
          seen.add(name + '(' + params.map(p => p.type).join(',') + ')');
        }
      }
    }
    const staticSeen = new Set();
    const instanceNames = new Set([...this.inheritedMembers(def.name), ...this.members(def.name)].filter(m => m.special !== 'static').map(m => m.name));
    for (const original of this.members(def.name)) {
      const bindingName = original.special === 'static' && instanceNames.has(original.name) ? (this.overrides.staticNames?.[def.name + '.' + original.name] ?? original.name + 'Static') : undefined;
      const member = bindingName ? { ...original, bindingName } : original;
      let emitted;
      const isStatic = member.special === 'static';
      const target = isStatic ? staticSeen : seen;
      const override = this.overrides.members[def.name + '.' + member.name];
      if (override) emitted = override.lines;
      else if (member.type === 'attribute' || member.type === 'field') emitted = this.attribute(def.name, member, target, dictionary);
      else if (member.type === 'operation' || member.type === 'constructor') emitted = this.operation(def.name, namespace ? { ...member, special: 'static' } : member, target);
      else if (member.type === 'const') emitted = this.constant(member, target);
      else if (['iterable', 'async_iterable', 'maplike', 'setlike'].includes(member.type)) emitted = this.iterable({ ...member, owner: def.name });
      else throw new Error(`Unhandled member ${def.name}: ${member.type}`);
      emitted.push(...this.dynamicViews(def.name, member));
      (isStatic || (member.type === 'const' && !namespace) ? staticLines : lines).push(...emitted);
      if (member.type === 'operation' && member.name && ['getter', 'setter', 'deleter'].includes(member.special)) {
        const aliases = this.operation(def.name, { ...member, name: '' }, target);
        emitted.push(...aliases);
        lines.push(...aliases);
      }
      this.coverage.push({ id: member.id, owner: def.name, kind: member.type, name: member.name ?? member.type, status: override ? 'override' : emitted.length ? 'generated' : 'inherited', binding: emitted.filter(line => /^    (def(?: |\[)|const |var )/.test(line)).map(line => line.trim().split(' {')[0]) });
    }
    lines.push('  }');
    if (staticLines.length) lines.push(`  namespace ${name} {`, ...staticLines, '  }');
    if (dictionary) lines.push(...this.dictionaryFactory(def));
    for (const factory of def.primary.extAttrs ?? []) {
      if (factory.name !== 'LegacyFactoryFunction') continue;
      const factoryName = factory.rhs.value;
      lines.push(`  namespace ${factoryName} {`);
      for (const params of this.params(factory.arguments)) {
        const args = params.map(p => p.name).join(', ');
        lines.push(...method(`new${params.length ? '(' + this.paramString(params) + ')' : ''} ${name}`, `return dynamic.globalThis.${factoryName}.new${args ? '(' + args + ')' : ''}`));
      }
      lines.push('  }');
    }
    return lines;
  }
  emit() {
    this.blocks = [];
    this.select();
    const realized = new Set([...this.selected.values()].filter(d => d.type !== 'interface mixin').flatMap(d => this.members(d.name).map(m => m.id)));
    this.mixinViews = new Set([...this.selected.values()].filter(d => d.type === 'interface mixin' && this.members(d.name).some(m => !realized.has(m.id))).map(d => d.name));
    this.unionNames = planUnionNames(this);
    const lines = ['# Generated by tools/generate.mjs; do not edit.', 'if TARGET ==.JAVASCRIPT {'];
    for (const def of [...this.selected.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const declaration = this.emitDefinition(def);
      if (!declaration.length) continue;
      this.blocks.push({ key: def.name, lines: declaration });
      if (lines.length > 2) lines.push('');
      lines.push(...declaration);
    }
    for (const [name, types] of this.unions) {
      const start = lines.length;
      lines.push('  @import', `  class ${name} {`);
      for (const type of types) {
        lines.push(...method(`is${this.suffix(type)} bool`, `return ${this.guardTop(type, '(self as dynamic)')}`));
        lines.push(`    def as${this.suffix(type)} ${typeText(type)} {`, `      assert(is${this.suffix(type)})`, '      return self as dynamic', '    }');
      }
      lines.push('  }', `  namespace ${name} {`);
      for (const type of types) lines.push(...method(`new(value ${typeText(type)}) ${name}`, 'return value as dynamic'));
      lines.push('  }');
      this.blocks.push({ key: 'union:' + name, lines: lines.slice(start) });
    }
    for (const [alias, target] of Object.entries(this.overrides.classAliases ?? {})) {
      const declaration = ['  @import', `  @rename(${quote(target)})`, `  class ${alias} : ${this.name(target)} {`, '  }'];
      lines.push('', ...declaration);
      this.blocks.push({ key: 'alias:' + alias, lines: declaration });
    }
    lines.push('}', '');
    return lines.join('\n');
  }
}

export function generateFactories(model, overrides) {
  const groups = new Map();
  const elements = [...model.elements].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const element of elements) {
    if (!element.interface) throw new Error(`Missing element interface: ${element.name}`);
    if (!model.definitions.has(element.interface)) throw new Error(`Unknown element interface: ${element.interface}`);
    const group = groups.get(element.interface) ?? [];
    group.push(element);
    groups.set(element.interface, group);
  }
  const lines = ['# Generated from @webref/elements by tools/generate.mjs; do not edit.', 'if TARGET ==.JAVASCRIPT {', `  class ${overrides.names.Document ?? 'Document'} {`];
  const factories = {};
  const used = new Set();
  for (const element of elements) {
    const group = groups.get(element.interface);
    const active = group.filter(e => !e.obsolete);
    const single = (active.length ? active : group).length === 1 && (!element.obsolete || active.length === 0);
    const stem = single && element.interface !== 'HTMLElement' && element.interface !== 'HTMLUnknownElement' ? element.interface.slice(4, -7) : capitalize(element.name);
    const method = overrides.factories[element.name] ?? `create${stem}Element`;
    if (used.has(method)) throw new Error(`Factory name collision: ${method}`);
    used.add(method);
    const type = overrides.names[element.interface] ?? element.interface;
    factories[element.name] = { method, type, obsolete: !!element.obsolete, options: model.definitions.has('ElementCreationOptions') };
    lines.push(`    def ${method} ${type} {`, `      return createElement(${quote(element.name)}) as ${type}`, '    }');
    if (factories[element.name].options) lines.push(`    def ${method}(options ElementCreationOptions) ${type} {`, `      return createElement(${quote(element.name)}, options) as ${type}`, '    }');
  }
  for (const [alias, tag] of Object.entries(overrides.factoryAliases ?? {})) {
    const factory = factories[tag];
    if (!factory) throw new Error(`Unknown factory alias tag: ${tag}`);
    lines.push(`    def ${alias} ${factory.type} {`, `      return ${factory.method}`, '    }');
  }
  lines.push('  }');
  for (const [owner, properties] of Object.entries(overrides.compatibilityProperties ?? {})) {
    lines.push('', `  class ${owner} {`);
    for (const [name, type] of Object.entries(properties)) lines.push(`    var ${name} ${type}`);
    lines.push('  }');
  }
  lines.push('}', '');
  return { source: lines.join('\n'), factories };
}
