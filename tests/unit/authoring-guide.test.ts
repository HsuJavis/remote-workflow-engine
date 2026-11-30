// UT-159 (DES-157, v24): buildAuthoringGuide(inputs) — pure over resolved ServerConfig ceilings;
// GUIDE_EXAMPLES; every ERROR_CATALOG-key-shaped token traced, every tool name real, no model
// alias in any example script. Written test-first (Gate 5, RED) — src/authoring-guide.ts does
// not exist yet.
import { describe, it, expect } from 'vitest';
import { buildAuthoringGuide, GUIDE_EXAMPLES, EXAMPLE_MODEL, EXAMPLE_DECISION_MODEL, EXAMPLE_IMAGE_MODEL } from '../../src/authoring-guide.js';
import { SHAPES, EDGE_FORMS } from '../../src/check-mermaid.js';
// v37 owner ruling on DES-258 (ARCH-181, ADR-083 posture C): the load-bearing correction test
// below calls the REAL boot probe against THIS host, same precedent as UT-323b.
import { probeConfinement } from '../../src/gateway/confinement-probe.js';
// issue #89: cross-checks against the SAME constants/catalog the guide is supposed to render from
// (never a second hand-typed copy in the test itself).
import { LOCKED_KEYS } from '../../src/params/contract.js';
import { ERROR_CATALOG } from '../../src/errors.js';
import { TOOL_SPECS } from '../../src/tool-specs.js';
import type { ScheduleStatus } from '../../src/scheduler.js';
import type { WebhookView } from '../../src/webhook-registry.js';

const CEILINGS = { maxTimeoutMs: 600000, maxAppendPromptBytes: 1024, maxEffort: 'high' as const, runConcurrency: 24 };

// issue #89: bounds a "## <title>" section to its OWN text (never bleeding into every later
// section) — the same slicing convention `toolSurfaceSection` (below) already uses, extracted so
// the new item 1/2/5 assertions cannot pass by accident against unrelated later prose.
function sectionOf(text: string, title: string): string {
  const start = text.indexOf(title);
  expect(start, `section "${title}" not found`).toBeGreaterThanOrEqual(0);
  const next = text.indexOf('\n## ', start + 1);
  return text.slice(start, next === -1 ? text.length : next);
}

describe('buildAuthoringGuide (UT-159, DES-157)', () => {
  it('a FAKE ceiling appears verbatim in the text (proves interpolation, not a hard-coded 600000)', () => {
    const text = buildAuthoringGuide({ maxTimeoutMs: 12345, maxAppendPromptBytes: 999, maxEffort: 'medium', runConcurrency: 24 });
    expect(text).toMatch(/12345/);
  });

  it('at least ten GUIDE_EXAMPLES, each with title/script/mermaid/expectRegister', () => {
    expect(GUIDE_EXAMPLES.length).toBeGreaterThanOrEqual(10);
    for (const ex of GUIDE_EXAMPLES as Array<{ title: string; script: string; mermaid: string; expectRegister: string }>) {
      expect(ex.title).toBeTruthy();
      expect(ex.script).toBeTruthy();
      expect(ex.mermaid).toBeTruthy();
      expect(ex.expectRegister).toBe('ok');
    }
  });

  // 2026-09-26 (alias mechanism removed, owner decisions 1/2): rewritten from "no example script
  // contains a hard-coded model alias literal" — every example now DELIBERATELY hard-codes the SAME
  // static full ref (`EXAMPLE_MODEL`), which is the whole point (a deployment-independent, always-
  // valid static-table id, never a per-deployment alias name). The successor property: every example
  // that declares a model uses EXACTLY that one ref, never a different hard-coded alternative.
  //
  // v40 Gate 6 ruling R-21: extended, not weakened — each KIND of example pins to its OWN single
  // constant. A chat example (agents) declares EXAMPLE_MODEL; a decide() example declares
  // EXAMPLE_DECISION_MODEL in its `decisions` block; a generateImage() example declares
  // EXAMPLE_IMAGE_MODEL in its `images` block. Every `model:` default in every example is one of the
  // three constants and nothing else.
  it('every example script pins each model kind to its single constant: chat → EXAMPLE_MODEL, decide → EXAMPLE_DECISION_MODEL, image → EXAMPLE_IMAGE_MODEL', () => {
    expect(EXAMPLE_MODEL).toMatch(/^anthropic\//);
    expect(EXAMPLE_DECISION_MODEL).toMatch(/^openrouter\//);
    expect(EXAMPLE_IMAGE_MODEL).toMatch(/^openrouter\//);
    const ALLOWED = new Set([EXAMPLE_MODEL, EXAMPLE_DECISION_MODEL, EXAMPLE_IMAGE_MODEL]);
    const otherModelLiterals = /sonnet-5|opus|gpt-4/; // EXAMPLE_MODEL itself contains "haiku"
    let decideSeen = 0;
    let imageSeen = 0;
    for (const ex of GUIDE_EXAMPLES as Array<{ title: string; script: string }>) {
      expect(ex.script).not.toMatch(otherModelLiterals);
      // every declared model default in the example is one of the three constants
      for (const m of ex.script.matchAll(/model:\s*\{[^}]*default:\s*'([^']+)'/g)) {
        expect(ALLOWED.has(m[1]!), `${ex.title}: model default '${m[1]}' is not one of the example constants`).toBe(true);
      }
      const usesDecide = /\bdecide\(/.test(ex.script);
      const usesImage = /\bgenerateImage\(/.test(ex.script);
      if (usesDecide) {
        decideSeen++;
        const block = ex.script.slice(ex.script.indexOf('decisions:'));
        expect(block, `${ex.title}: decisions block`).toContain(`default: '${EXAMPLE_DECISION_MODEL}'`);
        expect(ex.script, `${ex.title}: decide example must not use the image constant`).not.toContain(EXAMPLE_IMAGE_MODEL);
      }
      if (usesImage) {
        imageSeen++;
        const block = ex.script.slice(ex.script.indexOf('images:'));
        expect(block, `${ex.title}: images block`).toContain(`default: '${EXAMPLE_IMAGE_MODEL}'`);
        expect(ex.script, `${ex.title}: image example must not use the decision constant`).not.toContain(EXAMPLE_DECISION_MODEL);
      }
      if (!usesDecide && !usesImage && ex.script.includes('model:')) {
        expect(ex.script, `${ex.title}: chat example`).toContain(EXAMPLE_MODEL);
        expect(ex.script).not.toContain(EXAMPLE_DECISION_MODEL);
        expect(ex.script).not.toContain(EXAMPLE_IMAGE_MODEL);
      }
    }
    expect(decideSeen, 'at least one decide() guide example').toBeGreaterThan(0);
    expect(imageSeen, 'at least one generateImage() guide example').toBeGreaterThan(0);
  });

  it('the guide names the one-level nesting limit and the flatten instruction', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/one.level/i);
    expect(text).toMatch(/flatten/i);
  });

  it('the guide states LEGACY_REREGISTER and what to do', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/LEGACY_REREGISTER/);
  });

  // v35 (item 7 of the Gate 8 return, REQ-206): the guide used to teach the retired v21 rule — "a
  // declared args default is refused: advertised but never applied" — while `tool-specs.ts`'s own
  // `run_start.args` description (asserted by tests/unit/tool-specs.test.ts's
  // "states {} on omission and that a declared default is applied") says defaults ARE applied. A
  // self-contradicting advertised surface between the human guide and the tool schema is exactly
  // the defect class REQ-202/REQ-209 exist to prevent. Written test-first for THIS assertion (the
  // sentence itself was already fixed by the implementer; no test forced it until now).
  //
  // Red reason (measured): before this test existed, nothing in the suite read this sentence at
  // all — a regression back to the retired wording would pass every other test in this file.
  it('the guide states a declared meta.params.args default IS applied on omission (matches tool-specs.ts, never the retired "advertised but never applied" claim)', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = text.slice(text.indexOf('`meta.params.args` declares'));
    expect(section).toMatch(/A declared `\.default` fills in the key when the caller omits it/);
    expect(section).not.toMatch(/never applied/i);
  });

  // v25 (DES-168, REQ-120, issue #61): the limit an author had NO way to learn. The owner's 3-wide
  // parallel() ran 2 branches in production and the guide said nothing about budget, fan-out width,
  // or their interaction — REQ-120 makes teaching it acceptance, not a nicety.
  it("the guide teaches how wide a parallel() really runs, from THIS deployment's resolved cap", () => {
    const text = buildAuthoringGuide({ ...CEILINGS, runConcurrency: 77 });
    const section = text.slice(text.indexOf('Budget, concurrency'));
    expect(section).toMatch(/77/); // interpolated, never a hard-coded 24
    expect(section).toMatch(/runConcurrency/);
    expect(section).toMatch(/queue/i); // past the cap calls QUEUE — a fan-out is slower, not truncated
    expect(buildAuthoringGuide(CEILINGS)).not.toMatch(/\b77\b/);
  });

  it('the guide states the honest budget contract: a stop signal, with a bounded overshoot', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = text.slice(text.indexOf('Budget, concurrency'));
    expect(section).toMatch(/not a hard ceiling/i);
    expect(section).toMatch(/overshoot/i);
    expect(section).toMatch(/BUDGET_EXCEEDED/);
    expect(section).toMatch(/unbounded/); // omitted/null budget
    // …and that an engine refusal is NOT the author's own thunk throwing (the #61 conflation).
    expect(section).toMatch(/refused/);
    expect(section).toMatch(/null/);
  });
});

