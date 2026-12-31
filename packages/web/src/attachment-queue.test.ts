import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AttachmentUploadQueue,
  estimateDataUrlBytes,
  formatAttachmentProgressSummary,
  isSelectableImageFile,
  type UploadedAttachmentRecord,
} from './attachment-queue.js';

function makeMockFile(name: string, sizeBytes: number = 1024, type: string = 'image/png'): File {
  const bytes = new Uint8Array(Math.min(sizeBytes, 16));
  const f = new File([bytes], name, { type });
  if (sizeBytes !== f.size) {
    Object.defineProperty(f, 'size', { value: sizeBytes, configurable: true });
  }
  return f;
}

function makeUploadedRecord(idx: number, fileName: string): UploadedAttachmentRecord {
  return {
    attachmentId: `att_${idx}`,
    kind: 'image',
    mimeType: 'image/png',
    fileName,
    sizeBytes: 1024,
    width: 100,
    height: 100,
    url: `/api/v1/attachments/att_${idx}`,
  };
}

describe('AttachmentUploadQueue (batched multi-image upload)', () => {
  it('uploads more than 6 images across sequential batches with bounded in-batch concurrency', async () => {
    const startedOrder: string[] = [];
    const batchCompleted: Array<{ batchNo: number; totalBatches: number; succeeded: number; failed: number }> = [];
    let currentInFlight = 0;
    let maxInFlight = 0;
    let seq = 0;

    const queue = new AttachmentUploadQueue({
      batchSize: 6,
      concurrency: 3,
      createPreviewUrl: (f) => `blob:mock/${f.name}`,
      revokePreviewUrl: () => undefined,
      uploadFile: async (file) => {
        startedOrder.push(file.name);
        currentInFlight++;
        maxInFlight = Math.max(maxInFlight, currentInFlight);
        await new Promise((r) => setTimeout(r, 10));
        currentInFlight--;
        return makeUploadedRecord(++seq, file.name);
      },
      onBatchComplete: (summary) => {
        batchCompleted.push(summary);
      },
    });

    const files = Array.from({ length: 14 }, (_, i) => makeMockFile(`img-${i + 1}.png`));
    const res = queue.enqueue(files);
    assert.equal(res.accepted, 14);
    assert.equal(res.ignoredNonImage, 0);
    assert.equal(res.rejectedOversize, 0);

    await queue.waitForIdle();

    assert.equal(maxInFlight <= 3, true, `expected max concurrency <= 3, got ${maxInFlight}`);
    assert.equal(queue.getReadyAttachments().length, 14);
    assert.equal(queue.hasActiveUploads(), false);
    assert.equal(queue.hasFailedItems(), false);

    // 14 images with batchSize 6 -> 3 batches: 6 + 6 + 2
    assert.deepEqual(
      batchCompleted.map((b) => ({ batchNo: b.batchNo, totalBatches: b.totalBatches, succeeded: b.succeeded })),
      [
        { batchNo: 1, totalBatches: 3, succeeded: 6 },
        { batchNo: 2, totalBatches: 3, succeeded: 6 },
        { batchNo: 3, totalBatches: 3, succeeded: 2 },
      ],
    );
    // Batch 2 must not start before all 6 items of Batch 1 have started
    assert.deepEqual(
      startedOrder.slice(0, 6).sort(),
      ['img-1.png', 'img-2.png', 'img-3.png', 'img-4.png', 'img-5.png', 'img-6.png'].sort(),
    );
    assert.equal(formatAttachmentProgressSummary(queue.getProgress()), '已就绪 14 张');
  });

  it('supports appending multiple selections while batches are in progress', async () => {
    let seq = 0;
    const progressSnapshots: string[] = [];

    const queue = new AttachmentUploadQueue({
      batchSize: 6,
      concurrency: 2,
      createPreviewUrl: (f) => `blob:mock/${f.name}`,
      revokePreviewUrl: () => undefined,
      uploadFile: async (file) => {
        await new Promise((r) => setTimeout(r, 12));
        return makeUploadedRecord(++seq, file.name);
      },
      onChange: (_items, progress) => {
        progressSnapshots.push(formatAttachmentProgressSummary(progress));
      },
    });

    queue.enqueue(Array.from({ length: 7 }, (_, i) => makeMockFile(`first-${i + 1}.png`)));
    await new Promise((r) => setTimeout(r, 8));
    queue.enqueue(Array.from({ length: 8 }, (_, i) => makeMockFile(`second-${i + 1}.png`)));

    await queue.waitForIdle();
    assert.equal(queue.getReadyAttachments().length, 15);
    assert.ok(progressSnapshots.some((s) => s.includes('分批上传中')));
  });

  it('isolates single-image failures and retries only failed items cleanly', async () => {
    const attempts = new Map<string, number>();
    let seq = 0;

    const queue = new AttachmentUploadQueue({
      batchSize: 4,
      concurrency: 2,
      createPreviewUrl: (f) => `blob:mock/${f.name}`,
      revokePreviewUrl: () => undefined,
      uploadFile: async (file) => {
        const count = (attempts.get(file.name) ?? 0) + 1;
        attempts.set(file.name, count);
        if ((file.name === 'photo-2.png' || file.name === 'photo-6.png') && count === 1) {
          throw new Error('网络抖动，上传失败');
        }
        return makeUploadedRecord(++seq, file.name);
      },
    });

    queue.enqueue(Array.from({ length: 8 }, (_, i) => makeMockFile(`photo-${i + 1}.png`)));
    await queue.waitForIdle();

    const midProg = queue.getProgress();
    assert.equal(midProg.ready, 6);
    assert.equal(midProg.failed, 2);
    assert.equal(formatAttachmentProgressSummary(midProg), '6/8 张就绪 · 2 张失败');

    const retried = queue.retryFailed();
    assert.equal(retried, 2);
    await queue.waitForIdle();

    assert.equal(queue.getReadyAttachments().length, 8);
    assert.equal(queue.hasFailedItems(), false);
    assert.equal(attempts.get('photo-1.png'), 1);
    assert.equal(attempts.get('photo-2.png'), 2);
    assert.equal(attempts.get('photo-6.png'), 2);
  });

  it('aborts in-flight upload on removal and revokes blob URLs on remove/clear', async () => {
    const revoked: string[] = [];
    let abortedSeen = false;

    const queue = new AttachmentUploadQueue({
      batchSize: 6,
      concurrency: 2,
      createPreviewUrl: (f) => `blob:mock/${f.name}`,
      revokePreviewUrl: (url) => revoked.push(url),
      uploadFile: async (file, signal) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 60);
          signal.addEventListener(
            'abort',
            () => {
              abortedSeen = true;
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
        return makeUploadedRecord(1, file.name);
      },
    });

    queue.enqueue([makeMockFile('a.png'), makeMockFile('b.png'), makeMockFile('c.png')]);
    await new Promise((r) => setTimeout(r, 10));
    const firstId = queue.getItems()[0]!.localId;
    assert.equal(queue.remove(firstId), true);
    assert.equal(abortedSeen, true);
    assert.ok(revoked.includes('blob:mock/a.png'));

    queue.clear();
    assert.equal(queue.getItems().length, 0);
    assert.equal(revoked.length, 3);
  });

  it('filters non-image files, honors H5 empty-MIME picker fallback, and enforces raw size ceiling', () => {
    assert.equal(isSelectableImageFile(makeMockFile('pic.jpg', 100, 'image/jpeg')), true);
    assert.equal(isSelectableImageFile(makeMockFile('photo.heic', 100, '')), true);
    assert.equal(isSelectableImageFile(makeMockFile('doc.pdf', 100, 'application/pdf')), false);
    assert.equal(isSelectableImageFile(makeMockFile('camera_123', 100, ''), false), false);
    assert.equal(isSelectableImageFile(makeMockFile('camera_123', 100, ''), true), true);

    const queue = new AttachmentUploadQueue({
      maxRawBytes: 5 * 1024 * 1024,
      createPreviewUrl: (f) => `blob:mock/${f.name}`,
      revokePreviewUrl: () => undefined,
      uploadFile: async (f) => makeUploadedRecord(1, f.name),
    });

    const out = queue.enqueue([
      makeMockFile('notes.txt', 200, 'text/plain'),
      makeMockFile('huge.png', 8 * 1024 * 1024, 'image/png'),
      makeMockFile('ok.png', 200, 'image/png'),
    ]);
    assert.equal(out.ignoredNonImage, 1);
    assert.equal(out.rejectedOversize, 1);
    assert.equal(out.accepted, 1);
    queue.clear();

    // Base64 size estimation check
    assert.equal(estimateDataUrlBytes('data:image/png;base64,AAAA'), 3);
    assert.equal(estimateDataUrlBytes('data:image/png;base64,AA=='), 1);
  });
});
