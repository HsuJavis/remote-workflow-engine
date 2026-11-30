// v40 (DES-266, ARCH-187/183, TASK-262): pure input layer for decide()/generateImage() — no fs/
// network. Every rejection throws `codedError` with the triggering error code's name embedded in
// `.message` (matches the rest of the codebase's `codedError` convention, e.g. `audited-read.ts`),
// so `toThrow(/CODE/)` at the call site works without a separate lookup.
import type { PrimitiveName } from '../primitives/registry.js';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { codedError } from '../errors.js';
import type { CallKey, DecideAnswer, DecideQuestion, PrimitiveKind } from '../types.js';

type JsonObject = Record<string, unknown>;
type KindWord = PrimitiveName;

export const MAX_DECIDE_QUESTIONS = 32;
export const MAX_DECIDE_STATE_BYTES = 131_072;
export const MAX_IMAGE_PROMPT_BYTES = 16_384;
/** #169: generateAudio()'s prompt cap — lyrics go in the prompt, so the same cap as an image prompt. */
export const MAX_AUDIO_PROMPT_BYTES = 16_384;
export const MAX_INPUT_IMAGES = 4;
export const MAX_OUTDIR_BYTES = 255;

const QUESTION_ID_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Structural-only field path (never a value, never a key drawn from `state`) — the one thing every
 *  `PRIMITIVE_INPUT_INVALID` message is allowed to name beyond the fixed `fieldPath`/`rule` shape. */
function invalid(kindWord: KindWord, label: string, fieldPath: string, rule: string): never {
  throw codedError('PRIMITIVE_INPUT_INVALID', `PRIMITIVE_INPUT_INVALID: ${kindWord} '${label}': ${fieldPath} ${rule}`);
}

function pathRefused(reason: 'escape' | 'not_regular' | 'too_large' | 'unsupported_type', detail: string, kindWord: KindWord = 'generateImage'): never {
  throw codedError('IMAGE_PATH_REFUSED', `IMAGE_PATH_REFUSED: ${kindWord}: ${detail} ${reason}`, { reason });
}

function isPlainObject(v: unknown): v is JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertClosedKeys(label: string, kindWord: KindWord, opts: JsonObject, allowed: readonly string[]): void {
  for (const k of Object.keys(opts)) {
    if (!allowed.includes(k)) invalid(kindWord, label, k, 'is not a recognized argument');
  }
}

function validateQuestion(label: string, id: string, q: unknown): DecideQuestion {
  if (!QUESTION_ID_RE.test(id)) invalid('decide', label, `questions.${id}`, 'is not a valid question id');
  if (!isPlainObject(q)) invalid('decide', label, `questions.${id}`, 'must be an object');
  const instructions = q['instructions'];
  if (typeof instructions !== 'string' || instructions.length === 0) {
    invalid('decide', label, `questions.${id}.instructions`, 'must be a non-empty string');
  }
  const type = q['type'];
  if (type === 'bool') {
    const criteria = q['criteria'];
    if (!isPlainObject(criteria) || Object.keys(criteria).length !== 2
      || typeof criteria['true'] !== 'string' || typeof criteria['false'] !== 'string') {
      invalid('decide', label, `questions.${id}.criteria`, 'must be exactly {true, false}');
    }
    return { type: 'bool', instructions, criteria: { true: String((criteria as JsonObject)['true']), false: String((criteria as JsonObject)['false']) } };
  }
  if (type === 'choice') {
    const criteria = q['criteria'];
    if (!isPlainObject(criteria) || Object.keys(criteria).filter((k) => typeof criteria[k] === 'string').length < 2) {
      invalid('decide', label, `questions.${id}.criteria`, 'must have at least 2 string-valued entries');
    }
    return { type: 'choice', instructions, criteria: criteria as Record<string, string> };
  }
  if (type === 'score') {
    const criteria = q['criteria'];
    if (!Array.isArray(criteria) || criteria.filter((c) => typeof c === 'string').length < 2) {
      invalid('decide', label, `questions.${id}.criteria`, 'must have at least 2 string entries');
    }
    return { type: 'score', instructions, criteria: criteria as string[] };
  }
  invalid('decide', label, `questions.${id}.type`, "must be 'bool', 'choice', or 'score'");
}