// v24 Gate 7.5 (D-12, REQ-117): the cold subject's FIRST registration was refused
// `PARAM_CONTRACT_INVALID: default not a known alias: claude-haiku-4-5-20251001` — it took a model
// id from `models_list` because nothing on the tool surface said which alias names this deployment
// accepts. The guide's own "Engine ceilings (this deployment)" section rendered the three numeric
// ceilings and not the alias table, no tool schema listed them, and `models_list` lists catalog
// models, not aliases. Per REQ-117's own rule ("write it right the first time; if not, the
// documentation is at fault"), that is a documentation defect.
// 2026-09-26 (alias mechanism removed, owner decisions 1/2/6): rewritten from "the accepted model
// aliases are ON the surface" — there is no more resolved alias table for the guide to interpolate.
// The rule is now static text (identical on every deployment): a full <provider>/<model-id> ref,
// required at registration, no aliases, no bare names.
describe('the full-ref model rule is ON the surface (UT-159 v24, D-12, REQ-117 — 2026-09-26 rewrite)', () => {
  it("the ceilings section states the full-ref rule and the three providers, identically on every deployment", () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = text.slice(text.indexOf('Engine ceilings (this deployment)'));
    expect(section).toMatch(/<provider>\/<model-id>/);
    expect(section).toMatch(/anthropic/);
    expect(section).toMatch(/openrouter/);
    expect(section).toMatch(/ollama/);
    // Static — a different deployment's ceilings still render the SAME model-ref rule sentence.
    // Sliced to the rule's OWN known end anchor, not "to the end of the document" — later sections
    // legitimately DO vary with the ceilings (e.g. the numeric maxTimeoutMs itself), so a slice with
    // no end bound would false-red on exactly the kind of faithful implementation this pins.
    const START = 'A declared `model.default`';
    const END_ANCHOR = 'own bound `.default`).';
    function ruleSentence(t: string): string {
      const start = t.indexOf(START);
      expect(start, 'model-ref rule sentence not found').toBeGreaterThanOrEqual(0);
      const end = t.indexOf(END_ANCHOR, start);
      expect(end, 'model-ref rule sentence end anchor not found').toBeGreaterThanOrEqual(0);
      return t.slice(start, end + END_ANCHOR.length);
    }
    expect(ruleSentence(buildAuthoringGuide({ ...CEILINGS, maxTimeoutMs: 12345 }))).toBe(ruleSentence(text));
  });

  it('the rule names UNKNOWN_MODEL and models_list, so a reader knows what to put in `model.default` and where to find a valid one', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/model\.default/);
    expect(text).toMatch(/UNKNOWN_MODEL/);
    expect(text).toMatch(/models_list/);
  });
});

// v24 Gate 7.5 (D-4, REQ-116/REQ-112): the guide taught THREE node shapes while `checkMermaid`
// accepts FIVE (both extras registered live), and never mentioned the `<br/>` value triple, the
// one-edge-per-line rule (`COLLAPSED_EDGE`) or dashed = skipped. A guide that teaches less than the
// engine accepts makes an author believe they cannot draw what they can draw. The vocabulary is
// interpolated from `check-mermaid.ts`'s own SHAPES/EDGE_FORMS — the modules' comments already say
// this file should read them rather than re-type the grammar.
describe('the diagram section teaches the COMPLETE checkMermaid vocabulary (UT-159 v24, D-4)', () => {
  const text = () => buildAuthoringGuide(CEILINGS);

  it('every one of the five node shapes appears, by token pair', () => {
    for (const shape of SHAPES) {
      expect(text(), `shape ${shape.name} is accepted by checkMermaid but missing from the guide`).toContain(`${shape.open}…${shape.close}`);
    }
  });

  it('every one of the three edge forms appears', () => {
    for (const edge of EDGE_FORMS) expect(text()).toContain(edge.token);
  });

  it('the `<br/>` value triple, its separator and its units are stated', () => {
    expect(text()).toContain('<br/>');
    expect(text()).toContain(' · ');
    expect(text()).toMatch(/VALUE_MISMATCH/);
  });

  it('the one-edge-per-line rule is stated with the code it is refused under', () => {
    expect(text()).toMatch(/COLLAPSED_EDGE/);
  });

  it('the dashed edge is explained as a skipped path, not just listed', () => {
    expect(text()).toMatch(/skip/i);
  });
});

// v24 adjudication #6 F-4: the guide's EXAMPLES must obey the guide's own shape TABLE. The
// "non-agent aggregation" example drew its aggregation as `aggregate["…"]` — the rectangle, which
// `SHAPES` declares to be the "nested workflow() black box" — while the very table printed a few
// sections above says `{{"…"}}` is the non-agent aggregation shape. `checkMermaid` accepts either
// (both are free-text, both excluded from the label diff), so nothing in the engine could catch it;
// the cost is a cold model reading one document that contradicts itself, and this guide is the
// ONLY document REQ-117's subject ever reads.
//
// The invariant asserted is the table's own semantic, read from SHAPES rather than re-typed: a
// rectangle node is the black-box stand-in for a `workflow()` call, so it may appear in an example
// only when that example's script actually calls `workflow(`.
describe("the guide's examples use the shapes the guide's own table declares (UT-159 v24, F-4)", () => {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** Classify one diagram node line against SHAPES — the longest matching `open` token wins, which
   *  is `checkMermaid`'s own precedence (`{{"` before `{"`, `(["` before `["`). */
  function shapeOf(line: string): string | null {
    const hits = SHAPES.filter((s) => new RegExp(`^\\w+${esc(s.open)}.*${esc(s.close)}$`).test(line));
    if (hits.length === 0) return null;
    return hits.reduce((a, b) => (b.open.length > a.open.length ? b : a)).name;
  }

  const nodeLines = (mermaid: string) =>
    mermaid.split('\n').map((l) => l.trim())
      .filter((l) => l !== '' && !/^(graph|flowchart)\s/.test(l) && !/<-->|-\.->|-->/.test(l) && !/^subgraph\s/.test(l) && l !== 'end');

  it('the classifier itself agrees with SHAPES (guards the assertion below from silently matching nothing)', () => {
    expect(shapeOf('a(["writer"])')).toBe('stadium');
    expect(shapeOf('a["free text"]')).toBe('rectangle');
    expect(shapeOf('a{{"agg"}}')).toBe('aggregation');
    expect(shapeOf('a{"cond"}')).toBe('diamond');
    expect(shapeOf('a[/"trigger"/]')).toBe('trapezoid');
  });

  it.each(GUIDE_EXAMPLES as Array<{ title: string; script: string; mermaid: string }>)(
    'every node in "%s" is a shape SHAPES declares, and a rectangle only stands in for a workflow() call',
    (ex) => {
      const lines = nodeLines(ex.mermaid);
      for (const line of lines) {
        const shape = shapeOf(line);
        expect(shape, `"${ex.title}": node line \`${line}\` matches none of the five declared shapes`).not.toBeNull();
        if (shape === 'rectangle') {
          expect(
            ex.script.includes('workflow('),
            `"${ex.title}": \`${line}\` uses the rectangle, which SHAPES reserves for the ` +
              `"nested workflow() black box", but this example's script never calls workflow() — ` +
              `the guide is contradicting its own shape table`,
          ).toBe(true);
        }
      }
    },
  );
});

// UT-166 (v25, issue #55, adjudication #9 I-1.3): the guide has to TEACH the per-agent tool
// surface, and the lesson that goes with it.
//
// Two separate failures met in the v24 tmux experiment. (a) The capability — an empty tool surface
// per agent — has shipped since v21 under the name `allowedTools`, and no author-facing surface
// named it: not the guide, not `AgentOpts`, not the locked-key list (which said `tools`). (b) The
// knowledge — a small model handed Write/Edit/Bash will answer with a tool-call envelope instead of
// prose — the cold subject had to derive on its own, from a failing run, in the dark. REQ-117's
// standing rule is that a thing a cold model had to derive belongs on the surface, so the next one
// does not derive it again.
//
// RED before the fix: `buildAuthoringGuide()` contained neither the word `allowedTools` nor any
// mention of tool surfaces at all.
describe('the guide teaches the per-agent tool surface and why to empty it (UT-166, #55)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('names the option an author can actually write', () => {
    expect(text).toMatch(/allowedTools/);
  });

  it('shows the empty surface — the exact spelling that fixes the prose-only case', () => {
    expect(text).toMatch(/allowedTools:\s*\[\]/);
  });

  it('states the lesson: a small model handed a tool surface emits tool calls instead of prose', () => {
    expect(text).toMatch(/small(er)?[- ]model/i);
    expect(text).toMatch(/tool call/i);
  });

  it('disambiguates the two layers by their real names, since guessing between them is the defect', () => {
    // v34 (REQ-203): the agentType frontmatter `tools` layer is retired; only two layers remain —
    // per-call `allowedTools` > config `defaultAllowedTools`. See UT-276 for the section-level
    // assertion that `agentType` leaves no trace in the built guide at all.
    expect(text).toMatch(/allowedTools/);
    expect(text).toMatch(/defaultAllowedTools/);
  });

  it('warns that an unknown agent() option key is refused, not ignored', () => {
    expect(text).toMatch(/PARAM_UNKNOWN/);
  });
});

