export const meta = {
  description: 'Three vendors x two slices review a target read-only; each agent has an explicit file list and a tool-call cap, so one timeout loses only that slice. Returns every agent\'s RAW findings, unmerged and unjudged, for a local gate to evaluate.',
  phases: [{ title: 'review' }],
  params: {
    agents: {
      glm_a: { model: { type: 'string', default: 'openrouter/z-ai/glm-5.3-flash' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 420000 } },
      glm_b: { model: { type: 'string', default: 'openrouter/z-ai/glm-5.3-flash' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 420000 } },
      luna_a: { model: { type: 'string', default: 'openrouter/openai/gpt-6-luna' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 420000 } },
      luna_b: { model: { type: 'string', default: 'openrouter/openai/gpt-6-luna' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 420000 } },
      deepseek_a: { model: { type: 'string', default: 'openrouter/deepseek/deepseek-v4.1-flash' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 420000 } },
      deepseek_b: { model: { type: 'string', default: 'openrouter/deepseek/deepseek-v4.1-flash' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 420000 } },
    },
  },
};

// args: { target: string (what is reviewed, context), sliceA: string (file list), sliceB: string (file list), focus?: string, maxCalls?: number }
const target = String(args.target ?? '').trim();
const slice = { a: String(args.sliceA ?? '').trim(), b: String(args.sliceB ?? '').trim() };
if (!target || !slice.a || !slice.b) return { error: 'ISSUE: args.target, args.sliceA and args.sliceB are required' };
const focus = String(args.focus ?? '').trim();
const maxCalls = Number.isInteger(args.maxCalls) && args.maxCalls > 0 && args.maxCalls <= 60 ? args.maxCalls : 20;

const P = (s) =>
  'You are an independent code/design reviewer. You may only read (Read, Grep, Glob); you cannot modify anything.\n' +
  'Context:\n"""' + target + '"""\n' +
  'Your slice — read ONLY these files:\n"""' + slice[s] + '"""\n' +
  (focus ? 'Focus:\n"""' + focus + '"""\n' : '') +
  '\nHARD LIMIT: at most ' + maxCalls + ' tool calls. Then stop reading and answer. A short answer is far better than none.\n' +
  'List each concrete finding: severity (high/medium/low), file:line, the problem, and the evidence you read. ' +
  'Report only what you verified; do not pad. If you find nothing, say "no findings".';

phase('review');
const out = await parallel([
  () => agent('glm_a', { prompt: P('a'), allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('glm_b', { prompt: P('b'), allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('luna_a', { prompt: P('a'), allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('luna_b', { prompt: P('b'), allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('deepseek_a', { prompt: P('a'), allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('deepseek_b', { prompt: P('b'), allowedTools: ['Read', 'Grep', 'Glob'] }),
]);

const labels = ['glm_a', 'glm_b', 'luna_a', 'luna_b', 'deepseek_a', 'deepseek_b'];
return {
  target,
  reviewers: labels.map((label, i) => ({ label, ok: out[i] != null && String(out[i]).trim() !== '', findings: out[i] ?? null })),
};
