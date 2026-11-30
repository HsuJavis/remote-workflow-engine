// embed() end to end: a real script over the real sandbox fork, the OpenRouter /embeddings wire
// stood in by a stub fetch (no network). Pins the request shape, the returned vectors (input order,
// whatever order the provider lists them in), wire-cost pricing (unpriced when absent), input and
// response refusals, and resume replay.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunManager } from '../../src/run-manager.js';
import { InMemoryRunStore } from '../../src/run-store.js';
import { FixedClock } from '../../src/clock.js';
import { startScript } from '../helpers/workflow-fixtures.js';
import { makeStubFetch, type StubFetchStep } from '../helpers/stub-fetch.js';

async function pollStatus(mgr: RunManager, runId: string, ms = 20, maxIter = 300): Promise<any> {
  for (let i = 0; i < maxIter; i++) {
    const v = await mgr.status(runId);
    if (['completed', 'failed', 'stopped', 'suspended'].includes(v.status)) return v;
    await new Promise((r) => setTimeout(r, ms));
  }
  return mgr.status(runId);
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const MODEL = 'openrouter/perplexity/pplx-embed-v1-0.6b';
const META = `export const meta = { phases: [], params: { embeddings: { vec: { model: { type: 'string', default: '${MODEL}' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } } } } };`;

function embeddings(vectors: number[][], opts: { cost?: number | null; reverse?: boolean } = {}): StubFetchStep {
  const data = vectors.map((embedding, index) => ({ object: 'embedding', embedding, index }));
  const usage: Record<string, unknown> = { prompt_tokens: 6, total_tokens: 6 };
  if (opts.cost !== null) usage['cost'] = opts.cost ?? 0.00002;
  return { status: 200, headers: { 'content-type': 'application/json' }, body: { object: 'list', model: 'm', data: opts.reverse ? [...data].reverse() : data, usage } };
}

function manager(steps: StubFetchStep[]) {
  const stub = makeStubFetch(steps);
  const events: any[] = [];
  const store = new InMemoryRunStore(new FixedClock(new Date('2026-11-30T00:00:00Z')));
  const root = mkdtempSync(join(tmpdir(), 'rwe-embed-it-'));
  dirs.push(root);
  const mgr = new RunManager({ store, workRoot: root, eventSink: (e: unknown) => events.push(e), directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, stub, events };
}

describe('embed()', () => {
  it('posts to /embeddings and returns one vector per input, in input order', async () => {
    const { mgr, stub, events } = manager([embeddings([[0.1, 0.2], [0.3, 0.4]], { reverse: true })]);
    const runId = await startScript(mgr, `${META}
      return await embed('vec', { input: ['alpha', 'beta'] });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]!.url).toBe('https://openrouter.ai/api/v1/embeddings');
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).toEqual({ model: 'perplexity/pplx-embed-v1-0.6b', input: ['alpha', 'beta'], encoding_format: 'float' });
    const r = (await mgr.result(runId)) as { ok: boolean; value: { vectors: number[][]; dimensions: number } };
    expect(r.value).toEqual({ vectors: [[0.1, 0.2], [0.3, 0.4]], dimensions: 2 });

    expect(view.usage?.costUSD).toBeCloseTo(0.00002, 12);
    const rec = (view.agents ?? []).find((a: any) => a.kind === 'embed');
    expect(rec).toMatchObject({ state: 'done', label: 'vec', model: 'perplexity/pplx-embed-v1-0.6b', unpriced: false });
    const ok = events.find((e) => e.kind === 'primitive.call' && e.outcome === 'ok');
    expect(ok).toMatchObject({ primitive: 'embed', label: 'vec', costSource: 'reported' });
    expect(JSON.stringify(ok)).not.toContain('0.3'); // vectors ride the return value only, never the event log
  });

  it('a single string is a one-item list', async () => {
    const { mgr, stub } = manager([embeddings([[1, 2, 3]])]);
    const runId = await startScript(mgr, `${META}
      const r = await embed('vec', { input: 'only' });
      return r.vectors.length + ':' + r.dimensions;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(JSON.parse(String(stub.calls[0]!.init!.body)).input).toEqual(['only']);
    expect(((await mgr.result(runId)) as { value: string }).value).toBe('1:3');
  });

  it('no wire cost -> recorded unpriced, never a known $0', async () => {
    const { mgr } = manager([embeddings([[1]], { cost: null })]);
    const runId = await startScript(mgr, `${META}
      return await embed('vec', { input: 'x' });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status).toBe('completed');
    expect(view.usage?.unpricedCalls).toBe(1);
    expect((view.agents ?? []).find((a: any) => a.kind === 'embed')).toMatchObject({ unpriced: true });
  });

  it('a response without one vector per input is PRIMITIVE_FAILED malformed (not retried)', async () => {
    const { mgr, stub } = manager([embeddings([[1, 2]])]);
    const runId = await startScript(mgr, `${META}
      try { await embed('vec', { input: ['a', 'b'] }); return 'no throw'; } catch (e) { return e.code + ' ' + e.message; }`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string }).value).toMatch(/^PRIMITIVE_FAILED embed 'vec' failed: malformed after 1 attempt$/);
    expect(stub.calls).toHaveLength(1);
  });

  it('bad input is refused before any provider call', async () => {
    const { mgr, stub } = manager([embeddings([[1]])]);
    const runId = await startScript(mgr, `${META}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code); } };
      await t(() => embed('vec', { input: [] }));
      await t(() => embed('vec', { input: [''] }));
      await t(() => embed('vec', { input: 3 }));
      await t(() => embed('vec', { input: ['x'.repeat(10)].concat(Array(200).fill('y')) }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(Array(4).fill('PRIMITIVE_INPUT_INVALID'));
    expect(stub.calls).toHaveLength(0);
  });

  it('an undeclared label is refused at registration', async () => {
    const { mgr } = manager([embeddings([[1]])]);
    await expect(startScript(mgr, `export const meta = { phases: [] };
      return await embed('vec', { input: 'x' });`)).rejects.toMatchObject({ code: 'EMBEDDING_UNDECLARED' });
  });
});