// v26 (DES-187, ARCH-121, TASK-193, REQ-130/121/127/001, issue #71): the guide's five gaps a cold
// client white-ran into — seeding, sandbox globals+determinism guards, meta.params.args types, the
// alias/provider/effort table, and models_list's declared-not-probed flags. Written test-first
// (Gate 5, RED): today's guide has none of these five sections.
describe('the guide closes the five cold-client gaps (UT-159x, DES-187, REQ-130)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('(a) Seeding a workspace: names all three shapes and the sha256-only refusal', () => {
    expect(text).toMatch(/seedManifest/);
    expect(text).toMatch(/seedManifestRef/);
    expect(text).toMatch(/contentB64/);
    expect(text).toMatch(/DETERMINISM_GUARD|INVALID_SEED_SPEC/);
  });

  it('(b) What the sandbox has and lacks: names the determinism guard by its real code and the why/instead', () => {
    expect(text).toMatch(/DETERMINISM_GUARD/);
    expect(text).toMatch(/Math\.random/);
    expect(text).toMatch(/run_status|run_result/);
  });

  it('(c) meta.params.args legal types', () => {
    expect(text).toMatch(/string \| number \| enum|string\|number\|enum/);
  });

  it('(d) the alias table is generated, labelled "declared, not probed"', () => {
    expect(text).toMatch(/declared,? not probed/i);
  });

  it('(e) models_list flags are declarations with declaredSource and catalogFetchedAt', () => {
    expect(text).toMatch(/declaredSource/);
    expect(text).toMatch(/catalogFetchedAt/);
  });

  it('(f) issue #104: points to the models_list selection surface (page wrapper, observed vs benchmarks, effort on transport)', () => {
    expect(text).toMatch(/nextCursor/);
    expect(text).toMatch(/observed/);
    expect(text).toMatch(/benchmarks/);
    expect(text).toMatch(/effortAppliedOnTransport/);
    expect(text).toMatch(/modelType/);
  });

  it('the budget section is rewritten for {usd, tokens} and names which accessor answers which limit', () => {
    expect(text).toMatch(/budget\.tokens\(\)/);
    expect(text).toMatch(/stop-dispatching/i);
  });
});

// UT-215 (v26 Gate 7.5 round 1, defect D6): the guide STATES the script-body form. Ten examples
// showed it and no sentence said it, so the round-1 cold subject wrapped its body in
// `export default async function () {…}` and lost its first-attempt registration (VAL-188, REQ-128).
describe('the guide states the script-body form (UT-215, defect D6)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('says the body is a bare async function body and refuses the three module constructs by name', () => {
    expect(text).toMatch(/bare async function body/i);
    expect(text).toMatch(/export default/);
    expect(text).toMatch(/top-level `import`/);
  });

  it('says `export const meta` is the one exception and that dropping its export costs AGENT_UNDECLARED', () => {
    // Window widened from 900, then from 1400 (issue #154 B4 follow-up, 2026-10-09
    // re-verification: the paragraph now ALSO states the "NAME census, not real reachability"
    // caveat — dead-branch control flow, e.g. `if (false) await main()`, still counts as
    // "reached") between the no-wrapper sentence and the meta-exception sentence this case checks
    // for — the two assertions below are still about the SAME paragraph, just with more accurate
    // content in between.
    const para = text.slice(text.indexOf('bare async function body'), text.indexOf('bare async function body') + 2000);
    expect(para).toMatch(/export const meta/);
    expect(para).toMatch(/AGENT_UNDECLARED/);
  });
});

// UT-221 (v26 Gate 7.5 round 1, defect D4): the guide states WHICH cache-write multiplier the
// engine bills at and why — an author sizing a USD budget for a cache-heavy workflow cannot learn
// it anywhere else, and the engine had to pick one because the usage it receives carries no TTL.
describe('the guide states the cache-write multiplier it bills (UT-221, defect D4)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('names both published multipliers, the one this engine uses, and the reason', () => {
    expect(text).toMatch(/1\.25x/);
    expect(text).toMatch(/every cache write \*\*? ?at 2x|cache write.{0,40}2x/i);
    expect(text).toMatch(/no TTL|without a TTL|no TTL in it/i);
    expect(text).toMatch(/upper bound/i);
  });
});

// UT-267 (v33, REQ-201, TASK-227, DES-222, ARCH-107, ADR-032, TASK-150/DES-157): the "Registration
// and versioning" section taught ONLY the three exceptions (LEGACY_REREGISTER, omission-does-not-
// release, assets-shared-across-versions) and never the normal loop, so a cold client that had read
// the whole guide still treated `release` as the only way to run what it had just registered. The
// section must now OPEN with the loop — `workflow_register` → `run_start({name, version})` →
// iterate → `workflow_publish(release)` — with the three exception paragraphs kept VERBATIM after
// it. Written test-first (Gate 5, RED): today the section opens directly with the
// `LEGACY_REREGISTER` sentence — confirmed by reading src/authoring-guide.ts:757-767.
describe('the Registration and versioning section opens with the normal loop (UT-267, DES-222)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  function section(): string {
    const start = text.indexOf('## Registration and versioning');
    expect(start, 'the "Registration and versioning" section is missing entirely').toBeGreaterThanOrEqual(0);
    const next = text.indexOf('\n## ', start + 1);
    return text.slice(start, next === -1 ? text.length : next);
  }

  it('opens with the four-step loop, in order, before the LEGACY_REREGISTER exception paragraph', () => {
    const sec = section();
    const legacyIdx = sec.indexOf('LEGACY_REREGISTER');
    expect(legacyIdx, 'LEGACY_REREGISTER sentence missing — it must be kept, not deleted').toBeGreaterThan(0);
    const loopTokens = ['workflow_register', 'run_start({name, version})', 'workflow_publish(release)'];
    let cursor = -1;
    for (const token of loopTokens) {
      const idx = sec.indexOf(token);
      expect(idx, `"${token}" missing from the opening of the Registration and versioning section`).toBeGreaterThan(cursor);
      expect(idx, `"${token}" must appear BEFORE the LEGACY_REREGISTER exception paragraph (the loop is the opening, not an afterthought)`).toBeLessThan(legacyIdx);
      cursor = idx;
    }
  });

  it('the three exception sentences remain, verbatim, after the loop (regression guard — nothing deleted)', () => {
    const sec = section();
    expect(sec).toMatch(/LEGACY_REREGISTER/);
    expect(sec).toMatch(/omission does not release/i);
    expect(sec).toMatch(/shared across every version/i);
  });
});

// UT-276 (DES-229, ARCH-107, ADR-032, TASK-230, REQ-202/REQ-203): the guide gains a
// "prompt layering" section naming exactly two author/caller segments plus the engine's own
// scaffolding, and the tool-surface section's THREE layers ("per-call allowedTools, then the
// agentType frontmatter tools field, then defaultAllowedTools") collapse to TWO. The word
// `agentType` disappears from the built guide entirely — a mechanism-teaching sentence surviving
// its own retirement is worse than no sentence.
//
// Red reason: today's guide has no "prompt layering"/"Prompt layering" heading at all, the tool
// section still names THREE layers including the `agentType` frontmatter `tools` field
// (`authoring-guide.ts:530-532`), and `agentType` appears in the built guide text (confirmed
// above at :531).
describe('the guide teaches v34 prompt layering and the two-layer tool surface (DES-229, UT-276)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('has a prompt-layering section naming exactly two author/caller segments (script prompt, framed appendPrompt) plus engine scaffolding', () => {
    expect(text).toMatch(/prompt layering/i);
    expect(text).toMatch(/appendPrompt/);
    // The engine does not decide the "authorized override" vs "foreign injection" line for the author.
    expect(text).toMatch(/authorized override/i);
    expect(text).toMatch(/foreign injection/i);
  });

  it('the tool surface section now states TWO layers (per-call allowedTools, then defaultAllowedTools), scoped to the SDK gateway path', () => {
    const start = text.indexOf("The agent's tool surface");
    expect(start, 'the tool surface section is missing').toBeGreaterThanOrEqual(0);
    const next = text.indexOf('\n## ', start + 1);
    const section = text.slice(start, next === -1 ? text.length : next);
    expect(section).toMatch(/two layers/i);
    expect(section).toContain('defaultAllowedTools');
    expect(section).not.toContain('agentType');
  });

  // Gate 8 send-back AC-1: the guide advertised exactly two layers and never named the built-in
  // core-tool fallback (BUILT_IN_CORE_TOOLS, claude-agent-sdk-client.ts:190) that applies when a
  // deployment configures neither layer. Red until the section names it and its six tools.
  it('the tool surface section names the built-in core-tool fallback and its six tools (Gate 8 AC-1)', () => {
    const start = text.indexOf("The agent's tool surface");
    const next = text.indexOf('\n## ', start + 1);
    const section = text.slice(start, next === -1 ? text.length : next);
    expect(section).toMatch(/built-in/i);
    for (const tool of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']) {
      expect(section).toContain(tool);
    }
  });

  it('agentType does not appear anywhere in the built guide (the retired mechanism leaves no trace)', () => {
    expect(text).not.toContain('agentType');
  });
});

