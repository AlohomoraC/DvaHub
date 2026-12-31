import net from 'node:net';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName?: string;
  fromEmail?: string;
}

export interface SendMailInput {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
}

function sanitizeHeaderValue(val: string): string {
  return val.replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeWordUtf8(text: string): string {
  const clean = sanitizeHeaderValue(text);
  if (/^[\x20-\x7E]+$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function wrapBase64(buf: Buffer): string {
  const raw = buf.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < raw.length; i += 76) {
    lines.push(raw.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

class SmtpLineSocket {
  private buffer = '';
  private pendingLines: string[] = [];
  private waiter: ((line: string) => void) | null = null;
  private rejecter: ((err: Error) => void) | null = null;
  private closedError: Error | null = null;

  constructor(public socket: net.Socket | tls.TLSSocket) {
    this.attach(socket);
  }

  attach(sock: net.Socket | tls.TLSSocket): void {
    this.socket = sock;
    sock.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          this.rejecter = null;
          w(line);
        } else {
          this.pendingLines.push(line);
        }
      }
    });
    sock.on('error', (err) => {
      this.closedError = err;
      if (this.rejecter) {
        const r = this.rejecter;
        this.waiter = null;
        this.rejecter = null;
        r(err);
      }
    });
    sock.on('close', () => {
      if (!this.closedError) {
        this.closedError = new Error('SMTP 连接已提前关闭');
      }
      if (this.rejecter) {
        const r = this.rejecter;
        this.waiter = null;
        this.rejecter = null;
        r(this.closedError);
      }
    });
  }

  private nextLine(timeoutMs: number): Promise<string> {
    if (this.pendingLines.length > 0) {
      return Promise.resolve(this.pendingLines.shift()!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.rejecter = null;
        reject(new Error('SMTP 服务器响应超时'));
      }, timeoutMs);
      this.waiter = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
      this.rejecter = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
  }

  async readResponse(timeoutMs: number = 12_000): Promise<{ code: number; lines: string[]; raw: string }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.nextLine(timeoutMs);
      lines.push(line);
      const m = line.match(/^(\d{3})([ -])(.*)$/);
      if (m && m[2] === ' ') {
        return {
          code: Number(m[1]),
          lines,
          raw: lines.join('\n'),
        };
      }
    }
  }

  async sendCommand(cmd: string, expectedCodes: number[], timeoutMs: number = 12_000): Promise<{ code: number; lines: string[]; raw: string }> {
    this.socket.write(`${cmd}\r\n`);
    const resp = await this.readResponse(timeoutMs);
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP 错误 (${resp.code}): ${resp.raw}`);
    }
    return resp;
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }
}

export function isSmtpConfigured(cfg?: Partial<SmtpConfig> | null): cfg is SmtpConfig {
  return Boolean(cfg && cfg.host?.trim() && cfg.user?.trim() && cfg.pass?.trim() && Number(cfg.port) > 0);
}

export async function sendSmtpMail(
  cfg: SmtpConfig,
  mail: SendMailInput,
  timeoutMs: number = 15_000,
): Promise<void> {
  const host = cfg.host.trim();
  const port = Number(cfg.port) || (cfg.secure ? 465 : 587);
  const recipients = (Array.isArray(mail.to) ? mail.to : [mail.to])
    .map((e) => sanitizeHeaderValue(e))
    .filter(Boolean);

  if (recipients.length === 0) {
    throw new Error('收件人邮箱不能为空');
  }

  const fromEmail = sanitizeHeaderValue(cfg.fromEmail?.trim() || cfg.user.trim());
  const fromName = sanitizeHeaderValue(cfg.fromName?.trim() || 'D.va 安全中心');

  const rawSocket: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`连接 SMTP 服务器 ${host}:${port} 超时`)), timeoutMs);
    const onConnect = (s: net.Socket | tls.TLSSocket) => {
      clearTimeout(timer);
      resolve(s);
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    if (cfg.secure || port === 465) {
      const tlsSock = tls.connect(
        { host, port, servername: host },
        () => onConnect(tlsSock),
      );
      tlsSock.once('error', onError);
    } else {
      const tcpSock = net.connect({ host, port }, () => onConnect(tcpSock));
      tcpSock.once('error', onError);
    }
  });

  let conn = new SmtpLineSocket(rawSocket);
  try {
    const greeting = await conn.readResponse(timeoutMs);
    if (greeting.code !== 220) {
      throw new Error(`SMTP 握手异常 (${greeting.code}): ${greeting.raw}`);
    }

    let ehlo = await conn.sendCommand('EHLO dva.hub.local', [250], timeoutMs);

    // Upgrade via STARTTLS if non-465 plain socket and server advertises STARTTLS
    const supportsStartTls = ehlo.lines.some((l) => /STARTTLS/i.test(l));
    if (!cfg.secure && port !== 465 && supportsStartTls) {
      await conn.sendCommand('STARTTLS', [220], timeoutMs);
      const baseSock = conn.socket;
      baseSock.removeAllListeners('data');
      baseSock.removeAllListeners('error');
      baseSock.removeAllListeners('close');

      const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SMTP STARTTLS 升级超时')), timeoutMs);
        const tlsSock = tls.connect(
          { socket: baseSock, servername: host },
          () => {
            clearTimeout(timer);
            resolve(tlsSock);
          },
        );
        tlsSock.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      conn = new SmtpLineSocket(upgraded);
      ehlo = await conn.sendCommand('EHLO dva.hub.local', [250], timeoutMs);
    }

    if (cfg.user.trim() && cfg.pass.trim()) {
      const supportsAuthPlain = ehlo.lines.some((l) => /AUTH[^\r\n]*PLAIN/i.test(l));
      const supportsAuthLogin = ehlo.lines.some((l) => /AUTH[^\r\n]*LOGIN/i.test(l));

      if (supportsAuthLogin || !supportsAuthPlain) {
        await conn.sendCommand('AUTH LOGIN', [334], timeoutMs);
        await conn.sendCommand(Buffer.from(cfg.user.trim(), 'utf8').toString('base64'), [334], timeoutMs);
        await conn.sendCommand(Buffer.from(cfg.pass.trim(), 'utf8').toString('base64'), [235], timeoutMs);
      } else {
        const plainToken = Buffer.from(`\0${cfg.user.trim()}\0${cfg.pass.trim()}`, 'utf8').toString('base64');
        await conn.sendCommand(`AUTH PLAIN ${plainToken}`, [235], timeoutMs);
      }
    }

    await conn.sendCommand(`MAIL FROM:<${fromEmail}>`, [250], timeoutMs);
    for (const rcpt of recipients) {
      await conn.sendCommand(`RCPT TO:<${rcpt}>`, [250, 251], timeoutMs);
    }

    await conn.sendCommand('DATA', [354], timeoutMs);

    const msgId = `<dva-${Date.now()}-${Math.random().toString(36).slice(2, 10)}@dva.local>`;
    const headers = [
      `From: ${encodeMimeWordUtf8(fromName)} <${fromEmail}>`,
      `To: ${recipients.join(', ')}`,
      `Subject: ${encodeMimeWordUtf8(mail.subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ].join('\r\n');

    const bodyBase64 = wrapBase64(Buffer.from(mail.html, 'utf8'));
    conn.socket.write(`${headers}\r\n\r\n${bodyBase64}\r\n.\r\n`);
    const dataResp = await conn.readResponse(timeoutMs);
    if (dataResp.code !== 250) {
      throw new Error(`SMTP 投递失败 (${dataResp.code}): ${dataResp.raw}`);
    }

    await conn.sendCommand('QUIT', [221, 250], 4000).catch(() => undefined);
  } finally {
    conn.destroy();
  }
}

