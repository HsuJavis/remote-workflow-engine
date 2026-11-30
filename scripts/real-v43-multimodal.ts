// Real-tier check for the multimodal primitives and agent() attachments: ONE run against the real
// OpenRouter API with the cheapest model of each kind (about $0.03 in total). Not part of the test
// suite — run by hand:
//   RWE_SECRET_OPENROUTER_API_KEY=... TMPDIR=<short dir> npx tsx scripts/real-v43-multimodal.ts
// The key is read from that environment variable only and never printed.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunManager } from '../src/run-manager.js';
import { PiGatewayClient } from '../src/gateway/pi-gateway-client.js';
import { defaultDirectDeps } from '../src/direct-models/call.js';
import { startScript } from '../tests/helpers/workflow-fixtures.js';

if (!process.env['RWE_SECRET_OPENROUTER_API_KEY']) {
  console.error('set RWE_SECRET_OPENROUTER_API_KEY');
  process.exit(2);
}
const secretSource = { resolve: (n: string) => (n === 'OPENROUTER_API_KEY' ? process.env['RWE_SECRET_OPENROUTER_API_KEY'] : undefined) };
const spec = (model: string, timeoutMs: number, retries = 0) =>
  `{ model: { type: 'string', default: 'openrouter/${model}' }, timeoutMs: { type: 'number', default: ${timeoutMs} }, retries: { type: 'number', default: ${retries} } }`;

const SCRIPT = `export const meta = { phases: [{ title: 'main' }], params: {
  agents: { listen: { model: { type: 'string', default: 'openrouter/google/gemini-2.5-flash' }, effort: { type: 'enum', enum: ['low'], default: 'low' }, timeoutMs: { type: 'number', default: 180000 } } },
  embeddings: { vec: ${spec('perplexity/pplx-embed-v1-0.6b', 60000, 1)} },
  rerank: { rank: ${spec('cohere/rerank-v3.5', 60000, 1)} },
  speech: { say: ${spec('hexgrad/kokoro-82m', 120000)} },
  transcriptions: { hear: ${spec('openai/whisper-large-v3-turbo', 120000, 1)} },
  audio: { chat: ${spec('openai/gpt-audio-mini', 120000)} },
  videos: { clip: ${spec('tbc/mischief-1', 600000)} },
} };
phase('main');
const out = {};
const step = async (name, f) => { try { out[name] = await f(); } catch (e) { out[name] = { error: e.code ?? 'ERR', message: String(e.message).slice(0, 300) }; } };
await step('embed', async () => { const r = await embed('vec', { input: ['a cat on a mat', 'stock market news'] }); return { n: r.vectors.length, dimensions: r.dimensions }; });
await step('rerank', () => rerank('rank', { query: 'pets', documents: ['quarterly earnings', 'my dog loves walks', 'tax law'], topN: 2 }));
await step('speech', () => generateSpeech('say', { text: 'The quick brown fox jumps over the lazy dog.', voice: 'af_heart' }));
await step('transcribe', async () => out.speech?.files ? transcribe('hear', { audio: out.speech.files[0].path, language: 'en' }) : 'skipped');
await step('audioChat', () => generateAudio('chat', { prompt: 'Say hello in one short sentence.', voice: 'alloy' }));
await step('video', () => generateVideo('clip', { prompt: 'a paper boat drifting on a calm pond, morning light', duration: 3, resolution: '480p' }));
const files = [out.speech?.files?.[0]?.path, out.video?.files?.[0]?.path].filter(Boolean);
await step('agentAttachments', () => files.length ? agent('listen', { prompt: 'For each attached file, say in one short line what it contains (speech: quote the words; video: describe the scene).', attachments: files }) : 'skipped');
return out;`;

const root = mkdtempSync(join(tmpdir(), 'rwe-real-v43-'));
const gateway = new PiGatewayClient({ secretSource, timeoutMs: 240_000, retries: 0, confinement: { workRoot: root } } as never);
const mgr = new RunManager({ workRoot: root, gateway, directDeps: defaultDirectDeps(secretSource as never) } as never);
const t0 = Date.now();
const runId = await startScript(mgr, SCRIPT);
let view = await mgr.status(runId);
while (['running', 'queued', 'pending'].includes(view.status)) {
  await new Promise((r) => setTimeout(r, 2000));
  view = await mgr.status(runId);
}
const result = await mgr.result(runId);
console.log(JSON.stringify({
  status: view.status,
  seconds: Math.round((Date.now() - t0) / 1000),
  costUSD: view.usage?.costUSD,
  unpricedCalls: view.usage?.unpricedCalls,
  calls: (view.agents ?? []).map((a: any) => ({ kind: a.kind ?? 'agent', label: a.label, state: a.state, costUSD: a.costUSD, unpriced: a.unpriced, fail: a.failReason, detail: typeof a.detail === 'string' ? a.detail.slice(0, 200) : undefined })),
  result: (result as { value?: unknown }).value ?? result,
  workspace: await mgr.workspacePath(runId),
}, null, 2));
process.exit(0);
