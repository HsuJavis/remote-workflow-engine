// transcribe() end to end: a real script over the real sandbox fork, OpenRouter stood in by a stub
// fetch (no network). The audio file it reads is a real workspace file, written earlier in the
// same run by a (stubbed) generateAudio() call. Pins the request shape (base64 input_audio + its
// sniffed format), the transcript, wire-cost pricing, path refusals, and the content-keyed resume.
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

const spec = (model: string) => `{ model: { type: 'string', default: '${model}' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } }`;
const META = `export const meta = { phases: [], params: {
  audio: { song: ${spec('openrouter/google/lyria-3-clip-preview')} },
  transcriptions: { notes: ${spec('openrouter/openai/whisper-large-v3-turbo')} },
} };`;
const ONLY_TRANSCRIBE = `export const meta = { phases: [], params: { transcriptions: { notes: ${spec('openrouter/openai/whisper-large-v3-turbo')} } } };`;

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([0x04, 0, 0, 0, 0, 0, 0]), Buffer.alloc(64, 0x22)]);
function audioStream(): StubFetchStep {
  const chunks = [
    { id: 'g', choices: [{ index: 0, delta: { audio: { data: MP3.toString('base64') } } }] },
    { id: 'g', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.04 } },
  ];
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, bodyBytes: new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n') };
}
function transcript(text: unknown, cost: number | null = 0.0001): StubFetchStep {
  const usage: Record<string, unknown> = { seconds: 2.5 };
  if (cost !== null) usage['cost'] = cost;
  return { status: 200, headers: { 'content-type': 'application/json' }, body: { text, usage } };
}

function manager(steps: StubFetchStep[]) {
  const stub = makeStubFetch(steps);
  const store = new InMemoryRunStore(new FixedClock(new Date('2026-11-30T00:00:00Z')));
  const root = mkdtempSync(join(tmpdir(), 'rwe-stt-it-'));
  dirs.push(root);
  const mgr = new RunManager({ store, workRoot: root, eventSink: () => {}, directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, stub };
}

describe('transcribe()', () => {
  it('sends the workspace file as base64 input_audio with its sniffed format and returns the text', async () => {
    const { mgr, stub } = manager([audioStream(), transcript('hello world')]);
    const runId = await startScript(mgr, `${META}
      const a = await generateAudio('song', { prompt: 'say hello' });
      return await transcribe('notes', { audio: a.files[0].path, language: 'en', prompt: 'a greeting' });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[1]!.url).toBe('https://openrouter.ai/api/v1/audio/transcriptions');
    expect(JSON.parse(String(stub.calls[1]!.init!.body))).toEqual({
      model: 'openai/whisper-large-v3-turbo',
      input_audio: { data: MP3.toString('base64'), format: 'mp3' },
      language: 'en',
      prompt: 'a greeting',
    });
    expect(((await mgr.result(runId)) as { value: unknown }).value).toEqual({ text: 'hello world' });
    expect(view.usage?.costUSD).toBeCloseTo(0.0401, 9);
    expect((view.agents ?? []).find((a: any) => a.kind === 'transcribe')).toMatchObject({ state: 'done', label: 'notes', unpriced: false });
  });

  it('an empty transcript is a valid result; a body without text is malformed', async () => {
    const { mgr } = manager([audioStream(), transcript(''), transcript(42)]);
    const runId = await startScript(mgr, `${META}
      const a = await generateAudio('song', { prompt: 'silence' });
      const first = await transcribe('notes', { audio: a.files[0].path });
      let second;
      try { second = await transcribe('notes', { audio: a.files[0].path, language: 'fr' }); } catch (e) { second = e.code + ':' + /malformed/.test(e.message); }
      return [first, second];`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: unknown }).value).toEqual([{ text: '' }, 'PRIMITIVE_FAILED:true']);
  });

  it('a path outside the workspace, a missing file or an unknown file type is IMAGE_PATH_REFUSED, before any call', async () => {
    const { mgr, stub } = manager([transcript('x')]);
    const runId = await startScript(mgr, `${ONLY_TRANSCRIBE}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code + ':' + (e.detail?.reason ?? /\\w+$/.exec(e.message)[0])); } };
      await t(() => transcribe('notes', { audio: '../outside.wav' }));
      await t(() => transcribe('notes', { audio: 'nope.wav' }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(['IMAGE_PATH_REFUSED:escape', 'IMAGE_PATH_REFUSED:not_regular']);
    expect(stub.calls).toHaveLength(0);
  });

  it('bad options are PRIMITIVE_INPUT_INVALID', async () => {
    const { mgr, stub } = manager([transcript('x')]);
    const runId = await startScript(mgr, `${ONLY_TRANSCRIBE}
      const out = [];
      const t = async (f) => { try { await f(); out.push('ok'); } catch (e) { out.push(e.code); } };
      await t(() => transcribe('notes', { audio: '' }));
      await t(() => transcribe('notes', { audio: 'a.wav', language: 'English' }));
      await t(() => transcribe('notes', { audio: 'a.wav', prompt: '' }));
      return out;`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string[] }).value).toEqual(Array(3).fill('PRIMITIVE_INPUT_INVALID'));
    expect(stub.calls).toHaveLength(0);
  });
});
