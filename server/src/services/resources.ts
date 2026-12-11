import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEnv } from '../config/env.js';

export interface SystemResourceSnapshot {
  freeMemoryBytes: number;
  totalMemoryBytes: number;
  freeDiskBytes: number;
  totalDiskBytes: number;
  usedTempBytes: number;
  lowMemoryMode: boolean;
  cpuCount: number;
}

function getDirSizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirSizeBytes(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore concurrent unlink
        }
      }
    }
  } catch {
    // ignore
  }
  return total;
}

export function getResourceSnapshot(): SystemResourceSnapshot {
  const env = getEnv();
  fs.mkdirSync(env.tempDir, { recursive: true });

  const freeMemoryBytes = os.freemem();
  const totalMemoryBytes = os.totalmem();

  let freeDiskBytes = 0;
  let totalDiskBytes = 0;
  try {
    const stat = fs.statfsSync(env.tempDir);
    freeDiskBytes = Number(stat.bavail) * Number(stat.bsize);
    totalDiskBytes = Number(stat.blocks) * Number(stat.bsize);
  } catch {
    freeDiskBytes = 0;
    totalDiskBytes = 0;
  }

  const usedTempBytes = getDirSizeBytes(env.tempDir);
  const lowMemoryMode =
    freeMemoryBytes < env.lowMemoryThresholdBytes ||
    (totalMemoryBytes > 0 && freeMemoryBytes / totalMemoryBytes < 0.12);

  return {
    freeMemoryBytes,
    totalMemoryBytes,
    freeDiskBytes,
    totalDiskBytes,
    usedTempBytes,
    lowMemoryMode,
    cpuCount: os.cpus().length,
  };
}

export function checkDiskCapacity(requiredBytes = 0): {
  ok: boolean;
  freeDiskBytes: number;
  message?: string;
} {
  const env = getEnv();
  const snap = getResourceSnapshot();
  if (snap.freeDiskBytes === 0 && snap.totalDiskBytes === 0) {
    return { ok: true, freeDiskBytes: 0 };
  }

  const needed = Math.max(0, requiredBytes) + env.minFreeDiskBytes;
  if (snap.freeDiskBytes < needed) {
    const freeMb = Math.round(snap.freeDiskBytes / 1024 / 1024);
    const neededMb = Math.round(needed / 1024 / 1024);
    return {
      ok: false,
      freeDiskBytes: snap.freeDiskBytes,
      message: `Insufficient temporary disk space (${freeMb} MB free, ${neededMb} MB needed including reserve). Clear finished sessions or free disk space.`,
    };
  }
  return { ok: true, freeDiskBytes: snap.freeDiskBytes };
}

export function checkMemoryCapacity(): {
  ok: boolean;
  lowMemoryMode: boolean;
  freeMemoryBytes: number;
  message?: string;
} {
  const env = getEnv();
  const snap = getResourceSnapshot();
  if (snap.freeMemoryBytes < env.criticalMemoryBytes) {
    const freeMb = Math.round(snap.freeMemoryBytes / 1024 / 1024);
    const minMb = Math.round(env.criticalMemoryBytes / 1024 / 1024);
    return {
      ok: false,
      lowMemoryMode: true,
      freeMemoryBytes: snap.freeMemoryBytes,
      message: `System memory critically low (${freeMb} MB free, ${minMb} MB minimum required). Wait for active tasks to finish or free RAM.`,
    };
  }
  return {
    ok: true,
    lowMemoryMode: snap.lowMemoryMode,
    freeMemoryBytes: snap.freeMemoryBytes,
  };
}
