// agent()'s `attachments`: sniffing and refusals (attachments.ts), the pi payload rewrite
// (withAttachmentParts), and the SDK gateway's prompt (one streamed user message with image /
// document blocks; audio/video refused, never dropped).
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAttachments, sniffAttachment, openAiContentPart, type LoadedAttachment } from '../../src/attachments.js';
import { withAttachmentParts } from '../../src/gateway/pi-child/session-runner.js';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n');
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(16, 2)]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16, 3)]);
const M4A = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(16, 4)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(16, 5)]);

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function ws(files: Record<string, Buffer>): string {
  const d = mkdtempSync(join(tmpdir(), 'rwe-attach-'));
  dirs.push(d);
  for (const [n, b] of Object.entries(files)) writeFileSync(join(d, n), b);
  return d;
}

describe('sniffAttachment', () => {
  it('types each file by its bytes', () => {
    expect(sniffAttachment(PNG)).toMatchObject({ kind: 'image', mimeType: 'image/png' });
    expect(sniffAttachment(PDF)).toMatchObject({ kind: 'pdf', mimeType: 'application/pdf' });
    expect(sniffAttachment(WAV)).toMatchObject({ kind: 'audio', format: 'wav' });
    expect(sniffAttachment(M4A)).toMatchObject({ kind: 'audio', format: 'm4a' });
    expect(sniffAttachment(MP4)).toMatchObject({ kind: 'video', mimeType: 'video/mp4' });
    expect(sniffAttachment(WEBM)).toMatchObject({ kind: 'video', mimeType: 'video/webm' });
    expect(sniffAttachment(Buffer.from('plain text'))).toBeNull();
  });
});

describe('loadAttachments', () => {
  it('reads every file with its kind and content hash', async () => {
    const root = ws({ 'a.png': PNG, 'doc.pdf': PDF });
    const got = await loadAttachments(root, 'look', ['a.png', 'doc.pdf']);
    expect(got.map((a) => [a.path, a.kind, a.bytes])).toEqual([['a.png', 'image', PNG.length], ['doc.pdf', 'pdf', PDF.length]]);
    expect(got[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a bad list, an escaping path, a missing file and an unknown type', async () => {
    const root = ws({ 'notes.txt': Buffer.from('hello') });
    await expect(loadAttachments(root, 'look', [])).rejects.toMatchObject({ code: 'PRIMITIVE_INPUT_INVALID' });
    await expect(loadAttachments(root, 'look', 'a.png')).rejects.toMatchObject({ code: 'PRIMITIVE_INPUT_INVALID' });
    await expect(loadAttachments(root, 'look', Array(9).fill('x'))).rejects.toMatchObject({ code: 'PRIMITIVE_INPUT_INVALID' });
    await expect(loadAttachments(root, 'look', ['../etc/passwd'])).rejects.toMatchObject({ code: 'IMAGE_PATH_REFUSED', detail: { reason: 'escape' } });
    await expect(loadAttachments(root, 'look', ['missing.png'])).rejects.toMatchObject({ code: 'IMAGE_PATH_REFUSED', detail: { reason: 'not_regular' } });
    await expect(loadAttachments(root, 'look', ['notes.txt'])).rejects.toMatchObject({ code: 'IMAGE_PATH_REFUSED', detail: { reason: 'unsupported_type' } });
  });
});

describe('pi: withAttachmentParts', () => {
  const att = (kind: LoadedAttachment['kind'], data: Buffer, extra: Partial<LoadedAttachment> = {}): LoadedAttachment =>
    ({ path: `f.${kind}`, kind, mimeType: sniffAttachment(data)!.mimeType, bytes: data.length, sha256: 'x', data, ...extra });

  it('appends the OpenRouter content parts to the first user message only', () => {
    const parts = [att('image', PNG), att('pdf', PDF, { path: 'docs/r.pdf' }), att('audio', WAV, { format: 'wav' }), att('video', MP4)].map(openAiContentPart);
    const payload = { model: 'm', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'look at these' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }] };
    const out = withAttachmentParts(payload, parts) as typeof payload & { messages: any[] };
    expect(out.messages[1].content).toEqual([
      { type: 'text', text: 'look at these' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } },
      { type: 'file', file: { filename: 'r.pdf', file_data: `data:application/pdf;base64,${PDF.toString('base64')}` } },
      { type: 'input_audio', input_audio: { data: WAV.toString('base64'), format: 'wav' } },
      { type: 'video_url', video_url: { url: `data:video/mp4;base64,${MP4.toString('base64')}` } },
    ]);
    expect(out.messages[3].content).toBe('again');
    expect(payload.messages[1]!.content).toBe('look at these'); // the input payload is not mutated
  });

  it('leaves a payload it does not understand alone', () => {
    expect(withAttachmentParts({ input: 'x' }, [{ type: 'x' }])).toBeUndefined();
    expect(withAttachmentParts({ messages: [] }, [{ type: 'x' }])).toBeUndefined();
  });
});

describe('SDK gateway attachments', () => {
  beforeEach(() => queryMock.mockReset());
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  async function invoke(attachments: LoadedAttachment[]) {
    queryMock.mockImplementation(() => (async function* () { yield { type: 'result', subtype: 'success', is_error: false, result: 'seen', usage }; })());
    const { ClaudeAgentSdkGatewayClient } = await import('../../src/gateway/claude-agent-sdk-client.js');
    const client = new ClaudeAgentSdkGatewayClient({ baseUrl: 'http://127.0.0.1:4000', confinementPosture: 'unconfined' } as any);
    return client.invoke({ prompt: 'describe', opts: { allowedTools: [] }, runId: 'r', agentId: 'a', workspace: '/var/lib/rwe-data/workflows/wf/runs/r', attachments });
  }

  it('images and PDFs go as one streamed user message: the text, then base64 blocks', async () => {
    const root = ws({ 'a.png': PNG, 'r.pdf': PDF });
    const result = await invoke(await loadAttachments(root, 'look', ['a.png', 'r.pdf']));
    expect(result.ok).toBe(true);
    const prompt = queryMock.mock.calls[0]![0].prompt as AsyncIterable<any>;
    expect(typeof prompt).not.toBe('string');
    const msgs: any[] = [];
    for await (const m of prompt) msgs.push(m);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ type: 'user', parent_tool_use_id: null });
    expect(msgs[0].message.content).toEqual([
      { type: 'text', text: 'describe' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF.toString('base64') } },
    ]);
  });

  it('no attachments: the prompt stays a plain string', async () => {
    await invoke([]);
    expect(queryMock.mock.calls[0]![0].prompt).toBe('describe');
  });

  it('audio or video is refused ATTACHMENT_UNSUPPORTED_BY_HARNESS before any session starts', async () => {
    const root = ws({ 'v.mp4': MP4 });
    const result = await invoke(await loadAttachments(root, 'look', ['v.mp4']));
    expect(result).toMatchObject({ ok: false, reason: 'terminal', detail: expect.stringMatching(/^ATTACHMENT_UNSUPPORTED_BY_HARNESS: .*v\.mp4 \(video\)/) });
    expect(queryMock).not.toHaveBeenCalled();
  });
});
