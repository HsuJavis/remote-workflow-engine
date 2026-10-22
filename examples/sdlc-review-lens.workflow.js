export const meta = {
  description: 'Three OSS models review the same target independently and read-only; returns each reviewer\'s RAW findings, unmerged and unjudged, for a local gate to evaluate.',
  phases: [{ title: 'review' }],
  params: {
    agents: {
      reviewer_gemini: { model: { type: 'string', default: 'openrouter/google/gemini-3.8-flash' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 300000 } },
      reviewer_glm: { model: { type: 'string', default: 'openrouter/z-ai/glm-5.3-flash' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 300000 } },
      reviewer_mimo: { model: { type: 'string', default: 'openrouter/xiaomi/mimo-v2.6-pro' }, effort: { type: 'enum', enum: ['low', 'medium', 'high'], default: 'medium' }, timeoutMs: { type: 'number', default: 300000 } },
    },
  },
};

// args: { target: string (required; what to review: paths/diff text/description), focus?: string }
const target = String(args.target ?? '').trim();
if (!target) return { error: 'ISSUE: args.target is required (what to review)' };
const focus = String(args.focus ?? '').trim();

const prompt =
  'You are an independent code/design reviewer. You may only read: use Read, Grep and Glob; you cannot modify anything.\n' +
  'Review target:\n"""' + target + '"""\n' +
  (focus ? 'Focus:\n"""' + focus + '"""\n' : '') +
  '\nList every concrete finding you have, one per item: severity (high/medium/low), location (file:line when known), ' +
  'the problem, and the evidence you actually read. Report only what you verified in the files; do not pad, ' +
  'do not soften, and do not rank other reviewers (you cannot see them). If you find nothing, say "no findings".';

phase('review');
const out = await parallel([
  () => agent('reviewer_gemini', { prompt: prompt, allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('reviewer_glm', { prompt: prompt, allowedTools: ['Read', 'Grep', 'Glob'] }),
  () => agent('reviewer_mimo', { prompt: prompt, allowedTools: ['Read', 'Grep', 'Glob'] }),
]);

const labels = ['reviewer_gemini', 'reviewer_glm', 'reviewer_mimo'];
return {
  target,
  reviewers: labels.map((label, i) => ({ label, ok: out[i] != null, findings: out[i] ?? null })),
};