export function validateDecideInput(label: string, opts: unknown): { state: JsonObject; questions: Record<string, DecideQuestion> } {
  if (!isPlainObject(opts)) invalid('decide', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'decide', opts, ['state', 'questions']);
  const state = opts['state'];
  if (!isPlainObject(state)) invalid('decide', label, 'state', 'must be an object');
  if (Buffer.byteLength(JSON.stringify(state)) > MAX_DECIDE_STATE_BYTES) {
    invalid('decide', label, 'state', `exceeds ${MAX_DECIDE_STATE_BYTES} bytes`);
  }
  const questionsRaw = opts['questions'];
  if (!isPlainObject(questionsRaw)) invalid('decide', label, 'questions', 'must be an object');
  const ids = Object.keys(questionsRaw);
  if (ids.length < 1 || ids.length > MAX_DECIDE_QUESTIONS) {
    invalid('decide', label, 'questions', `must have between 1 and ${MAX_DECIDE_QUESTIONS} entries`);
  }
  const questions: Record<string, DecideQuestion> = {};
  for (const id of ids) questions[id] = validateQuestion(label, id, questionsRaw[id]);
  return { state, questions };
}

export function validateImageInput(label: string, opts: unknown): { prompt: string; inputImages: string[]; outDir: string | undefined } {
  if (!isPlainObject(opts)) invalid('generateImage', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'generateImage', opts, ['prompt', 'inputImages', 'outDir']);
  const prompt = opts['prompt'];
  if (typeof prompt !== 'string' || prompt.length === 0) invalid('generateImage', label, 'prompt', 'must be a non-empty string');
  if (Buffer.byteLength(prompt) > MAX_IMAGE_PROMPT_BYTES) invalid('generateImage', label, 'prompt', `exceeds ${MAX_IMAGE_PROMPT_BYTES} bytes`);

  const inputImagesRaw = opts['inputImages'];
  let inputImages: string[] = [];
  if (inputImagesRaw !== undefined) {
    if (!Array.isArray(inputImagesRaw) || inputImagesRaw.some((p) => typeof p !== 'string')) {
      invalid('generateImage', label, 'inputImages', 'must be an array of strings');
    }
    if (inputImagesRaw.length > MAX_INPUT_IMAGES) invalid('generateImage', label, 'inputImages', `must have at most ${MAX_INPUT_IMAGES} entries`);
    inputImages = inputImagesRaw as string[];
  }

  const outDirRaw = opts['outDir'];
  let outDir: string | undefined;
  if (outDirRaw !== undefined) {
    if (typeof outDirRaw !== 'string' || outDirRaw.length === 0) invalid('generateImage', label, 'outDir', 'must be a non-empty string');
    if (Buffer.byteLength(outDirRaw) > MAX_OUTDIR_BYTES) invalid('generateImage', label, 'outDir', `exceeds ${MAX_OUTDIR_BYTES} bytes`);
    assertOutDirContained(outDirRaw);
    outDir = outDirRaw;
  }
  return { prompt, inputImages, outDir };
}

/** #169: generateAudio()'s closed `{prompt, outDir?}` — same prompt/outDir rules as generateImage
 *  (no input files: audio models here take a text prompt only). */
