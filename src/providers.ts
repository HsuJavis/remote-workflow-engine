// providers.ts (DES-172, ARCH-112, ADR-041, ADR-045, TASK-171, REQ-123, v26; alias mechanism
// removed 2026-09-26 owner decisions): the closed three-member `Provider` union, one
// `PROVIDER_CAPS` capability table, and `parseModelRef` — the ONE normalizer for a model reference.
//
// Every model is now a full `<provider>/<model-id>` string (no alias table, no 'default', no bare
// name of any kind — a bare name is refused UNKNOWN_MODEL wherever it is checked). Split at the
// FIRST `/` only: an openrouter id can itself carry a `/` (`openrouter/openai/gpt-4.1`), and an
// ollama id can carry a `:` (`ollama/qwen2.5:7b`) or a `.` — none of those characters are special to
// this parser, only the first `/` is.
//
// Pure — no SDK import, no `fetch`, no `process.env` — so both gateways, `composeConfig`,
// `models_list` and the guide builder can import it freely without pulling in transport weight.
// `checkModelRef`'s catalog-existence arm takes an already-fetched `ModelCatalogSnapshot` (data, not
// a promise) — the live/last-good/static fetch itself happens elsewhere (ModelBook), keeping this
// file itself I/O-free.
import type { PrimitiveTypeCheck } from './primitives/registry.js';
import { STATIC_ANTHROPIC_RATES, anthropicCanonicalKey } from './models/model-catalog.js';
import type { ModelType, ModelTypeSource } from './models/model-catalog.js';

export const PROVIDERS = ['anthropic', 'openrouter', 'ollama'] as const;
export type Provider = (typeof PROVIDERS)[number];

export function isProvider(v: unknown): v is Provider {
  return typeof v === 'string' && (PROVIDERS as readonly string[]).includes(v);
}

/** `param` is the flat Agent SDK Options field; `restPath` is the (possibly nested) REST-body
 *  path a direct-fetch (non-SDK) transport writes the same value at. */
export type EffortProfile = { param: string; restPath: string[] };

export const PROVIDER_CAPS: Record<
  Provider,
  {
    tools: 'all';
    effort: EffortProfile | null;
    thinking: 'sdk-default' | 'budget-when-declared' | 'disabled';
    /** v26 Gate 7.5 round 1 (REQ-126, VAL-186): whether a mapped effort directive actually REACHES
     *  the provider on this deployment's dispatch path, which is not the same question as whether
     *  the provider has a dial. `effort` above stays the routing fact (what the gateway maps, owner's
     *  call to change); this is the OBSERVED fact, captured against the real API. The guide's provider
     *  table renders THIS one, so the manual stops promising something the wire never carries. */
    effortDelivered: boolean;
  }
> = {
  anthropic: { tools: 'all', effort: { param: 'effort', restPath: ['output_config', 'effort'] }, thinking: 'sdk-default', effortDelivered: true },
  // VAL-186: the SDK maps the budget to `--max-thinking-tokens`, the Claude CLI collapses that to
  // `thinking:{type:'adaptive'}` (budget and the low/high distinction gone at hop 1), and LiteLLM
  // drops the parameter for openrouter — low and high are byte-identical on the wire.
  openrouter: { tools: 'all', effort: { param: 'thinking', restPath: ['thinking', 'budget_tokens'] }, thinking: 'budget-when-declared', effortDelivered: false },
  ollama: { tools: 'all', effort: null, thinking: 'disabled', effortDelivered: false },
};

export interface ModelRef {
  provider: Provider;
  model: string;
}

/** The ONE model-reference normalizer (owner decision 1). Splits at the FIRST `/` only — an
 *  openrouter id can itself carry further `/`s (`openrouter/openai/gpt-4.1` -> model
 *  `openai/gpt-4.1`, matching the price-book key `${provider}/${model}`) — and refuses a bare name
 *  (no slash at all, including the literal `'default'`), an unknown provider prefix, a non-string
 *  input, or an empty model id. Pure syntax only; existence is `checkModelRef`'s job below. */