// v35 (DES-239, ARCH-151, TASK-237, REQ-207/210): the three facts a cold author got wrong —
// (1) a failed SEQUENTIAL `await agent()` returns `null` (does NOT throw) — today the guide only
// states this for `parallel()`'s thunks; (2) `timeoutMs` bounds ONE attempt and the deployed
// `retries` multiplies the actual wait, stated WITHOUT the SDK-only untimed exception (the two
// gateways disagree there); (3) every tool result arrives as a JSON string inside
// `content[0].text` (the double-encoding envelope). Written test-first (Gate 5, RED).
describe('buildAuthoringGuide — the three v35 facts a cold author got wrong (DES-239, REQ-207/210)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('states that a failed SEQUENTIAL await agent() returns null and does NOT throw, with a self-protection pattern', () => {
    expect(text).toMatch(/await agent\([^)]*\)[^.]*\bnull\b/is);
    expect(text).toMatch(/does not throw|never throws|no exception/i);
    expect(text).toMatch(/if\s*\(\s*\w+\s*===\s*null\s*\)/); // the `if (out === null)` self-protection pattern
  });

  it('states timeoutMs bounds ONE attempt and the deployed retries multiplies the actual wait', () => {
    expect(text).toMatch(/timeoutMs/);
    expect(text).toMatch(/one attempt|single attempt/i);
    expect(text).toMatch(/retries|retry/i);
    expect(text).toMatch(/multipl/i);
  });

  it('states every tool result arrives as a JSON string inside content[0].text (the double-encoding envelope)', () => {
    expect(text).toMatch(/content\[0\]\.text/i);
    expect(text).toMatch(/JSON/i);
  });
});

// UT-293 amendment, v36 (DES-249, ARCH-171/173, TASK-247, REQ-216/K7, REQ-207): two sentences the
// v35 guide never stated — (1) an agent() call with NO timeoutMs runs ONCE (retries apply only to
// a call that set one; v35's ARCH-151 text stated the multiplied-worst-case wait but left out the
// untimed caveat, which is precisely what let `client.ts` ship the deviant retry-an-untimed-call
// bug K6/K7 close); (2) the attestation boundary — the run-level structured refusal marker
// (`refusalRef`) is engine-attested (lifted only against the parent's own ledger), while
// `error.code` is NOT and never has been (a script can forge `name:'PARAM_UNKNOWN'` and produce the
// code with no marker) — without this sentence the first reader of the new marker field reasonably
// assumes both are attested. Written test-first (Gate 5, RED).
describe('buildAuthoringGuide — v36: the untimed-call caveat and the refusalRef attestation boundary (DES-249, REQ-216/K7)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('states an agent() call with NO timeoutMs runs ONCE — retries apply only to a call that set one', () => {
    expect(text).toMatch(/no\s+timeoutMs|without\s+(a\s+)?timeoutMs|timeoutMs\s+is\s+(not\s+set|absent|omitted)/i);
    expect(text).toMatch(/runs\s+once|one\s+attempt|single\s+attempt/i);
  });

  it('states the refusalRef marker is engine-attested but error.code is NOT (a script can forge the code with no marker)', () => {
    expect(text).toMatch(/refusalRef/);
    expect(text).toMatch(/attest/i);
    expect(text).toMatch(/error\.code|\bcode\b.*forg|forg.*code/i);
  });
});

// v37 (DES-258, ARCH-107, TASK-256, REQ-117, REQ-218): a new "host path grants" paragraph a cold
// author cannot infer from the tool schema alone — what Bash may touch, what an escape looks like
// from inside the sandbox (an ordinary EROFS — the deny is enforced as a read-only mount, never a
// permission-bit EACCES — and never a typed engine refusal), and where a shared
// host path comes from (an operator grant, visible per-run in agent.confinement). Deliberately
// titled "host path grants", never "sandbox" — authoring-guide.ts already owns that word for the
// node:vm script sandbox (SANDBOX_GLOBALS section above), and the same collision ARCH-175 avoided
// in the filesystem must not reappear in the one document a cold author reads.
// Written test-first (Gate 5, RED): this section does not exist yet.
describe('buildAuthoringGuide — v37: the host-path-grants paragraph (DES-258, REQ-218)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('titles the new section "host path grants" — never "sandbox" (that word is already owned by the script sandbox section)', () => {
    expect(text).toMatch(/host path grants/i);
  });

  it('states Bash may write inside the run workspace and nowhere else, and an escape arrives as an ordinary EROFS in the tool result, never a typed engine refusal', () => {
    // issue #159 (DOC): the deny is enforced as a read-only bind mount (bwrap/srt), which surfaces
    // at the syscall level as EROFS, not a permission-bit EACCES — corrected from the prior wording.
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toMatch(/\bBash\b/);
    expect(section).toMatch(/run workspace/i);
    expect(section).toMatch(/EROFS/);
    expect(section).not.toMatch(/typed engine (refusal|error)/i);
  });

  it('states a shared host path is an OPERATOR grant in rwe.config.json, visible per-run in the agent.confinement log line', () => {
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toMatch(/operator/i);
    expect(section).toMatch(/rwe\.config\.json/);
    expect(section).toMatch(/agent\.confinement/);
  });

  it('adds NO GUIDE_EXAMPLES entry for this section — an EROFS happens inside a tool result the workflow script never sees', () => {
    const titles = GUIDE_EXAMPLES.map((ex: { title: string }) => ex.title.toLowerCase());
    expect(titles.some((t: string) => t.includes('host path') || t.includes('sandbox') || t.includes('erofs') || t.includes('eacces'))).toBe(false);
  });
});

// v37 owner ruling on DES-258's owner_decision (2026-09-22): the guide's "host path grants"
// section used to assert fact (a) — "Bash may write inside the run workspace and nowhere else" —
// UNCONDITIONALLY, which is FALSE on a deployment whose boot probe (ARCH-181, ADR-083 posture C)
// measures 'unconfined'. The ruling: render the POSTURE live, leave the grant list itself static.
// This block is the load-bearing correction — without threading `confinementPosture` through
// `buildAuthoringGuide()`, it fails against the REAL probe result on THIS host (case below).
describe('buildAuthoringGuide — v37 correction: the host-path-grants section states the MEASURED posture, not a hardcoded claim (DES-258 owner ruling, ARCH-181)', () => {
  it('under a "confined" posture, states Bash IS confined to the run workspace (unqualified) and says nothing about being unconfined', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, confinementPosture: 'confined' });
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toMatch(/may write inside the run workspace and nowhere else/i);
    expect(section).not.toMatch(/not confined/i);
  });

  it('under an "unconfined" posture, states PLAINLY that Bash is not confined, that a local run still executes that way, and that a remote submission is refused', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, confinementPosture: 'unconfined' });
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toMatch(/\bnot confined\b/i);
    expect(section).toMatch(/local(ly)?[\s-]?submitted/i);
    expect(section).toMatch(/remote/i);
    expect(section).toMatch(/refus/i);
    // never describe posture (C) as isolation
    expect(section).not.toMatch(/\bisolat/i);
  });

  it('with no posture in scope (the generated static docs/AUTHORING.md, built before any host boots), describes BOTH postures and points to the live tool for the real answer — never asserts one', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toMatch(/confined/i);
    expect(section).toMatch(/\bnot confined\b/i);
    expect(section).toMatch(/workflow_authoring_guide/);
  });

  it('LOAD-BEARING: the guide never asserts unconditional confinement when THIS deployment\'s real, unmocked boot probe measures unconfined (fails red if the posture is not threaded through)', () => {
    const { posture } = probeConfinement();
    const text = buildAuthoringGuide({ ...CEILINGS, confinementPosture: posture });
    const section = text.slice(text.search(/host path grants/i));
    if (posture === 'unconfined') {
      expect(section).toMatch(/\bnot confined\b/i);
      expect(section).not.toMatch(/may write inside the run workspace and nowhere else/i);
    } else {
      expect(section).toMatch(/may write inside the run workspace and nowhere else/i);
    }
  });
});

