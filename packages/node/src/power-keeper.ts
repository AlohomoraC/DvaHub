import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Architecture Section 4.2.1: Prevent macOS system idle sleep (`caffeinate -i`)
 * while one or more agent tasks are actively running; release immediately when idle.
 */
export class PowerKeeper {
  private activeTasks = new Set<string>();
  private caffeinateProc: ChildProcess | null = null;

  constructor(private readonly enabled: boolean = true) {}

  acquire(taskId: string): void {
    this.activeTasks.add(taskId);
    if (!this.enabled || process.platform !== 'darwin') return;
    if (!this.caffeinateProc) {
      try {
        this.caffeinateProc = spawn('caffeinate', ['-i', '-w', String(process.pid)], {
          stdio: 'ignore',
        });
        this.caffeinateProc.on('exit', () => {
          this.caffeinateProc = null;
        });
        this.caffeinateProc.on('error', () => {
          this.caffeinateProc = null;
        });
      } catch {
        this.caffeinateProc = null;
      }
    }
  }

  release(taskId: string): void {
    this.activeTasks.delete(taskId);
    if (this.activeTasks.size === 0 && this.caffeinateProc) {
      this.caffeinateProc.kill('SIGTERM');
      this.caffeinateProc = null;
    }
  }

  dispose(): void {
    this.activeTasks.clear();
    if (this.caffeinateProc) {
      this.caffeinateProc.kill('SIGTERM');
      this.caffeinateProc = null;
    }
  }

  isHoldingWakeLock(): boolean {
    return this.caffeinateProc !== null;
  }
}