export function parseModelRef(ref: unknown): ModelRef | undefined {
  if (typeof ref !== 'string') return undefined;
  const i = ref.indexOf('/');
  if (i <= 0) return undefined; // no '/' at all, or a leading '/' (empty provider segment)
  const provider = ref.slice(0, i);
  const model = ref.slice(i + 1);
  if (!isProvider(provider) || model.length === 0) return undefined;
  return { provider, model };
}

/** The pure data `checkModelRef`'s existence arm consults for openrouter/ollama — an
 *  already-fetched snapshot (never a live fetch itself, keeping this module I/O-free). Built from
 *  `ModelBook.snapshot()`'s own `entries`/`source` (see `models/model-book.ts`'s
 *  `toModelCatalogSnapshot` adapter) — anthropic is deliberately never expected in `entries` (it has
 *  no live listing; see the static-table arm below). */
export interface ModelCatalogSnapshot {
  // issue #136: `sameModelAs` rides along optionally (the SAME field `model-catalog.ts`'s
  // `linkSameModels` already stamps on a live catalog's `ModelEntry` rows — `toModelCatalogSnapshot`,
  // model-book.ts, forwards it through unchanged) so `checkModelRef`'s PROVIDER_UNSUPPORTED_BY_HARNESS
  // hint can name a real, catalog-linked OpenRouter ref instead of a hard-coded example that drifts
  // out of date as the catalog's naming does (see `harnessUnsupportedSuggestion` below). Absent on any
  // entry (or the whole snapshot) -> the hint falls back to generic models_list guidance, never a guess.
  // v40 Gate 6 delta (OD-1, DES-270, TASK-267): `modalities` rides the same way as `modelType` —
  // carried unchanged from `model-catalog.ts`'s own `ModelEntry.modalities` through
  // `toModelCatalogSnapshot` — so `checkPrimitiveModelType`'s OD-1 image rule (any output
  // modalities including 'image', whatever `modelType`) can read it off the SAME admission pin.
  entries: ReadonlyArray<{
    provider: string;
    model: string;
    sameModelAs?: readonly string[];
    modelType?: ModelType;
    modelTypeSource?: ModelTypeSource;
    modalities?: { out: readonly string[] };
  }>;
  /** ModelBook's own provenance for `entries`: `'static'` means the live source has never once
   *  succeeded (nothing was actually looked up), so an empty `entries` for THAT reason must be
   *  treated as "unavailable", the same as a genuinely-empty live listing for a provider with no
   *  configured models. Omitted (a caller with no snapshot at all) behaves like `'static'`. */
  source?: 'live' | 'last-good' | 'static';
  /** pi harness v1 owner decision 2: set ONLY when this deployment is running `gateway:"pi"` — the
   *  closed set of providers the pi harness actually supports (`['openrouter', 'ollama']`; never
   *  `'anthropic'` — no Anthropic subscription token/API key is used under pi, since the spike found
   *  a subscription token through a third-party harness is billed as "extra usage"). Rides on this
   *  SAME pure DTO (rather than a new parameter threaded through every caller) because it is already
   *  carried end-to-end, unchanged, to the exact three call sites that must enforce it: registration
   *  (`validateOneAgentSpec`), run_start/resume admission (`validateOneAgentOverride`), and nested-
   *  workflow admission (`RunManager._refuseUnadmittableParams`) — `toModelCatalogSnapshot` is the
   *  ONE place that stamps it, from `ServerConfig.harnessProviders`. Omitted (the "sdk" gateway,
   *  every existing test/call site) -> `checkModelRef` never gates on provider, unchanged. */
  harnessProviders?: readonly Provider[];
}

/** The empty snapshot — every openrouter/ollama ref is accepted with a warning (catalog
 *  "unavailable"), matching a caller that never wired a real one in (e.g. a unit test's direct
 *  `RunManager`/`WorkflowCatalog` construction). */
export const EMPTY_MODEL_CATALOG: ModelCatalogSnapshot = { entries: [] };

