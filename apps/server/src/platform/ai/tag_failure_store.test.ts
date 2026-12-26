import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it, expect, vi} from 'vitest';
import {TagFailureStore} from './tag_failure_store.js';
import {modelUsageScope} from './model_usage_scope.js';

const reply = {
  snapshotId: 'synthetic',
  model: 'synthetic',
  promptVersion: 'synthetic',
  failures: [{entryId: 'entry', revision: 2, detail: 'response_json:syntax@5'}],
  text: '{"broken":',
};

it('keeps at most 16 recent failed tag responses per workspace and expires them while idle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'struinfo-failure-test-'));
  const folder = join(root, 'struinfo-tag-failures-test');
  const write = vi.fn();
  vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
  const store = new TagFailureStore('test', {write}, root);
  const restart = new TagFailureStore('test', {write}, root);
  try {
    await store.cleanup();
    expect(await readdir(root)).toEqual([]);
    await store.record({...reply, text: 'oldest'});
    vi.advanceTimersByTime(1000);
    await Promise.all(
      Array.from({length: 16}, () =>
        modelUsageScope.run({batchId: 'not-recorded', taskId: 'task'}, () =>
          store.record(reply),
        ),
      ),
    );
    const files = await readdir(folder);
    expect(files).toHaveLength(16);
    for (const file of files) {
      const name = join(folder, file);
      expect(JSON.parse(await readFile(name, 'utf8'))).toEqual({
        ...reply,
        taskId: 'task',
        at: new Date().toISOString(),
      });
      if (process.getuid) expect((await stat(name)).mode & 0o077).toBe(0);
    }
    await store.close();
    await writeFile(join(folder, 'unrelated.txt'), 'keep');
    await restart.cleanup();
    await vi.advanceTimersByTimeAsync(86400000);
    await restart.close();
    expect(await readdir(folder)).toEqual(['unrelated.txt']);
    expect(write).not.toHaveBeenCalled();
  } finally {
    await store.close();
    await restart.close();
    vi.useRealTimers();
    await rm(root, {recursive: true, force: true});
  }
});
