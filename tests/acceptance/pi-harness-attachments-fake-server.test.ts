// agent()'s attachments on the pi harness, against a recording fake OpenRouter. A REAL
// PiGatewayClient spawns a REAL pi child; only the provider's HTTP endpoint is fake. Pins that the
// child's before_provider_request extension puts every attachment, as OpenRouter content parts, on
// the first user message — on every request of the session (a tool-loop turn included) — and that
// the refusals fire before any child starts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiGatewayClient } from '../../src/gateway/pi-gateway-client.js';
import { loadAttachments } from '../../src/attachments.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(16, 2)]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16, 3)]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n');

function sse(res: import('node:http').ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

/** Request 1 calls the `structured` StructuredOutput tool when asked (a tool loop then needs no
 *  second request); otherwise every request answers in text. */
function startFake(): Promise<{ server: HttpServer; port: number; bodies: any[] }> {
  const bodies: any[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        bodies.push(body);
        const base = { id: `c${bodies.length}`, object: 'chat.completion.chunk', created: 1, model: 'm' };
        const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
        sse(res, [
          { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'I see a picture.' }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
        ]);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve({ server, port: typeof a === 'object' && a ? a.port : 0, bodies });
    });
  });
}

describe('pi harness — agent() attachments via a recording fake OpenRouter', () => {
  let fake: Awaited<ReturnType<typeof startFake>>;
  let ws: string;
  beforeAll(async () => {
    fake = await startFake();
    ws = mkdtempSync(join(tmpdir(), 'rwe-pi-attach-'));
    writeFileSync(join(ws, 'pic.png'), PNG);
    writeFileSync(join(ws, 'clip.wav'), WAV);
    writeFileSync(join(ws, 'movie.mp4'), MP4);
    writeFileSync(join(ws, 'report.pdf'), PDF);
  });
  afterAll(async () => {
    await new Promise((r) => fake.server.close(() => r(undefined)));
    rmSync(ws, { recursive: true, force: true });
  });
  const client = () => new PiGatewayClient({
    secretSource: { resolve: (n: string) => (n === 'OPENROUTER_API_KEY' ? 'fake-key-not-real' : undefined) },
    timeoutMs: 20_000, retries: 0, openrouterBaseUrl: `http://127.0.0.1:${fake.port}/api/v1`,
  } as never);
  const userContent = (b: any) => b.messages.find((m: any) => m.role === 'user').content;

  it('every attachment kind rides the first user message as an OpenRouter content part', async () => {
    fake.bodies.length = 0;
    const attachments = await loadAttachments(ws, 'look', ['pic.png', 'report.pdf', 'clip.wav', 'movie.mp4']);
    const result = await client().invoke({
      prompt: 'what is in these files?', opts: { model: 'openrouter/google/gemini-2.5-flash', allowedTools: [] },
      runId: 'att-1', agentId: 'att-a1', workspace: ws, attachments,
    });
    expect(result.ok).toBe(true);
    expect(fake.bodies).toHaveLength(1);
    expect(userContent(fake.bodies[0])).toEqual([
      { type: 'text', text: 'what is in these files?' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } },
      { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${PDF.toString('base64')}` } },
      { type: 'input_audio', input_audio: { data: WAV.toString('base64'), format: 'wav' } },
      { type: 'video_url', video_url: { url: `data:video/mp4;base64,${MP4.toString('base64')}` } },
    ]);
  }, 60_000);

  it('every request of the session carries them (a StructuredOutput reminder turn included)', async () => {
    fake.bodies.length = 0;
    const attachments = await loadAttachments(ws, 'look', ['pic.png']);
    await client().invoke({
      prompt: 'describe', opts: { model: 'openrouter/google/gemini-2.5-flash', allowedTools: [], schema: { type: 'object', properties: { what: { type: 'string' } }, required: ['what'] } },
      runId: 'att-2', agentId: 'att-a2', workspace: ws, attachments,
    });
    expect(fake.bodies.length).toBeGreaterThan(1); // the text-only fake triggers the reminder turns
    for (const b of fake.bodies) expect(JSON.stringify(userContent(b))).toContain(PNG.toString('base64'));
  }, 60_000);

  it('no attachments: the user message stays plain text', async () => {
    fake.bodies.length = 0;
    await client().invoke({ prompt: 'hi', opts: { model: 'openrouter/google/gemini-2.5-flash', allowedTools: [] }, runId: 'att-3', agentId: 'att-a3', workspace: ws });
    expect(userContent(fake.bodies[0])).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image_url' })]));
    expect(JSON.stringify(fake.bodies[0])).not.toContain('image_url');
  }, 60_000);

  it('refused before any request: attachments with keepSession, and non-image files for an ollama model', async () => {
    fake.bodies.length = 0;
    const audio = await loadAttachments(ws, 'look', ['clip.wav']);
    const kept = await client().invoke({ prompt: 'p', opts: { model: 'openrouter/google/gemini-2.5-flash', allowedTools: [], keepSession: true, label: 'k' }, runId: 'att-4', agentId: 'att-a4', workspace: ws, attachments: audio });
    expect(kept).toMatchObject({ ok: false, detail: expect.stringMatching(/^ATTACHMENT_UNSUPPORTED_BY_HARNESS: .*keepSession/) });
    const ollama = await client().invoke({ prompt: 'p', opts: { model: 'ollama/qwen2.5:7b', allowedTools: [] }, runId: 'att-5', agentId: 'att-a5', workspace: ws, attachments: audio });
    expect(ollama).toMatchObject({ ok: false, detail: expect.stringMatching(/^ATTACHMENT_UNSUPPORTED_BY_HARNESS: .*clip\.wav \(audio\)/) });
    expect(fake.bodies).toHaveLength(0);
  }, 60_000);
});