// issue #150: the provider-caps table (and the effortAppliedOnTransport sentence) used to state a
// single sdk-gateway fact unconditionally — "effort applies: no" for openrouter — which is wrong
// under `gateway:"pi"` for a model whose catalog row supports reasoning. Same "render the live fact,
// generic text when none is known" pattern the v37 confinementPosture correction above established.
describe('buildAuthoringGuide — issue #150: the provider-caps table is harness-aware (sdk vs pi)', () => {
  it('with no harnessProviders in scope (the generated static docs/AUTHORING.md), keeps the sdk-gateway fact unchanged: openrouter effort applies: no', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = text.slice(text.search(/`openrouter` — tool surface/));
    expect(section).toMatch(/`openrouter` — tool surface: all, effort applies: no/);
  });

  it('under the pi harness (harnessProviders set), states openrouter effort applies PER MODEL — never a blanket "no" — and points to the live effortAppliedOnTransport field', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, harnessProviders: ['openrouter', 'ollama'] });
    const section = text.slice(text.search(/`openrouter` — tool surface/));
    expect(section).not.toMatch(/`openrouter` — tool surface: all, effort applies: no\b/);
    expect(section).toMatch(/per model/i);
    expect(section).toMatch(/effortAppliedOnTransport/);
    // ollama still has no dial under pi either.
    expect(section).toMatch(/`ollama` — tool surface: all, effort applies: no/);
    // anthropic is never dispatched under pi — never rendered as a usable row here.
    expect(section).not.toMatch(/`anthropic` —/);
  });

  it('the effortAppliedOnTransport sentence itself is per-model, not a blanket per-provider claim', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/effortAppliedOnTransport.*actually reaches THIS model/i);
    expect(text).not.toMatch(/it does not for openrouter or ollama/i);
  });
});

// issues #81/#83: the guide never said how a declared skill is activated, and its only skills
// example paired the skill with `allowedTools: ['Read', 'Edit']` — which made it look like a
// skill needs file tools to be read. It does not: the engine puts the SDK's Skill tool on the
// agent's surface for its declared skills (tests/unit/sdk-gateway-skill-exposure.test.ts).
describe('the guide teaches how declared skills reach the model (#81/#83)', () => {
  it('states the Skill-tool activation, that no file tools are needed, and that only declared skills activate', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/activates? .*through the Skill tool/i);
    expect(text).toMatch(/do not list `Skill` in `allowedTools`/i);
    expect(text).toMatch(/grants no file tools/i);
    expect(text).toMatch(/Only the agent's own declared skills/i);
    expect(text).toMatch(/skillsExposed/);
  });

  it('the skills example is a skill-only agent (allowedTools: []) — the shape a reader would doubt works', () => {
    const ex = (GUIDE_EXAMPLES as Array<{ title: string; script: string; mermaid: string }>).find((e) => e.title === 'skills and mcp');
    expect(ex, 'the skills example is missing').toBeDefined();
    expect(ex!.script).toMatch(/skills: \['repo-search'\]/);
    expect(ex!.script).toMatch(/allowedTools: \[\]/);
    expect(ex!.mermaid).toMatch(/tools: none/);
  });
});

// Issue #147: the Skills section used to describe ONLY the sdk/Skill-tool activation rule, with
// the pi exception (`allowedTools: []` does NOT work — a declared skill needs `Read` or `Bash`,
// refused SKILL_REQUIRES_READ_TOOL with neither) buried many sections later in a generic harness
// disclosure paragraph. `buildAuthoringGuide` is pure over its `ceilings` argument and this engine
// already knows which harness is actually running (`activeHarness`, server.ts) by the time it
// serves the LIVE `workflow_authoring_guide` tool response — so the Skills section itself should
// render the ACTIVE harness's rule first, not force the reader to find the caveat elsewhere.
describe('the Skills section renders according to the active harness (issue #147)', () => {
  function skillsSection(text: string): string {
    const start = text.indexOf('**Skills.**');
    expect(start, 'Skills paragraph not found').toBeGreaterThanOrEqual(0);
    return text.slice(start, start + 2000);
  }

  it('no activeHarness (static docs / gen-authoring-md.ts): both harnesses are shown, clearly labelled', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const s = skillsSection(text);
    expect(s).toMatch(/gateway:"sdk"/);
    expect(s).toMatch(/gateway:"pi"/);
    expect(s).toMatch(/SKILL_REQUIRES_READ_TOOL/);
    // sdk's own rule must still be stated (regression guard for the #81/#83 assertions above).
    expect(s).toMatch(/through the Skill tool/i);
  });

  it("activeHarness:'pi': the pi rule leads, and says allowedTools: [] does NOT work on pi", () => {
    const text = buildAuthoringGuide({ ...CEILINGS, activeHarness: 'pi' });
    const s = skillsSection(text);
    const piIdx = s.search(/gateway:"pi"|pi harness|active harness: pi/i);
    const sdkIdx = s.search(/gateway:"sdk"|active harness: sdk/i);
    expect(piIdx, s).toBeGreaterThanOrEqual(0);
    if (sdkIdx >= 0) expect(piIdx).toBeLessThan(sdkIdx);
    expect(s).toMatch(/SKILL_REQUIRES_READ_TOOL/);
    expect(s).toMatch(/'Read'.*'Bash'|'Bash'.*'Read'/);
  });

  it("activeHarness:'sdk': the sdk Skill-tool rule leads", () => {
    const text = buildAuthoringGuide({ ...CEILINGS, activeHarness: 'sdk' });
    const s = skillsSection(text);
    const sdkIdx = s.search(/through the Skill tool|active harness: sdk/i);
    const piIdx = s.search(/SKILL_REQUIRES_READ_TOOL/);
    expect(sdkIdx, s).toBeGreaterThanOrEqual(0);
    if (piIdx >= 0) expect(sdkIdx).toBeLessThan(piIdx);
  });
});

// issue #89 item 1: "Locked vs. tunable" hand-typed "six" while LOCKED_KEYS (params/contract.ts)
// carries seven since issue #78(c) added `bash` — the count word must track the constant's own
// length, not a literal that can silently go stale the next time LOCKED_KEYS grows or shrinks.
describe('buildAuthoringGuide — "Locked vs. tunable" states the count word matching LOCKED_KEYS.length (issue #89 item 1)', () => {
  const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

  it('every LOCKED_KEYS member is listed, including bash', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = sectionOf(text, 'Locked vs. tunable');
    for (const key of LOCKED_KEYS) expect(section, `missing "${key}"`).toContain(key);
  });

  it('the number word immediately before "locked keys" matches LOCKED_KEYS.length (never a stale literal)', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const m = /\b(\w+)\s+locked keys\b/i.exec(text);
    expect(m, 'no "<word> locked keys" phrase found').not.toBeNull();
    expect(m![1]!.toLowerCase()).toBe(NUMBER_WORDS[LOCKED_KEYS.length]);
  });
});

// issue #89 item 2: the guide claimed EVERY out-of-ceiling value — declared default AND run-time
// override alike — is refused PARAM_OUT_OF_RANGE. Verified against params/contract.ts: a
// REGISTRATION-time declaration above a ceiling (effort/timeoutMs/appendPrompt `.default`) is
// refused PARAM_CONTRACT_INVALID (validateOneAgentSpec's `invalid()` helper); only a RUN-TIME
// `overrides` value outside the effective bound is PARAM_OUT_OF_RANGE (checkValueAgainstSpec, via
// validateOneAgentOverride). DECISION (owner): keep the code behavior, fix the guide.
describe('buildAuthoringGuide — "Engine ceilings" states PARAM_CONTRACT_INVALID at registration, PARAM_OUT_OF_RANGE only for a run-time override (issue #89 item 2)', () => {
  const text = buildAuthoringGuide(CEILINGS);
  const section = sectionOf(text, 'Engine ceilings (this deployment)');

  it('states a declaration above a ceiling is refused PARAM_CONTRACT_INVALID at registration (exact phrase, not just present elsewhere in the section via the alias sentence)', () => {
    expect(section).toMatch(/declaration[\s\S]{0,120}refused `PARAM_CONTRACT_INVALID`[\s\S]{0,40}registration/i);
  });

  it('states a run-time override outside the effective bound is the DIFFERENT code PARAM_OUT_OF_RANGE', () => {
    expect(section).toMatch(/override[\s\S]{0,120}`PARAM_OUT_OF_RANGE`|`PARAM_OUT_OF_RANGE`[\s\S]{0,120}override/i);
  });
});