export function validateAudioInput(label: string, opts: unknown): { prompt: string; outDir: string | undefined; voice?: string; inputAudio?: string } {
  if (!isPlainObject(opts)) invalid('generateAudio', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'generateAudio', opts, ['prompt', 'voice', 'inputAudio', 'outDir']);
  const voice = opts['voice'];
  if (voice !== undefined && (typeof voice !== 'string' || voice.length === 0 || Buffer.byteLength(voice) > 64)) invalid('generateAudio', label, 'voice', 'must be a non-empty string of at most 64 bytes');
  const inputAudio = opts['inputAudio'];
  if (inputAudio !== undefined && (typeof inputAudio !== 'string' || inputAudio.length === 0 || Buffer.byteLength(inputAudio) > MAX_OUTDIR_BYTES)) invalid('generateAudio', label, 'inputAudio', 'must be a non-empty workspace-relative path');
  const prompt = opts['prompt'];
  if (typeof prompt !== 'string' || prompt.length === 0) invalid('generateAudio', label, 'prompt', 'must be a non-empty string');
  if (Buffer.byteLength(prompt) > MAX_AUDIO_PROMPT_BYTES) invalid('generateAudio', label, 'prompt', `exceeds ${MAX_AUDIO_PROMPT_BYTES} bytes`);
  const outDirRaw = opts['outDir'];
  let outDir: string | undefined;
  if (outDirRaw !== undefined) {
    if (typeof outDirRaw !== 'string' || outDirRaw.length === 0) invalid('generateAudio', label, 'outDir', 'must be a non-empty string');
    if (Buffer.byteLength(outDirRaw) > MAX_OUTDIR_BYTES) invalid('generateAudio', label, 'outDir', `exceeds ${MAX_OUTDIR_BYTES} bytes`);
    assertOutDirContained(outDirRaw, 'generateAudio');
    outDir = outDirRaw;
  }
  return { prompt, outDir, ...(voice !== undefined ? { voice: voice as string } : {}), ...(inputAudio !== undefined ? { inputAudio: inputAudio as string } : {}) };
}

/** embed(): at most this many texts per call, and this many bytes of text in total. */
export const MAX_EMBED_INPUTS = 128;
export const MAX_EMBED_INPUT_BYTES = 1_048_576;

/** embed()'s closed `{input}` — one non-empty string, or a non-empty array of them. Always
 *  normalized to an array (a single string is a one-item list). */
export function validateEmbedInput(label: string, opts: unknown): { input: string[] } {
  if (!isPlainObject(opts)) invalid('embed', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'embed', opts, ['input']);
  const raw = opts['input'];
  const input = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(input) || input.length === 0) invalid('embed', label, 'input', 'must be a non-empty string or a non-empty array of strings');
  if (input.length > MAX_EMBED_INPUTS) invalid('embed', label, 'input', `must have at most ${MAX_EMBED_INPUTS} entries`);
  let bytes = 0;
  for (const [i, t] of input.entries()) {
    if (typeof t !== 'string' || t.length === 0) invalid('embed', label, `input[${i}]`, 'must be a non-empty string');
    bytes += Buffer.byteLength(t);
  }
  if (bytes > MAX_EMBED_INPUT_BYTES) invalid('embed', label, 'input', `exceeds ${MAX_EMBED_INPUT_BYTES} bytes in total`);
  return { input: input as string[] };
}

/** rerank(): bounds on the query, the document list and its total text. */
export const MAX_RERANK_QUERY_BYTES = 16_384;
export const MAX_RERANK_DOCUMENTS = 256;
export const MAX_RERANK_DOCUMENT_BYTES = 1_048_576;

/** rerank()'s closed `{query, documents, topN?}` — a non-empty query, 1..256 non-empty document
 *  strings, and an optional integer `topN` in 1..documents.length. */
export function validateRerankInput(label: string, opts: unknown): { query: string; documents: string[]; topN: number | undefined } {
  if (!isPlainObject(opts)) invalid('rerank', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'rerank', opts, ['query', 'documents', 'topN']);
  const query = opts['query'];
  if (typeof query !== 'string' || query.length === 0) invalid('rerank', label, 'query', 'must be a non-empty string');
  if (Buffer.byteLength(query) > MAX_RERANK_QUERY_BYTES) invalid('rerank', label, 'query', `exceeds ${MAX_RERANK_QUERY_BYTES} bytes`);
  const documents = opts['documents'];
  if (!Array.isArray(documents) || documents.length === 0) invalid('rerank', label, 'documents', 'must be a non-empty array of strings');
  if (documents.length > MAX_RERANK_DOCUMENTS) invalid('rerank', label, 'documents', `must have at most ${MAX_RERANK_DOCUMENTS} entries`);
  let bytes = 0;
  for (const [i, d] of documents.entries()) {
    if (typeof d !== 'string' || d.length === 0) invalid('rerank', label, `documents[${i}]`, 'must be a non-empty string');
    bytes += Buffer.byteLength(d);
  }
  if (bytes > MAX_RERANK_DOCUMENT_BYTES) invalid('rerank', label, 'documents', `exceeds ${MAX_RERANK_DOCUMENT_BYTES} bytes in total`);
  const topN = opts['topN'];
  if (topN !== undefined && (typeof topN !== 'number' || !Number.isInteger(topN) || topN < 1 || topN > documents.length)) {
    invalid('rerank', label, 'topN', `must be an integer from 1 to ${documents.length} (the number of documents)`);
  }
  return { query, documents: documents as string[], topN: topN as number | undefined };
}

