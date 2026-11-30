// generateVideo() end to end: a real script over the real sandbox fork, OpenRouter's async video
// API stood in by a stub fetch (no network; the poll sleep is the test's no-op). Pins the
// submit -> poll -> download sequence, the written clip, the cost the COMPLETED status reports (not
// the download's), a failed job, a firstFrame image, and the refusals.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const META = `export const meta = { phases: [], params: { videos: { clip: { model: { type: 'string', default: 'openrouter/tbc/mischief-1' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } } } } };`;
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(64, 8)]);
const json = (status: number, body: unknown): StubFetchStep => ({ status, headers: { 'content-type': 'application/json' }, body });
const submitted = json(202, { id: 'vid_123', polling_url: 'https://openrouter.ai/api/v1/videos/vid_123', status: 'pending' });
const inProgress = json(200, { id: 'vid_123', status: 'in_progress' });
const completed = (cost: number | null = 0.015) => json(200, { id: 'vid_123', status: 'completed', unsigned_urls: ['x'], ...(cost !== null ? { usage: { cost, is_byok: false } } : {}) });
const clip: StubFetchStep = { status: 200, headers: { 'content-type': 'video/mp4' }, bodyBytes: new Uint8Array(MP4) };

function manager(steps: StubFetchStep[]) {
  const stub = makeStubFetch(steps);
  const store = new InMemoryRunStore(new FixedClock(new Date('2026-11-30T00:00:00Z')));
  const root = mkdtempSync(join(tmpdir(), 'rwe-video-it-'));
  dirs.push(root);
  const mgr = new RunManager({ store, workRoot: root, eventSink: () => {}, directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, stub };
}

describe('generateVideo()', () => {
  it('submits, polls until completed, downloads the clip, and charges the completed job cost', async () => {
    const { mgr, stub } = manager([submitted, inProgress, completed(), clip]);
    const runId = await startScript(mgr, `${META}
      return await generateVideo('clip', { prompt: 'a paper boat on a pond', duration: 3, resolution: '480p', aspectRatio: '16:9', audio: false });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(stub.calls.map((c) => [c.init?.method, c.url])).toEqual([
      ['POST', 'https://openrouter.ai/api/v1/videos'],
      ['GET', 'https://openrouter.ai/api/v1/videos/vid_123'],
      ['GET', 'https://openrouter.ai/api/v1/videos/vid_123'],
      ['GET', 'https://openrouter.ai/api/v1/videos/vid_123/content?index=0'],
    ]);
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).toEqual({ model: 'tbc/mischief-1', prompt: 'a paper boat on a pond', duration: 3, resolution: '480p', aspect_ratio: '16:9', generate_audio: false });
    for (const c of stub.calls) expect((c.init!.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
    const value = ((await mgr.result(runId)) as { value: { files: any[] } }).value;
    expect(value.files[0]).toMatchObject({ mimeType: 'video/mp4', bytes: MP4.length });
    expect(value.files[0].path).toMatch(/^generated\/clip-\d+-0\.mp4$/);
    expect(readFileSync(join((await mgr.workspacePath(runId))!, value.files[0].path)).equals(MP4)).toBe(true);
    expect(view.usage?.costUSD).toBeCloseTo(0.015, 12);
    expect((view.agents ?? []).find((a: any) => a.kind === 'video')).toMatchObject({ state: 'done', unpriced: false });
  });

  it('a failed job is PRIMITIVE_FAILED and nothing is downloaded', async () => {
    const { mgr, stub } = manager([submitted, json(200, { id: 'vid_123', status: 'failed', error: 'content policy' })]);
    const runId = await startScript(mgr, `${META}
      try { await generateVideo('clip', { prompt: 'p' }); return 'no throw'; } catch (e) { return e.code; }`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string }).value).toBe('PRIMITIVE_FAILED');
    expect(stub.calls).toHaveLength(2);
  });

  it('a completed job without a cost is unpriced', async () => {
    const { mgr } = manager([submitted, completed(null), clip]);
    const runId = await startScript(mgr, `${META}
      return await generateVideo('clip', { prompt: 'p' });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status).toBe('completed');
    expect(view.usage?.unpricedCalls).toBe(1);
  });

  it('bad options and an escaping firstFrame are refused before any call', async () => {
    const { mgr, stub } = manager([submitted]);
    const runId = await startScript(mgr, `${META}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code); } };
      await t(() => generateVideo('clip', { prompt: '' }));
      await t(() => generateVideo('clip', { prompt: 'p', duration: 0 }));
      await t(() => generateVideo('clip', { prompt: 'p', resolution: '4k' }));
      await t(() => generateVideo('clip', { prompt: 'p', audio: 'yes' }));
      await t(() => generateVideo('clip', { prompt: 'p', firstFrame: '../x.png' }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(['PRIMITIVE_INPUT_INVALID', 'PRIMITIVE_INPUT_INVALID', 'PRIMITIVE_INPUT_INVALID', 'PRIMITIVE_INPUT_INVALID', 'IMAGE_PATH_REFUSED']);
    expect(stub.calls).toHaveLength(0);
  });
});