// Issue #122 (owner decision 2026-10-10): the schedule/webhook asymmetry issue #89 item 3 reported
// (and this iteration's own earlier re-verification left as a documented, unfixed follow-up) is
// now FIXED — server.ts's ticker `.catch()` special-cases CONFINEMENT_UNAVAILABLE into
// `scheduler.markRefused(firing, 'CONFINEMENT_UNAVAILABLE')` (the refusalCount/lastRefusedAt/
// lastRefusalReason trio), the same way `WebhookRegistry.deliver()` already does for the identical
// code. Every OTHER start()-thrown code during a firing is still a genuine dispatch failure and
// still lands on `lastError` via `markFailed`, unchanged.
describe('buildAuthoringGuide — "Host path grants" names the field a schedule\'s CONFINEMENT_UNAVAILABLE actually lands in (issue #122, fixed)', () => {
  // Exhaustive (both directions, via a Record<keyof T, true>) so a future field rename/addition on
  // either row shape is caught here rather than silently under-checked.
  const SCHEDULE_FIELDS: Record<keyof ScheduleStatus, true> = {
    id: true, kind: true, workflow: true, claimedBy: true, createdBy: true, createdRemote: true,
    enabled: true, cron: true, tz: true, at: true, nextFire: true, lastFire: true, lastRunId: true,
    lastError: true, refusalCount: true, lastRefusedAt: true, lastRefusalReason: true,
    lastRefusalMessage: true,
  };
  const WEBHOOK_FIELDS: Record<keyof WebhookView, true> = {
    id: true, workflow: true, createdBy: true, enabled: true, secretFingerprint: true,
    refusalCount: true, lastRefusedAt: true, lastRefusalReason: true, createdRemote: true,
    lastRefusalMessage: true,
  };

  it('the unconfined body attributes a schedule firing\'s refusal to lastRefusalReason, matching the ACTUAL markRefused/refusal-trio code path (#122)', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, confinementPosture: 'unconfined' });
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toContain("schedule_list`'s `lastRefusalReason`");
  });

  it('every field the guide attributes to schedule_list/webhook_list actually exists on that tool\'s own output row', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, confinementPosture: 'unconfined' });
    const attributedTo = (toolName: string): string[] => {
      const m = new RegExp('`' + toolName + '`\\\'s ([^)]+)\\)').exec(text);
      if (!m) return [];
      return [...m[1]!.matchAll(/`([a-zA-Z]+)`/g)].map((x) => x[1]!);
    };
    const scheduleFields = attributedTo('schedule_list');
    expect(scheduleFields.length, 'expected schedule_list to be attributed at least one field').toBeGreaterThan(0);
    for (const f of scheduleFields) expect(Object.keys(SCHEDULE_FIELDS), `schedule_list has no field "${f}"`).toContain(f);
    for (const f of attributedTo('webhook_list')) expect(Object.keys(WEBHOOK_FIELDS), `webhook_list has no field "${f}"`).toContain(f);
  });
});

// send-back item 4 (verify-b, 2026-09-26): the unconfined "Host path grants" body framed the
// refusal as happening "instead of admitting Bash-capable work", implying only a Bash-carrying
// agent is at risk. Verified in code (claude-agent-sdk-client.ts's admission refusals are keyed on
// submission/trigger/version provenance, never on the requested tool list) that EVERY remote run
// is refused on this posture, including a workflow whose every agent declares `allowedTools: []`.
describe('buildAuthoringGuide — "Host path grants" states the unconfined refusal is tool-surface-independent (send-back item 4)', () => {
  it('states plainly that a workflow whose every agent declares allowedTools: [] is refused identically — never "instead of admitting Bash-capable work"', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, confinementPosture: 'unconfined' });
    const section = text.slice(text.search(/host path grants/i));
    expect(section).toMatch(/regardless of/i);
    expect(section).toMatch(/allowedTools: \[\]/);
    expect(section).not.toMatch(/instead of admitting Bash-capable work/i);
  });
});

// issue #89 item 5: the "Canonical diagram" rule 3 said the tools `<br/>` segment "may carry" the
// tool surface, implying it is ALWAYS optional. It is not: checkMermaid's checkTools (rule 12)
// compares it whenever the agent() call declares a LITERAL `allowedTools` (including `[]`) and
// refuses TOOLS_MISMATCH for a bare node in that case — it is only skipped when the call declares
// no `allowedTools` key at all. DECISION (owner): keep checker strictness, fix the guide's claim.
describe('buildAuthoringGuide — "Canonical diagram" rule 3 states the tools segment is REQUIRED whenever allowedTools is a literal list (issue #89 item 5)', () => {
  const text = buildAuthoringGuide(CEILINGS);
  const section = sectionOf(text, 'Canonical diagram');

  it('states the segment is required (not "may carry") when allowedTools is a literal array, including []', () => {
    expect(section).toMatch(/required/i);
    expect(section).toMatch(/allowedTools: \[\]|empty array/i);
    expect(section).toMatch(/TOOLS_MISMATCH/);
  });

  it('states the segment is optional and skipped ONLY when the call declares no allowedTools key at all', () => {
    expect(section).toMatch(/no `allowedTools`|declares no allowedTools/i);
    expect(section).toMatch(/tools: default/);
  });
});