/** transcribe(): the optional context prompt's bound. */
export const MAX_TRANSCRIBE_PROMPT_BYTES = 4096;
const LANGUAGE_RE = /^[a-z]{2,3}$/;

/** transcribe()'s closed `{audio, language?, prompt?}` — `audio` a workspace-relative path (read,
 *  contained and sniffed later, at load), `language` an ISO-639 code, `prompt` optional context. */
export function validateTranscribeInput(label: string, opts: unknown): { audio: string; language: string | undefined; prompt: string | undefined } {
  if (!isPlainObject(opts)) invalid('transcribe', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'transcribe', opts, ['audio', 'language', 'prompt']);
  const audio = opts['audio'];
  if (typeof audio !== 'string' || audio.length === 0) invalid('transcribe', label, 'audio', 'must be a non-empty workspace-relative path');
  if (Buffer.byteLength(audio) > MAX_OUTDIR_BYTES) invalid('transcribe', label, 'audio', `exceeds ${MAX_OUTDIR_BYTES} bytes`);
  const language = opts['language'];
  if (language !== undefined && (typeof language !== 'string' || !LANGUAGE_RE.test(language))) invalid('transcribe', label, 'language', "must be a lowercase ISO-639 code such as 'en' or 'zh'");
  const prompt = opts['prompt'];
  if (prompt !== undefined && (typeof prompt !== 'string' || prompt.length === 0)) invalid('transcribe', label, 'prompt', 'must be a non-empty string');
  if (typeof prompt === 'string' && Buffer.byteLength(prompt) > MAX_TRANSCRIBE_PROMPT_BYTES) invalid('transcribe', label, 'prompt', `exceeds ${MAX_TRANSCRIBE_PROMPT_BYTES} bytes`);
  return { audio, language: language as string | undefined, prompt: prompt as string | undefined };
}

/** generateSpeech(): bounds on the text and the free-form voice/style fields. */
export const MAX_SPEECH_TEXT_BYTES = 16_384;
const MAX_SPEECH_FIELD_BYTES = 1024;

/** generateSpeech()'s closed `{text, voice?, format?, instructions?, outDir?}`. `format` is the
 *  file asked for: 'mp3' (the default — what most speech models produce) or 'wav' (Gemini TTS, which
 *  refuses mp3). */
