import type { InboundEnvelope } from '@dva/protocol';

export class VoiceRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const clipLimit = 4 * 1024 * 1024;
type Format = NonNullable<InboundEnvelope['audioFormat']>;

export function audioFormat(value: unknown): Format {
  const format = String(value).split(';')[0].trim().toLowerCase().replace(/^audio\//, '');
  switch (format) {
    case 'mpeg': return 'mp3';
    case 'm4a': case 'x-m4a': return 'mp4';
    case 'ogg': return 'opus';
    case 'webm': case 'mp4': case 'mp3': case 'wav': case 'opus': case 'pcm16': return format;
    default: throw new VoiceRequestError(415, '不支持的录音格式');
  }
}

export function decodeClip(value: unknown): Buffer {
  if (typeof value !== 'string' || !value || value.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new VoiceRequestError(400, '录音为空或编码错误');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > clipLimit) throw new VoiceRequestError(413, '录音超过 4 MiB');
  return bytes;
}