export type ModelRefVerdict =
  | { ok: true; provider: Provider; model: string; warning?: string }
  | { ok: false; message: string; code?: 'UNKNOWN_MODEL' | 'PROVIDER_UNSUPPORTED_BY_HARNESS' };

/** issue #136: the PROVIDER_UNSUPPORTED_BY_HARNESS hint's "what to use instead" clause. A
 *  hard-coded example (the original `openrouter/anthropic/claude-sonnet-4-5`) silently went stale —
 *  OpenRouter spells the version with a dot (`claude-sonnet-4.5`), not Anthropic's hyphen — and a
 *  refused author who copied it hit a SECOND error (UNKNOWN_MODEL). Looks up the refused
 *  `anthropic/<model>` row in `catalog.entries` for its `sameModelAs` (model-catalog.ts's
 *  `linkSameModels`, issue #104's cross-provider identity), then picks the first linked ref that is
 *  (a) an openrouter ref, (b) not a `:batch` variant (the non-batch tier is the one worth leading
 *  with), and (c) ACTUALLY present among `catalog.entries` itself — not just named by `sameModelAs` —
 *  so a stale/partial snapshot can never cause this to suggest a ref the same catalog can't back up.
 *  No such row, no linked peer, or nothing resolves -> generic `models_list` guidance, never a guess. */
function harnessUnsupportedSuggestion(provider: Provider, model: string, catalog: ModelCatalogSnapshot): string {
  if (provider === 'anthropic') {
    const row = catalog.entries.find((e) => e.provider === 'anthropic' && e.model === model);
    const candidates = row?.sameModelAs?.filter((ref) => ref.startsWith('openrouter/') && !ref.includes(':')) ?? [];
    for (const ref of candidates) {
      const parsed = parseModelRef(ref);
      if (parsed && catalog.entries.some((e) => e.provider === parsed.provider && e.model === parsed.model)) {
        return `use "${ref}" instead`;
      }
    }
    // issue #136 review L-136-2: no catalog row for this id at all (e.g. a dated id, or any id
    // outside the 4-row static table) has no precomputed `sameModelAs` to read above — fall back to
    // the SAME canonical-identity rule the catalog itself uses to BUILD `sameModelAs` in the first
    // place (model-catalog.ts's `linkSameModels`/`anthropicCanonicalKey`), scanning the catalog's
    // own openrouter rows directly rather than depending on a link already having been computed for
    // this exact id. Still only ever suggests a ref ACTUALLY present in `catalog.entries` — never a
    // guess — and still skips a `:batch` variant.
    const key = anthropicCanonicalKey(model);
    if (key) {
      const match = catalog.entries.find(
        (e) => e.provider === 'openrouter' && e.model.startsWith('anthropic/') && !e.model.includes(':') && anthropicCanonicalKey(e.model) === key,
      );
      if (match) return `use "openrouter/${match.model}" instead`;
    }
  }
  return `check models_list({query:'anthropic/'}) or models_list({provider:'openrouter'}) for the exact openrouter id to use instead`;
}

/** Owner decision 6 — model existence: openrouter/ollama ids are checked against `catalog` when its
 *  listing for that provider is available (refuse `UNKNOWN_MODEL` if the id is absent from it); when
 *  the listing is unavailable (no rows for that provider, or `catalog.source === 'static'` — the
 *  live source has never once succeeded), the ref is ACCEPTED with a warning rather than refused —
 *  "we could not check" must never become "we assume it doesn't exist". Anthropic ids are checked
 *  against the deployment's static price table (`STATIC_ANTHROPIC_RATES`) the SAME way regardless of
 *  `catalog` — anthropic has no live listing at all — and an unknown anthropic id is likewise
 *  ACCEPTED with a warning, never refused: a new Anthropic model must not be blocked by a stale
 *  table. A malformed ref (no provider / unknown provider / empty id) is refused regardless of the
 *  catalog, with a message naming the expected shape and the three providers. */
