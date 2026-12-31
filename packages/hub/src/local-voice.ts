import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../voice/transcribe.py', import.meta.url));

export async function localWhisper(audio: Buffer, format: string, model: string, signal?: AbortSignal) {
  const job = run(process.env.DVA_VOICE_PYTHON || 'python3', [script, format, model],
    { timeout: 120000, signal, encoding: 'utf8' });
  job.child.stdin!.on('error', () => { /* Process exit is reported by job. */ }).end(audio);
  try {
    return (await job).stdout.trim();
  } catch (error) {
    if ((error as { code?: number }).code === 65) return '';
    throw new Error('本地识别失败，请检查 DVA_VOICE_PYTHON、faster-whisper 和模型缓存');
  }
}

export async function renderSpeech(provider: 'system' | 'edge-tts', text: string, voice: string, speed: number, signal?: AbortSignal) {
  const edge = provider === 'edge-tts';
  const mac = process.platform === 'darwin';
  const file = join(tmpdir(), 'dva-' + randomUUID() + (edge ? '.mp3' : '.wav'));
  const rate = String(Math.round(175 * speed));
  const options = { timeout: 20000, signal };
  try {
    if (edge) {
      const delta = Math.round((speed - 1) * 100);
      await run('edge-tts', ['--voice', voice || 'zh-CN-XiaoxiaoNeural', '--rate=' + (delta >= 0 ? '+' : '') + delta + '%',
        '--write-media', file, '--text=' + text], options);
    } else if (mac) {
      await run('say', ['-v', voice || 'Tingting', '-r', rate, '-o', file, '--data-format=LEI16@22050', '--', text], options);
    } else {
      await run('espeak-ng', ['-v', voice || 'cmn', '-s', rate, '-w', file, '--', text], options);
    }
    const audioBuffer = await readFile(file);
    if (audioBuffer.length <= (edge ? 0 : mac ? 4096 : 44)) throw new Error('empty audio');
    return { audioBuffer, mimeType: edge ? 'audio/mpeg' : 'audio/wav' };
  } catch {
    throw new Error('语音合成失败，请检查 ' + (edge ? 'edge-tts' : mac ? 'say' : 'espeak-ng') + ' 和所选音色');
  } finally {
    await unlink(file).catch(() => undefined);
  }
}
