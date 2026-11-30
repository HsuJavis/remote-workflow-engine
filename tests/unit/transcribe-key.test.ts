// transcribe()'s resume key hashes the audio file's CONTENT: the same path with different bytes is
// a different call (re-run on resume), the same bytes under another name is the same call.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRANSCRIBE_PRIMITIVE } from '../../src/primitives/media.js';
import { primitiveCallKey } from '../../src/direct-models/inputs.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const wav = (fill: number) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32, fill)]);

async function keyFor(root: string, path: string): Promise<string> {
  const input = await TRANSCRIBE_PRIMITIVE.load!(TRANSCRIBE_PRIMITIVE.validate('notes', { audio: path }), { root });
  return JSON.stringify(primitiveCallKey('transcribe', 'notes', 'openrouter/m', TRANSCRIBE_PRIMITIVE.keyInputs(input)));
}

describe('transcribe() resume key', () => {
  it('follows the file content, not its path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rwe-stt-key-'));
    dirs.push(root);
    writeFileSync(join(root, 'a.wav'), wav(1));
    const before = await keyFor(root, 'a.wav');
    writeFileSync(join(root, 'a.wav'), wav(2));
    expect(await keyFor(root, 'a.wav')).not.toBe(before);
    writeFileSync(join(root, 'b.wav'), wav(2));
    expect(await keyFor(root, 'b.wav')).toBe(await keyFor(root, 'a.wav'));
  });

  it('sniffs the format from the bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rwe-stt-key-'));
    dirs.push(root);
    writeFileSync(join(root, 'x.mp3'), wav(1)); // misnamed: really a WAV
    const input = await TRANSCRIBE_PRIMITIVE.load!(TRANSCRIBE_PRIMITIVE.validate('notes', { audio: 'x.mp3' }), { root });
    expect(input.loaded!.format).toBe('wav');
    writeFileSync(join(root, 'junk.wav'), Buffer.from('not audio at all'));
    await expect(TRANSCRIBE_PRIMITIVE.load!(TRANSCRIBE_PRIMITIVE.validate('notes', { audio: 'junk.wav' }), { root })).rejects.toMatchObject({ code: 'IMAGE_PATH_REFUSED' });
  });
});