export function checkModelRef(ref: unknown, catalog: ModelCatalogSnapshot = EMPTY_MODEL_CATALOG): ModelRefVerdict {
  const parsed = parseModelRef(ref);
  if (!parsed) {
    return {
      ok: false,
      code: 'UNKNOWN_MODEL',
      message:
        `"${String(ref)}" is not a valid model reference — expected <provider>/<model-id> where provider is one of ` +
        `${PROVIDERS.join(', ')} (e.g. "anthropic/claude-haiku-4-5-20251001", "openrouter/openai/gpt-4.1", "ollama/qwen2.5:7b")`,
    };
  }
  const { provider, model } = parsed;
  // pi harness v1 owner decision 2: gate BEFORE every per-provider branch below — the anthropic
  // branch in particular would otherwise unconditionally ACCEPT any anthropic ref (it never
  // consults `catalog` at all), so this check must come first, not be folded into that branch.
  if (catalog.harnessProviders !== undefined && !catalog.harnessProviders.includes(provider)) {
    return {
      ok: false,
      code: 'PROVIDER_UNSUPPORTED_BY_HARNESS',
      message:
        `"${provider}/${model}" is refused: this engine runs the pi harness, which supports only ` +
        `${catalog.harnessProviders.join('/')} models — ${harnessUnsupportedSuggestion(provider, model, catalog)}, ` +
        `or an ollama/* model; never "anthropic/*" directly.`,
    };
  }
  if (provider === 'anthropic') {
    if (Object.hasOwn(STATIC_ANTHROPIC_RATES, model)) return { ok: true, provider, model };
    return {
      ok: true,
      provider,
      model,
      warning: `anthropic model "${model}" is not in this deployment's static price table; accepted (a new Anthropic model must never be blocked), but it will price as unknown until the table is updated`,
    };
  }
  const unavailable = catalog.source === 'static' || !catalog.entries.some((e) => e.provider === provider);
  if (unavailable) {
    return {
      ok: true,
      provider,
      model,
      warning: `the ${provider} catalog listing was unavailable when this was checked; accepted without existence verification`,
    };
  }
  const found = catalog.entries.some((e) => e.provider === provider && e.model === model);
  if (!found) {
    return {
      ok: false,
      code: 'UNKNOWN_MODEL',
      message: `"${provider}/${model}" was not found in the ${provider} catalog listing — check models_list({provider:"${provider}"}) for the exact id string to copy`,
    };
  }
  return { ok: true, provider, model };
}

/** v40 (DES-270, ARCH-189, ADR-095, TASK-267): the registration-only type gate for a label that
 *  declares which primitive (`agent`/`decide`/`image`) dispatches it. Required `modelType` per kind
 *  is strict (ADR-095): `agent`→'chat', `decision`→'decision', `image`→'image-gen'. Mirrors
 *  `checkModelRef`'s own "we could not check must never become we assume it doesn't exist" posture
 *  — catalog-unavailable and row-undefined (unknown model) are BOTH `checkModelRef`'s job, not this
 *  one's, so this gate never refuses on either; it only refuses a KNOWN row of the WRONG type.
 *
 *  v40 Gate 6 delta (OD-1): `images.<label>` is no longer gated on `modelType === 'image-gen'` —
 *  an image-and-text chat model (e.g. gemini-2.5-flash-image) is accepted too. The real signal is
 *  the row's OWN catalog output modalities (`modalitiesOut`, carried from `ModelCatalogSnapshot`
 *  entry's `modalities.out`): ok iff it includes `'image'`, whatever `modelType` says. A hand-built
 *  row from before this delta carries no `modalitiesOut` at all — falls back to the pre-delta
 *  `modelType === 'image-gen'` rule so no pre-existing caller/test changes. */
/** The primitives whose model must OUTPUT a given catalog modality (OpenRouter's own word first);
 *  a row with no catalogued modalities falls back to its `modelType`. */
const MODALITY_RULES: Partial<Record<PrimitiveTypeCheck, { modalities: readonly string[]; modelType: ModelType }>> = {
  embedding: { modalities: ['embeddings', 'embedding'], modelType: 'embedding' },
  rerank: { modalities: ['rerank'], modelType: 'rerank' },
  transcription: { modalities: ['transcription'], modelType: 'stt' },
  speech: { modalities: ['speech'], modelType: 'tts' },
  video: { modalities: ['video'], modelType: 'video-gen' },
};

