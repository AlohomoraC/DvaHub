import { spawn } from 'node:child_process';
import { localWhisper, renderSpeech } from './local-voice.js';
import {
  type InboundEnvelope,
  sanitizeVoiceBrief,
  splitIntoSpokenSentences,
  type HubConfig,
} from '@dva/protocol';

export interface SynthesizedAudioChunk {
  sentenceIndex: number;
  sentenceText: string;
  audioBuffer: Buffer;
  mimeType: string;
}

/**
 * Architecture Section 5.3: Pluggable Streaming VoiceEngine
 * Supports local Whisper, SenseVoice and remote ASR,
 * sentence-chunked TTS (system / Doubao / OpenAI / Edge-TTS),
 * Barge-in cancellation via AbortSignal, and `.opus` transcoding for Feishu bubbles.
 */
export class VoiceEngine {
  private recognizing = false;

  constructor(private readonly voiceConfig: HubConfig['voice']) {}

  async transcribe(
    audioBuffer: Buffer,
    format: InboundEnvelope['audioFormat'] = 'wav',
    signal?: AbortSignal,
  ): Promise<string> {
    const cfg = this.voiceConfig.asr;

    if (cfg.provider === 'local-whisper') {
      if (this.recognizing) throw new Error('本地识别繁忙，请稍后再试');
      this.recognizing = true;
      try {
        return await localWhisper(audioBuffer, format, cfg.model || 'tiny', signal);
      } finally {
        this.recognizing = false;
      }
    }

    const timeout = AbortSignal.timeout(30000);
    signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (cfg.provider === 'openai-whisper' && (cfg.api_key || cfg.endpoint)) {
      const endpoint = cfg.endpoint || 'https://api.openai.com/v1/audio/transcriptions';
      const form = new FormData();
      const blob = new Blob([new Uint8Array(audioBuffer)], { type: `audio/${format}` });
      form.append('file', blob, `utterance.${format}`);
      form.append('model', cfg.model || 'whisper-1');
      form.append('language', 'zh');

      const res = await fetch(endpoint, {
        method: 'POST',
        signal,
        headers: cfg.api_key ? { Authorization: `Bearer ${cfg.api_key}` } : {},
        body: form,
      });
      if (!res.ok) {
        throw new Error(`Whisper ASR HTTP ${res.status}`);
      }
      const data = (await res.json()) as { text?: string };
      return (data.text ?? '').trim();
    }

    if ((cfg.provider === 'doubao-streaming' || cfg.provider === 'local-sensevoice') && cfg.endpoint) {
      const res = await fetch(cfg.endpoint, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Audio-Format': format,
          ...(cfg.api_key ? { Authorization: `Bearer ${cfg.api_key}` } : {}),
        },
        body: new Uint8Array(audioBuffer),
      });
      if (!res.ok) {
        throw new Error(`${cfg.provider} ASR HTTP ${res.status}`);
      }
      const data = (await res.json()) as { text?: string; result?: string };
      return (data.text ?? data.result ?? '').trim();
    }

    if (cfg.provider === 'passthrough' && audioBuffer.subarray(0, 5).toString() === 'TEXT:') {
      return audioBuffer.subarray(5).toString().trim();
    }
    throw new Error('未配置可用的语音识别服务');
  }

  /**
   * Synthesizes spoken text sentence-by-sentence so the first sentence plays within ~250ms
   * and immediately halts if `signal` aborts (VAD Barge-in).
   */
  async *synthesizeStreaming(
    rawSpokenText: string,
    maxChars: number = 120,
    signal?: AbortSignal,
  ): AsyncGenerator<SynthesizedAudioChunk, void, void> {
    const cleanText = sanitizeVoiceBrief(rawSpokenText, maxChars);
    const { sentences, remainder } = splitIntoSpokenSentences(cleanText);
    const allSentences = remainder.trim() ? [...sentences, remainder.trim()] : sentences;

    for (let idx = 0; idx < allSentences.length; idx++) {
      if (signal?.aborted) return;
      const sentence = allSentences[idx]!;
      const { audioBuffer, mimeType } = await this.synthesizeSingleSentence(sentence, signal);
      if (signal?.aborted) return;
      yield {
        sentenceIndex: idx,
        sentenceText: sentence,
        audioBuffer,
        mimeType,
      };
    }
  }

  async synthesizeFull(
    rawSpokenText: string,
    maxChars: number = 120,
    signal?: AbortSignal,
  ): Promise<{ cleanText: string; audioBuffer: Buffer; mimeType: string }> {
    const cleanText = sanitizeVoiceBrief(rawSpokenText, maxChars);
    const { audioBuffer, mimeType } = await this.synthesizeSingleSentence(cleanText, signal);
    return { cleanText, audioBuffer, mimeType };
  }

  /**
   * Transcodes synthesized audio to `.opus` for native Feishu mobile voice bubbles via `ffmpeg`.
   * Gracefully returns original buffer if `ffmpeg` is unavailable on host.
   */
  async transcodeToOpus(inputBuffer: Buffer): Promise<{ buffer: Buffer; durationMs: number; isOpus: boolean }> {
    const estimatedDurationMs = Math.max(1000, Math.min(60_000, Math.round((inputBuffer.length / 32000) * 1000)));
    return new Promise((resolve) => {
      const child = spawn(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '24k', '-f', 'opus', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );

      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', () => {
        resolve({ buffer: inputBuffer, durationMs: estimatedDurationMs, isOpus: false });
      });
      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          resolve({ buffer: Buffer.concat(chunks), durationMs: estimatedDurationMs, isOpus: true });
        } else {
          resolve({ buffer: inputBuffer, durationMs: estimatedDurationMs, isOpus: false });
        }
      });

      child.stdin.on('error', () => undefined);
      child.stdin.end(inputBuffer);
    });
  }

  private async readSpeech(res: Response) {
    if (!res.ok || res.headers.get('content-type')?.includes('json')) {
      throw new Error(`语音合成服务异常 HTTP ${res.status}`);
    }
    const audioBuffer = Buffer.from(await res.arrayBuffer());
    if (!audioBuffer.length) throw new Error('语音合成服务返回空音频');
    return { audioBuffer, mimeType: 'audio/mpeg' };
  }

  private async synthesizeSingleSentence(
    text: string,
    signal?: AbortSignal,
  ): Promise<{ audioBuffer: Buffer; mimeType: string }> {
    const tts = this.voiceConfig.tts;
    const voice = tts.voiceId || tts.voice_id || '';
    const speed = tts.speed ?? 1;
    if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) throw new Error('语速应在 0.25 到 4 之间');
    if (tts.provider === 'system' || tts.provider === 'edge-tts') {
      return renderSpeech(tts.provider, text, voice, speed, signal);
    }
    const timeout = AbortSignal.timeout(30000);
    signal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    if (tts.provider === 'openai-tts' && tts.api_key) {
      const endpoint = tts.endpoint || 'https://api.openai.com/v1/audio/speech';
      const res = await fetch(endpoint, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tts.api_key}`,
        },
        body: JSON.stringify({
          model: 'tts-1',
          voice: voice || 'nova',
          input: text,
          speed,
          response_format: 'mp3',
        }),
      });
      return this.readSpeech(res);
    }

    if (tts.provider === 'doubao-tts' && tts.endpoint && tts.api_key) {
      const res = await fetch(tts.endpoint, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tts.api_key}`,
        },
        body: JSON.stringify({
          text,
          voice_type: voice || 'zh_female_cancan',
          speed_ratio: speed,
          encoding: 'mp3',
        }),
      });
      return this.readSpeech(res);
    }

    if (tts.provider !== 'silent-wav') throw new Error('语音合成失败，请检查服务配置');
    return { audioBuffer: generateToneWav(), mimeType: 'audio/wav' };
  }
}

/**
 * Generates a valid 16kHz 16-bit mono PCM WAV buffer with a soft notification chime
 * so Web Audio, PWA PTT tests, and ffmpeg pipelines always receive standards-compliant WAV bytes.
 */
export function generateToneWav(durationMs: number = 350): Buffer {
  const sampleRate = 16000;
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20);  // AudioFormat = PCM
  buffer.writeUInt16LE(1, 22);  // NumChannels = 1
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // ByteRate
  buffer.writeUInt16LE(2, 32);  // BlockAlign
  buffer.writeUInt16LE(16, 34); // BitsPerSample
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const envelope = Math.exp(-t * 6);
    const sample = Math.round(Math.sin(2 * Math.PI * 523.25 * t) * 2800 * envelope);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer;
}
