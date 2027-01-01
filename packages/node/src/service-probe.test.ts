import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { probeLocalService } from './local-inspector.js';

describe('probeLocalService (odysseus-live & critical service health checks)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-svc-probe-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects healthy HTTP endpoint + fresh signal file, then catches risk keyword & staleness', async () => {
    let statusCode = 200;
    const server = http.createServer((_req, res) => {
      res.writeHead(statusCode);
      res.end(statusCode === 200 ? 'OK' : 'ERROR');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as { port: number };

    try {
      const sigFile = path.join(tmpDir, 'odysseus.heartbeat');
      fs.writeFileSync(sigFile, '2027-01-02 status=RUNNING pnl=+1.2%\n', 'utf8');

      // 1. Healthy baseline
      const okRes = await probeLocalService({
        id: 'odysseus',
        serviceName: 'odysseus-live',
        healthUrl: `http://127.0.0.1:${port}/health`,
        signalFilePath: sigFile,
        maxSignalAgeMinutes: 15,
        riskKeywords: ['CIRCUIT_BREAKER', 'STOP_LOSS_HALT'],
      });
      assert.equal(okRes.healthy, true);
      assert.equal(okRes.healthOk, true);
      assert.equal(okRes.signalFileExists, true);
      assert.equal(okRes.signalStale, false);
      assert.equal(okRes.riskTriggered, false);

      // 2. Risk keyword triggered
      fs.appendFileSync(sigFile, '2027-01-02 ALERT CIRCUIT_BREAKER triggered\n', 'utf8');
      const riskRes = await probeLocalService({
        id: 'odysseus',
        serviceName: 'odysseus-live',
        healthUrl: `http://127.0.0.1:${port}/health`,
        signalFilePath: sigFile,
        maxSignalAgeMinutes: 15,
        riskKeywords: ['CIRCUIT_BREAKER', 'STOP_LOSS_HALT'],
      });
      assert.equal(riskRes.healthy, false);
      assert.equal(riskRes.riskTriggered, true);
      assert.deepEqual(riskRes.riskMatches, ['CIRCUIT_BREAKER']);

      // 3. Stale signal file + HTTP 503
      fs.writeFileSync(sigFile, '2027-01-02 status=RUNNING\n', 'utf8');
      const thirtyMinAgo = new Date(Date.now() - 30 * 60_000);
      fs.utimesSync(sigFile, thirtyMinAgo, thirtyMinAgo);
      statusCode = 503;

      const staleRes = await probeLocalService({
        id: 'odysseus',
        serviceName: 'odysseus-live',
        healthUrl: `http://127.0.0.1:${port}/health`,
        signalFilePath: sigFile,
        maxSignalAgeMinutes: 15,
        riskKeywords: ['CIRCUIT_BREAKER'],
      });
      assert.equal(staleRes.healthy, false);
      assert.equal(staleRes.healthOk, false);
      assert.equal(staleRes.healthStatus, 503);
      assert.equal(staleRes.signalStale, true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
