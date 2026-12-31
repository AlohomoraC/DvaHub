export const DEFAULT_ATTACHMENT_BATCH_SIZE = 6;
export const DEFAULT_ATTACHMENT_CONCURRENCY = 3;
export const MAX_ATTACHMENT_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB per uploaded image
export const MAX_RAW_IMAGE_SELECT_BYTES = 30 * 1024 * 1024; // 30 MB raw file safety ceiling before downscale

export interface UploadedAttachmentRecord {
  attachmentId: string;
  kind: 'image';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  url: string;
  createdAt?: number;
}

export type ComposerAttachmentStatus = 'queued' | 'uploading' | 'ready' | 'error';

export interface ComposerAttachmentItem {
  localId: string;
  file: File | null;
  previewUrl: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  status: ComposerAttachmentStatus;
  batchNo: number;
  attachment?: UploadedAttachmentRecord;
  error?: string;
}

export interface AttachmentQueueProgress {
  total: number;
  queued: number;
  uploading: number;
  ready: number;
  failed: number;
  settled: number;
  active: boolean;
  currentBatch: number;
  totalBatches: number;
  percent: number;
}

export interface AttachmentBatchSummary {
  batchNo: number;
  totalBatches: number;
  succeeded: number;
  failed: number;
}

export interface AttachmentEnqueueResult {
  accepted: number;
  ignoredNonImage: number;
  rejectedOversize: number;
}

export interface AttachmentUploadQueueOptions {
  batchSize?: number;
  concurrency?: number;
  maxRawBytes?: number;
  createPreviewUrl?: (file: File) => string;
  revokePreviewUrl?: (url: string) => void;
  uploadFile: (file: File, signal: AbortSignal) => Promise<UploadedAttachmentRecord>;
  onChange?: (items: readonly ComposerAttachmentItem[], progress: AttachmentQueueProgress) => void;
  onBatchComplete?: (summary: AttachmentBatchSummary) => void;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|heic|heif|bmp|avif)$/i;

