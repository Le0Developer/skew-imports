const quote = value => JSON.stringify(value);

export function generateGlobals(emitter, owner = 'Window') {
  const lines = [`# Generated from ${owner} WebIDL by tools/generate.mjs; do not edit.`, 'if TARGET ==.JAVASCRIPT {'];
  const seen = new Set();
  const bindings = [];
  const blocks = [];
  for (const original of [...emitter.inheritedMembers(owner), ...emitter.members(owner)]) {
    const member = { ...original, global: true };
    let output;
    if (member.type === 'attribute' && ['window', 'document'].includes(member.name)) {
      // Ordinary bindings can be renamed by Skew's JavaScript minifier.
      output = [`    const ${member.name} ${emitter.type(member.idlType)} = dynamic.globalThis.${member.name}`];
    } else if (member.type === 'attribute') output = emitter.attribute(owner, member, seen);
    else if (member.type === 'operation' && member.name) output = emitter.operation(owner, member, seen);
    else continue;
    if (output.length) {
      if (lines.length > 2) lines.push('');
      lines.push(...output.map(line => line.slice(2)));
      blocks.push({ key: member.name, lines: output.map(line => line.slice(2)) });
    }
    bindings.push({ id: member.id, name: member.name });
  }
  lines.push('}', '');
  return { source: lines.join('\n'), bindings, blocks };
}

export function generateContexts(emitter, contexts) {
  const lines = [];
  const manifest = [];
  for (const [owner, helpers] of Object.entries(contexts)) {
    if (!emitter.selected.has(owner)) throw new Error(`Unknown context owner: ${owner}`);
    lines.push('', `  class ${emitter.name(owner)} {`);
    for (const helper of helpers) {
      if (!emitter.selected.has(helper.type) && !emitter.provided.has(helper.type)) throw new Error(`Unknown context result: ${helper.type}`);
      for (const options of helper.options ? [false, true] : [false]) {
        const params = options ? `(options ${helper.options})` : '';
        lines.push(`    def ${helper.name}${params} ${helper.type} {`, `      return (self as dynamic).getContext(${quote(helper.id)}${options ? ', options' : ''})`, '    }');
      }
      manifest.push({ owner, ...helper });
    }
    lines.push('  }');
  }
  return { lines, manifest };
}
