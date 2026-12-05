import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceStore } from '../services/workspaceStore.js';

describe('WorkspaceStore lease safety and automatic cleanup', () => {
  let tmpBase: string;
  let prevTempDir: string | undefined;

  beforeEach(() => {
    prevTempDir = process.env.TEMP_DIR;
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-studio-store-test-'));
    process.env.TEMP_DIR = tmpBase;
  });

  afterEach(() => {
    if (prevTempDir === undefined) delete process.env.TEMP_DIR;
    else process.env.TEMP_DIR = prevTempDir;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('enforces access token verification and keeps files locked during active leases', () => {
    const store = new WorkspaceStore();
    store.init();

    const job = store.createJob({
      title: 'Test Session',
      source_type: 'upload',
      source_filename: 'source.mp4',
    });

    const jobDir = store.getJobDir(job.id);
    fs.writeFileSync(path.join(jobDir, 'source.mp4'), 'video-bytes');

    expect(store.verifyAccess(job.id, 'wrong-token')).toBeNull();
    expect(store.verifyAccess(job.id, job.access_token)?.id).toBe(job.id);

    // Acquire lease representing an active download or FFmpeg render
    const release = store.acquireLease(job.id);
    expect(store.getActiveLeaseCount(job.id)).toBe(1);

    // Expiry sweep and delete request must NOT delete files while lease is active
    const sweepWhileActive = store.sweepExpired(job.expires_at + 10_000);
    expect(sweepWhileActive.skippedActiveIds).toContain(job.id);
    expect(fs.existsSync(path.join(jobDir, 'source.mp4'))).toBe(true);

    const reqDel = store.requestDelete(job.id);
    expect(reqDel.deletedImmediately).toBe(false);
    expect(fs.existsSync(jobDir)).toBe(true);

    // Releasing final lease triggers deferred cleanup immediately
    release();
    expect(fs.existsSync(jobDir)).toBe(false);
    expect(store.getJob(job.id)).toBeNull();

    store.shutdown();
  });

  it('reconciles interrupted in-progress jobs on startup after server restart', () => {
    const store1 = new WorkspaceStore();
    store1.init();
    const job = store1.createJob({
      title: 'Interrupted Video',
      source_type: 'upload',
      source_filename: 'source.mp4',
    });
    store1.updateJob(job.id, (j) => {
      j.status = 'transcribing';
      j.progress = 55;
    });
    store1.shutdown();

    const store2 = new WorkspaceStore();
    store2.init();
    const recovered = store2.getJob(job.id);
    expect(recovered).not.toBeNull();
    expect(recovered!.status).toBe('failed');
    expect(recovered!.error_message).toMatch(/server restart/i);
    store2.shutdown();
  });
});
