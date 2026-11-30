// The per-primitive half of RunManager._handleMediaPrimitive: what is specific to one
// OpenRouter-direct primitive (its input checks, its provider call, how its result becomes the
// script-visible value). Everything else — declaration lookup, refusals, resume replay, budget,
// slots, pricing, usage records, journal, events — is shared by the handler.
import type { PrimitiveKind, AudioFile, ImageFile, VideoFile } from '../types.js';
import type { PrimitiveBlock, PrimitiveName } from './registry.js';
import type { DirectDeps, FailedSpend } from '../direct-models/call.js';
import { runAudio, runEmbed, runRerank, runTranscribe, runSpeech, runVideo } from '../direct-models/call.js';
import { validateAudioInput, validateEmbedInput, validateRerankInput, validateTranscribeInput, validateSpeechInput, validateVideoInput } from '../direct-models/inputs.js';
import { writeAudio, writeVideo, readContainedFile, sniffInputAudio, sniffAudioMime, sniffMime, pcm16ToWav } from '../direct-models/image-files.js';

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
  /** Present iff the primitive reads workspace files: reads them (contained, capped, sniffed) into
   *  the input; a throw is a coded refusal (IMAGE_PATH_REFUSED). Runs before the resume lookup, so
   *  the key can hash the file content. */
  load?(input: I, ctx: { root: string }): Promise<I>;
  /** What the resume key hashes — the input as the script gave it (a file input by content hash). */
  keyInputs(input: I): unknown;
  run(input: I, settings: MediaCallSettings, deps: DirectDeps): Promise<O>;
  /** Turns a successful call into the script-visible value; `null` = the provider returned nothing
   *  usable (a `no_output` failure). A throw is a `write` failure. `absDir` is set iff `outDir` is. */
  finish(outcome: O, ctx: { root: string; absDir: string | undefined; label: string; callSeq: number }, input: I): Promise<V | null>;
  /** The files a value carries — verified on resume replay and listed on the ok event. */
  files?(value: V): ImageFile[] | AudioFile[] | VideoFile[];
}

type AudioInput = { prompt: string; outDir: string | undefined; voice?: string; inputAudio?: string; loaded?: { data: Buffer; format: string; sha256: string } };
type AudioOutcome = Awaited<ReturnType<typeof runAudio>>;