const REQUIRED_MODEL_TYPE: Record<'agent' | 'decision', ModelType> = {
  agent: 'chat',
  decision: 'decision',
};

/** #169: catalog output modalities agent() cannot return — agent() hands the script text only, so
 *  a model whose output includes one of these would have that output silently dropped. */
const NON_TEXT_AGENT_OUTPUTS: readonly string[] = ['audio', 'video'];

/** #169: `audio.<label>` (generateAudio()) mirrors the `images` rule — ok iff the row's catalog
 *  output modalities include 'audio', whatever `modelType` says (Lyria is catalogued 'chat' with
 *  output ["audio","text"]). A row with no `modalitiesOut` falls back to `modelType === 'tts'`.
 *  `agent` additionally refuses any row whose output modalities include audio or video (required
 *  'text-output'), checked BEFORE the unverified-modelType warning arm: the modalities are catalog
 *  evidence even when the modelType itself is only a guess. */
export function checkPrimitiveModelType(
  kind: 'agent' | PrimitiveTypeCheck,
  label: string,
  model: string,
  row: { modelType: ModelType; modelTypeSource: ModelTypeSource; modalitiesOut?: readonly string[] } | undefined,
  catalogAvailable: boolean,
):
  | { ok: true }
  | { ok: true; warning: { code: 'MODEL_TYPE_UNVERIFIED'; label: string; model: string; modelTypeSource: string } }
  | { ok: false; code: 'MODEL_TYPE_MISMATCH'; label: string; model: string; actual: ModelType; required: ModelType | 'image-output' | 'audio-output' | 'text-output' | `${string}-output` } {
  if (!catalogAvailable || row === undefined) return { ok: true };
  if (kind === 'agent' && row.modalitiesOut !== undefined && row.modalitiesOut.some((m) => NON_TEXT_AGENT_OUTPUTS.includes(m))) {
    return { ok: false, code: 'MODEL_TYPE_MISMATCH', label, model, actual: row.modelType, required: 'text-output' };
  }
  if (row.modelType === 'unknown' || row.modelTypeSource === 'id-heuristic') {
    return { ok: true, warning: { code: 'MODEL_TYPE_UNVERIFIED', label, model, modelTypeSource: row.modelTypeSource } };
  }
  if (kind === 'image') {
    if (row.modalitiesOut !== undefined) {
      if (row.modalitiesOut.includes('image')) return { ok: true };
      return { ok: false, code: 'MODEL_TYPE_MISMATCH', label, model, actual: row.modelType, required: 'image-output' };
    }
    if (row.modelType !== 'image-gen') {
      return { ok: false, code: 'MODEL_TYPE_MISMATCH', label, model, actual: row.modelType, required: 'image-gen' };
    }
    return { ok: true };
  }
  if (kind === 'audio') {
    if (row.modalitiesOut !== undefined ? row.modalitiesOut.includes('audio') : row.modelType === 'tts') return { ok: true };
    return { ok: false, code: 'MODEL_TYPE_MISMATCH', label, model, actual: row.modelType, required: 'audio-output' };
  }
  const rule = MODALITY_RULES[kind as keyof typeof MODALITY_RULES];
  if (rule !== undefined) {
    if (row.modalitiesOut !== undefined ? rule.modalities.some((m) => row.modalitiesOut!.includes(m)) : row.modelType === rule.modelType) return { ok: true };
    return { ok: false, code: 'MODEL_TYPE_MISMATCH', label, model, actual: row.modelType, required: `${rule.modalities[0]}-output` };
  }
  const required = REQUIRED_MODEL_TYPE[kind as 'agent' | 'decision'];
  if (row.modelType !== required) {
    return { ok: false, code: 'MODEL_TYPE_MISMATCH', label, model, actual: row.modelType, required };
  }
  return { ok: true };
}