export function isSelectableImageFile(
  file: Pick<File, 'name' | 'type' | 'size'>,
  fromPicker: boolean = false,
): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('image/') || IMAGE_EXT_RE.test(file.name || '')) {
    return true;
  }
  // Some Android/WeChat H5 camera pickers return empty MIME type & extensionless filename
  return Boolean(fromPicker && file.size > 0 && !mime);
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return 0;
  const b64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
  if (!b64) return 0;
  let padding = 0;
  if (b64.endsWith('==')) padding = 2;
  else if (b64.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function formatAttachmentProgressSummary(progress: AttachmentQueueProgress): string {
  if (progress.total === 0) return '';
  if (progress.active) {
    if (progress.totalBatches > 1) {
      return `分批上传中 · 第 ${progress.currentBatch}/${progress.totalBatches} 批 · ${progress.settled}/${progress.total}`;
    }
    return `正在上传图片 · ${progress.settled}/${progress.total}`;
  }
  if (progress.failed > 0) {
    return `${progress.ready}/${progress.total} 张就绪 · ${progress.failed} 张失败`;
  }
  return `已就绪 ${progress.ready} 张`;
}

export class AttachmentUploadQueue {
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly maxRawBytes: number;
  private readonly createPreviewUrl: (file: File) => string;
  private readonly revokePreviewUrl: (url: string) => void;
  private readonly uploadFile: (file: File, signal: AbortSignal) => Promise<UploadedAttachmentRecord>;
  private readonly onChange?: (
    items: readonly ComposerAttachmentItem[],
    progress: AttachmentQueueProgress,
  ) => void;
  private readonly onBatchComplete?: (summary: AttachmentBatchSummary) => void;

  private items: ComposerAttachmentItem[] = [];
  private readonly inFlightAborts = new Map<string, AbortController>();
  private pumping = false;
  private idSeq = 0;
  private nextBatchNo = 1;
  private currentAssignBatchCount = 0;
  private activeBatchNo = 0;
  private waveBatchNos = new Set<number>();
  private idleWaiters: Array<() => void> = [];

  constructor(options: AttachmentUploadQueueOptions) {
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_ATTACHMENT_BATCH_SIZE));
    this.concurrency = Math.max(
      1,
      Math.min(this.batchSize, Math.floor(options.concurrency ?? DEFAULT_ATTACHMENT_CONCURRENCY)),
    );
    this.maxRawBytes = Math.max(1024, options.maxRawBytes ?? MAX_RAW_IMAGE_SELECT_BYTES);
    this.createPreviewUrl =
      options.createPreviewUrl ??
      ((file) => (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : ''));
    this.revokePreviewUrl =
      options.revokePreviewUrl ??
      ((url) => {
        if (url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      });
    this.uploadFile = options.uploadFile;
    this.onChange = options.onChange;
    this.onBatchComplete = options.onBatchComplete;
  }

  public getItems(): readonly ComposerAttachmentItem[] {
    return this.items;
  }

  public getReadyAttachments(): UploadedAttachmentRecord[] {
    return this.items
      .filter((item) => item.status === 'ready' && item.attachment)
      .map((item) => item.attachment!);
  }

  public hasActiveUploads(): boolean {
    return this.items.some((item) => item.status === 'queued' || item.status === 'uploading');
  }

  public hasFailedItems(): boolean {
    return this.items.some((item) => item.status === 'error');
  }

  public getProgress(): AttachmentQueueProgress {
    let queued = 0;
    let uploading = 0;
    let ready = 0;
    let failed = 0;
    for (const item of this.items) {
      if (item.status === 'queued') queued++;
      else if (item.status === 'uploading') uploading++;
      else if (item.status === 'ready') ready++;
      else if (item.status === 'error') failed++;
    }
    const total = this.items.length;
    const settled = ready + failed;
    const active = queued > 0 || uploading > 0;
    const orderedWaveBatches = Array.from(this.waveBatchNos).sort((a, b) => a - b);
    const totalBatches = active ? Math.max(1, orderedWaveBatches.length) : 0;
    let currentBatch = 0;
    if (active) {
      const idx = orderedWaveBatches.indexOf(this.activeBatchNo);
      currentBatch = idx >= 0 ? idx + 1 : 1;
    }
    const percent = total > 0 ? Math.round((settled / total) * 100) : 0;
    return {
      total,
      queued,
      uploading,
      ready,
      failed,
      settled,
      active,
      currentBatch,
      totalBatches,
      percent,
    };
  }

  public enqueue(
    fileList: FileList | File[],
    opts: { fromPicker?: boolean } = {},
  ): AttachmentEnqueueResult {
    const rawFiles = Array.from(fileList);
    if (rawFiles.length === 0) {
      return { accepted: 0, ignoredNonImage: 0, rejectedOversize: 0 };
    }

    let accepted = 0;
    let ignoredNonImage = 0;
    let rejectedOversize = 0;

    if (!this.pumping && !this.hasActiveUploads()) {
      this.waveBatchNos.clear();
      this.nextBatchNo = 1;
      this.currentAssignBatchCount = 0;
    }

    for (const file of rawFiles) {
      if (!isSelectableImageFile(file, Boolean(opts.fromPicker))) {
        ignoredNonImage++;
        continue;
      }
      if (file.size > this.maxRawBytes) {
        rejectedOversize++;
        continue;
      }

      const batchNo = this.allocateBatchNo();
      const localId = `loc_${++this.idSeq}_${Math.random().toString(36).slice(2, 7)}`;
      const entry: ComposerAttachmentItem = {
        localId,
        file,
        previewUrl: this.createPreviewUrl(file),
        fileName: file.name || `image-${this.idSeq}.png`,
        mimeType: file.type || 'image/png',
        sizeBytes: file.size,
        status: 'queued',
        batchNo,
      };
      this.items.push(entry);
      accepted++;
    }

    if (accepted > 0) {
      this.emitChange();
      void this.pump();
    }

    return { accepted, ignoredNonImage, rejectedOversize };
  }

  public remove(localId: string): boolean {
    const idx = this.items.findIndex((item) => item.localId === localId);
    if (idx === -1) return false;
    const [removed] = this.items.splice(idx, 1);
    const ctrl = this.inFlightAborts.get(localId);
    if (ctrl) {
      ctrl.abort();
      this.inFlightAborts.delete(localId);
    }
    if (removed?.previewUrl) {
      this.revokePreviewUrl(removed.previewUrl);
    }
    this.pruneInactiveWaveBatches();
    this.emitChange();
    return true;
  }

  public retryItem(localId: string): boolean {
    const item = this.items.find((x) => x.localId === localId);
    if (!item || item.status !== 'error' || !item.file) return false;
    if (!this.pumping && !this.hasActiveUploads()) {
      this.waveBatchNos.clear();
      this.nextBatchNo = 1;
      this.currentAssignBatchCount = 0;
    }
    item.status = 'queued';
    item.error = undefined;
    item.batchNo = this.allocateBatchNo();
    this.emitChange();
    void this.pump();
    return true;
  }

  public retryFailed(): number {
    const failedItems = this.items.filter((x) => x.status === 'error' && Boolean(x.file));
    if (failedItems.length === 0) return 0;
    if (!this.pumping && !this.hasActiveUploads()) {
      this.waveBatchNos.clear();
      this.nextBatchNo = 1;
      this.currentAssignBatchCount = 0;
    }
    for (const item of failedItems) {
      item.status = 'queued';
      item.error = undefined;
      item.batchNo = this.allocateBatchNo();
    }
    this.emitChange();
    void this.pump();
    return failedItems.length;
  }

  public removeFailed(): number {
    let removedCount = 0;
    const kept: ComposerAttachmentItem[] = [];
    for (const item of this.items) {
      if (item.status === 'error') {
        removedCount++;
        if (item.previewUrl) this.revokePreviewUrl(item.previewUrl);
      } else {
        kept.push(item);
      }
    }
    if (removedCount > 0) {
      this.items = kept;
      this.pruneInactiveWaveBatches();
      this.emitChange();
    }
    return removedCount;
  }

  public clear(): void {
    for (const ctrl of this.inFlightAborts.values()) {
      ctrl.abort();
    }
    this.inFlightAborts.clear();
    for (const item of this.items) {
      if (item.previewUrl) {
        this.revokePreviewUrl(item.previewUrl);
      }
    }
    this.items = [];
    this.waveBatchNos.clear();
    this.activeBatchNo = 0;
    this.nextBatchNo = 1;
    this.currentAssignBatchCount = 0;
    this.emitChange();
  }

  public waitForIdle(): Promise<void> {
    if (!this.pumping && !this.hasActiveUploads()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private allocateBatchNo(): number {
    if (this.currentAssignBatchCount >= this.batchSize) {
      this.nextBatchNo++;
      this.currentAssignBatchCount = 0;
    }
    const batchNo = this.nextBatchNo;
    this.currentAssignBatchCount++;
    this.waveBatchNos.add(batchNo);
    return batchNo;
  }

  private pruneInactiveWaveBatches(): void {
    if (!this.hasActiveUploads()) {
      this.waveBatchNos.clear();
      this.activeBatchNo = 0;
      return;
    }
    for (const b of Array.from(this.waveBatchNos)) {
      const stillPresent = this.items.some((item) => item.batchNo === b);
      if (!stillPresent) {
        this.waveBatchNos.delete(b);
      }
    }
  }

  private emitChange(): void {
    this.onChange?.(this.items, this.getProgress());
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (true) {
        let nextBatch = Infinity;
        for (const item of this.items) {
          if (item.status === 'queued' && item.batchNo < nextBatch) {
            nextBatch = item.batchNo;
          }
        }
        if (!Number.isFinite(nextBatch)) break;

        this.activeBatchNo = nextBatch;
        const batchItems = this.items.filter(
          (item) => item.status === 'queued' && item.batchNo === nextBatch,
        );
        if (batchItems.length === 0) continue;

        this.emitChange();

        let cursor = 0;
        let batchSucceeded = 0;
        let batchFailed = 0;

        const worker = async (): Promise<void> => {
          while (true) {
            const idx = cursor++;
            if (idx >= batchItems.length) return;
            const entry = batchItems[idx]!;
            if (!this.items.includes(entry) || entry.status !== 'queued' || !entry.file) {
              continue;
            }
            const file = entry.file;
            const abortCtrl = new AbortController();
            this.inFlightAborts.set(entry.localId, abortCtrl);
            entry.status = 'uploading';
            entry.error = undefined;
            this.emitChange();

            try {
              const uploaded = await this.uploadFile(file, abortCtrl.signal);
              if (!abortCtrl.signal.aborted && this.items.includes(entry)) {
                entry.status = 'ready';
                entry.attachment = uploaded;
                entry.width = uploaded.width;
                entry.height = uploaded.height;
                entry.error = undefined;
                entry.file = null; // Free raw File reference once uploaded
                batchSucceeded++;
              }
            } catch (err) {
              if (!abortCtrl.signal.aborted && this.items.includes(entry)) {
                entry.status = 'error';
                entry.error = err instanceof Error ? err.message : '图片上传失败';
                batchFailed++;
              }
            } finally {
              this.inFlightAborts.delete(entry.localId);
              this.emitChange();
            }
          }
        };

        const workerCount = Math.min(this.concurrency, batchItems.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));

        const orderedWaveBatches = Array.from(this.waveBatchNos).sort((a, b) => a - b);
        const batchIdx = orderedWaveBatches.indexOf(nextBatch);
        this.onBatchComplete?.({
          batchNo: batchIdx >= 0 ? batchIdx + 1 : 1,
          totalBatches: Math.max(1, orderedWaveBatches.length),
          succeeded: batchSucceeded,
          failed: batchFailed,
        });
      }
    } finally {
      this.pumping = false;
      this.activeBatchNo = 0;
      if (!this.hasActiveUploads()) {
        this.waveBatchNos.clear();
        this.nextBatchNo = 1;
        this.currentAssignBatchCount = 0;
      }
      this.emitChange();
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}
