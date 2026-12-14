import {afterEach, expect, it, vi} from 'vitest';

import {BackgroundScheduler} from './background_scheduler.js';

afterEach(() => {
  vi.useRealTimers();
});

it('continues a committed batch without accelerating ingestion or retrying errors immediately', async () => {
  vi.useFakeTimers();
  const logger = {write: vi.fn()};
  const ingest = vi.fn(() => Promise.resolve(false));
  const refresh = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue(false);
  const regular = new BackgroundScheduler(
    'ingestion-scheduler',
    ingest,
    logger,
  );
  const index = new BackgroundScheduler('embedding-scheduler', refresh, logger);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(ingest).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ingest).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(3);
  await index.close();
  await regular.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for the in-flight batch and stops before requesting another', async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(
    () => new Promise<boolean>((resolve) => setTimeout(resolve, 90_000, true)),
  );
  const index = new BackgroundScheduler('embedding-scheduler', refresh, {
    write: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  const closed = index.close();
  await vi.advanceTimersByTimeAsync(1_000);
  await closed;
  expect(vi.getTimerCount()).toBe(0);
});