// Issue #105 (q1-q6, owner decision): pins the new "Provisioning skills and MCP servers" section —
// the role/asset matrix, the MCP config shapes, the secret-handle grammar, and the exec/SKILL.md
// refusal. Written test-first (Gate 5, RED) against the pre-doc-pass guide, which had none of this.
describe('buildAuthoringGuide — "Provisioning skills and MCP servers" (issue #105, q1-q6 owner decision)', () => {
  const text = buildAuthoringGuide(CEILINGS);
  // The bare title also appears earlier, inside workspace_push's own description text quoted
  // verbatim by "Seeding a workspace" (its pointer sentence to this section) — `## ` disambiguates
  // the real heading from that earlier mid-sentence match.
  const section = sectionOf(text, '## Provisioning skills and MCP servers');

  it('states stdio MCP push is FORBIDDEN_ROLE for author (admin-only), and why (runs outside the Bash sandbox, engine-user trust)', () => {
    expect(section).toMatch(/Push an MCP server, `type:'stdio'`.*\|\s*`FORBIDDEN_ROLE`\s*\|\s*`FORBIDDEN_ROLE`\s*\|\s*yes/);
    expect(section).toMatch(/not run inside the per-agent/i);
    expect(section).toMatch(/ordinary child process of the ENGINE/);
  });

  it('states global skill push is FORBIDDEN_ROLE for author too, only admin', () => {
    expect(section).toMatch(/Push a skill, `scope:'global'`.*\|\s*`FORBIDDEN_ROLE`\s*\|\s*`FORBIDDEN_ROLE`\s*\|\s*yes/);
  });

  it('mentions mcpEgressAllowlist and its fail-closed (empty = denied) behaviour for the http transport', () => {
    expect(section).toMatch(/mcpEgressAllowlist/);
    expect(section).toMatch(/EGRESS_DENIED/);
    expect(section).toMatch(/empty denies EVERY/i);
  });

  it('a failed probe is attributed to MCP_PROBE_FAILED, not a bare UNSUPPORTED_TRANSPORT/UNREACHABLE refusal', () => {
    expect(section).toMatch(/MCP_PROBE_FAILED/);
    expect(section).toMatch(/UNSUPPORTED_TRANSPORT/);
  });

  it('requires stdio command to be exactly "npx"', () => {
    expect(section).toMatch(/EXACTLY `"npx"`/);
  });

  it('states exec:true on SKILL.md is refused INVALID_ARGUMENT', () => {
    expect(section).toMatch(/top-level `SKILL\.md`.*INVALID_ARGUMENT|INVALID_ARGUMENT.*SKILL\.md/s);
  });

  it('states a secret handle resolution failure is that agent() call\'s own failure detail, not a workspace_push refusal', () => {
    expect(section).toMatch(/that `agent\(\)` call fails/);
    expect(section).toMatch(/SECRET_MISSING/);
    expect(section).toMatch(/SECRET_HANDLE_INVALID/);
  });

  it('states global assets are usable only when the run\'s own script declares the name', () => {
    expect(section).toMatch(/ONLY when that run's OWN/);
    expect(section).toMatch(/SKILL_NOT_PROVISIONED/);
    expect(section).toMatch(/MCP_NOT_PROVISIONED/);
  });

  it('the seedManifest CLI-shipping path is available to user role (no ownership required), unlike the skill-file path', () => {
    expect(section).toMatch(/seedManifest.*\|\s*yes \(`workspace_push/);
  });
});

// issue #89 (cheap guard for the whole defect class): every UPPER_SNAKE, error-code-shaped token in
// the rendered guide must be a real ERROR_CATALOG key, OR be explicitly allowlisted below as a
// genuine non-code (a warning code, a sub-violation detail code, a script-side sandbox guard code,
// or an internal checkMermaid Rule label that RULE_CODE remaps to a real ErrorCode before the wire
// — none of these live in the closed tool-call ErrorCode union ERROR_CATALOG governs).
describe('buildAuthoringGuide — every error-code-shaped token is a real ERROR_CATALOG key or an explicit non-code (issue #89 drift guard)', () => {
  // Genuine non-codes, each with why it is not an ERROR_CATALOG member:
  const NON_CODES = new Set([
    // issue #155 B2a (2026-10-07): VALUE_MISMATCH/COLLAPSED_EDGE REMOVED from this allowlist — RULE_CODE
    // now self-maps both to their own ERROR_CATALOG key (see rule-code-map.test.ts), so they are real
    // codes, not checkMermaid-internal labels remapped away on the wire.
    'DETERMINISM_GUARD', // a SCRIPT-thrown GuardError code (sandbox/guards.ts) — script-error
    // namespace, never routed through toErrEnvelope/ERROR_CATALOG
    'BASH_MODE_INVALID', // workflow_register SCAN_VIOLATION detail.violations[].code
    'BASH_READONLY_CONFLICT', // same
    'AGENT_OPTS_SPREAD', // issue #154 B2: same SCAN_VIOLATION detail.violations[].code family —
    'AGENT_OPTS_SHORTHAND', // a spread/shorthand entry in an agent() options literal
    'AGENT_OPTS_VALUE_NOT_LITERAL', // issue #154 NEW HIGH: same family — a literal key whose value
    // is a variable/expression rather than a `[...]` literal
    'AGENT_OPTS_SCHEMA_INVALID', // issue #162 item C: same SCAN_VIOLATION detail.violations[].code
    // family — a literal `schema` that can never be a valid JSON Schema
    'BASH_SUBSUMES_FILE_TOOLS', // a non-fatal result.warnings[].code, not a refusal code
    'MODEL_TOOL_USE_UNVERIFIED', // a non-fatal run_start warnings[].code, not a refusal code
    'MCP_SERVER_NOT_CONNECTED', // issue #106: a non-fatal harness warning (run_agent_log / run_status warnings), not a refusal code
    'AGENT_STILL_RUNNING', // issue #162(1): a run_result/run_status meta.warnings code, same shape
    // as AGENT_FAILED (tool-specs.ts) — not a refusal code, no ERROR_CATALOG entry.
    'MODEL_CATALOG_UNVERIFIED', // 2026-09-26: a non-fatal workflow_register/run_start warnings[].code
    // (checkModelRef's live-catalog-unavailable/anthropic-static-table-miss warn arm) — never a
    // refusal code, so it has no ERROR_CATALOG entry.
    // Issue #105 (q1): three more real production-emitted codes that never reach ERROR_CATALOG —
    // each travels one layer BELOW the tool-call refusal surface toErrEnvelope/ERROR_CATALOG governs.
    'UNSUPPORTED_TRANSPORT', // mcp-probe.ts's McpProbeResult.code — surfaces only as workspace_push's
    // MCP_PROBE_FAILED envelope's detail.code, never a top-level tool-call refusal code itself.
    'SECRET_MISSING', // secret-resolver.ts's SecretMissingError.code — caught in
    // claude-agent-sdk-client.ts's _resolveMcpConfigs and re-thrown as a bare Error (code baked
    // into the message text) during DISPATCH; it becomes that agent()'s own failure, never a
    // workspace_push-shaped refusal routed through toErrEnvelope.
    'SECRET_HANDLE_INVALID', // same class as SECRET_MISSING, same non-ERROR_CATALOG path.
    'PROBE_FAILED', // mcp-probe.ts's RealMcpProbe stdio-probe non-zero-exit code — same
    // MCP_PROBE_FAILED detail.code path as UNSUPPORTED_TRANSPORT/UNREACHABLE above.
    'MEMORY_FILE_PATH', // issue #126 B: the real @modelcontextprotocol/server-memory package's own
    // env var name, used in the ${run:dir} worked example — not an engine error code at all.
    // review round 4 (R4-1): OPENROUTER_AUTH_MISSING's own ERROR_CATALOG hint names the two env/
    // secret-store var names an operator can set — both are configuration var names, never engine
    // error codes.
    'RWE_SECRET_OPENROUTER_API_KEY', 'OPENROUTER_API_KEY',
    'ERR_ACCESS_DENIED', // Node's own `node:permission` error code (sandbox/guards.ts's layer-3 OS
    // containment, §1c(i) layer 3) — a Node runtime error code, not one of this engine's own
    // ERROR_CATALOG tool-call refusal codes.
  ]);

  it('every UPPER_SNAKE token adjacent to "refused"/"warns"/backtick code style resolves to ERROR_CATALOG or the explicit allowlist', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const tokens = [...new Set(text.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [])];
    const unexplained = tokens.filter((t) => !Object.hasOwn(ERROR_CATALOG, t) && !NON_CODES.has(t));
    expect(unexplained, `unexplained UPPER_SNAKE token(s): ${unexplained.join(', ')}`).toEqual([]);
  });

  it('the allowlist itself stays exact — no stale entry that has since become a real ERROR_CATALOG key', () => {
    for (const code of NON_CODES) expect(Object.hasOwn(ERROR_CATALOG, code), `${code} is now a real ERROR_CATALOG key — remove it from NON_CODES`).toBe(false);
  });
});

// Send-back L8 (spec §Docs): a cold MCP-only consumer reading ONLY this guide must learn that
// non-interactive access exists, how to exchange a token, and the headersHelper output shape.
describe('buildAuthoringGuide — "Service accounts (non-interactive access)" section (send-back L8)', () => {
  it('states the client_credentials exchange, the headersHelper JSON-object shape, and points at DEPLOY.md', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const sec = sectionOf(text, 'Service accounts (non-interactive access)');
    expect(sec).toContain('client_credentials');
    expect(sec).toContain('POST /token');
    expect(sec).toContain('service_account_create');
    expect(sec).toContain('headersHelper');
    expect(sec).toContain('JSON OBJECT');
    expect(sec).toContain('DEPLOY.md');
  });
});

// issue #153 L1 (owner-approved, 2026-10-07): under `gateway:"pi"` the provider table renders only
// the 2 providers harnessProviders allows (providerCapsRows), but the surrounding prose still said
// "exactly one of three providers" / "not Anthropic-direct" — self-contradictory with the table it
// introduces, and actively wrong under pi (anthropic is not a usable alternative there at all).
describe('the "Providers and the model catalog" prose agrees with the rendered table (issue #153 L1)', () => {
  it('no activeHarness (static docs): states three providers, matching the full table', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const s = sectionOf(text, 'Providers and the model catalog');
    expect(s).toMatch(/exactly one of (the )?three providers/i);
    expect(s).toMatch(/anthropic/);
  });

  it('activeHarness:\'pi\': states two providers, never claims "not Anthropic-direct" as an alternative', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, activeHarness: 'pi', harnessProviders: ['openrouter', 'ollama'] });
    const s = sectionOf(text, 'Providers and the model catalog');
    expect(s).not.toMatch(/exactly one of three providers/i);
    expect(s).toMatch(/exactly one of (the )?two providers|openrouter.{0,20}ollama|ollama.{0,20}openrouter/i);
    expect(s).not.toMatch(/not Anthropic-direct/i);
  });

  it('activeHarness:\'sdk\': states three providers (unchanged regression guard)', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, activeHarness: 'sdk' });
    const s = sectionOf(text, 'Providers and the model catalog');
    expect(s).toMatch(/exactly one of (the )?three providers/i);
  });
});

// issue #153 L2 (owner-approved, 2026-10-07): the live pi guide's "Providers and the model catalog"
// section still ended with harnessDisclosureParagraph()'s "This deployment may instead be configured
// with gateway:\"pi\" ... (default and production stay \"sdk\")" — false and backwards on a
// deployment that already IS gateway:"pi" (and "production stay sdk" is not a fact this guide can
// assert about every deployment either).
describe('the harness-disclosure paragraph does not contradict an already-known active harness (issue #153 L2)', () => {
  it('activeHarness:\'pi\': leads with the ACTIVE fact, never the hypothetical "may instead be configured" framing', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, activeHarness: 'pi', harnessProviders: ['openrouter', 'ollama'] });
    const s = sectionOf(text, 'Providers and the model catalog');
    expect(s).not.toMatch(/may instead be configured with `gateway:"pi"`/);
    expect(s).not.toMatch(/production stay `"sdk"`/);
    expect(s).toMatch(/active harness: pi/i);
  });

  it('activeHarness:\'sdk\': leads with the active sdk fact, still discloses pi as the alternative', () => {
    const text = buildAuthoringGuide({ ...CEILINGS, activeHarness: 'sdk' });
    const s = sectionOf(text, 'Providers and the model catalog');
    expect(s).toMatch(/active harness: sdk/i);
    expect(s).toMatch(/gateway:"pi"/);
  });

  it('no activeHarness (static docs): keeps the existing hypothetical framing, unchanged', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const s = sectionOf(text, 'Providers and the model catalog');
    expect(s).toMatch(/may instead be configured with `gateway:"pi"`/);
  });
});

describe('issue #155/#157 follow-up (2026-10-09 re-verification): stale doc nits corrected', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('the dynamic-lane paragraph states rule 3 applies the SAME way as everywhere else (no absent/variable carve-out)', () => {
    expect(text).toMatch(/a dynamic lane earns no exemption at all/);
    expect(text).not.toMatch(/only an absent or variable `allowedTools` on a dynamic-lane call/);
  });

  it('workflow_describe documents toolSurface and the dynamic-lane phases[].agents:[] convention', () => {
    const spec = TOOL_SPECS.find((s) => s.name === 'workflow_describe');
    expect(spec?.description).toMatch(/toolSurface/);
    expect(spec?.description).toMatch(/dynamic/);
  });

  it('states the maxRunDurationMs default as 4 hours, not just "a generous multi-hour default"', () => {
    expect(text).toMatch(/maxRunDurationMs`, 4 HOURS by default/);
  });
});

// Independent-verifier findings, 2026-10-10 round-3 reverify (issues #160/#162): three places the
// prior guide unification left a sentence that is still false (or over-broad) in the specific case
// the tester's repro exercises. Written test-first — RED against the pre-fix text.
describe('issue #160/#162 reverify-2 (2026-10-10, independent-verifier findings)', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('finding 1: the "tracks closely" input/cache claim is scoped to a REPORTED (non-estimated) partial figure — an estimated figure\'s input is a floor, not a close track', () => {
    const budgetSection = sectionOf(text, 'Budget, concurrency, and how wide a fan-out really runs');
    // The old, unscoped sentence claimed EVERY partial figure's input/cache columns track the
    // finalized total closely. That is false the moment `estimated:true` applies (a ceil(chars/4)
    // floor over the dispatched prompt, never the provider's own total) — the paragraph must no
    // longer make the unscoped claim.
    expect(budgetSection).not.toMatch(/`input`\/cache columns track the eventual finalized total closely\. /);
    expect(budgetSection).toMatch(/track the eventual finalized total closely[^.]*\bestimated\b[^.]*absent/i);
    // Same contradiction, same fix, in run_status's own tool description.
    const runStatusSpec = TOOL_SPECS.find((s) => s.name === 'run_status')!;
    expect(runStatusSpec.description).not.toMatch(/`input`\/`cacheRead`\/`cacheWrite` are not affected the same way and track the eventual finalized total closely\./);
    expect(runStatusSpec.description).toMatch(/track the eventual finalized total closely[^.]*\bestimated\b/i);
  });

  it('finding 2: the agent() section names EXACTLY which options need a literal VALUE (allowedTools, bash) — it does not claim every option does', () => {
    const sandboxSection = sectionOf(text, 'The sandbox API');
    // The old blanket sentence, restated in different words, still read as "every option must be
    // a literal" even though `prompt`/`schema`/every other value may be a runtime expression.
    expect(sandboxSection).not.toMatch(/every key must be written `key: <literal>`/);
    expect(sandboxSection).toMatch(/rule on the OBJECT'?S SHAPE, not on every key'?s VALUE/i);
    expect(sandboxSection).toMatch(/only TWO keys additionally require/i);
    expect(sandboxSection).toMatch(/`allowedTools`/);
    expect(sandboxSection).toMatch(/`bash`/);
    // The diagram section's own pointer must name the same two keys, not `allowedTools` alone.
    const diagramSection = sectionOf(text, 'Canonical diagram');
    expect(diagramSection).toMatch(/`allowedTools` and `bash`'?s values in particular/);
  });

  it('finding 4 (reverify-3): "WILL eventually trip" the TOKEN limit always; a USD limit trips too once a provider/model has resolved — only an estimate priced before any resolution (costUSD:0, unpriced:true) never moves the USD arm', () => {
    const budgetSection = sectionOf(text, 'Budget, concurrency, and how wide a fan-out really runs');
    expect(budgetSection).not.toMatch(/counts toward, and WILL eventually\s+trip, a token or USD limit/);
    expect(budgetSection).toMatch(/WILL eventually trip,?\s+a TOKEN limit/i);
    expect(budgetSection).toMatch(/costUSD:0, unpriced:true/);
    expect(budgetSection).toMatch(/counts toward a USD limit too/i);
    expect(budgetSection).not.toMatch(/USD limit never trips/i);
  });
});

// Issue #116 reverify round-6 finding 1: NOT_TRIGGER_OWNER is masked to TRIGGER_NOT_FOUND for
// every non-admin caller (authz.ts's notFoundTemplate) — no caller can receive it on the wire any
// more. Its ERROR_CATALOG entry must therefore stop pointing `see: 'workflow_authoring_guide'`
// (errors.ts's own comment already says so), and the guide's "Authoring rules this engine
// enforces (refused with this code)" section — generated from exactly that `see` field
// (authoringErrorRows()) — must stop advertising a code no caller can ever be refused with.
describe('issue #116 reverify round-6 finding 1: NOT_TRIGGER_OWNER is not advertised as a code the engine still returns', () => {
  it('ERROR_CATALOG.NOT_TRIGGER_OWNER.see is null, matching its NOT_RUN_OWNER/NOT_WORKFLOW_OWNER masked siblings', () => {
    expect(ERROR_CATALOG.NOT_TRIGGER_OWNER.see).toBeNull();
  });

  it('the "Authoring rules this engine enforces" section of the guide does not list NOT_TRIGGER_OWNER', () => {
    const text = buildAuthoringGuide(CEILINGS);
    const section = sectionOf(text, 'Authoring rules this engine enforces');
    expect(section).not.toMatch(/`NOT_TRIGGER_OWNER`/);
  });
});

// UT-355 (v40, DES-276, ARCH-194, TASK-273): the guide gains `decide`/`generateImage` sections — the
// declaration block shape, call signature/return shape, and at least one GUIDE_EXAMPLES entry for
// each primitive (registered against the real engine at Gate 7.5 — this file checks the served
// text + example inventory only).
// Red reason: `buildAuthoringGuide`'s output has no "decide" nor "generateImage" section heading
// yet, and no GUIDE_EXAMPLES entry calls either primitive.
describe('v40: decide/generateImage served text (UT-355, DES-276)', () => {
  it('the guide documents meta.params.decisions.<label> and meta.params.images.<label>', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/meta\.params\.decisions\.<label>/);
    expect(text).toMatch(/meta\.params\.images\.<label>/);
  });

  it('the guide states the PRIMITIVE_FAILED message grammar matching DES-267\'s own regex', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/\(decide\|generateImage\|generateAudio\|embed\|rerank\|transcribe\|generateSpeech\|generateVideo\) '.*' failed:/);
  });

  it('at least one GUIDE_EXAMPLES entry calls decide(...), at least one calls generateImage(...)', () => {
    const scripts = (GUIDE_EXAMPLES as Array<{ script: string }>).map((e) => e.script);
    expect(scripts.some((s) => /\bdecide\s*\(/.test(s))).toBe(true);
    expect(scripts.some((s) => /\bgenerateImage\s*\(/.test(s))).toBe(true);
  });
});

