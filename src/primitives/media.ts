// The per-primitive half of RunManager._handleMediaPrimitive: what is specific to one
// OpenRouter-direct primitive (its input checks, its provider call, how its result becomes the
// script-visible value). Everything else — declaration lookup, refusals, resume replay, budget,
// slots, pricing, usage records, journal, events — is shared by the handler.
import type { PrimitiveKind, AudioFile, ImageFile } from '../types.js';
import type { PrimitiveBlock, PrimitiveName } from './registry.js';
import type { DirectDeps, FailedSpend } from '../direct-models/call.js';
import { runAudio, runEmbed, runRerank } from '../direct-models/call.js';
import { validateAudioInput, validateEmbedInput, validateRerankInput } from '../direct-models/inputs.js';
import { writeAudio } from '../direct-models/image-files.js';

/** What every provider call reports back, whatever it produced. */
export interface MediaRunOutcome {
  attempts: number;
  providerMsTotal: number;
  backoffMsTotal: number;
  spends: FailedSpend[];
}

export interface MediaCallSettings {
  /** OpenRouter model id (no `openrouter/` prefix). */
  model: string;
  timeoutMs: number;
  retries: number;
  runSignal: AbortSignal;
  label: string;
}

export interface MediaPrimitiveImpl<I, O extends MediaRunOutcome, V> {
  name: PrimitiveName;
  kind: PrimitiveKind;
  block: PrimitiveBlock;
  /** Closed-key, typed input check; throws a coded `PRIMITIVE_INPUT_INVALID`/`*_PATH_REFUSED`. */
  validate(label: string, raw: unknown): I;
  /** Present iff the primitive writes files: the (unresolved) outDir the input asks for. */
  outDir?(input: I): string | undefined;
  /** What the resume key hashes — the input as the script gave it (a file input by content hash). */
  keyInputs(input: I): unknown;
  run(input: I, settings: MediaCallSettings, deps: DirectDeps): Promise<O>;
  /** Turns a successful call into the script-visible value; `null` = the provider returned nothing
   *  usable (a `no_output` failure). A throw is a `write` failure. `absDir` is set iff `outDir` is. */
  finish(outcome: O, ctx: { root: string; absDir: string | undefined; label: string; callSeq: number }): Promise<V | null>;
  /** The files a value carries — verified on resume replay and listed on the ok event. */
  files?(value: V): ImageFile[] | AudioFile[];
}

type AudioInput = { prompt: string; outDir: string | undefined };
type AudioOutcome = Awaited<ReturnType<typeof runAudio>>;

export const AUDIO_PRIMITIVE: MediaPrimitiveImpl<AudioInput, AudioOutcome, { files: AudioFile[]; text: string }> = {
  name: 'generateAudio',
  kind: 'audio',
  block: 'audio',
  validate: (label, raw) => validateAudioInput(label, raw),
  outDir: (input) => input.outDir,
  keyInputs: (input) => ({ prompt: input.prompt, outDir: input.outDir }),
  run: (input, s, deps) => runAudio({ model: s.model, prompt: input.prompt, timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label }, deps),
  finish: async (outcome, ctx) => {
    const written = await writeAudio(ctx.root, ctx.absDir!, ctx.label, ctx.callSeq, outcome.audio);
    return written === null ? null : { files: [written], text: outcome.text };
  },
  files: (value) => value.files,
};

type EmbedOutcome = Awaited<ReturnType<typeof runEmbed>>;

/** embed(label, { input }) -> { vectors, dimensions } — one vector per input text, in order. */
export const EMBED_PRIMITIVE: MediaPrimitiveImpl<{ input: string[] }, EmbedOutcome, { vectors: number[][]; dimensions: number }> = {
  name: 'embed',
  kind: 'embed',
  block: 'embeddings',
  validate: (label, raw) => validateEmbedInput(label, raw),
  keyInputs: (input) => ({ input: input.input }),
  run: (input, s, deps) => runEmbed({ model: s.model, input: input.input, timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label }, deps),
  finish: async (outcome) => (outcome.vectors.length === 0 ? null : { vectors: outcome.vectors, dimensions: outcome.vectors[0]!.length }),
};

type RerankInput = { query: string; documents: string[]; topN: number | undefined };
type RerankOutcome = Awaited<ReturnType<typeof runRerank>>;

/** rerank(label, { query, documents, topN? }) -> { results: [{ index, score }] }, best first. */
export const RERANK_PRIMITIVE: MediaPrimitiveImpl<RerankInput, RerankOutcome, { results: { index: number; score: number }[] }> = {
  name: 'rerank',
  kind: 'rerank',
  block: 'rerank',
  validate: (label, raw) => validateRerankInput(label, raw),
  keyInputs: (input) => ({ query: input.query, documents: input.documents, topN: input.topN ?? null }),
  run: (input, s, deps) => runRerank({ model: s.model, query: input.query, documents: input.documents, topN: input.topN, timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label }, deps),
  finish: async (outcome) => (outcome.results.length === 0 ? null : { results: outcome.results }),
};

/** The primitives reached through the generic `{t:'primitive'}` IPC message, by script name. */
export const GENERIC_PRIMITIVE_IMPLS: Readonly<Record<string, MediaPrimitiveImpl<any, any, any>>> = {
  embed: EMBED_PRIMITIVE,
  rerank: RERANK_PRIMITIVE,
};
