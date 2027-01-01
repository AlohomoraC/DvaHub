import type { AuthSession, AuthSubmission } from '@dva/protocol';

function encode(data: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(data)));
}

export async function seal(id: string, publicKey: string, value: string): Promise<AuthSubmission> {
  const { subtle } = crypto;
  const rsa = await subtle.importKey('spki', Uint8Array.from(atob(publicKey), c => c.charCodeAt(0)),
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['wrapKey']);
  const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(value));
  const wrapped = await subtle.wrapKey('raw', key, rsa, 'RSA-OAEP');
  return { id, ciphertext: encode(ciphertext), wrapped: encode(wrapped), iv: encode(iv.buffer) };
}

const labels = {
  starting: '正在发起登录', waiting: '等待授权', checking: '正在验证',
  done: '登录成功', failed: '登录失败，请检查凭据或客户端连接', expired: '授权已过期', offline: '客户端已离线',
};

export function registerAuthCard(request: (route: string, init?: RequestInit) => Promise<Response>) {
  const route = '/api/v1/auth-relay';
  customElements.define('dva-auth', class extends HTMLElement {
    timer?: number;
    seq = 0;
    status = '';
    connectedCallback() {
      const status = this.dataset.status as AuthSession['status'];
      if (['done', 'failed', 'expired', 'offline'].includes(status)) this.textContent = labels[status];
      else void this.refresh();
    }
    disconnectedCallback() { clearInterval(this.timer); this.seq++; this.status = ''; }

    async refresh() {
      const seq = ++this.seq;
      const id = this.dataset.id!;
      try {
        const response = await request(route + '?id=' + encodeURIComponent(id), { cache: 'no-store' });
        const s: AuthSession = await response.json();
        if (seq !== this.seq) return;
        if (!response.ok) {
          clearInterval(this.timer);
          this.textContent = response.status === 404 ? '授权已结束或属于其他设备' : '登录状态不可用';
          return;
        }
        if (this.status === s.status) return;
        if (['done', 'failed', 'expired', 'offline'].includes(s.status)) this.dataset.status = s.status;
        this.status = s.status;
        clearInterval(this.timer);
        this.textContent = labels[s.status];
        if (!['starting', 'waiting', 'checking'].includes(s.status)) return;
        const countdown = document.createElement('span');
        this.append(countdown);
        let ticks = 0;
        const tick = () => {
          const seconds = Math.ceil((s.expiresAt - Date.now()) / 1000);
          if (seconds <= 0) {
            clearInterval(this.timer);
            this.textContent = labels.expired;
          } else {
            countdown.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
            if (++ticks % 10 === 0) void this.refresh();
          }
        };
        this.timer = window.setInterval(tick, 1000);
        tick();
        const challenge = s.challenge;
        if (!challenge || s.expiresAt <= Date.now()) return;
        if ('authUrl' in challenge && challenge.authUrl && new URL(challenge.authUrl).protocol === 'https:') {
          const link = document.createElement('a');
          Object.assign(link, { href: challenge.authUrl, rel: 'noopener noreferrer', target: '_blank',
            className: 'btn-secondary', textContent: '去授权' });
          this.append(link);
        }
        if (challenge.mode === 'device') {
          const code = challenge.deviceCode;
          if (code) {
            const copy = document.createElement('button');
            copy.className = 'btn-secondary';
            copy.textContent = '复制 ' + code;
            copy.onclick = async () => {
              try { await navigator.clipboard.writeText(code); copy.textContent = '已复制 ' + code; }
              catch { copy.textContent = '请手动复制 ' + code; }
            };
            this.append(copy);
          }
          if (challenge.qrPayload) {
            const { default: qrcode } = await import('./qrcode.js');
            if (seq !== this.seq) return;
            const qr = qrcode(0, 'M');
            qr.addData(String.fromCharCode(...new TextEncoder().encode(challenge.qrPayload)));
            qr.make();
            const img = new Image();
            img.src = qr.createDataURL(5, 20);
            img.alt = '授权二维码';
            this.append(img);
          }
          return;
        }
        const input = document.createElement('input');
        const title = challenge.mode === 'oauth' ? '粘贴完整回调 URL' : 'API Key';
        Object.assign(input, { type: 'password', placeholder: title, autocomplete: 'off', maxLength: 8192 });
        input.setAttribute('aria-label', title);
        const send = document.createElement('button');
        send.className = 'btn-primary';
        send.textContent = '提交';
        if (challenge.mode === 'key') {
          const hint = document.createElement('small');
          hint.textContent = '将发起一次模型验证，客户端重启后失效';
          this.append(hint);
        }
        this.append(input, send);
        send.onclick = async () => {
          if (!input.value.trim() || send.disabled) return;
          send.disabled = true;
          try {
            const payload = seal(id, s.publicKey!, input.value.trim());
            input.value = '';
            const res = await request(route, { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(await payload) });
            if (!res.ok) throw new Error();
            await this.refresh();
          } catch {
            send.disabled = false;
            send.textContent = '提交失败，重试';
          }
        };
        input.onkeydown = ev => { if (ev.key === 'Enter') { ev.preventDefault(); send.click(); } };
      } catch {
        if (seq === this.seq) {
          this.status = '';
          this.textContent = '认证卡片加载失败';
        }
      }
    }
  });
}
