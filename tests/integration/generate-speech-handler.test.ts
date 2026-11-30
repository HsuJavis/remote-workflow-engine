// generateSpeech() end to end: a real script over the real sandbox fork, OpenRouter's /audio/speech
// stood in by a stub fetch answering raw audio bytes (no network). Pins the request shape, the
// written file, the unpriced record (the endpoint reports no cost), and the refusals.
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

const META = `export const meta = { phases: [], params: { speech: { say: { model: { type: 'string', default: 'openrouter/hexgrad/kokoro-82m' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } } } } };`;
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(64, 7)]);
const bytes = (b: Buffer, type = 'audio/wav'): StubFetchStep => ({ status: 200, headers: { 'content-type': type }, bodyBytes: new Uint8Array(b) });

function manager(steps: StubFetchStep[]) {
  const stub = makeStubFetch(steps);
  const store = new InMemoryRunStore(new FixedClock(new Date('2026-11-30T00:00:00Z')));
  const root = mkdtempSync(join(tmpdir(), 'rwe-tts-it-'));
  dirs.push(root);
  const mgr = new RunManager({ store, workRoot: root, eventSink: () => {}, directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, stub };
}

describe('generateSpeech()', () => {
  it('posts to /audio/speech, writes the returned audio, and records the call unpriced', async () => {
    const { mgr, stub } = manager([bytes(WAV)]);
    const runId = await startScript(mgr, `${META}
      return await generateSpeech('say', { text: 'Hello there', voice: 'af_heart', instructions: 'calm' });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(stub.calls[0]!.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).toEqual({ model: 'hexgrad/kokoro-82m', input: 'Hello there', response_format: 'mp3', voice: 'af_heart', instructions: 'calm' }); // mp3 unless asked otherwise
    const value = ((await mgr.result(runId)) as { value: { files: any[] } }).value;
    expect(value.files).toHaveLength(1);
    expect(value.files[0]).toMatchObject({ mimeType: 'audio/wav', bytes: WAV.length });
    expect(value.files[0].path).toMatch(/^generated\/say-\d+-0\.wav$/);
    expect(readFileSync(join((await mgr.workspacePath(runId))!, value.files[0].path)).equals(WAV)).toBe(true);
    expect(view.usage?.unpricedCalls).toBe(1);
    expect((view.agents ?? []).find((a: any) => a.kind === 'speech')).toMatchObject({ state: 'done', unpriced: true });
  });

  it("format 'wav' is asked for when given; bytes of no known audio type are no_output", async () => {
    const { mgr, stub } = manager([bytes(Buffer.from('definitely not audio'), 'audio/mpeg')]);
    const runId = await startScript(mgr, `${META}
      try { await generateSpeech('say', { text: 'x', format: 'wav', outDir: 'voice' }); return 'no throw'; } catch (e) { return e.code + ' ' + e.message; }`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(JSON.parse(String(stub.calls[0]!.init!.body)).response_format).toBe('wav');
    expect(((await mgr.result(runId)) as { value: string }).value).toMatch(/^PRIMITIVE_FAILED generateSpeech 'say' failed: no_output/);
  });

  it('bad options are refused before any call', async () => {
    const { mgr, stub } = manager([bytes(WAV)]);
    const runId = await startScript(mgr, `${META}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code); } };
      await t(() => generateSpeech('say', { text: '' }));
      await t(() => generateSpeech('say', { text: 'x', format: 'ogg' }));
      await t(() => generateSpeech('say', { text: 'x', voice: '' }));
      await t(() => generateSpeech('say', { text: 'x', outDir: '../up' }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(['PRIMITIVE_INPUT_INVALID', 'PRIMITIVE_INPUT_INVALID', 'PRIMITIVE_INPUT_INVALID', 'IMAGE_PATH_REFUSED']);
    expect(stub.calls).toHaveLength(0);
  });
});
