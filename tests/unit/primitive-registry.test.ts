// The primitive registry drives registration; the sandbox child cannot import it, so its own
// inline lists must name exactly the same primitives.
import { describe, it, expect } from 'vitest';
import { PRIMITIVES, PRIMITIVE_NAMES, PRIMITIVE_BLOCKS } from '../../src/primitives/registry.js';
import { SANDBOX_GLOBALS, GENERIC_PRIMITIVES } from '../../src/sandbox/guards.js';
import { GENERIC_PRIMITIVE_IMPLS } from '../../src/primitives/media.js';
import { checkPrimitiveModelType } from '../../src/providers.js';
import { scanPrimitiveCalls } from '../../src/workflow-meta.js';
import { parseParamContract, validateUserOverrides } from '../../src/params/contract.js';

describe('primitive registry', () => {
  it('names, blocks and code prefixes are unique', () => {
    expect(new Set(PRIMITIVE_NAMES).size).toBe(PRIMITIVES.length);
    expect(new Set(PRIMITIVE_BLOCKS).size).toBe(PRIMITIVES.length);
    expect(new Set(PRIMITIVES.map((p) => p.codePrefix)).size).toBe(PRIMITIVES.length);
  });

  it('every primitive is a sandbox global (guards.ts keeps its own inline list)', () => {
    for (const name of PRIMITIVE_NAMES) expect(SANDBOX_GLOBALS as readonly string[]).toContain(name);
  });

  it('the sandbox generic list and the implementation table name every primitive after generateAudio', () => {
    const after = PRIMITIVE_NAMES.slice(PRIMITIVE_NAMES.indexOf('generateAudio') + 1);
    expect([...GENERIC_PRIMITIVES]).toEqual(after);
    expect(Object.keys(GENERIC_PRIMITIVE_IMPLS)).toEqual(after);
    for (const name of after) {
      const p = PRIMITIVES.find((x) => x.name === name)!;
      expect(GENERIC_PRIMITIVE_IMPLS[name]).toMatchObject({ name, kind: p.kind, block: p.block });
    }
  });

  it('embedding rule: catalogued output must include embeddings', () => {
    const row = (out: string[]) => ({ modelType: 'embedding' as const, modelTypeSource: 'openrouter-modalities' as const, modalitiesOut: out });
    expect(checkPrimitiveModelType('embedding', 'v', 'openrouter/a/b', row(['embeddings']), true)).toEqual({ ok: true });
    expect(checkPrimitiveModelType('embedding', 'v', 'openrouter/a/b', { ...row(['text']), modelType: 'chat' }, true)).toMatchObject({ ok: false, required: 'embeddings-output' });
  });

  it.each(PRIMITIVES.map((p) => [p.name, p] as const))('%s: scanned, declared<=>used, overridable', (_name, p) => {
    const script = `await ${p.name}('x', {})`;
    const scan = scanPrimitiveCalls(script);
    expect(scan[p.name]).toEqual(['x']);
    const labels = { [p.name]: ['x'] };
    const undeclared = parseParamContract({}, [], undefined, labels);
    expect(undeclared).toMatchObject({ ok: false, code: `${p.codePrefix}_UNDECLARED` });
    const extra = parseParamContract({ [p.block]: { x: {}, y: {} } }, [], undefined, labels);
    expect(extra.ok).toBe(false);
    const spec = { model: { type: 'string', default: 'openrouter/acme/m' }, timeoutMs: { type: 'number', default: 1000 }, retries: { type: 'number', default: 0 } };
    const ok = parseParamContract({ [p.block]: { x: spec } }, [], undefined, labels);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value[p.block]).toEqual({ x: spec });
    const ov = validateUserOverrides(ok.value, { [p.block]: { x: { timeoutMs: 500 } } });
    expect(ov).toMatchObject({ ok: true, value: { [p.block]: { x: { timeoutMs: 500 } } } });
  });
});
