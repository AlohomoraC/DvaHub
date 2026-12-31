/**
 * D.va Web / H5 Voice Client Engine
 * - Native MediaRecorder capture with Android/Chrome (`audio/webm;codecs=opus`)
 *   and iOS Safari (`audio/mp4`) codec negotiation
 * - Push-to-Talk (PTT) slide-up cancel hysteresis, short-press guard, and
 *   Desktop Web click-to-record vs press-and-hold disambiguation
 * - iOS Safari autoplay unlock (synchronous AudioContext + reusable <audio> gesture warmup)
 * - Mutual-exclusion playback manager with optional Web Speech fallback
 */

export type VoiceAudioFormat = 'webm' | 'mp4' | 'opus' | 'mp3' | 'wav';

export interface VoiceCodecSelection {
  mimeType: string;
  format: VoiceAudioFormat;
  fileExt: string;
}

export interface RecordedVoiceClip {
  blob: Blob;
  mimeType: string;
  format: VoiceAudioFormat;
  durationMs: number;
}

export type VoicePlaybackState = 'idle' | 'playing' | 'blocked';

export interface VoicePlayRequest {
  key: string;
  objectUrl?: string;
  audioBase64?: string;
  mimeType?: string;
}

export interface VoicePlayResult {
  started: boolean;
  autoplayBlocked: boolean;
  usedAudioContext?: boolean;
  error?: string;
}

export const PREFERRED_RECORDING_MIME_TYPES: readonly string[] = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

export const PTT_CANCEL_THRESHOLD_PX = 48;
export const PTT_RECOVER_THRESHOLD_PX = 36;
export const PTT_MIN_DURATION_MS = 350;
export const DESKTOP_HOLD_THRESHOLD_MS = PTT_MIN_DURATION_MS;
export const PTT_MAX_DURATION_MS = 60_000;
export const MAX_VOICE_UPLOAD_BYTES = 2_500_000;

/**
 * Valid 1-sample 8kHz mono 16-bit PCM silent WAV (46 bytes) used to unlock
 * iOS Safari's HTMLAudioElement inside a user gesture before async fetch returns.
 */
export const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==';

export function mapMimeTypeToAudioFormat(mimeType: string): VoiceAudioFormat {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) {
    return 'mp4';
  }
  if (lower.includes('webm')) {
    return 'webm';
  }
  if (lower.includes('ogg') || lower.includes('opus')) {
    return 'opus';
  }
  if (lower.includes('mpeg') || lower.includes('mp3')) {
    return 'mp3';
  }
  if (lower.includes('wav')) {
    return 'wav';
  }
  return 'webm';
}

export function fileExtForAudioFormat(format: VoiceAudioFormat): string {
  switch (format) {
    case 'mp4':
      return 'm4a';
    case 'opus':
      return 'ogg';
    case 'mp3':
      return 'mp3';
    case 'wav':
      return 'wav';
    default:
      return 'webm';
  }
}

/**
 * Negotiates the best MediaRecorder MIME type across Android/Chrome (webm/opus)
 * and iOS Safari (mp4/aac).
 */
export function selectRecordingCodec(
  isTypeSupported?: (mime: string) => boolean,
): VoiceCodecSelection {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (mime: string) => MediaRecorder.isTypeSupported(mime)
      : undefined);

  if (checker) {
    for (const candidate of PREFERRED_RECORDING_MIME_TYPES) {
      try {
        if (checker(candidate)) {
          const format = mapMimeTypeToAudioFormat(candidate);
          return {
            mimeType: candidate,
            format,
            fileExt: fileExtForAudioFormat(format),
          };
        }
      } catch {
        // Ignore browser quirks when probing unsupported codec strings
      }
    }
  }

  return {
    mimeType: '',
    format: 'webm',
    fileExt: 'webm',
  };
}

/**
 * Slide-up cancel gesture state machine with hysteresis to prevent UI flicker
 * near the cancel threshold.
 */
export function computePttCancelState(
  startY: number,
  currentY: number,
  currentlyCancelling: boolean,
  cancelThresholdPx: number = PTT_CANCEL_THRESHOLD_PX,
  recoverThresholdPx: number = PTT_RECOVER_THRESHOLD_PX,
): boolean {
  const deltaUp = startY - currentY;
  if (!currentlyCancelling) {
    return deltaUp >= cancelThresholdPx;
  }
  return deltaUp >= recoverThresholdPx;
}

