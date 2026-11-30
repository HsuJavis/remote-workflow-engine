// rerank() end to end: a real script over the real sandbox fork, the OpenRouter /rerank wire stood
// in by a stub fetch (no network). Pins the request shape, the returned ranking, wire-cost pricing
// (unpriced when absent), and input and response refusals.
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

const MODEL = 'openrouter/cohere/rerank-v3.5';
const META = `export const meta = { phases: [], params: { rerank: { rank: { model: { type: 'string', default: '${MODEL}' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } } } } };`;

function ranked(results: { index: number; relevance_score: number }[], opts: { cost?: number | null } = {}): StubFetchStep {
  const usage: Record<string, unknown> = { search_units: 1 };
  if (opts.cost !== null) usage['cost'] = opts.cost ?? 0.002;
  return { status: 200, headers: { 'content-type': 'application/json' }, body: { id: 'r', model: 'cohere/rerank-v3.5', results, usage } };
}

function manager(steps: StubFetchStep[]) {
  const stub = makeStubFetch(steps);
  const events: any[] = [];
  const store = new InMemoryRunStore(new FixedClock(new Date('2026-11-30T00:00:00Z')));
  const root = mkdtempSync(join(tmpdir(), 'rwe-rerank-it-'));
  dirs.push(root);
  const mgr = new RunManager({ store, workRoot: root, eventSink: (e: unknown) => events.push(e), directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, stub, events };
}

describe('rerank()', () => {
  it('posts to /rerank and returns [{index, score}] best first, priced from the wire', async () => {
    const { mgr, stub, events } = manager([ranked([{ index: 2, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }])]);
    const runId = await startScript(mgr, `${META}
      return await rerank('rank', { query: 'cats', documents: ['dogs', 'cars', 'cats'], topN: 2 });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(stub.calls[0]!.url).toBe('https://openrouter.ai/api/v1/rerank');
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).toEqual({ model: 'cohere/rerank-v3.5', query: 'cats', documents: ['dogs', 'cars', 'cats'], top_n: 2 });
    expect(((await mgr.result(runId)) as { value: unknown }).value).toEqual({ results: [{ index: 2, score: 0.9 }, { index: 0, score: 0.2 }] });
    expect(view.usage?.costUSD).toBeCloseTo(0.002, 12);
    expect((view.agents ?? []).find((a: any) => a.kind === 'rerank')).toMatchObject({ state: 'done', label: 'rank', unpriced: false });
    expect(events.find((e) => e.kind === 'primitive.call' && e.outcome === 'ok')).toMatchObject({ primitive: 'rerank', costSource: 'reported' });
  });

  it('without topN, top_n is not sent', async () => {
    const { mgr, stub } = manager([ranked([{ index: 0, relevance_score: 0.5 }])]);
    const runId = await startScript(mgr, `${META}
      return await rerank('rank', { query: 'q', documents: ['a'] });`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).not.toHaveProperty('top_n');
  });

  it('no wire cost -> unpriced', async () => {
    const { mgr } = manager([ranked([{ index: 0, relevance_score: 0.5 }], { cost: null })]);
    const runId = await startScript(mgr, `${META}
      return await rerank('rank', { query: 'q', documents: ['a'] });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status).toBe('completed');
    expect(view.usage?.unpricedCalls).toBe(1);
  });

  it('an out-of-range or repeated index, or more results than topN, is malformed', async () => {
    const { mgr } = manager([
      ranked([{ index: 5, relevance_score: 0.5 }]),
      ranked([{ index: 0, relevance_score: 0.5 }, { index: 0, relevance_score: 0.4 }]),
      ranked([{ index: 0, relevance_score: 0.5 }, { index: 1, relevance_score: 0.4 }]),
    ]);
    const runId = await startScript(mgr, `${META}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code + ':' + /malformed/.test(e.message)); } };
      await t(() => rerank('rank', { query: 'q', documents: ['a', 'b'] }));
      await t(() => rerank('rank', { query: 'q', documents: ['a', 'b'] }));
      await t(() => rerank('rank', { query: 'q', documents: ['a', 'b'], topN: 1 }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(Array(3).fill('PRIMITIVE_FAILED:true'));
  });

  it('bad input is refused before any provider call', async () => {
    const { mgr, stub } = manager([ranked([{ index: 0, relevance_score: 0.5 }])]);
    const runId = await startScript(mgr, `${META}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code); } };
      await t(() => rerank('rank', { query: '', documents: ['a'] }));
      await t(() => rerank('rank', { query: 'q', documents: [] }));
      await t(() => rerank('rank', { query: 'q', documents: ['a', 3] }));
      await t(() => rerank('rank', { query: 'q', documents: ['a'], topN: 2 }));
      await t(() => rerank('rank', { query: 'q', documents: ['a'], topN: 0.5 }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(Array(5).fill('PRIMITIVE_INPUT_INVALID'));
    expect(stub.calls).toHaveLength(0);
  });
});
