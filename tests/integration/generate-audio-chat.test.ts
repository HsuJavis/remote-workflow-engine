// generateAudio()'s audio-chat mode (an OpenAI-style audio model such as openai/gpt-audio-mini):
// `voice` asks for spoken output as raw PCM16, which the engine wraps in a WAV header; the words
// arrive as the audio transcript and become `text`; `inputAudio` sends a workspace audio file as
// an input_audio part. A plain prompt still sends exactly the old request.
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

const META = `export const meta = { phases: [], params: { audio: {
  reply: { model: { type: 'string', default: 'openrouter/openai/gpt-audio-mini' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } },
} } };`;
const PCM = Buffer.alloc(480, 3); // 10 ms of 24 kHz mono PCM16

function stream(chunks: unknown[]): StubFetchStep {
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, bodyBytes: new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n') };
}
function spoken(pcm: Buffer, words: string): StubFetchStep {
  return stream([
    { id: 'a', choices: [{ index: 0, delta: { role: 'assistant', audio: { transcript: words.slice(0, 3) } } }] },
    { id: 'a', choices: [{ index: 0, delta: { audio: { data: pcm.toString('base64'), transcript: words.slice(3) } } }] },
    { id: 'a', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 9, cost: 0.0003 } },
  ]);
}

function manager(steps: StubFetchStep[]) {
  const stub = makeStubFetch(steps);
  const store = new InMemoryRunStore(new FixedClock(new Date('2026-11-30T00:00:00Z')));
  const root = mkdtempSync(join(tmpdir(), 'rwe-audio-chat-'));
  dirs.push(root);
  const mgr = new RunManager({ store, workRoot: root, eventSink: () => {}, directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, stub };
}

describe('generateAudio() audio chat', () => {
  it('voice: asks for pcm16, wraps the PCM in a WAV file, and returns the spoken words as text', async () => {
    const { mgr, stub } = manager([spoken(PCM, 'Hello!')]);
    const runId = await startScript(mgr, `${META}
      return await generateAudio('reply', { prompt: 'Greet me', voice: 'alloy' });`);
    const view = await pollStatus(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    const sent = JSON.parse(String(stub.calls[0]!.init!.body));
    expect(sent).toMatchObject({ model: 'openai/gpt-audio-mini', modalities: ['audio', 'text'], audio: { voice: 'alloy', format: 'pcm16' }, stream: true, messages: [{ role: 'user', content: 'Greet me' }] });
    const value = ((await mgr.result(runId)) as { value: { files: any[]; text: string } }).value;
    expect(value.text).toBe('Hello!');
    expect(value.files[0]).toMatchObject({ mimeType: 'audio/wav', bytes: 44 + PCM.length });
    const file = readFileSync(join((await mgr.workspacePath(runId))!, value.files[0].path));
    expect(file.toString('ascii', 0, 4)).toBe('RIFF');
    expect(file.readUInt32LE(24)).toBe(24000);
    expect(file.subarray(44).equals(PCM)).toBe(true);
    expect(view.usage?.costUSD).toBeCloseTo(0.0003, 12);
  });

  it('inputAudio: the workspace file goes as an input_audio part next to the prompt', async () => {
    const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32, 9)]);
    const { mgr, stub } = manager([spoken(WAV, 'one'), spoken(PCM, 'Reply')]);
    // the first call writes a real WAV into the workspace (its stream already carries a WAV)
    const runId = await startScript(mgr, `${META}
      const first = await generateAudio('reply', { prompt: 'say one', voice: 'alloy' });
      return await generateAudio('reply', { prompt: 'Answer this', voice: 'alloy', inputAudio: first.files[0].path });`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    const sent = JSON.parse(String(stub.calls[1]!.init!.body));
    expect(sent.messages[0].content).toEqual([
      { type: 'text', text: 'Answer this' },
      { type: 'input_audio', input_audio: { data: WAV.toString('base64'), format: 'wav' } },
    ]);
  });

  it('a plain prompt sends exactly the old request (no audio block, string content)', async () => {
    const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(40, 1)]);
    const { mgr, stub } = manager([spoken(MP3, 'x')]);
    const runId = await startScript(mgr, `${META}
      return await generateAudio('reply', { prompt: 'a jingle' });`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).toEqual({ model: 'openai/gpt-audio-mini', modalities: ['audio', 'text'], messages: [{ role: 'user', content: 'a jingle' }], stream: true, usage: { include: true } });
  });

  it('an inputAudio outside the workspace is refused before any call', async () => {
    const { mgr, stub } = manager([spoken(PCM, 'x')]);
    const runId = await startScript(mgr, `${META}
      try { await generateAudio('reply', { prompt: 'p', voice: 'alloy', inputAudio: '../x.wav' }); return 'no throw'; } catch (e) { return e.code; }`);
    expect((await pollStatus(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string }).value).toBe('IMAGE_PATH_REFUSED');
    expect(stub.calls).toHaveLength(0);
  });
});