// #169: generateAudio() is documented next to generateImage() — signature, return shape, its own
// declaration block and codes, the wire-priced cost rule, and that an audio-output model belongs to
// generateAudio(), never agent().
describe('#169: generateAudio served text', () => {
  const text = buildAuthoringGuide(CEILINGS);

  it('documents the signature, return shape and meta.params.audio.<label>', () => {
    expect(text).toContain('`await generateAudio(label, { prompt, voice?, inputAudio?, outDir? })` → `{ files, text }`');
    expect(text).toMatch(/meta\.params\.audio\.<label>/);
    expect(text).toContain('openrouter/google/lyria-3-clip-preview');
    expect(text).toMatch(/AUDIO_UNDECLARED/);
    expect(text).toMatch(/AUDIO_DECLARED_NOT_IN_SCRIPT/);
  });

  it('says an audio-output model must use generateAudio(), not agent()', () => {
    expect(text).toMatch(/must be called through `generateAudio\(\)` — declaring it for `agent\(\)` is refused `MODEL_TYPE_MISMATCH`/);
  });

  it('states the cost rule: never PRICE_UNKNOWN, reported cost charged, missing cost unpriced', () => {
    expect(text).toMatch(/`generateAudio\(\)`\/`embed\(\)`\/`rerank\(\)`\/`transcribe\(\)`\/`generateSpeech\(\)`\/`generateVideo\(\)` are never refused this way/);
    expect(text).toMatch(/counts in `unpricedCalls`/);
  });

  it('carries no history markers in the new text', () => {
    const start = text.indexOf('## Decisions, image and audio generation');
    const end = text.indexOf('\n## ', start + 5);
    const sectionText = text.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(sectionText).not.toMatch(/#169|v4\d\b|REQ-|DES-|issue/);
  });
});

// UT-374 (v41, DES-276 delta, ARCH-194, REQ-227/231, TASK-279): served text for the v41 delta —
// the grammar gains `aborted`, the guide states which failures are retried (including the new
// connection-level/network class) and which are not, "timed-out" becomes "timed-out or
// disconnected" for image billing, and run_status's agentFailures sentence names the primitive
// failure word for a decide()/image entry.
//
// Red reason: `PRIMITIVE_FAILED_GRAMMAR` (src/authoring-guide.ts) does not list `aborted` yet, the
// guide has no "retried up to `retries`" paragraph naming a connection-level failure, the billing
// sentence still says only "timed-out", and `tool_specs.ts`'s run_status description says nothing
// about a primitive's own failure word.
describe('v41: served text for the REQ-227 delta / REQ-231 (UT-374, DES-276)', () => {
  it('the PRIMITIVE_FAILED grammar names `aborted` (write was already present)', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/response_too_large\|write\|aborted\)/);
  });

  it('the guide states the retried/not-retried sets, including the connection-level failure class', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/a per-attempt timeout and a connection-level failure/);
    expect(text).toMatch(/retried up to `retries`/);
  });

  it('the image billing sentence covers a disconnected call, not only a timed-out one', () => {
    const text = buildAuthoringGuide(CEILINGS);
    expect(text).toMatch(/a timed-out or disconnected image call may still be billed/);
  });

  it("run_status's description names the primitive failure word for a decide()/image agentFailures entry", () => {
    const runStatus = TOOL_SPECS.find((s) => s.name === 'run_status')!.description;
    expect(runStatus).toMatch(/for a `decide`\/`image`(\/`audio`)? entry `reason` is the primitive('s| )*failure word/);
  });
});
