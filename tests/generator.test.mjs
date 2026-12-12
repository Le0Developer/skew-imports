import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { parse } from 'webidl2';
import { mergeDefinitions } from '../tools/generator/model.mjs';
import { SkewEmitter, generateFactories } from '../tools/generator/skew.mjs';
import { generateGlobals, generateContexts } from '../tools/generator/conveniences.mjs';
import { generateExposed } from '../tools/generator/exposure.mjs';

const directory = new URL('./fixtures/', import.meta.url);
const conventions = JSON.parse(await readFile(new URL('../tools/overrides.json', import.meta.url), 'utf8'));
const read = name => readFile(new URL(name, directory), 'utf8');
async function readOptional(name) {
  try { return await read(name); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

for (const filename of (await readdir(directory)).filter(name => name.endsWith('.idl')).sort()) {
  const name = filename.slice(0, -4);
  test(name, async () => {
    const idl = await read(filename);
    const options = JSON.parse(await readOptional(name + '.json') ?? '{}');
    const expectedError = await readOptional(name + '.error.txt');
    const expected = expectedError === null ? await read(name + '.sk') : null;
    function generate() {
      const model = {
        definitions: mergeDefinitions([['fixture', JSON.parse(JSON.stringify(parse(idl)))]]),
        elements: options.elements ?? [],
      };
      const overrides = {
        roots: ['fixture'], names: conventions.names, reserved: conventions.reserved,
        provided: [], members: {}, factories: {}, callbackInputs: {},
        ...(options.overrides ?? {}),
      };
      if (options.generator === 'factories') return generateFactories(model, overrides).source;
      if (options.generator === 'exposed') return generateExposed(model, overrides)[options.output ?? 'standard'];
      const emitter = new SkewEmitter(model, overrides);
      const source = emitter.emit();
      if (options.generator === 'globals') return generateGlobals(emitter).source;
      if (options.generator === 'contexts') {
        return ['if TARGET ==.JAVASCRIPT {', ...generateContexts(emitter, options.contexts).lines, '}', ''].join('\n');
      }
      if (options.generator && options.generator !== 'standard') throw new Error(`Unknown fixture generator: ${options.generator}`);
      return source;
    }
    if (expectedError !== null) assert.throws(generate, { message: expectedError.trimEnd() });
    else assert.equal(generate(), expected, `${filename} should emit ${name}.sk`);
  });
}
