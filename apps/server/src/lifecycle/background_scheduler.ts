import {NodeTimerScheduler, type TimerScheduler} from './deadline.js';
import type {RuntimeResource} from './runtime_resource.js';
import type {RuntimeLogger} from '../logging/structured_logger.js';

/** Each worker schedules its next poll only after the previous one has settled. */
export class BackgroundScheduler implements RuntimeResource {
  private accepting = true;
  private handle: unknown;
  private active: Promise<void> = Promise.resolve();
  public constructor(
    public readonly name: 'ingestion-scheduler' | 'embedding-scheduler',
    private readonly poll: () => Promise<boolean>,
    private readonly logger: RuntimeLogger,
    private readonly timer: TimerScheduler = new NodeTimerScheduler(),
  ) {
    this.schedule(1000);
  }
  private schedule(ms: number) {
    if (!this.accepting) return;
    this.handle = this.timer.set(() => {
      this.handle = undefined;
      if (this.accepting) this.active = this.run();
    }, ms);
  }
  private async run() {
    let delay = 60_000;
    try {
      const hasMore = await this.poll();
      if (hasMore) delay = 0;
    } catch {
      if (this.name === 'embedding-scheduler') {
        this.logger.write('warn', 'embedding_refresh_failed', {
          code: 'embedding_refresh_unavailable',
        });
      } else {
        this.logger.write('warn', 'ingestion_poll_failed', {
          code: 'ingestion_unavailable',
        });
      }
    } finally {
      this.schedule(delay);
    }
  }
  public stopAccepting() {
    this.accepting = false;
    if (this.handle !== undefined) this.timer.clear(this.handle);
  }
  public async drain() {
    await this.active;
  }
  public async close() {
    this.stopAccepting();
    await this.drain();
  }
}
