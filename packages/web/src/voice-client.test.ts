import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SILENT_WAV_DATA_URI,
  VoiceAudioPlayer,
  VoiceRecorder,
  transcribeIntoDraft,
  base64ToBytes,
  blobToBase64,
  bytesToBase64,
  computePttCancelState,
  describeMicError,
  evaluatePttRelease,
  formatRecordingTimer,
  formatVoiceDuration,
  mapMimeTypeToAudioFormat,
  resolveDesktopMicRelease,
  sanitizeSpokenTextForClient,
  selectRecordingCodec,
  type VoicePlaybackState,
} from './voice-client.js';

describe('@dva/web H5 & Desktop voice client', () => {
  it('selects audio/webm;codecs=opus on Android/Chrome and degrades to audio/mp4 on iOS Safari', () => {
    const chromeCodec = selectRecordingCodec((mime) => mime === 'audio/webm;codecs=opus' || mime === 'audio/webm');
    assert.equal(chromeCodec.mimeType, 'audio/webm;codecs=opus');
    assert.equal(chromeCodec.format, 'webm');
    assert.equal(chromeCodec.fileExt, 'webm');

    const iosSafariCodec = selectRecordingCodec((mime) => mime === 'audio/mp4');
    assert.equal(iosSafariCodec.mimeType, 'audio/mp4');
    assert.equal(iosSafariCodec.format, 'mp4');
    assert.equal(iosSafariCodec.fileExt, 'm4a');

    const iosAacCodec = selectRecordingCodec((mime) => mime === 'audio/mp4;codecs=mp4a.40.2' || mime === 'audio/mp4');
    assert.equal(iosAacCodec.mimeType, 'audio/mp4;codecs=mp4a.40.2');
    assert.equal(iosAacCodec.format, 'mp4');
    assert.equal(iosAacCodec.fileExt, 'm4a');

    const fallbackCodec = selectRecordingCodec(() => false);
    assert.equal(fallbackCodec.mimeType, '');
    assert.equal(fallbackCodec.format, 'webm');

    assert.equal(mapMimeTypeToAudioFormat('audio/mp4;codecs=mp4a.40.2'), 'mp4');
    assert.equal(mapMimeTypeToAudioFormat('audio/ogg;codecs=opus'), 'opus');
    assert.equal(mapMimeTypeToAudioFormat('audio/mpeg'), 'mp3');
    assert.equal(mapMimeTypeToAudioFormat('audio/wav'), 'wav');
  });

  it('implements PTT slide-up cancel hysteresis, short-press guard, and desktop click-vs-hold disambiguation', () => {
    const startY = 500;
    // Small upward jitter stays in transcription mode
    assert.equal(computePttCancelState(startY, 470, false), false);
    // Sliding up >= 48px enters cancel mode
    assert.equal(computePttCancelState(startY, 452, false), true);
    // Hysteresis zone (36px..47px) stays in cancel mode without flickering
    assert.equal(computePttCancelState(startY, 460, true), true);
    // Sliding back down below 36px recovers to transcription mode
    assert.equal(computePttCancelState(startY, 468, true), false);

    assert.equal(evaluatePttRelease(2000, true), 'cancel');
    assert.equal(evaluatePttRelease(220, false), 'too_short');
    assert.equal(evaluatePttRelease(900, false), 'transcribe');

    // Desktop click-vs-hold state machine
    assert.equal(
      resolveDesktopMicRelease({ recorderReady: true, elapsedMs: 120, cancelled: false }),
      'lock_recording',
    );
    assert.equal(
      resolveDesktopMicRelease({ recorderReady: false, elapsedMs: 900, cancelled: false }),
      'lock_recording',
    );
    assert.equal(
      resolveDesktopMicRelease({ recorderReady: true, elapsedMs: 650, cancelled: false }),
      'transcribe',
    );
    assert.equal(
      resolveDesktopMicRelease({ recorderReady: true, elapsedMs: 650, cancelled: true }),
      'cancel',
    );
  });

  it('formats voice durations, base64 audio payloads, spoken text, and mic errors cleanly', async () => {
    assert.equal(formatVoiceDuration(600), '1"');
    assert.equal(formatVoiceDuration(3400), '3"');
    assert.equal(formatVoiceDuration(65000), '1:05');
    assert.equal(formatRecordingTimer(0), '0:00');
    assert.equal(formatRecordingTimer(12500), '0:12');

    const rawBytes = new Uint8Array([0, 1, 2, 127, 128, 255]);
    const b64 = bytesToBase64(rawBytes);
    assert.deepEqual(Array.from(base64ToBytes(b64)), Array.from(rawBytes));

    const blob = new Blob([rawBytes], { type: 'audio/mp4' });
    assert.equal(await blobToBase64(blob), b64);

    const cleaned = sanitizeSpokenTextForClient(
      '### 核心结论\n已修复 `packages/hub/src/voice-engine.ts` 中的问题。\n```ts\nconst x = 1;\n```\n详情见 https://example.com/log',
      100,
    );
    assert.ok(!cleaned.includes('```'));
    assert.ok(!cleaned.includes('packages/hub/src/voice-engine.ts'));
    assert.ok(!cleaned.includes('https://'));
    assert.match(cleaned, /核心结论/);

    assert.match(describeMicError(null, false), /HTTPS/);
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    assert.match(describeMicError(denied, true), /麦克风权限被拒绝/);
    const noMic = Object.assign(new Error('missing'), { name: 'NotFoundError' });
    assert.match(describeMicError(noMic, true), /未检测到/);
  });

  it('unlocks AudioContext + <audio> synchronously and falls back to AudioContext when Safari blocks <audio>.play()', async () => {
    let audioPlayCount = 0;
    let audioSrcAssigned = '';
    let ctxResumed = false;
    let ctxBufferStarts = 0;
    let decodedCount = 0;
    const transitions: Array<{ key: string | null; state: VoicePlaybackState }> = [];

    const mockAudioState = {
      src: '',
      currentTime: 0,
      onended: null as (() => void) | null,
      onerror: null as (() => void) | null,
      pause() {
        // noop
      },
      play() {
        audioPlayCount++;
        audioSrcAssigned = mockAudioState.src;
        if (mockAudioState.src === SILENT_WAV_DATA_URI) {
          return Promise.resolve();
        }
        // Simulate iOS Safari rejecting async <audio>.play() after fetch
        const err = new Error('The request is not allowed by the user agent');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      },
    };
    const mockAudio = mockAudioState as unknown as HTMLAudioElement;

    const mockCtxState = {
      state: 'suspended',
      destination: {},
      resume() {
        ctxResumed = true;
        mockCtxState.state = 'running';
        return Promise.resolve();
      },
      createBuffer() {
        return { duration: 0.01 };
      },
      createBufferSource() {
        return {
          buffer: null,
          onended: null as (() => void) | null,
          connect() {},
          disconnect() {},
          start() {
            ctxBufferStarts++;
          },
          stop() {},
        };
      },
      async decodeAudioData() {
        decodedCount++;
        return { duration: 0.5 } as unknown as AudioBuffer;
      },
    };
    const mockCtx = mockCtxState as unknown as AudioContext;

    const player = new VoiceAudioPlayer({
      createAudioElement: () => mockAudio,
      createAudioContext: () => mockCtx,
      speechSynthesis: null,
      onStateChange: (key, state) => transitions.push({ key, state }),
    });

    // 1. Synchronous gesture warmup on PTT release
    player.unlockForAutoplay();
    assert.equal(player.isUnlocked, true);
    assert.equal(ctxResumed, true);
    assert.equal(ctxBufferStarts, 1);
    assert.equal(audioSrcAssigned, SILENT_WAV_DATA_URI);

    // 2. Async playback after fetch: <audio> rejects NotAllowedError -> AudioContext succeeds
    const sampleWavBase64 = SILENT_WAV_DATA_URI.split(',')[1]!;
    const res = await player.play({
      key: 'msg:pending_1',
      audioBase64: sampleWavBase64,
      mimeType: 'audio/wav',
    });
    assert.equal(res.started, true);
    assert.equal(res.autoplayBlocked, false);
    assert.equal(res.usedAudioContext, true);
    assert.equal(decodedCount, 1);
    assert.equal(ctxBufferStarts, 2);
    assert.ok(audioPlayCount >= 2);
    assert.equal(player.isPlaying('msg:pending_1'), true);

    // 3. Rekey active playback when persisted messageId arrives
    player.rekeyActive('msg:pending_1', 'msg:m_42');
    assert.equal(player.isPlaying('msg:m_42'), true);

    player.stop();
    assert.equal(player.currentState, 'idle');
    assert.ok(transitions.some((t) => t.key === 'msg:m_42' && t.state === 'playing'));
  });

  it('surfaces autoplayBlocked cleanly when both <audio> and AudioContext are restricted', async () => {
    const blockedErr = Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' });
    const mockAudio = {
      src: '',
      currentTime: 0,
      onended: null as (() => void) | null,
      onerror: null as (() => void) | null,
      pause() {},
      play() {
        return Promise.reject(blockedErr);
      },
    } as unknown as HTMLAudioElement;

    const player = new VoiceAudioPlayer({
      createAudioElement: () => mockAudio,
      createAudioContext: () => null,
      speechSynthesis: null,
    });

    const res = await player.play({
      key: 'msg:m_99',
      audioBase64: SILENT_WAV_DATA_URI.split(',')[1]!,
      mimeType: 'audio/wav',
    });
    assert.equal(res.started, false);
    assert.equal(res.autoplayBlocked, true);
    assert.equal(player.currentState, 'blocked');
    assert.equal(player.currentKey, 'msg:m_99');
  });

  it('allows manual replay when browser resume stays pending', async () => {
    const player = new VoiceAudioPlayer({
      createAudioElement: () => ({
        pause() {},
        play: async () => { throw Object.assign(new Error(), { name: 'NotAllowedError' }); },
      }) as unknown as HTMLAudioElement,
      createAudioContext: () => ({
        state: 'suspended',
        resume: () => new Promise<void>(() => {}),
        decodeAudioData() { assert.fail('context is still suspended'); },
      }) as unknown as AudioContext,
    });
    const result = await player.play({ key: 'msg:blocked', audioBase64: 'AAAA' });
    assert.equal(result.autoplayBlocked, true);
    assert.equal(player.currentState, 'blocked');
  });

  it('releases late microphone grants and failed recorder streams', async () => {
    const keys = ['window', 'navigator', 'MediaRecorder'];
    const saved = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    let stopped = 0;
    const stream = { getTracks: () => [{ stop: () => stopped++ }] };
    const mediaDevices = { getUserMedia: async () => stream };
    try {
      const values = [{}, { mediaDevices }, class { constructor() { throw new Error('codec'); } }];
      keys.forEach((key, i) => Object.defineProperty(globalThis, key, { configurable: true, value: values[i] }));
      const recorder = new VoiceRecorder();
      const first = recorder.start();
      recorder.cancel();
      const second = recorder.start();
      await first;
      await assert.rejects(second, /codec/);
      assert.equal(stopped, 2);
      assert.equal(recorder.isRecording, false);
    } finally {
      keys.forEach((key, i) => {
        if (saved[i]) Object.defineProperty(globalThis, key, saved[i]!);
        else Reflect.deleteProperty(globalThis, key);
      });
    }
  });

  it('preserves required H5 and Desktop Web voice markup, accessibility attributes, and responsive CSS contracts', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const webPkgRoot = currentDir.includes(`${path.sep}dist${path.sep}`)
      ? path.resolve(currentDir, '../../..')
      : path.resolve(currentDir, '..');

    const html = fs.readFileSync(path.join(webPkgRoot, 'public', 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(webPkgRoot, 'public', 'styles.css'), 'utf8');
    const sw = fs.readFileSync(path.join(webPkgRoot, 'public', 'sw.js'), 'utf8');

    assert.match(html, /id="btn-voice-mode"/);
    assert.match(html, /id="btn-voice-ptt"/);
    assert.match(html, /id="voice-ptt-hud"/);
    assert.match(html, /id="btn-voice-cancel"/);
    assert.match(html, /id="btn-voice-finish"/);
    assert.match(html, /id="btn-h5-voice-fab"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /按住说话/);

    assert.match(css, /\.voice-mode-btn/);
    assert.match(css, /\.voice-ptt-btn/);
    assert.match(css, /\.voice-ptt-hud/);
    assert.match(css, /\.voice-hud-actions/);
    assert.match(css, /\.voice-bar-btn/);
    assert.match(css, /\.msg-voice-btn/);
    assert.match(css, /pointer:\s*coarse/);
    assert.match(css, /safe-area-inset-bottom/);

    assert.match(sw, /voice-client\.js/);
  });
});

