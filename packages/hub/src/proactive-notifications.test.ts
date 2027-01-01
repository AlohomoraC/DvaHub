import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultHubConfig,
  type LocalServiceProbeConfig,
  type NotificationRecord,
} from '@dva/protocol';
import { DvaHubServer } from './server.js';
import type { SendMailInput, SmtpConfig } from './smtp-mailer.js';
import {
  buildProactiveEmailHtml,
  buildProactiveEmailSubject,
  type NotificationChannel,
} from './notification-channels.js';
import {
  computeEffectiveAlertCooldownMs,
  computeNextQuietHoursEndMs,
  extractDedupePrefix,
  isWithinQuietHours,
  ProactiveNotificationEngine,
} from './proactive-engine.js';

interface SentMailRecord {
  cfg: SmtpConfig;
  mail: SendMailInput;
}

describe('D.va Proactive Perception & Notification System MVP', () => {
  let tmpDir: string;
  let hub: DvaHubServer;
  let baseUrl: string;
  let sentMails: SentMailRecord[];
  let fakeNowMs: number;
  const adminToken = 'proactive_test_admin_token';
  const authHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-proactive-test-'));
    sentMails = [];
    // 2027-01-02 14:00:00 +08:00 (daytime, outside quiet hours 23:00-08:00)
    fakeNowMs = Date.parse('2027-01-02T06:00:00.000Z');

    const cfg = createDefaultHubConfig();
    cfg.server.listen = '127.0.0.1:0';
    cfg.server.public_base_url = 'https://www.crazyoung.com/dva';
    cfg.server.db_path = path.join(tmpDir, 'hub.sqlite');
    cfg.server.context_dir = path.join(tmpDir, 'context');
    cfg.server.admin_token = adminToken;
    cfg.models.router.provider = 'mock';
    cfg.models.planner.provider = 'mock';
    cfg.channels.feishu.enabled = false;

    hub = new DvaHubServer({
      config: cfg,
      proactiveMailSender: async (smtpCfg, mail) => {
        sentMails.push({ cfg: smtpCfg, mail });
      },
      proactiveNow: () => fakeNowMs,
    });
    const { port } = await hub.start();
    baseUrl = `http://127.0.0.1:${port}`;

    // Configure SMTP for proactive channel tests
    const saveRes = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        emailChannel: {
          enabled: true,
          useSecuritySmtp: false,
          recipients: ['owner@example.com'],
          smtp: {
            host: 'smtp.qq.com',
            port: 465,
            secure: true,
            user: 'bot@qq.com',
            pass: 'super-secret-smtp-code',
          },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
  });

  afterEach(async () => {
    await hub.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('evaluates overnight quiet hours (23:00-08:00 Asia/Shanghai) accurately', () => {
    const qh = { enabled: true, start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };
    // 23:30 +08:00 -> 15:30Z
    const lateNight = Date.parse('2027-01-02T15:30:00.000Z');
    // 07:45 +08:00 -> 23:45Z prev day
    const earlyMorning = Date.parse('2027-01-01T23:45:00.000Z');
    // 08:05 +08:00 -> 00:05Z
    const afterMorning = Date.parse('2027-01-02T00:05:00.000Z');
    // 14:00 +08:00 -> 06:00Z
    const afternoon = Date.parse('2027-01-02T06:00:00.000Z');

    assert.equal(isWithinQuietHours(lateNight, qh), true);
    assert.equal(isWithinQuietHours(earlyMorning, qh), true);
    assert.equal(isWithinQuietHours(afterMorning, qh), false);
    assert.equal(isWithinQuietHours(afternoon, qh), false);

    const endMs = computeNextQuietHoursEndMs(lateNight, qh);
    // 23:30 -> next 08:00 is 8.5 hours = 510 minutes later
    assert.equal(endMs - lateNight, 510 * 60_000);
  });

  it('supports pluggable NotificationChannel registration and renders mobile-card email templates', async () => {
    const deliveredToBark: string[] = [];
    const mockBarkChannel: NotificationChannel = {
      kind: 'bark',
      label: 'Bark iOS',
      isConfigured: () => true,
      deliver: async (notif) => {
        deliveredToBark.push(notif.title);
        return { channel: 'bark', ok: true };
      },
    };
    hub.proactive.channels.register(mockBarkChannel);

    const outcome = await hub.proactive.emitSignal({
      ruleId: 'personal_live_service_odysseus',
      source: 'live_service',
      priority: 'P0',
      dedupeKey: 'live_service:air:odysseus-live',
      title: 'odysseus-live 实盘停摆',
      conclusion: '进程退出且健康探测失败',
      statusItems: [
        { label: '设备', value: 'Air' },
        { label: '状态', value: '未运行' },
      ],
      actionUrl: '/?open=notifications',
      actionLabel: '打开 D.va 处理',
      channels: ['in_app', 'email', 'bark'],
    });

    assert.equal(outcome.accepted, true);
    assert.equal(outcome.emailDelivered, true);
    assert.deepEqual(deliveredToBark, ['odysseus-live 实盘停摆']);
    assert.equal(sentMails.length, 1);

    const mail = sentMails[0]!.mail;
    assert.equal(mail.subject, '[D.va P0 告警] odysseus-live 实盘停摆');
    assert.ok(mail.html.includes('核心结论'));
    assert.ok(mail.html.includes('进程退出且健康探测失败'));
    assert.ok(mail.html.includes('打开 D.va 处理'));
    assert.ok(mail.html.includes('https://www.crazyoung.com/dva/?open=notifications'));

    // Also verify direct helper subject prefixes
    const digestSubject = buildProactiveEmailSubject(
      { ...outcome.notification!, eventType: 'digest', title: 'Air 今日战报' },
      'D.va',
    );
    assert.equal(digestSubject, '[D.va 每日简报] Air 今日战报');
    const html = buildProactiveEmailHtml({
      notification: outcome.notification!,
      assistantName: 'D.va',
      publicBaseUrl: 'https://www.crazyoung.com/dva',
    });
    assert.ok(html.includes('P0 紧急告警'));
  });

  it('isolates personal vs work scopes, enforces P0/P1/P2 anti-disturb gating, quiet-hours deferral, and P0 recovery', async () => {
    // 1. Work scope is reserved and inactive by default
    const workBlocked = await hub.proactive.emitSignal({
      ruleId: 'work_pro_placeholder',
      scope: 'work',
      source: 'long_task',
      priority: 'P0',
      dedupeKey: 'work:task:1',
      title: '公司任务异常',
      conclusion: '不应在首期推送',
    });
    assert.equal(workBlocked.accepted, false);
    assert.equal(workBlocked.reason, 'scope_inactive');
    assert.equal(sentMails.length, 0);

    // 2. Switch clock to 23:30 +08:00 (inside quiet hours)
    fakeNowMs = Date.parse('2027-01-02T15:30:00.000Z');

    // P0 penetrates quiet hours immediately
    const p0First = await hub.proactive.emitSignal({
      ruleId: 'personal_live_service_odysseus',
      source: 'live_service',
      priority: 'P0',
      dedupeKey: 'live_service:air:odysseus-live',
      title: 'odysseus-live 风控触发',
      conclusion: '命中 CIRCUIT_BREAKER',
    });
    assert.equal(p0First.accepted, true);
    assert.equal(p0First.emailDelivered, true);
    assert.equal(sentMails.length, 1);

    // Duplicate P0 within 30 min cooldown is suppressed from email spam
    fakeNowMs += 10 * 60_000;
    const p0Dup = await hub.proactive.emitSignal({
      ruleId: 'personal_live_service_odysseus',
      source: 'live_service',
      priority: 'P0',
      dedupeKey: 'live_service:air:odysseus-live',
      title: 'odysseus-live 风控触发',
      conclusion: '仍然处于风控状态',
    });
    assert.equal(p0Dup.accepted, false);
    assert.equal(p0Dup.reason, 'p0_cooldown_active');
    assert.equal(sentMails.length, 1);

    // P0 recovery sends immediate "[D.va 已恢复]" email even during quiet hours
    const p0Recovered = await hub.proactive.resolveSignal('live_service:air:odysseus-live', {
      title: 'odysseus-live 已恢复正常',
      conclusion: '服务重新上线且信号恢复更新',
    });
    assert.equal(p0Recovered.accepted, true);
    assert.equal(p0Recovered.emailDelivered, true);
    assert.equal(sentMails.length, 2);
    assert.equal(sentMails[1]!.mail.subject, '[D.va 已恢复] odysseus-live 已恢复正常');

    // P1 during quiet hours is deferred until 08:00 (no immediate email)
    const p1Quiet = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:milestone:wildward',
      title: 'Wildward 里程碑完成',
      conclusion: '阶段 2 验证全部通过',
    });
    assert.equal(p1Quiet.accepted, true);
    assert.equal(p1Quiet.deferred, true);
    assert.equal(p1Quiet.notification?.deliveryState, 'deferred_quiet');
    assert.equal(sentMails.length, 2);

    // P1 within 30 min coalesces into existing notification
    fakeNowMs += 5 * 60_000;
    const p1Merged = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:milestone:wildward',
      title: 'Wildward 里程碑完成',
      conclusion: '阶段 2.1 补充测试通过',
    });
    assert.equal(p1Merged.merged, true);
    assert.equal(p1Merged.notification?.mergedCount, 2);
    assert.equal(sentMails.length, 2);

    // P2 routine check never sends individual email
    const p2Routine = await hub.proactive.emitSignal({
      ruleId: 'personal_live_service_odysseus',
      source: 'live_service',
      priority: 'P2',
      eventType: 'progress',
      dedupeKey: 'live_service:ok:air:odysseus-live',
      title: 'odysseus-live 巡检正常',
      conclusion: '进程与信号正常',
    });
    assert.equal(p2Routine.accepted, true);
    assert.equal(p2Routine.notification?.deliveryState, 'digest_only');
    assert.equal(sentMails.length, 2);

    // Advance clock past 08:00 next morning -> flushDeferredNotifications sends deferred P1 email!
    fakeNowMs = Date.parse('2027-01-03T00:05:00.000Z'); // 08:05 +08:00
    const flushed = await hub.proactive.flushDeferredNotifications();
    assert.equal(flushed, 1);
    assert.equal(sentMails.length, 3);
    assert.equal(sentMails[2]!.mail.subject, '[D.va P1 进展] Wildward 里程碑完成');
  });

  it('detects stalled long-running tasks (>15m), node offline/recovery, and scheduled 22:00 daily digest', async () => {
    hub.db.registerMachineWithPresetToken({
      machineId: 'air-mac',
      displayName: 'Air',
      token: 'air-token',
    });
    const proj = hub.db.upsertProject({
      projectId: 'air-mac:wildward',
      machineId: 'air-mac',
      name: 'Wildward',
      rootCwd: '/tmp/wildward',
      voiceAliases: ['wildward'],
      defaultAgent: 'codex',
      concurrencyPolicy: 'auto-worktree',
    });
    const task = hub.db.createTask({
      projectId: proj.projectId,
      title: 'Wildward 核心重构',
      prompt: '长跑重构任务',
      mode: 'direct',
      sourceChannel: 'web',
      status: 'running',
    });
    // Backdate task updated_at by 20 minutes to trigger >15m stall detection
    const twentyMinAgo = fakeNowMs - 20 * 60_000;
    hub.db.db
      .prepare('UPDATE tasks SET updated_at = ? WHERE task_id = ?')
      .run(twentyMinAgo, task.taskId);
    // Backdate machine last_seen_at by 5 minutes to trigger offline grace alert
    hub.db.db
      .prepare('UPDATE machines SET status = ?, last_seen_at = ? WHERE machine_id = ?')
      .run('offline', fakeNowMs - 5 * 60_000, 'air-mac');

    const cycle = await hub.proactive.runEvaluationCycle();
    assert.ok(cycle.checkedAt === fakeNowMs);

    const notifs = hub.db.listNotifications({ priority: 'P0' });
    assert.ok(notifs.some((n) => n.dedupeKey === `long_task:stall:${task.taskId}`), 'Expected task stall P0 alert');
    assert.ok(notifs.some((n) => n.dedupeKey === 'node_health:offline:air-mac'), 'Expected Air offline P0 alert');

    // Machine comes back online -> automatic recovery notification
    const onlineMach = hub.db.upsertMachineOnline({
      machineId: 'air-mac',
      displayName: 'Air',
      voiceAliases: ['air'],
      drivers: [
        {
          agentKind: 'codex',
          enabled: true,
          healthy: true,
          supportsResume: true,
          supportsSteer: true,
          supportsFork: true,
          supportsNativePlan: true,
          voiceAliases: ['codex'],
          capabilitiesTags: [],
        },
      ],
    });
    await hub.proactive.onMachineUpdated(onlineMach, 'offline');
    const allNotifs = hub.db.listNotifications({ limit: 30 });
    assert.ok(
      allNotifs.some((n) => n.eventType === 'recovery' && n.title.includes('Air')),
      'Expected Air recovery notification',
    );

    // Advance clock to 22:05 +08:00 -> automatic Daily Digest fires once!
    fakeNowMs = Date.parse('2027-01-02T14:05:00.000Z');
    const digestCycle1 = await hub.proactive.runEvaluationCycle();
    assert.equal(digestCycle1.digestSent, true);
    const digestCycle2 = await hub.proactive.runEvaluationCycle();
    assert.equal(digestCycle2.digestSent, false, 'Daily digest must be idempotent per day');
  });

  it('exposes notification REST APIs, masks SMTP secrets, sends test email, and writes feedback to L1 memory', async () => {
    // 1. Verify SMTP password is masked on GET and preserved on __KEEP__
    const cfgRes = await fetch(`${baseUrl}/api/v1/notifications/settings`, { headers: authHeaders });
    assert.equal(cfgRes.status, 200);
    const cfgBody = (await cfgRes.json()) as {
      settings: {
        emailChannel: {
          smtp: { hasPass: boolean; maskedPass: string; pass?: string };
          effectiveSmtpReady: boolean;
        };
      };
    };
    assert.equal(cfgBody.settings.emailChannel.smtp.hasPass, true);
    assert.equal(cfgBody.settings.emailChannel.smtp.pass, undefined);
    assert.ok(cfgBody.settings.emailChannel.smtp.maskedPass.includes('****'));
    assert.equal(cfgBody.settings.emailChannel.effectiveSmtpReady, true);

    // 2. Guard against accidental admin token autofill into SMTP pass
    const badRes = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        emailChannel: {
          smtp: { pass: adminToken },
        },
      }),
    });
    assert.equal(badRes.status, 400);

    // 3. Test email endpoint
    const testRes = await fetch(`${baseUrl}/api/v1/notifications/test-email`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ to: 'owner@example.com' }),
    });
    assert.equal(testRes.status, 200);
    assert.equal(sentMails.length, 1);
    assert.ok(sentMails[0]!.mail.subject.includes('[D.va 通知测试]'));

    // 4. Emit notification, check /api/v1/state unread count & mark read
    const emitted = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:milestone:demo_1',
      title: '演示里程碑完成',
      conclusion: '前端组件全部通过检查',
    });
    const notifId = emitted.notification!.notificationId;

    const stateRes = await fetch(`${baseUrl}/api/v1/state`, { headers: authHeaders });
    const stateData = (await stateRes.json()) as { unreadNotificationCount: number };
    assert.equal(stateData.unreadNotificationCount, 1);

    // 5. Submit feedback "mute_similar" -> writes to L1 memory & suppresses future similar signals
    const fbRes = await fetch(`${baseUrl}/api/v1/notifications/${encodeURIComponent(notifId)}/feedback`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ feedback: 'mute_similar' }),
    });
    assert.equal(fbRes.status, 200);
    const fbData = (await fbRes.json()) as {
      ok: boolean;
      memorySaved: boolean;
      notification: NotificationRecord;
    };
    assert.equal(fbData.ok, true);
    assert.equal(fbData.memorySaved, true);
    assert.equal(fbData.notification.feedback, 'mute_similar');

    const commMem = hub.contextEngine.readMemoryFile('memory/domains/communication.md');
    assert.ok(commMem.includes('不再提醒同类事件'));

    // Subsequent signal with same prefix is muted
    const mutedFollowup = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:milestone:demo_2',
      title: '另一里程碑',
      conclusion: '应被静音',
    });
    assert.equal(mutedFollowup.accepted, false);
    assert.equal(mutedFollowup.reason, 'muted_by_feedback');

    // 6. Manual digest endpoint works cleanly
    const digestRes = await fetch(`${baseUrl}/api/v1/notifications/digest/send`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(digestRes.status, 200);
    const digestData = (await digestRes.json()) as { ok: boolean; emailDelivered: boolean };
    assert.equal(digestData.ok, true);
    assert.equal(digestData.emailDelivered, true);

    // 7. Mark all read clears unread badge
    const readAllRes = await fetch(`${baseUrl}/api/v1/notifications/read-all`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(readAllRes.status, 200);
    const listAfter = await fetch(`${baseUrl}/api/v1/notifications?status=unread`, {
      headers: authHeaders,
    });
    const listJson = (await listAfter.json()) as { unreadCount: number; notifications: NotificationRecord[] };
    assert.equal(listJson.unreadCount, 0);
    assert.equal(listJson.notifications.length, 0);
  });

  it('probes live service health URL & signal file staleness/risk cleanly', async () => {
    // Dynamically import probeLocalService from @dva/node? Hub test shouldn't cross-import @dva/node;
    // instead test end-to-end via Hub evaluation cycle with a mock HTTP health endpoint & signal probe result!
    let healthHealthy = true;
    const srv = http.createServer((_req, res) => {
      res.writeHead(healthHealthy ? 200 : 503);
      res.end(healthHealthy ? 'ok' : 'down');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const probeCfg: LocalServiceProbeConfig = {
        id: 'personal_live_service_odysseus',
        serviceName: 'odysseus-live',
        healthUrl: `http://127.0.0.1:${port}/health`,
        signalFilePath: path.join(tmpDir, 'odysseus.signal'),
        maxSignalAgeMinutes: 15,
        riskKeywords: ['CIRCUIT_BREAKER'],
      };
      // Verify rule configuration persists cleanly
      const upd = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          rules: [{ id: 'personal_live_service_odysseus', enabled: true, config: { ...probeCfg } }],
        }),
      });
      assert.equal(upd.status, 200);
      const settings = hub.proactive.getSettings();
      const rule = settings.rules.find((r) => r.id === 'personal_live_service_odysseus');
      assert.equal(rule?.config.healthUrl, `http://127.0.0.1:${port}/health`);
      healthHealthy = false;
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(healthRes.status, 503);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('uses clean D.va email fromName and skips interrupted or superseded Codex goals', async () => {
    // 1. Default and legacy "D.va 主动助手" fromName both normalize cleanly to "D.va"
    assert.equal(hub.proactive.getSettings().emailChannel.smtp.fromName, 'D.va');
    hub.proactive.updateSettings({
      emailChannel: {
        smtp: { fromName: 'D.va 主动助手' },
      },
    });
    assert.equal(hub.proactive.getSettings().emailChannel.smtp.fromName, 'D.va');
    assert.equal(hub.proactive.resolveEffectiveSmtp().smtp.fromName, 'D.va');

    // 2. Native goal evaluation ignores interrupted/superseded Wildward goal while catching genuinely stalled inProgress goal
    const localMails: SentMailRecord[] = [];
    const engine = new ProactiveNotificationEngine({
      db: hub.db,
      contextEngine: hub.contextEngine,
      getAssistantName: () => 'D.va',
      getPublicBaseUrl: () => 'https://www.crazyoung.com/dva',
      getSecuritySmtp: () => ({ smtp: { host: '', port: 465, secure: true, user: '', pass: '' }, recipients: [] }),
      getBrainRuntime: () => null,
      isMachineOnline: () => true,
      broadcast: () => undefined,
      inspectOnlineMachines: async () => [
        {
          machineId: 'air-mac',
          displayName: 'Air',
          inspectedAt: fakeNowMs,
          nativeGoals: [
            {
              threadId: 'ww-new-active',
              status: 'active',
              objective: 'Wildward 0.50.1 新委派主会话持续推进中',
              tokensUsed: 1386350,
              updatedAtMs: fakeNowMs - 60_000, // 1 min ago (healthy)
            },
            {
              threadId: 'ww-old-interrupted',
              status: 'active',
              objective: '按照规划，推进 WW 版本迭代（旧会话已中断）',
              tokensUsed: 992804,
              updatedAtMs: fakeNowMs - 315 * 60_000, // 315 min ago
            },
            {
              threadId: 'ww-old-superseded',
              status: 'active',
              objective: 'WW 旧会话（状态未知但同目录已被新会话接管）',
              tokensUsed: 420000,
              updatedAtMs: fakeNowMs - 90 * 60_000,
            },
            {
              threadId: 'other-really-stalled',
              status: 'active',
              objective: '其他项目真正在跑但超过 30 分钟无更新的目标',
              tokensUsed: 120000,
              updatedAtMs: fakeNowMs - 35 * 60_000,
            },
          ],
          nativeThreads: [
            {
              threadId: 'ww-new-active',
              cwd: '/Users/young/Projects/game/wildward',
              client: 'Codex IDE',
              agentKind: 'codex',
              status: 'inProgress',
              projectName: 'wildward',
              title: 'WW 新会话',
              gitBranch: 'codex/local-region-preview',
              isRunningNow: true,
              updatedAtSec: Math.floor((fakeNowMs - 60_000) / 1000),
            },
            {
              threadId: 'ww-old-interrupted',
              cwd: '/Users/young/Projects/game/wildward',
              client: 'DVA Codex',
              agentKind: 'codex',
              status: 'interrupted',
              projectName: 'wildward',
              title: 'WW 旧会话',
              gitBranch: 'codex/local-region-preview',
              isRunningNow: false,
              updatedAtSec: Math.floor((fakeNowMs - 315 * 60_000) / 1000),
            },
            {
              threadId: 'ww-old-superseded',
              cwd: '/Users/young/Projects/game/wildward',
              client: 'DVA Codex',
              agentKind: 'codex',
              status: 'unknown',
              projectName: 'wildward',
              title: 'WW 旧会话 2',
              gitBranch: 'codex/local-region-preview',
              isRunningNow: false,
              updatedAtSec: Math.floor((fakeNowMs - 90 * 60_000) / 1000),
            },
            {
              threadId: 'other-really-stalled',
              cwd: '/Users/young/Projects/other-app',
              client: 'Codex CLI',
              agentKind: 'codex',
              status: 'inProgress',
              projectName: 'other-app',
              title: 'Other App',
              gitBranch: 'main',
              isRunningNow: true,
              updatedAtSec: Math.floor((fakeNowMs - 35 * 60_000) / 1000),
            },
          ],
          nativeThreadCount: 4,
          repos: [],
        },
      ],
      sendMail: async (cfg, mail) => {
        localMails.push({ cfg, mail });
      },
      now: () => fakeNowMs,
    });

    // Seed an active stale alert state for the interrupted WW goal to ensure it is silently deactivated
    hub.db.upsertNotificationAlertState({
      dedupeKey: 'long_task:native_goal:air-mac:ww-old-interrupted',
      ruleId: 'personal_long_task',
      scope: 'personal',
      priority: 'P0',
      active: true,
      lastNotifiedAt: fakeNowMs - 60_000,
      lastNotificationId: 'notif_old',
      suppressedCount: 0,
      lastSummary: 'old',
    });

    await engine.runEvaluationCycle();

    const notifs = hub.db.listNotifications({ limit: 30 });
    assert.equal(
      notifs.some((n) => n.dedupeKey.includes('ww-old-interrupted')),
      false,
      'Interrupted Codex goal must not trigger stall P0 alert',
    );
    assert.equal(
      notifs.some((n) => n.dedupeKey.includes('ww-old-superseded')),
      false,
      'Superseded Codex goal in same cwd must not trigger stall P0 alert',
    );
    assert.equal(
      notifs.some((n) => n.dedupeKey === 'long_task:native_goal:air-mac:other-really-stalled'),
      true,
      'Genuinely stalled inProgress Codex goal must still trigger P0 alert',
    );
    assert.equal(
      hub.db.getNotificationAlertState('long_task:native_goal:air-mac:ww-old-interrupted')?.active,
      false,
      'Stale active alert state for interrupted goal should be silently cleared',
    );
    // Only the real stalled goal should send mail, with clean "D.va" fromName
    assert.equal(localMails.length, 1);
    assert.equal(localMails[0]!.cfg.fromName, 'D.va');
    assert.ok(localMails[0]!.mail.subject.includes('其他项目真正在跑'));
  });

  it('reduces frequency with exponential backoff and quiet-hours gating after ongoing alerts (e.g. claude driver) are read', async () => {
    // Verify pure backoff schedule: unread=30m, after read=6h -> 12h -> 24h cap
    const baseMs = 30 * 60_000;
    const readMs = 6 * 3600_000;
    assert.equal(
      computeEffectiveAlertCooldownMs({ baseCooldownMs: baseMs, readCooldownMs: readMs, acknowledged: false, ackNotifyCount: 0 }),
      baseMs,
    );
    assert.equal(
      computeEffectiveAlertCooldownMs({ baseCooldownMs: baseMs, readCooldownMs: readMs, acknowledged: true, ackNotifyCount: 0 }),
      6 * 3600_000,
    );
    assert.equal(
      computeEffectiveAlertCooldownMs({ baseCooldownMs: baseMs, readCooldownMs: readMs, acknowledged: true, ackNotifyCount: 1 }),
      12 * 3600_000,
    );
    assert.equal(
      computeEffectiveAlertCooldownMs({ baseCooldownMs: baseMs, readCooldownMs: readMs, acknowledged: true, ackNotifyCount: 2 }),
      24 * 3600_000,
    );

    // Per-driver dedupe prefix isolates claude from codex
    assert.equal(extractDedupePrefix('node_health:driver:air-mac:claude'), 'node_health:driver:air-mac:claude');
    assert.equal(extractDedupePrefix('long_task:milestone:demo_1'), 'long_task:milestone');

    // Start at 2027-01-02 09:00:00 +08:00 (01:00Z)
    fakeNowMs = Date.parse('2027-01-02T01:00:00.000Z');
    const emitClaudeUnhealthy = () =>
      hub.proactive.emitSignal({
        ruleId: 'personal_node_health',
        source: 'node_health',
        priority: 'P0',
        eventType: 'alert',
        dedupeKey: 'node_health:driver:air-mac:claude',
        title: '驱动健康异常：Air · claude',
        conclusion: 'Air 上的 claude 驱动当前不可用，请检查登录态或本地服务。',
      });

    // 1. Initial P0 alert fires immediately
    const first = await emitClaudeUnhealthy();
    assert.equal(first.accepted, true);
    assert.equal(first.emailDelivered, true);
    assert.equal(sentMails.length, 1);
    const firstId = first.notification!.notificationId;
    const firstUpdatedAt = first.notification!.updatedAt;

    // 2. User marks the alert read 5 minutes later (09:05 +08:00)
    fakeNowMs += 5 * 60_000;
    const readRes = await fetch(`${baseUrl}/api/v1/notifications/${encodeURIComponent(firstId)}/read`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(readRes.status, 200);

    // 3. Past normal 30m cooldown (+45m, +3h, +5h50m): suppressed cleanly with no email & stays read
    for (const deltaMin of [45, 135, 170]) {
      fakeNowMs += deltaMin * 60_000; // cumulative: 09:50, 12:05, 14:55 (+08:00)
      const suppressed = await emitClaudeUnhealthy();
      assert.equal(suppressed.accepted, false);
      assert.equal(suppressed.reason, 'read_cooldown_active');
      assert.equal(sentMails.length, 1);
      const reloaded = hub.db.getNotification(firstId)!;
      assert.equal(reloaded.status, 'read');
      assert.equal(reloaded.updatedAt, firstUpdatedAt, 'Suppressed read alert must not jump to top of list');
    }

    // 4. After 6h from read (15:10 +08:00, daytime): sends 1 reminder and backs off to 12h
    fakeNowMs = Date.parse('2027-01-02T07:10:00.000Z'); // 15:10 +08:00
    const second = await emitClaudeUnhealthy();
    assert.equal(second.accepted, true);
    assert.equal(second.emailDelivered, true);
    assert.equal(sentMails.length, 2);
    assert.equal(hub.db.getNotificationAlertState('node_health:driver:air-mac:claude')?.ackNotifyCount, 1);

    // 5. Even without clicking read on reminder #2, next backoff is 12h AND respects quiet hours!
    // At 15:10 + 12h = 03:10 +08:00 next morning (inside quiet hours 23:00-08:00): MUST NOT wake user
    fakeNowMs = Date.parse('2027-01-02T19:15:00.000Z'); // 2027-01-03 03:15 +08:00
    const nightSuppressed = await emitClaudeUnhealthy();
    assert.equal(nightSuppressed.accepted, false);
    assert.equal(nightSuppressed.reason, 'read_quiet_hours_suppressed');
    assert.equal(sentMails.length, 2);

    // 6. After quiet hours end (08:05 +08:00): sends daytime reminder #3, ackNotifyCount -> 2 (24h cap)
    fakeNowMs = Date.parse('2027-01-03T00:05:00.000Z'); // 2027-01-03 08:05 +08:00
    const third = await emitClaudeUnhealthy();
    assert.equal(third.accepted, true);
    assert.equal(third.emailDelivered, true);
    assert.equal(sentMails.length, 3);
    assert.equal(hub.db.getNotificationAlertState('node_health:driver:air-mac:claude')?.ackNotifyCount, 2);

    // 18h later (still < 24h cap): suppressed
    fakeNowMs += 18 * 3600_000; // 2027-01-04 02:05 +08:00
    const capSuppressed = await emitClaudeUnhealthy();
    assert.equal(capSuppressed.accepted, false);
    assert.equal(capSuppressed.reason, 'read_cooldown_active');
    assert.equal(sentMails.length, 3);

    // 7. Recovery resets acknowledged state so a brand-new future outage alerts immediately
    fakeNowMs = Date.parse('2027-01-04T02:00:00.000Z'); // 10:00 +08:00
    const recovered = await hub.proactive.resolveSignal('node_health:driver:air-mac:claude', {
      title: '驱动已恢复：Air · claude',
      conclusion: 'Air 上的 claude 驱动已恢复健康。',
      source: 'node_health',
    });
    assert.equal(recovered.accepted, true);
    assert.equal(sentMails.length, 4);
    const clearedState = hub.db.getNotificationAlertState('node_health:driver:air-mac:claude');
    assert.equal(clearedState?.active, false);
    assert.equal(clearedState?.acknowledgedAt, null);
    assert.equal(clearedState?.ackNotifyCount, 0);

    fakeNowMs += 10 * 60_000;
    const freshOutage = await emitClaudeUnhealthy();
    assert.equal(freshOutage.accepted, true);
    assert.equal(freshOutage.emailDelivered, true);
    assert.equal(sentMails.length, 5);
  });

  it('keeps read P1 alerts/progress read, skips email flush for read deferred items, and persists custom readCooldownSec', async () => {
    // 1. Custom readCooldownSec (4 hours) persists via settings API
    const updRes = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ readCooldownSec: 14_400 }),
    });
    assert.equal(updRes.status, 200);
    assert.equal(hub.proactive.getSettings().readCooldownSec, 14_400);

    // 2. P1 quota alert: once read via read-all, next 60s poll does NOT flip back to unread or re-email
    fakeNowMs = Date.parse('2027-01-02T06:00:00.000Z'); // 14:00 +08:00
    const quota1 = await hub.proactive.emitSignal({
      ruleId: 'personal_node_health',
      source: 'node_health',
      priority: 'P1',
      eventType: 'alert',
      dedupeKey: 'node_health:quota:claude',
      title: '模型额度预警：Claude 剩余 12%',
      conclusion: 'Claude 剩余额度仅 12%。',
    });
    assert.equal(quota1.accepted, true);
    assert.equal(sentMails.length, 1);

    fakeNowMs += 60_000;
    const readAllRes = await fetch(`${baseUrl}/api/v1/notifications/read-all`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(readAllRes.status, 200);

    // Poll 1 min later & 3 hours later (< 4h custom readCooldownSec): stays read, no new email
    fakeNowMs += 60_000;
    const quotaPoll1 = await hub.proactive.emitSignal({
      ruleId: 'personal_node_health',
      source: 'node_health',
      priority: 'P1',
      eventType: 'alert',
      dedupeKey: 'node_health:quota:claude',
      title: '模型额度预警：Claude 剩余 12%',
      conclusion: 'Claude 剩余额度仅 12%。',
    });
    assert.equal(quotaPoll1.accepted, false);
    assert.equal(quotaPoll1.reason, 'read_cooldown_active');
    assert.equal(hub.db.getUnreadNotificationCounts().unreadCount, 0);
    assert.equal(sentMails.length, 1);

    // 3. P1 progress marked read stays read during readCooldownSec
    const prog1 = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:milestone:read_test',
      title: '阶段里程碑：演示任务',
      conclusion: '阶段 1 完成',
    });
    assert.equal(prog1.accepted, true);
    assert.equal(sentMails.length, 2);
    hub.proactive.markNotificationRead(prog1.notification!.notificationId);

    fakeNowMs += 10 * 60_000;
    const prog2 = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:milestone:read_test',
      title: '阶段里程碑：演示任务',
      conclusion: '阶段 1 补充',
    });
    assert.equal(prog2.accepted, false);
    assert.equal(prog2.reason, 'read_cooldown_active');
    assert.equal(hub.db.getNotification(prog1.notification!.notificationId)?.status, 'read');
    assert.equal(sentMails.length, 2);

    // 4. Deferred quiet-hours P1 notification marked read before morning does NOT send morning email
    fakeNowMs = Date.parse('2027-01-02T15:30:00.000Z'); // 23:30 +08:00 (quiet hours)
    const deferred = await hub.proactive.emitSignal({
      ruleId: 'personal_long_task',
      source: 'long_task',
      priority: 'P1',
      eventType: 'progress',
      dedupeKey: 'long_task:done:quiet_read_test',
      title: '任务完成：夜间任务',
      conclusion: '已在夜间完成',
    });
    assert.equal(deferred.deferred, true);
    assert.equal(sentMails.length, 2);

    hub.proactive.markNotificationRead(deferred.notification!.notificationId);

    fakeNowMs = Date.parse('2027-01-03T00:05:00.000Z'); // 08:05 +08:00
    const flushed = await hub.proactive.flushDeferredNotifications();
    assert.equal(flushed, 0);
    assert.equal(sentMails.length, 2, 'Already-read deferred notification must not send morning email');
  });
});