export const AUDIO_PRIMITIVE: MediaPrimitiveImpl<AudioInput, AudioOutcome, { files: AudioFile[]; text: string }> = {
  name: 'generateAudio',
  kind: 'audio',
  block: 'audio',
  validate: (label, raw) => validateAudioInput(label, raw),
  outDir: (input) => input.outDir,
  load: async (input, ctx) => {
    if (input.inputAudio === undefined) return input;
    const read = await readContainedFile(ctx.root, input.inputAudio, MAX_TRANSCRIBE_AUDIO_BYTES, sniffInputAudio, `inputAudio ${input.inputAudio}`, 'generateAudio');
    return { ...input, loaded: { data: read.data, format: read.mimeType, sha256: read.sha256 } };
  },
  // a plain prompt keeps exactly its old key; voice / an input file (by content) only when given
  keyInputs: (input) => ({
    prompt: input.prompt,
    outDir: input.outDir,
    ...(input.voice !== undefined ? { voice: input.voice } : {}),
    ...(input.loaded !== undefined ? { inputAudio: input.loaded.sha256 } : {}),
  }),
  run: (input, s, deps) => runAudio({
    model: s.model, prompt: input.prompt, timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label,
    ...(input.voice !== undefined ? { voice: input.voice } : {}),
    ...(input.loaded !== undefined ? { inputAudio: { data: input.loaded.data, format: input.loaded.format } } : {}),
  }, deps),
  finish: async (outcome, ctx, input) => {
    // an audio chat (voice set) streams raw PCM16, which has no header of its own
    const bytes = input.voice !== undefined && outcome.audio.length > 0 && sniffAudioMime(outcome.audio) === null ? pcm16ToWav(outcome.audio) : outcome.audio;
    const written = await writeAudio(ctx.root, ctx.absDir!, ctx.label, ctx.callSeq, bytes);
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

/** transcribe(): the largest audio file accepted (OpenRouter's own upload limit). */
export const MAX_TRANSCRIBE_AUDIO_BYTES = 25 * 1024 * 1024;

type TranscribeInput = { audio: string; language: string | undefined; prompt: string | undefined; loaded?: { data: Buffer; format: string; sha256: string } };
type TranscribeOutcome = Awaited<ReturnType<typeof runTranscribe>>;

/** transcribe(label, { audio, language?, prompt? }) -> { text } — `audio` a workspace file. */
export const TRANSCRIBE_PRIMITIVE: MediaPrimitiveImpl<TranscribeInput, TranscribeOutcome, { text: string }> = {
  name: 'transcribe',
  kind: 'transcribe',
  block: 'transcriptions',
  validate: (label, raw) => validateTranscribeInput(label, raw),
  load: async (input, ctx) => {
    const read = await readContainedFile(ctx.root, input.audio, MAX_TRANSCRIBE_AUDIO_BYTES, sniffInputAudio, `audio ${input.audio}`, 'transcribe');
    return { ...input, loaded: { data: read.data, format: read.mimeType, sha256: read.sha256 } };
  },
  // the file by content: a changed audio file re-runs the call on resume
  keyInputs: (input) => ({ audio: input.loaded!.sha256, language: input.language ?? null, prompt: input.prompt ?? null }),
  run: (input, s, deps) => runTranscribe({ model: s.model, audio: input.loaded!.data, format: input.loaded!.format, language: input.language, prompt: input.prompt, timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label }, deps),
  finish: async (outcome) => ({ text: outcome.text }),
};

type SpeechInput = ReturnType<typeof validateSpeechInput>;
type SpeechOutcome = Awaited<ReturnType<typeof runSpeech>>;

/** generateSpeech(label, { text, voice?, format?, instructions?, outDir? }) -> { files } — one
 *  audio file of the text read aloud, typed by its own bytes. */
export const SPEECH_PRIMITIVE: MediaPrimitiveImpl<SpeechInput, SpeechOutcome, { files: AudioFile[] }> = {
  name: 'generateSpeech',
  kind: 'speech',
  block: 'speech',
  validate: (label, raw) => validateSpeechInput(label, raw),
  outDir: (input) => input.outDir,
  keyInputs: (input) => ({ text: input.text, voice: input.voice ?? null, format: input.format, instructions: input.instructions ?? null, outDir: input.outDir }),
  run: (input, s, deps) => runSpeech({ model: s.model, text: input.text, voice: input.voice, format: input.format, instructions: input.instructions, timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label }, deps),
  finish: async (outcome, ctx) => {
    const written = await writeAudio(ctx.root, ctx.absDir!, ctx.label, ctx.callSeq, outcome.audio);
    return written === null ? null : { files: [written] };
  },
  files: (value) => value.files,
};

/** generateVideo(): the largest first-frame image accepted. */
export const MAX_VIDEO_FIRST_FRAME_BYTES = 10 * 1024 * 1024;

type VideoInput = ReturnType<typeof validateVideoInput> & { loaded?: { data: Buffer; mimeType: string; sha256: string } };
type VideoOutcome = Awaited<ReturnType<typeof runVideo>>;

/** generateVideo(label, { prompt, duration?, resolution?, aspectRatio?, audio?, firstFrame?, outDir? })
 *  -> { files } — one video clip, typed by its own bytes. */
export const VIDEO_PRIMITIVE: MediaPrimitiveImpl<VideoInput, VideoOutcome, { files: VideoFile[] }> = {
  name: 'generateVideo',
  kind: 'video',
  block: 'videos',
  validate: (label, raw) => validateVideoInput(label, raw),
  outDir: (input) => input.outDir,
  load: async (input, ctx) => {
    if (input.firstFrame === undefined) return input;
    const read = await readContainedFile(ctx.root, input.firstFrame, MAX_VIDEO_FIRST_FRAME_BYTES, sniffMime, `firstFrame ${input.firstFrame}`, 'generateVideo');
    return { ...input, loaded: { data: read.data, mimeType: read.mimeType, sha256: read.sha256 } };
  },
  keyInputs: (input) => ({
    prompt: input.prompt, duration: input.duration ?? null, resolution: input.resolution ?? null, aspectRatio: input.aspectRatio ?? null,
    audio: input.audio ?? null, firstFrame: input.loaded?.sha256 ?? null, outDir: input.outDir,
  }),
  run: (input, s, deps) => runVideo({
    model: s.model, prompt: input.prompt, duration: input.duration, resolution: input.resolution, aspectRatio: input.aspectRatio, audio: input.audio,
    firstFrame: input.loaded !== undefined ? { data: input.loaded.data, mimeType: input.loaded.mimeType } : undefined,
    timeoutMs: s.timeoutMs, retries: s.retries, runSignal: s.runSignal, label: s.label,
  }, deps),
  finish: async (outcome, ctx) => {
    const written = await writeVideo(ctx.root, ctx.absDir!, ctx.label, ctx.callSeq, outcome.video);
    return written === null ? null : { files: [written] };
  },
  files: (value) => value.files,
};

/** The primitives reached through the generic `{t:'primitive'}` IPC message, by script name. */
export const GENERIC_PRIMITIVE_IMPLS: Readonly<Record<string, MediaPrimitiveImpl<any, any, any>>> = {
  embed: EMBED_PRIMITIVE,
  rerank: RERANK_PRIMITIVE,
  transcribe: TRANSCRIBE_PRIMITIVE,
  generateSpeech: SPEECH_PRIMITIVE,
  generateVideo: VIDEO_PRIMITIVE,
};
