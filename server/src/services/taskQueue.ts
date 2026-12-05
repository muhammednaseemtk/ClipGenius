export class UnrecoverableTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnrecoverableTaskError';
  }
}

interface QueuedTask {
  key: string;
  run: () => Promise<void>;
  onFinalFailure: (err: Error) => void;
  onRetry?: (attempt: number, maxAttempts: number, err: Error) => void;
  attempt: number;
  maxAttempts: number;
}

export class BoundedTaskQueue {
  private readonly pending: QueuedTask[] = [];
  private readonly activeKeys = new Set<string>();
  private runningCount = 0;

  constructor(private readonly getConcurrency: () => number) {}

  enqueue(options: {
    key: string;
    maxAttempts?: number;
    run: () => Promise<void>;
    onRetry?: (attempt: number, maxAttempts: number, err: Error) => void;
    onFinalFailure: (err: Error) => void;
  }): boolean {
    if (this.activeKeys.has(options.key)) {
      return false;
    }

    this.activeKeys.add(options.key);
    this.pending.push({
      key: options.key,
      run: options.run,
      onRetry: options.onRetry,
      onFinalFailure: options.onFinalFailure,
      attempt: 0,
      maxAttempts: options.maxAttempts ?? 2,
    });
    this.drain();
    return true;
  }

  getStats() {
    return {
      running: this.runningCount,
      queued: this.pending.length,
    };
  }

  private drain(): void {
    const limit = Math.max(1, this.getConcurrency());
    while (this.runningCount < limit && this.pending.length > 0) {
      const task = this.pending.shift()!;
      this.runningCount++;
      void this.execute(task);
    }
  }

  private async execute(task: QueuedTask): Promise<void> {
    task.attempt += 1;
    try {
      await task.run();
      this.activeKeys.delete(task.key);
    } catch (rawErr) {
      const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
      const canRetry = !(err instanceof UnrecoverableTaskError) && task.attempt < task.maxAttempts;

      if (canRetry) {
        task.onRetry?.(task.attempt + 1, task.maxAttempts, err);
        setTimeout(() => {
          this.pending.push(task);
          this.drain();
        }, 1500 * task.attempt);
      } else {
        this.activeKeys.delete(task.key);
        task.onFinalFailure(err);
      }
    } finally {
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.drain();
    }
  }
}