export function buildOtpEmailHtml(input: {
  code: string;
  email: string;
  ipAddress: string;
  expiresMinutes: number;
}): string {
  return `
<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:28px 24px;background:#faf9f5;color:#141413;border:1px solid rgba(20,20,19,0.1);border-radius:14px;">
  <div style="font-size:15px;font-weight:600;margin-bottom:16px;">D.va 登录验证码</div>
  <div style="font-size:14px;color:#4a4944;line-height:1.6;margin-bottom:18px;">
    你正在使用 <strong>${input.email}</strong> 登录 D.va 控制中心，本次单次有效验证码为：
  </div>
  <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:6px;text-align:center;padding:16px;background:#ffffff;border:1px solid rgba(20,20,19,0.12);border-radius:10px;margin-bottom:18px;">
    ${input.code}
  </div>
  <div style="font-size:12px;color:#6b6a63;line-height:1.6;">
    验证码 ${input.expiresMinutes} 分钟内有效，验证成功后登录态保留 7 天。<br>
    请求来源 IP：${input.ipAddress || '未知'}（如非本人操作，请忽略本邮件并在安全面板检查审计日志）。
  </div>
</div>`.trim();
}

export function buildSecurityReportEmailHtml(input: {
  badge: string;
  badgeColor: string;
  title: string;
  rows: Array<{ label: string; value: string }>;
  bodyHtml?: string;
  hubUrl?: string;
}): string {
  const rowsHtml = input.rows
    .map(
      (r) => `
    <tr>
      <td style="padding:6px 10px 6px 0;color:#6b6a63;font-size:13px;white-space:nowrap;vertical-align:top;">${r.label}</td>
      <td style="padding:6px 0;color:#141413;font-size:13px;font-weight:500;word-break:break-all;">${r.value}</td>
    </tr>`,
    )
    .join('');

  return `
<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:600px;margin:0 auto;padding:26px 24px;background:#faf9f5;color:#141413;border:1px solid rgba(20,20,19,0.1);border-radius:14px;">
  <div style="margin-bottom:12px;">
    <span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:${input.badgeColor};color:#ffffff;">${input.badge}</span>
  </div>
  <div style="font-size:17px;font-weight:600;margin-bottom:14px;line-height:1.4;">${input.title}</div>
  <table style="width:100%;border-collapse:collapse;background:#ffffff;border:1px solid rgba(20,20,19,0.09);border-radius:10px;padding:10px 14px;margin-bottom:14px;">
    <tbody>${rowsHtml}</tbody>
  </table>
  ${
    input.bodyHtml
      ? `<div style="background:#ffffff;border:1px solid rgba(20,20,19,0.09);border-radius:10px;padding:14px 16px;font-size:13px;line-height:1.65;color:#141413;margin-bottom:14px;">${input.bodyHtml}</div>`
      : ''
  }
  ${
    input.hubUrl
      ? `<div style="font-size:12px;color:#6b6a63;">查看详情与实时审计监控：<a href="${input.hubUrl}" style="color:#141413;font-weight:600;">${input.hubUrl}</a></div>`
      : ''
  }
</div>`.trim();
}
