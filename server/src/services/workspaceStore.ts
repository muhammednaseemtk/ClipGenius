import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getEnv } from '../config/env.js';
import type { ClipItemRecord, VideoJobRecord } from '../types/domain.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class WorkspaceStore {
  private readonly jobs = new Map<string, VideoJobRecord>();
  private readonly leases = new Map<string, number>();
  private readonly pendingDeletes = new Set<string>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private initialized = false;

  get baseDir(): string {
    return getEnv().tempDir;
  }

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    const base = this.baseDir;
    fs.mkdirSync(base, { recursive: true });

    const now = Date.now();
    const env = getEnv();

    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(base, entry.name);
      const statePath = path.join(dirPath, 'state.json');

      if (!UUID_REGEX.test(entry.name) || !fs.existsSync(statePath)) {
        try {
          const stat = fs.statSync(dirPath);
          if (now - stat.mtimeMs > env.failedJobTtlMs) {
            fs.rmSync(dirPath, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
        continue;
      }

      try {
        const raw = fs.readFileSync(statePath, 'utf8');
        const job = JSON.parse(raw) as VideoJobRecord;
        if (now > job.expires_at) {
          fs.rmSync(dirPath, { recursive: true, force: true });
          continue;
        }

        // Reconcile jobs interrupted by a server restart
        let dirty = false;
        if (
          ['queued', 'downloading', 'probing', 'extracting_audio', 'transcribing', 'analyzing'].includes(
            job.status,
          )
        ) {
          job.status = 'failed';
          job.progress = 0;
          job.status_message = 'Interrupted by server restart';
          job.error_message = 'Analysis was interrupted by a server restart. Click Retry Analysis.';
          job.updated_at = now;
          dirty = true;
        }

        for (const clip of job.clips) {
          if (clip.status === 'queued' || clip.status === 'rendering') {
            clip.status = 'failed';
            clip.render_progress = 0;
            clip.render_error = 'Render was interrupted by a server restart. Click Generate Clip to retry.';
            dirty = true;
          }
        }

        this.jobs.set(job.id, job);
        if (dirty) {
          this.persistJob(job);
        }
      } catch {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    }

    this.sweeperTimer = setInterval(() => {
      this.sweepExpired();
    }, 30_000);
    this.sweeperTimer.unref();
  }

  shutdown(): void {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
  }

  getJobDir(jobId: string): string {
    if (!UUID_REGEX.test(jobId)) {
      throw new Error('Invalid job ID.');
    }
    return path.join(this.baseDir, jobId);
  }

  resolveSafeFile(jobId: string, filename: string): string {
    const dir = path.resolve(this.getJobDir(jobId));
    const safeName = path.basename(filename);
    const full = path.resolve(dir, safeName);
    if (!full.startsWith(dir + path.sep)) {
      throw new Error('Invalid file path.');
    }
    return full;
  }

  createJob(params: {
    id?: string;
    title: string;
    source_type: 'upload' | 'url';
    source_url?: string | null;
    source_filename?: string | null;
    original_filename?: string | null;
    mime_type?: string | null;
    file_size_bytes?: number | null;
    default_aspect_ratio?: '9:16' | '16:9' | '1:1';
    default_resolution?: '1080p' | '720p';
    default_captions_enabled?: boolean;
  }): VideoJobRecord {
    this.init();
    const env = getEnv();
    const now = Date.now();
    const id = params.id || crypto.randomUUID();
    const accessToken = crypto.randomBytes(24).toString('hex');

    const job: VideoJobRecord = {
      id,
      access_token: accessToken,
      title: params.title,
      source_type: params.source_type,
      source_url: params.source_url ?? null,
      source_filename: params.source_filename ?? null,
      original_filename: params.original_filename ?? null,
      mime_type: params.mime_type ?? null,
      file_size_bytes: params.file_size_bytes ?? null,
      duration_seconds: null,
      width: null,
      height: null,
      fps: null,
      has_audio: true,
      thumbnail_filename: null,
      status: 'queued',
      progress: 0,
      status_message: 'Queued',
      error_message: null,
      default_aspect_ratio: params.default_aspect_ratio ?? '9:16',
      default_resolution: params.default_resolution ?? '1080p',
      default_captions_enabled: params.default_captions_enabled ?? true,
      clip_duration_preset: 'auto',
      custom_duration_seconds: null,
      auto_render: false,
      transcript: null,
      clips: [],
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
      last_downloaded_at: null,
      expires_at: now + env.jobTtlMs,
    };

    fs.mkdirSync(this.getJobDir(id), { recursive: true });
    this.jobs.set(id, job);
    this.persistJob(job);
    return job;
  }

  getJob(jobId: string): VideoJobRecord | null {
    this.init();
    if (!UUID_REGEX.test(jobId)) return null;
    return this.jobs.get(jobId) ?? null;
  }

  verifyAccess(jobId: string, token: string | undefined): VideoJobRecord | null {
    const job = this.getJob(jobId);
    if (!job || !token) return null;
    const expected = Buffer.from(job.access_token, 'utf8');
    const provided = Buffer.from(token.trim(), 'utf8');
    if (expected.length !== provided.length) return null;
    if (!crypto.timingSafeEqual(expected, provided)) return null;
    job.last_accessed_at = Date.now();
    return job;
  }

  updateJob(jobId: string, updater: (job: VideoJobRecord) => void): VideoJobRecord | null {
    const job = this.getJob(jobId);
    if (!job) return null;
    updater(job);
    job.updated_at = Date.now();
    this.persistJob(job);
    return job;
  }

  updateClip(
    jobId: string,
    clipId: string,
    updater: (clip: ClipItemRecord, job: VideoJobRecord) => void,
  ): ClipItemRecord | null {
    const job = this.getJob(jobId);
    if (!job) return null;
    const clip = job.clips.find((c) => c.id === clipId);
    if (!clip) return null;
    updater(clip, job);
    job.updated_at = Date.now();
    this.persistJob(job);
    return clip;
  }

  markDownloaded(jobId: string, immediateCleanupAfterLease = false): void {
    const job = this.getJob(jobId);
    if (!job) return;
    const env = getEnv();
    const now = Date.now();
    job.last_downloaded_at = now;
    job.expires_at = Math.min(job.expires_at, now + env.postDownloadTtlMs);
    job.updated_at = now;
    this.persistJob(job);

    if (immediateCleanupAfterLease) {
      this.requestDelete(jobId);
    }
  }

  /**
   * Acquires an in-use lease so cleanup never deletes files while processing or streaming downloads.
   * Returns an idempotent release function.
   */
  acquireLease(jobId: string): () => void {
    const current = this.leases.get(jobId) ?? 0;
    this.leases.set(jobId, current + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.leases.get(jobId) ?? 1) - 1;
      if (next <= 0) {
        this.leases.delete(jobId);
        if (this.pendingDeletes.has(jobId)) {
          this.pendingDeletes.delete(jobId);
          this.destroyJobDir(jobId);
        }
      } else {
        this.leases.set(jobId, next);
      }
    };
  }

  getActiveLeaseCount(jobId: string): number {
    return this.leases.get(jobId) ?? 0;
  }

  requestDelete(jobId: string): { deletedImmediately: boolean } {
    const active = this.leases.get(jobId) ?? 0;
    if (active > 0) {
      this.pendingDeletes.add(jobId);
      return { deletedImmediately: false };
    }
    this.pendingDeletes.delete(jobId);
    this.destroyJobDir(jobId);
    return { deletedImmediately: true };
  }

  sweepExpired(now = Date.now()): { removedJobIds: string[]; skippedActiveIds: string[] } {
    const env = getEnv();
    const removedJobIds: string[] = [];
    const skippedActiveIds: string[] = [];

    for (const [id, job] of this.jobs.entries()) {
      const activeLeases = this.leases.get(id) ?? 0;
      const failedExpired = job.status === 'failed' && now - job.updated_at > env.failedJobTtlMs;
      const ttlExpired = now > job.expires_at;
      const wantsDelete = this.pendingDeletes.has(id);

      if (wantsDelete || failedExpired || ttlExpired) {
        if (activeLeases > 0) {
          skippedActiveIds.push(id);
          continue;
        }
        this.pendingDeletes.delete(id);
        this.destroyJobDir(id);
        removedJobIds.push(id);
      }
    }

    // Also sweep orphaned folders on disk without an active in-memory record
    if (fs.existsSync(this.baseDir)) {
      for (const entry of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!this.jobs.has(entry.name)) {
          const activeLeases = this.leases.get(entry.name) ?? 0;
          if (activeLeases > 0) continue;
          const dirPath = path.join(this.baseDir, entry.name);
          try {
            const stat = fs.statSync(dirPath);
            if (now - stat.mtimeMs > env.failedJobTtlMs) {
              fs.rmSync(dirPath, { recursive: true, force: true });
            }
          } catch {
            // ignore
          }
        }
      }
    }

    return { removedJobIds, skippedActiveIds };
  }

  private persistJob(job: VideoJobRecord): void {
    try {
      const dir = this.getJobDir(job.id);
      if (!fs.existsSync(dir)) return;
      const statePath = path.join(dir, 'state.json');
      const tempPath = path.join(dir, `state.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tempPath, JSON.stringify(job), 'utf8');
      fs.renameSync(tempPath, statePath);
    } catch {
      // ignore if directory was already cleaned up
    }
  }

  private destroyJobDir(jobId: string): void {
    this.jobs.delete(jobId);
    try {
      const dir = this.getJobDir(jobId);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export const workspaceStore = new WorkspaceStore();
