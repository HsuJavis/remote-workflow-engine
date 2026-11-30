// agent()'s attachments through RunManager: the file a script names is read from the run
// workspace and reaches the gateway already typed (with the same bytes the resume key hashed),
// the dispatched opts keep the script's own paths, and a bad path reaches the script as a coded
// refusal before any dispatch. The workspace file is a real one, written earlier in the same run
// by a (stubbed) generateAudio() call.
import { describe, it, expect } from 'vitest';
import { RunManager } from '../../src/run-manager.js';
import { startScript } from '../helpers/workflow-fixtures.js';
import { makeStubFetch } from '../helpers/stub-fetch.js';
import type { GatewayClient } from '../../src/gateway/client.js';
import type { LoadedAttachment } from '../../src/attachments.js';

async function settle(mgr: RunManager, runId: string): Promise<any> {
  for (let i = 0; i < 300; i++) {
    const v = await mgr.status(runId);
    if (['completed', 'failed', 'stopped', 'suspended'].includes(v.status)) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  return mgr.status(runId);
}

const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32, 6)]);
function wavStream() {
  const chunks = [
    { id: 'g', choices: [{ index: 0, delta: { audio: { data: WAV.toString('base64') } } }] },
    { id: 'g', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { cost: 0.01 } },
  ];
  return { status: 200, headers: { 'content-type': 'text/event-stream' }, bodyBytes: new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n') };
}
const AGENT = `look: { model: { type: 'string', default: 'openrouter/google/gemini-2.5-flash' }, effort: { type: 'enum', enum: ['low'], default: 'low' }, timeoutMs: { type: 'number', default: 5000 } }`;
const AGENT_ONLY = `export const meta = { phases: [{ title: 'main' }], params: { agents: { ${AGENT} } } };\nphase('main');`;
const META = `export const meta = { phases: [{ title: 'main' }], params: {
  agents: { look: { model: { type: 'string', default: 'openrouter/google/gemini-2.5-flash' }, effort: { type: 'enum', enum: ['low'], default: 'low' }, timeoutMs: { type: 'number', default: 5000 } } },
  audio: { clip: { model: { type: 'string', default: 'openrouter/google/lyria-3-clip-preview' }, timeoutMs: { type: 'number', default: 5000 }, retries: { type: 'number', default: 0 } } },
} };
phase('main');`;

function manager() {
  const seen: { attachments?: LoadedAttachment[]; opts: unknown }[] = [];
  const gateway: GatewayClient = {
    invoke: async (req) => {
      seen.push({ attachments: (req as { attachments?: LoadedAttachment[] }).attachments, opts: req.opts });
      return { ok: true, provider: 'fake', model: 'm', tokens: { input: 1, output: 1 }, content: 'heard it' };
    },
  };
  const stub = makeStubFetch([wavStream()]);
  const mgr = new RunManager({ gateway, directDeps: { fetch: stub.fetch, resolveKey: () => 'sk-test', sleep: async () => {} } } as any);
  return { mgr, seen };
}

describe('agent() attachments', () => {
  it('the named workspace file reaches the gateway typed, and the opts keep the script paths', async () => {
    const { mgr, seen } = manager();
    const runId = await startScript(mgr, `${META}
      const a = await generateAudio('clip', { prompt: 'a beep' });
      return await agent('look', { prompt: 'what is this sound?', attachments: [a.files[0].path] });`);
    const view = await settle(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string }).value).toBe('heard it');
    expect(seen).toHaveLength(1);
    const [att] = seen[0]!.attachments!;
    expect(att).toMatchObject({ kind: 'audio', format: 'wav', mimeType: 'audio/wav', bytes: WAV.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(att!.data.equals(WAV)).toBe(true);
    expect((seen[0]!.opts as { attachments: string[] }).attachments).toEqual([att!.path]);
  });

  it('a path outside the workspace is refused IMAGE_PATH_REFUSED at the call — no dispatch', async () => {
    const { mgr, seen } = manager();
    const runId = await startScript(mgr, `${AGENT_ONLY}
      try { await agent('look', { prompt: 'x', attachments: ['../../etc/passwd'] }); return 'no throw'; } catch (e) { return e.code; }`);
    expect((await settle(mgr, runId)).status).toBe('completed');
    expect(((await mgr.result(runId)) as { value: string }).value).toBe('IMAGE_PATH_REFUSED');
    expect(seen).toHaveLength(0);
  });

  it('attachments is a locked key: a run_start override cannot set it', async () => {
    const { mgr } = manager();
    await expect(startScript(mgr, `${AGENT_ONLY}
      return await agent('look', { prompt: 'x' });`, {}, { attachments: ['a.png'] })).rejects.toMatchObject({ code: 'PARAM_LOCKED' });
  });
});