export function evaluatePttRelease(
  elapsedMs: number,
  cancelled: boolean,
  minDurationMs: number = PTT_MIN_DURATION_MS,
): 'transcribe' | 'cancel' | 'too_short' {
  if (cancelled) return 'cancel';
  if (elapsedMs < minDurationMs) return 'too_short';
  return 'transcribe';
}

/**
 * Disambiguates Desktop Web click-to-record vs press-and-hold on the mic button:
 * - If user slid up to cancel -> 'cancel'
 * - If press was held >= holdThresholdMs after recorder became active -> 'transcribe'
 * - Otherwise (quick click or browser permission dialog was open) -> 'lock_recording'
 */
export function resolveDesktopMicRelease(opts: {
  recorderReady: boolean;
  elapsedMs: number;
  cancelled: boolean;
  holdThresholdMs?: number;
}): 'cancel' | 'transcribe' | 'lock_recording' {
  if (opts.cancelled) return 'cancel';
  const threshold = opts.holdThresholdMs ?? DESKTOP_HOLD_THRESHOLD_MS;
  if (opts.recorderReady && opts.elapsedMs >= threshold) {
    return 'transcribe';
  }
  return 'lock_recording';
}

export function formatVoiceDuration(durationMs: number): string {
  const totalSec = Math.max(1, Math.round(durationMs / 1000));
  if (totalSec < 60) {
    return `${totalSec}"`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatRecordingTimer(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Client-side mirror of D.va's "Four Nevers" (四不讲) spoken sanitizer for
 * browser speechSynthesis fallback when backend TTS is unavailable.
 */
export function sanitizeSpokenTextForClient(raw: string, maxChars: number = 120): string {
  let text = (raw || '').trim();
  if (!text) return '暂无可播报内容。';

  text = text.replace(/```[\s\S]*?```/g, '');
  text = text.replace(/https?:\/\/\S+/gi, '相关链接');
  text = text.replace(/(?:~\/|\/|[a-zA-Z0-9_.-]+\/)[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+/g, '相关文件');
  text = text.replace(/\b[0-9a-f]{7,40}\b/gi, '');
  text = text.replace(/\b[a-zA-Z_][a-zA-Z0-9_]*\([^)]*\)/g, '相关逻辑');
  text = text.replace(/\b[a-zA-Z]+_[a-zA-Z0-9_]+\b/g, '对应模块');
  text = text.replace(/`([^`]*)`/g, '$1');
  text = text.replace(/^#{1,6}\s+/gm, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/\*([^*]+)\*/g, '$1');
  text = text.replace(/^\s*[-*+]\s+/gm, '');
  text = text.replace(/^\s*\d+\.\s+/gm, '');
  text = text.replace(/\|/g, ' ');
  text = text.replace(/[_/\\]+/g, ' ');
  text = text.replace(/\s*\n+\s*/g, '，').replace(/\s{2,}/g, ' ').trim();
  text = text.replace(/，{2,}/g, '，').replace(/[，,]\s*([。！？!?])/g, '$1');

  if (!text) return '任务状态已更新，详情可在界面查看。';

  if (text.length > maxChars) {
    const slice = text.slice(0, maxChars);
    const lastPunct = Math.max(
      slice.lastIndexOf('。'),
      slice.lastIndexOf('！'),
      slice.lastIndexOf('？'),
      slice.lastIndexOf('，'),
    );
    text =
      (lastPunct >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastPunct) : slice).replace(
        /[，、,\s]+$/,
        '',
      ) + '。';
  } else if (!/[。！？.!?]$/.test(text)) {
    text += '。';
  }

  return text;
}

export function describeMicError(err: unknown, isSecureContext: boolean = true): string {
  if (!isSecureContext) {
    return '录音需要 HTTPS 安全环境，请通过 HTTPS 或 localhost 访问后重试';
  }
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name || '')
      : '';
  const msg =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    if (/system/i.test(msg)) {
      return '麦克风权限被拒绝，请在系统隐私与安全性设置中允许当前浏览器访问麦克风';
    }
    return '麦克风权限被拒绝，请在浏览器地址栏左侧站点权限或系统隐私设置中允许麦克风访问';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未检测到可用的麦克风设备';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风正被其他应用占用，请稍后重试';
  }
  if (name === 'NotSupportedError') {
    return '当前浏览器不支持原生录音，请切换最新版 Safari 或 Chrome';
  }
  if (msg) {
    return `无法启动录音：${msg}`;
  }
  return '无法启动麦克风录音，请检查浏览器权限';
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === 'function') {
    const buf = await blob.arrayBuffer();
    return bytesToBase64(new Uint8Array(buf));
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const commaIdx = dataUrl.indexOf(',');
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = () => reject(new Error('音频编码失败'));
    reader.readAsDataURL(blob);
  });
}

export function base64ToBlob(base64: string, mimeType: string = 'audio/mpeg'): Blob {
  const bytes = base64ToBytes(base64);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: mimeType || 'audio/mpeg' });
}

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

/**
 * Native MediaRecorder wrapper with safe lifecycle teardown (prevents leaked mic tracks
 * when users release PTT before getUserMedia resolves).
 */
export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private selectedCodec: VoiceCodecSelection = selectRecordingCodec();
  private starting = false;
  private captureId = 0;
  private maxTimerId: number | null = null;
  private onMaxReached: (() => void) | null = null;

  get isRecording(): boolean {
    return this.starting || this.recorder?.state === 'recording';
  }

  get isReady(): boolean {
    return !this.starting && this.recorder?.state === 'recording';
  }

  get elapsedMs(): number {
    return this.startedAt > 0 ? Math.max(0, Date.now() - this.startedAt) : 0;
  }

  async start(
    opts: {
      maxDurationMs?: number;
      onReady?: () => void;
      onMaxDurationReached?: () => void;
    } = {},
  ): Promise<void> {
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      throw new Error(describeMicError(null, false));
    }
    if (!isVoiceRecordingSupported()) {
      const err = new Error('MediaRecorder unavailable');
      err.name = 'NotSupportedError';
      throw err;
    }

    this.cleanup();
    this.starting = true;
    const captureId = ++this.captureId;
    this.chunks = [];
    this.onMaxReached = opts.onMaxDurationReached ?? null;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (captureId !== this.captureId) return;
      this.starting = false;
      throw err;
    }

    if (captureId !== this.captureId) {
      this.stopTracks(stream);
      return;
    }

    this.stream = stream;
    try {
      this.startRecorder(stream, opts);
    } catch (err) {
      this.cancel();
      throw err;
    }
  }

  private startRecorder(stream: MediaStream, opts: Parameters<VoiceRecorder['start']>[0] = {}): void {
    this.selectedCodec = selectRecordingCodec();

    let recorder: MediaRecorder;
    try {
      const options: MediaRecorderOptions = {};
      if (this.selectedCodec.mimeType) {
        options.mimeType = this.selectedCodec.mimeType;
      }
      options.audioBitsPerSecond = 32000;
      recorder = new MediaRecorder(stream, options);
    } catch {
      // Retry without optional audioBitsPerSecond / mimeType if Safari rejects options
      recorder = this.selectedCodec.mimeType
        ? new MediaRecorder(stream, { mimeType: this.selectedCodec.mimeType })
        : new MediaRecorder(stream);
    }

    this.recorder = recorder;
    recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    this.startedAt = Date.now();
    this.starting = false;
    recorder.start(200);
    opts.onReady?.();

    const limitMs = opts.maxDurationMs ?? PTT_MAX_DURATION_MS;
    if (limitMs > 0) {
      this.maxTimerId = window.setTimeout(() => {
        if (this.recorder?.state === 'recording') {
          this.onMaxReached?.();
        }
      }, limitMs);
    }
  }

  async stop(): Promise<RecordedVoiceClip | null> {
    this.clearMaxTimer();
    if (this.starting) {
      this.cancel();
      return null;
    }
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive') {
      this.cleanup();
      return null;
    }

    const durationMs = Math.max(0, Date.now() - this.startedAt);
    const mimeHint = recorder.mimeType || this.selectedCodec.mimeType || 'audio/webm';

    const blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => {
        const finalType =
          this.chunks.find((c) => c.type)?.type || mimeHint || 'audio/webm';
        resolve(new Blob(this.chunks, { type: finalType }));
      };
      try {
        recorder.stop();
      } catch {
        resolve(new Blob(this.chunks, { type: mimeHint }));
      }
    });

    this.cleanup();
    if (blob.size === 0) return null;

    const finalMime = blob.type || mimeHint;
    const format = mapMimeTypeToAudioFormat(finalMime);
    return {
      blob,
      mimeType: finalMime,
      format,
      durationMs,
    };
  }

  cancel(): void {
    this.clearMaxTimer();
    this.captureId++;
    const recorder = this.recorder;
    if (recorder && recorder.state !== 'inactive') {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors during cancel
      }
    }
    this.cleanup();
  }

  private clearMaxTimer(): void {
    if (this.maxTimerId !== null) {
      clearTimeout(this.maxTimerId);
      this.maxTimerId = null;
    }
  }

  private stopTracks(stream: MediaStream | null): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors
      }
    }
  }

  private cleanup(): void {
    this.clearMaxTimer();
    this.stopTracks(this.stream);
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.startedAt = 0;
    this.starting = false;
  }
}

export interface VoiceAudioPlayerDeps {
  createAudioElement?: () => HTMLAudioElement;
  createAudioContext?: () => AudioContext | null;
  speechSynthesis?: SpeechSynthesis | null;
  onStateChange?: (activeKey: string | null, state: VoicePlaybackState) => void;
}

/**
 * Dual-layer iOS Safari compatible voice playback manager.
 * 1. Synchronously unlocks both AudioContext and a reusable <audio playsinline>
 *    element during the user's PTT release / tap gesture.
 * 2. Plays returned TTS audio immediately after async network fetch, falling back
 *    to AudioContext decoding if <audio>.play() hits NotAllowedError, and gracefully
 *    surfacing `autoplayBlocked` if still restricted so the bubble button replays in 1 tap.
 */
export class VoiceAudioPlayer {
  private audioEl: HTMLAudioElement | null = null;
  private audioCtx: AudioContext | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeKey: string | null = null;
  private activeState: VoicePlaybackState = 'idle';
  private unlocked = false;
  private playSeq = 0;
  private readonly blobUrlCache = new Map<string, string>();
  private readonly deps: VoiceAudioPlayerDeps;

  constructor(deps: VoiceAudioPlayerDeps = {}) {
    this.deps = deps;
  }

  get isUnlocked(): boolean {
    return this.unlocked;
  }

  get currentKey(): string | null {
    return this.activeKey;
  }

  get currentState(): VoicePlaybackState {
    return this.activeState;
  }

  isPlaying(key: string): boolean {
    return this.activeKey === key && this.activeState === 'playing';
  }

  /**
   * Must be invoked SYNCHRONOUSLY inside a user gesture (`pointerup`, `touchend`, `click`)
   * so iOS Safari permits subsequent async playback after ASR + LLM + TTS returns.
   */
  unlockForAutoplay(): void {
    // Layer A: Unlock Web Audio API AudioContext
    try {
      const ctx = this.ensureAudioContext();
      if (ctx) {
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => undefined);
        }
        if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
          const silentBuffer = ctx.createBuffer(1, 1, 22050);
          const source = ctx.createBufferSource();
          source.buffer = silentBuffer;
          source.connect(ctx.destination);
          source.start(0);
        }
        this.unlocked = true;
      }
    } catch {
      // Ignore AudioContext unlock errors on restricted runtimes
    }

    // Layer B: Warm up persistent <audio playsinline> element with tiny silent WAV
    try {
      const audio = this.ensureAudioElement();
      if (audio && this.activeState !== 'playing') {
        audio.src = SILENT_WAV_DATA_URI;
        const p = audio.play();
        if (p && typeof p.then === 'function') {
          p.then(() => {
            if (this.activeState !== 'playing' && audio.src === SILENT_WAV_DATA_URI) {
              audio.pause();
              audio.currentTime = 0;
            }
            this.unlocked = true;
          }).catch(() => undefined);
        } else {
          this.unlocked = true;
        }
      }
    } catch {
      // Ignore <audio> warmup errors
    }
  }

  async play(req: VoicePlayRequest): Promise<VoicePlayResult> {
    this.stop();
    const seq = ++this.playSeq;
    const url = this.resolvePlayableUrl(req);
    if (!url && !req.audioBase64) {
      return { started: false, autoplayBlocked: false, error: '没有可播放的音频数据' };
    }

    // Attempt 1: Persistent unlocked <audio> element
    const audio = this.ensureAudioElement();
    if (audio && url) {
      try {
        this.setState(req.key, 'playing');
        audio.onended = () => {
          if (seq === this.playSeq) {
            this.setState(null, 'idle');
          }
        };
        audio.onerror = () => {
          if (seq === this.playSeq) {
            this.setState(null, 'idle');
          }
        };
        audio.src = url;
        audio.currentTime = 0;
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === 'function') {
          await playPromise;
        }
        if (seq !== this.playSeq) {
          return { started: false, autoplayBlocked: false };
        }
        this.unlocked = true;
        return { started: true, autoplayBlocked: false, usedAudioContext: false };
      } catch (err) {
        if (seq !== this.playSeq) return { started: false, autoplayBlocked: false };
        const isNotAllowed = isAutoplayNotAllowedError(err);
        if (!isNotAllowed && !req.audioBase64) {
          if (seq === this.playSeq) this.setState(null, 'idle');
          return {
            started: false,
            autoplayBlocked: false,
            error: err instanceof Error ? err.message : '音频播放失败',
          };
        }
        // Fall through to AudioContext attempt when base64 bytes are available
      }
    }

    // Attempt 2: Unlocked AudioContext decodeAudioData (crucial iOS Safari async fallback)
    if (req.audioBase64) {
      const ctx = this.ensureAudioContext();
      if (ctx && typeof ctx.decodeAudioData === 'function') {
        try {
          if (ctx.state === 'suspended') {
            // A policy-blocked resume can stay pending until the next gesture.
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                ctx.resume(),
                new Promise<void>((resolve) => { timeout = setTimeout(resolve, 800); }),
              ]);
            } finally {
              clearTimeout(timeout);
            }
            if (seq !== this.playSeq) return { started: false, autoplayBlocked: false };
            if (ctx.state === 'suspended') {
              this.setState(req.key, 'blocked');
              return { started: false, autoplayBlocked: true };
            }
          }
          const bytes = base64ToBytes(req.audioBase64);
          const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          const decoded = await ctx.decodeAudioData(arrayBuf);
          if (seq !== this.playSeq) {
            return { started: false, autoplayBlocked: false };
          }
          const source = ctx.createBufferSource();
          source.buffer = decoded;
          source.connect(ctx.destination);
          this.activeSource = source;
          this.setState(req.key, 'playing');
          source.onended = () => {
            if (this.activeSource === source) {
              this.activeSource = null;
            }
            if (seq === this.playSeq) {
              this.setState(null, 'idle');
            }
          };
          source.start(0);
          this.unlocked = true;
          return { started: true, autoplayBlocked: false, usedAudioContext: true };
        } catch (err) {
          if (seq === this.playSeq) {
            const blocked = isAutoplayNotAllowedError(err);
            this.setState(blocked ? req.key : null, blocked ? 'blocked' : 'idle');
            return {
              started: false,
              autoplayBlocked: blocked,
              error: blocked ? undefined : err instanceof Error ? err.message : '音频解码失败',
            };
          }
        }
      }
    }

    if (seq === this.playSeq) {
      this.setState(req.key, 'blocked');
    }
    return { started: false, autoplayBlocked: true };
  }

  playSpeechFallback(key: string, rawText: string): VoicePlayResult {
    this.stop();
    const synth =
      this.deps.speechSynthesis !== undefined
        ? this.deps.speechSynthesis
        : typeof window !== 'undefined' && 'speechSynthesis' in window
          ? window.speechSynthesis
          : null;

    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
      return { started: false, autoplayBlocked: false, error: '当前浏览器不支持本地语音合成' };
    }

    const spoken = sanitizeSpokenTextForClient(rawText, 140);
    const seq = ++this.playSeq;
    try {
      synth.cancel();
      const utter = new SpeechSynthesisUtterance(spoken);
      utter.lang = 'zh-CN';
      utter.rate = 1.05;
      const voices = typeof synth.getVoices === 'function' ? synth.getVoices() : [];
      const zhVoice = voices.find((v) => /^zh(-CN)?/i.test(v.lang));
      if (zhVoice) utter.voice = zhVoice;
      utter.onend = () => {
        if (seq === this.playSeq) this.setState(null, 'idle');
      };
      utter.onerror = () => {
        if (seq === this.playSeq) this.setState(null, 'idle');
      };
      this.setState(key, 'playing');
      synth.speak(utter);
      return { started: true, autoplayBlocked: false };
    } catch (err) {
      this.setState(null, 'idle');
      return {
        started: false,
        autoplayBlocked: false,
        error: err instanceof Error ? err.message : '语音播报失败',
      };
    }
  }

  rekeyActive(oldKey: string, newKey: string): void {
    if (this.activeKey === oldKey) {
      this.activeKey = newKey;
      this.deps.onStateChange?.(this.activeKey, this.activeState);
    }
    const cachedUrl = this.blobUrlCache.get(oldKey);
    if (cachedUrl) {
      this.blobUrlCache.delete(oldKey);
      this.blobUrlCache.set(newKey, cachedUrl);
    }
  }

  stop(): void {
    this.playSeq++;
    if (this.audioEl) {
      this.audioEl.onended = null;
      this.audioEl.onerror = null;
      try {
        this.audioEl.pause();
        this.audioEl.currentTime = 0;
      } catch {
        // Ignore pause errors
      }
    }
    if (this.activeSource) {
      this.activeSource.onended = null;
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // Ignore stop errors
      }
      this.activeSource = null;
    }
    const synth =
      this.deps.speechSynthesis !== undefined
        ? this.deps.speechSynthesis
        : typeof window !== 'undefined' && 'speechSynthesis' in window
          ? window.speechSynthesis
          : null;
    if (synth) {
      try {
        synth.cancel();
      } catch {
        // Ignore cancel errors
      }
    }
    if (this.activeKey !== null || this.activeState !== 'idle') {
      this.setState(null, 'idle');
    }
  }

  dispose(): void {
    this.stop();
    for (const url of this.blobUrlCache.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
    this.blobUrlCache.clear();
  }

  private resolvePlayableUrl(req: VoicePlayRequest): string | null {
    if (req.objectUrl) return req.objectUrl;
    if (!req.audioBase64) return null;
    const cached = this.blobUrlCache.get(req.key);
    if (cached) return cached;
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = base64ToBlob(req.audioBase64, req.mimeType || 'audio/mpeg');
      const url = URL.createObjectURL(blob);
      this.blobUrlCache.set(req.key, url);
      return url;
    }
    return `data:${req.mimeType || 'audio/mpeg'};base64,${req.audioBase64}`;
  }

  private ensureAudioElement(): HTMLAudioElement | null {
    if (this.audioEl) return this.audioEl;
    if (this.deps.createAudioElement) {
      this.audioEl = this.deps.createAudioElement();
      return this.audioEl;
    }
    if (typeof document === 'undefined') return null;
    const el = document.createElement('audio');
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');
    this.audioEl = el;
    return el;
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.audioCtx) return this.audioCtx;
    if (this.deps.createAudioContext) {
      this.audioCtx = this.deps.createAudioContext();
      return this.audioCtx;
    }
    if (typeof window === 'undefined') return null;
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      this.audioCtx = new Ctor();
    } catch {
      this.audioCtx = null;
    }
    return this.audioCtx;
  }

  private setState(key: string | null, state: VoicePlaybackState): void {
    this.activeKey = key;
    this.activeState = state;
    this.deps.onStateChange?.(key, state);
  }
}

function isAutoplayNotAllowedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name || '') : '';
  if (name === 'NotAllowedError') return true;
  const msg = 'message' in err ? String((err as { message?: unknown }).message || '') : '';
  return /not allowed|user gesture|autoplay|interact/i.test(msg);
}

export async function transcribeIntoDraft(
  clip: RecordedVoiceClip,
  input: HTMLTextAreaElement,
  request: (route: string, init: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<void> {
  if (!clip.blob.size) throw new Error('录音为空，请重试');
  if (clip.blob.size > MAX_VOICE_UPLOAD_BYTES) throw new Error('录音过大，请缩短后重试');
  let response: Response;
  try {
    response = await request('/api/v1/voice/asr', {
      method: 'POST',
      body: clip.blob,
      headers: { 'Content-Type': clip.mimeType || `audio/${clip.format}` },
      signal,
    });
  } catch {
    throw new Error('语音识别连接失败，请检查网络后重试');
  }
  const data = await response.json().catch(() => null);
  if (signal.aborted) return;
  if (!response.ok || !data) {
    throw new Error(typeof data?.error === 'string' && data.error || '语音识别失败，请重试');
  }
  const text = typeof data.text === 'string' ? data.text.trim() : '';
  if (!text) throw new Error('未识别到有效语音，请重试');

  // Read at completion so edits made while Whisper was running survive.
  const draft = input.value;
  input.value = draft + (draft && !/\s$/.test(draft) ? '\n' : '') + text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