describe('Web and H5 voice drafts', () => {
  const clip = { blob: new Blob(['clip']), mimeType: 'audio/mp4', format: 'mp4' as const, durationMs: 900 };
  it('only requests ASR, appends to the latest draft and focuses the end', async () => {
    const events: string[] = [];
    const input = {
      value: '原稿',
      dispatchEvent(event: Event) { events.push(event.type); },
      focus() { events.push('focus'); },
      setSelectionRange(a: number, b: number) { events.push(`${a}:${b}`); },
    } as unknown as HTMLTextAreaElement;
    const controller = new AbortController();
    await transcribeIntoDraft(clip, input, async (url, init) => {
      events.push(url);
      assert.equal(init.body, clip.blob);
      assert.equal(init.signal, controller.signal);
      input.value += '补充';
      return Response.json({ text: ' 你好 ' });
    }, controller.signal);
    assert.equal(input.value, '原稿补充\n你好');
    assert.deepEqual(events, ['/api/v1/voice/asr', 'input', 'focus', '7:7']);
  });

  it('keeps the draft on cancellation, empty audio, silence, HTTP and network errors', async () => {
    const input = { value: '保留' } as HTMLTextAreaElement;
    const controller = new AbortController();
    const run = (request: () => Promise<Response>, blob = clip.blob) =>
      transcribeIntoDraft({ ...clip, blob }, input, request, controller.signal);
    await assert.rejects(run(async () => Response.json({}), new Blob()), /录音为空/);
    await assert.rejects(run(async () => Response.json({ text: ' ' })), /未识别/);
    await assert.rejects(run(async () => Response.json({ error: '服务异常' }, { status: 502 })), /服务异常/);
    await assert.rejects(run(async () => { throw new TypeError(); }), /网络/);
    await run(async () => {
      controller.abort();
      return Response.json({ text: '迟到的结果' });
    });
    assert.equal(input.value, '保留');
  });
});