export function validateSpeechInput(label: string, opts: unknown): { text: string; voice: string | undefined; format: 'wav' | 'mp3'; instructions: string | undefined; outDir: string | undefined } {
  if (!isPlainObject(opts)) invalid('generateSpeech', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'generateSpeech', opts, ['text', 'voice', 'format', 'instructions', 'outDir']);
  const text = opts['text'];
  if (typeof text !== 'string' || text.length === 0) invalid('generateSpeech', label, 'text', 'must be a non-empty string');
  if (Buffer.byteLength(text) > MAX_SPEECH_TEXT_BYTES) invalid('generateSpeech', label, 'text', `exceeds ${MAX_SPEECH_TEXT_BYTES} bytes`);
  const optionalString = (key: 'voice' | 'instructions'): string | undefined => {
    const v = opts[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length === 0) invalid('generateSpeech', label, key, 'must be a non-empty string');
    if (Buffer.byteLength(v) > MAX_SPEECH_FIELD_BYTES) invalid('generateSpeech', label, key, `exceeds ${MAX_SPEECH_FIELD_BYTES} bytes`);
    return v;
  };
  const voice = optionalString('voice');
  const instructions = optionalString('instructions');
  const format = opts['format'] ?? 'mp3';
  if (format !== 'wav' && format !== 'mp3') invalid('generateSpeech', label, 'format', "must be 'wav' or 'mp3'");
  const outDirRaw = opts['outDir'];
  let outDir: string | undefined;
  if (outDirRaw !== undefined) {
    if (typeof outDirRaw !== 'string' || outDirRaw.length === 0) invalid('generateSpeech', label, 'outDir', 'must be a non-empty string');
    if (Buffer.byteLength(outDirRaw) > MAX_OUTDIR_BYTES) invalid('generateSpeech', label, 'outDir', `exceeds ${MAX_OUTDIR_BYTES} bytes`);
    assertOutDirContained(outDirRaw, 'generateSpeech');
    outDir = outDirRaw;
  }
  return { text, voice, format, instructions, outDir };
}

/** generateVideo(): bounds and closed vocabularies. */
export const MAX_VIDEO_PROMPT_BYTES = 8192;
export const MAX_VIDEO_DURATION_S = 20;
const VIDEO_RESOLUTIONS = ['360p', '480p', '720p', '1080p'] as const;
const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;

/** generateVideo()'s closed `{prompt, duration?, resolution?, aspectRatio?, audio?, firstFrame?, outDir?}`.
 *  `firstFrame` is a workspace-relative image path (read and sniffed at load). */
export function validateVideoInput(label: string, opts: unknown): {
  prompt: string; duration: number | undefined; resolution: string | undefined; aspectRatio: string | undefined;
  audio: boolean | undefined; firstFrame: string | undefined; outDir: string | undefined;
} {
  if (!isPlainObject(opts)) invalid('generateVideo', label, 'opts', 'must be an object');
  assertClosedKeys(label, 'generateVideo', opts, ['prompt', 'duration', 'resolution', 'aspectRatio', 'audio', 'firstFrame', 'outDir']);
  const prompt = opts['prompt'];
  if (typeof prompt !== 'string' || prompt.length === 0) invalid('generateVideo', label, 'prompt', 'must be a non-empty string');
  if (Buffer.byteLength(prompt) > MAX_VIDEO_PROMPT_BYTES) invalid('generateVideo', label, 'prompt', `exceeds ${MAX_VIDEO_PROMPT_BYTES} bytes`);
  const duration = opts['duration'];
  if (duration !== undefined && (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > MAX_VIDEO_DURATION_S)) invalid('generateVideo', label, 'duration', `must be an integer number of seconds from 1 to ${MAX_VIDEO_DURATION_S}`);
  const resolution = opts['resolution'];
  if (resolution !== undefined && !(VIDEO_RESOLUTIONS as readonly unknown[]).includes(resolution)) invalid('generateVideo', label, 'resolution', `must be one of ${VIDEO_RESOLUTIONS.join(', ')}`);
  const aspectRatio = opts['aspectRatio'];
  if (aspectRatio !== undefined && !(VIDEO_ASPECT_RATIOS as readonly unknown[]).includes(aspectRatio)) invalid('generateVideo', label, 'aspectRatio', `must be one of ${VIDEO_ASPECT_RATIOS.join(', ')}`);
  const audio = opts['audio'];
  if (audio !== undefined && typeof audio !== 'boolean') invalid('generateVideo', label, 'audio', 'must be true or false');
  const firstFrame = opts['firstFrame'];
  if (firstFrame !== undefined && (typeof firstFrame !== 'string' || firstFrame.length === 0 || Buffer.byteLength(firstFrame) > MAX_OUTDIR_BYTES)) invalid('generateVideo', label, 'firstFrame', 'must be a non-empty workspace-relative path');
  const outDirRaw = opts['outDir'];
  let outDir: string | undefined;
  if (outDirRaw !== undefined) {
    if (typeof outDirRaw !== 'string' || outDirRaw.length === 0) invalid('generateVideo', label, 'outDir', 'must be a non-empty string');
    if (Buffer.byteLength(outDirRaw) > MAX_OUTDIR_BYTES) invalid('generateVideo', label, 'outDir', `exceeds ${MAX_OUTDIR_BYTES} bytes`);
    assertOutDirContained(outDirRaw, 'generateVideo');
    outDir = outDirRaw;
  }
  return {
    prompt,
    duration: duration as number | undefined,
    resolution: resolution as string | undefined,
    aspectRatio: aspectRatio as string | undefined,
    audio: audio as boolean | undefined,
    firstFrame: firstFrame as string | undefined,
    outDir,
  };
}

