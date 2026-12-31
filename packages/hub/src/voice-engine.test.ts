import assert from 'node:assert/strict';
import { it } from 'node:test';
import { sanitizeVoiceBrief } from '@dva/protocol';
import { VoiceEngine } from './voice-engine.js';

it('passes MP4, custom voice and speed to compatible providers without leaking code', async t => {
  const engine = new VoiceEngine({
    asr: { provider: 'openai-whisper', endpoint: 'https://example.invalid/asr', model: 'custom' },
    tts: { provider: 'openai-tts', api_key: 'mock', voiceId: 'nova', speed: 1.2 },
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/asr')) {
      const form = init.body as FormData;
      assert.equal(form.get('model'), 'custom');
      const file = form.get('file') as File;
      assert.equal(file.name, 'utterance.mp4');
      assert.equal(file.type, 'audio/mp4');
      return Response.json({ text: ' 你好 ' });
    }
    const body = JSON.parse(String(init.body));
    assert.equal(body.voice, 'nova');
    assert.equal(body.speed, 1.2);
    assert.equal(body.input, '已修复。');
    return new Response('mp3', { headers: { 'Content-Type': 'audio/mpeg' } });
  });
  assert.equal(await engine.transcribe(Buffer.from('clip'), 'mp4'), '你好');
  const speech = await engine.synthesizeFull('已修复。\n```js\nconsole.log("secret")');
  assert.equal(speech.audioBuffer.toString(), 'mp3');
});

it('omits directory names, stack traces, inline code and long logs', () => {
  const text = '已验证 /srv/private 和 C:\\tmp\\private。\n    at handler (a:1)\n`password`\nDEBUG ' + 'x'.repeat(5000);
  assert.equal(sanitizeVoiceBrief(text), '已验证 相关文件 和 相关文件。');
});
