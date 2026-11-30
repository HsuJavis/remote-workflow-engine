// The primitives added after generateAudio() (embed, rerank, transcribe, generateSpeech,
// generateVideo) took names a script may already use for its own helpers. A script that binds one
// of those names itself keeps it: it registers, runs its own helper, and is never asked for a
// primitive declaration. Without its own binding the name is the primitive and every rule holds.
import { describe, it, expect } from 'vitest';
import { RunManager } from '../../src/run-manager.js';
import { startScript } from '../helpers/workflow-fixtures.js';
import { scriptBindings } from '../../src/script-bindings.js';

async function settle(mgr: RunManager, runId: string): Promise<any> {
  for (let i = 0; i < 300; i++) {
    const v = await mgr.status(runId);
    if (['completed', 'failed', 'stopped', 'suspended'].includes(v.status)) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  return mgr.status(runId);
}

describe('a script helper named like a newer primitive', () => {
  it.each([
    ['const', `const embed = (s) => s.trim();\nreturn embed(' x ');`, 'x'],
    ['let + map', `let rerank = (xs) => xs.slice().sort();\nreturn ['b', 'a'].map((x) => x).concat(rerank(['d', 'c']));`, ['b', 'a', 'c', 'd']],
    ['parameter', `const f = (transcribe) => transcribe('x');\nreturn f((s) => s + '!');`, 'x!'],
    ['passed by reference', `const generateSpeech = (t) => t.toUpperCase();\nreturn ['a', 'b'].map(generateSpeech);`, ['A', 'B']],
    ['destructured', `const { generateVideo } = { generateVideo: () => 'mine' };\nreturn generateVideo();`, 'mine'],
  ])('%s: registers and runs the script\'s own helper', async (_n, body, expected) => {
    const mgr = new RunManager({});
    const runId = await startScript(mgr, `export const meta = { phases: [] };\n${body}`);
    const view = await settle(mgr, runId);
    expect(view.status, JSON.stringify(view.error ?? null)).toBe('completed');
    expect(((await mgr.result(runId)) as { value: unknown }).value).toEqual(expected);
  });

  it('without its own binding the name is the primitive: an undeclared call is refused at registration', async () => {
    const mgr = new RunManager({});
    await expect(startScript(mgr, `export const meta = { phases: [] };\nreturn await embed('vec', { input: 'x' });`)).rejects.toMatchObject({ code: 'EMBEDDING_UNDECLARED' });
  });

  it('without its own binding, a non-call reference to the primitive is still refused', async () => {
    const mgr = new RunManager({});
    await expect(startScript(mgr, `export const meta = { phases: [] };\nreturn ['a'].map(embed);`)).rejects.toMatchObject({ code: 'SCRIPT_INVALID' });
  });

  it('the older primitives keep their rule: a script may not rebind decide', async () => {
    const mgr = new RunManager({});
    await expect(startScript(mgr, `export const meta = { phases: [] };\nconst decide = (x) => x;\nreturn ['a'].map(decide);`)).rejects.toBeDefined();
  });

  it('scriptBindings collects declarations, parameters, catch params and patterns', () => {
    const b = scriptBindings(`export const meta = {};\nconst a = 1; let { b, c: [d] } = x; const f = (e, ...g) => 0;\ntry {} catch (h) {}\nclass K {}\nreturn a;`);
    for (const n of ['meta', 'a', 'b', 'd', 'f', 'e', 'g', 'h', 'K']) expect(b.has(n)).toBe(true);
    expect(b.has('c')).toBe(false); // a property key, not a binding
    expect(scriptBindings('this is not javascript (').size).toBe(0);
  });
});