/** Rejects (IMAGE_PATH_REFUSED, reason 'escape') any outDir that could resolve outside the
 *  workspace — checked on the RAW string (never `path.normalize`d first: `normalize('a/../b')`
 *  collapses to `'b'`, which would silently hide the escape). A lone `'.'` segment (anywhere,
 *  including the whole string) is the one allowed dot-form. */
function assertOutDirContained(outDir: string, kindWord: KindWord = 'generateImage'): void {
  if (outDir.startsWith('/')) pathRefused('escape', 'outDir', kindWord);
  for (const segment of outDir.split('/')) {
    if (segment !== '.' && segment.startsWith('.')) pathRefused('escape', 'outDir', kindWord);
  }
}

/** Posix-normalizes and strips a trailing '/' — `'out/ig'`, `'out/ig/'`, and `'./out/ig'` all
 *  collapse to the same key. `undefined` stays `undefined` (no default substitution at this pure
 *  layer — that is the handler's job). */
export function normalizeOutDir(outDir: string | undefined): string | undefined {
  if (outDir === undefined) return undefined;
  const n = posix.normalize(outDir);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v !== null && typeof v === 'object') {
    const out: JsonObject = {};
    for (const k of Object.keys(v as JsonObject).sort()) out[k] = sortKeysDeep((v as JsonObject)[k]);
    return out;
  }
  return v;
}

/** Deterministic, key-order-independent JSON — the ONLY thing `primitiveCallKey` hashes. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeysDeep(v));
}

/** Resume/replay key for a decide()/generateImage()/generateAudio() call — kind-prefixed so the
 *  primitives never collide on the same label/model/inputs. For `kind:'image'`/`'audio'`, `outDir`
 *  is normalized BEFORE hashing so equivalent outDir spellings produce the same key. */
export function primitiveCallKey(kind: PrimitiveKind, label: string, model: string, inputs: unknown): CallKey {
  let toHash = inputs;
  if (isPlainObject(inputs) && 'outDir' in inputs) {
    const raw = inputs['outDir'];
    const normalized = typeof raw === 'string' || raw === undefined ? normalizeOutDir(raw) ?? null : raw;
    toHash = { ...inputs, outDir: normalized };
  }
  const hash = createHash('sha256').update(canonicalJson(toHash)).digest('hex');
  return { prompt: `${kind}:${hash}`, opts: { label, model } };
}

/** True iff `answers` has a value for every asked question id, each shaped and in-range for its
 *  own declared type: a `choice` answer's `choice` is one of `criteria`'s keys; a `bool` answer's
 *  `probability` is finite in [0,1]; a `score` answer's `score` is finite. */
export function checkAnswers(questions: Record<string, DecideQuestion>, answers: Record<string, DecideAnswer>): boolean {
  for (const id of Object.keys(questions)) {
    const q = questions[id]!;
    const a = answers[id];
    if (a === undefined || a.type !== q.type) return false;
    if (a.type === 'bool') {
      if (!Number.isFinite(a.probability) || a.probability < 0 || a.probability > 1) return false;
    } else if (a.type === 'choice') {
      if (!Object.keys(q.criteria).includes(a.choice)) return false;
    } else if (a.type === 'score') {
      if (!Number.isFinite(a.score)) return false;
    }
  }
  return true;
}
