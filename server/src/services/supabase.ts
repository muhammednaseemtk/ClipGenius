import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import fs from 'node:fs';
import { getEnv, getMissingConfiguration } from '../config/env.js';
import type {
  ClipRecord,
  ProjectRecord,
  TranscriptRecord,
  UserSettingsRecord,
} from '../types/domain.js';

let adminClient: SupabaseClient | null = null;
let anonClient: SupabaseClient | null = null;

export class MissingConfigError extends Error {
  constructor(
    public readonly missing: string[],
    message: string,
  ) {
    super(message);
    this.name = 'MissingConfigError';
  }
}

export function getSupabaseAdmin(): SupabaseClient {
  const cfg = getMissingConfiguration();
  if (!cfg.supabaseConfigured) {
    throw new MissingConfigError(
      cfg.missingSupabase,
      `Supabase is not configured. Missing environment variables: ${cfg.missingSupabase.join(', ')}`,
    );
  }
  if (!adminClient) {
    const env = getEnv();
    adminClient = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return adminClient;
}

export function getSupabaseAnon(): SupabaseClient {
  const cfg = getMissingConfiguration();
  if (!cfg.supabaseConfigured) {
    throw new MissingConfigError(
      cfg.missingSupabase,
      `Supabase is not configured. Missing environment variables: ${cfg.missingSupabase.join(', ')}`,
    );
  }
  if (!anonClient) {
    const env = getEnv();
    anonClient = createClient(env.supabaseUrl, env.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return anonClient;
}

export async function verifyBearerToken(token: string): Promise<User | null> {
  const client = getSupabaseAnon();
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user) {
    return null;
  }
  return data.user;
}

export async function getOwnedProject(projectId: string, userId: string): Promise<ProjectRecord | null> {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as ProjectRecord | null;
}

export async function getOwnedClip(clipId: string, userId: string): Promise<ClipRecord | null> {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb
    .from('clips')
    .select('*')
    .eq('id', clipId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as ClipRecord | null;
}

export async function getProjectTranscript(projectId: string, userId: string): Promise<TranscriptRecord | null> {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb
    .from('transcripts')
    .select('*')
    .eq('project_id', projectId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as TranscriptRecord | null;
}

export async function getOrCreateUserSettings(userId: string): Promise<UserSettingsRecord> {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb
    .from('user_settings')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data) return data as UserSettingsRecord;

  const { data: created, error: insertError } = await sb
    .from('user_settings')
    .insert({ user_id: userId })
    .select('*')
    .single();
  if (insertError) throw new Error(insertError.message);
  return created as UserSettingsRecord;
}

export async function uploadFileToStorage(
  bucket: string,
  storagePath: string,
  localPath: string,
  contentType: string,
): Promise<void> {
  const sb = getSupabaseAdmin();
  const fileStream = fs.createReadStream(localPath);
  const { error } = await sb.storage.from(bucket).upload(storagePath, fileStream, {
    contentType,
    upsert: true,
    duplex: 'half',
  });
  if (error) {
    throw new Error(`Storage upload failed (${bucket}/${storagePath}): ${error.message}`);
  }
}

export async function downloadFileFromStorage(
  bucket: string,
  storagePath: string,
  destPath: string,
): Promise<void> {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.storage.from(bucket).createSignedUrl(storagePath, 3600);
  if (error || !data?.signedUrl) {
    throw new Error(`Storage signed URL failed (${bucket}/${storagePath}): ${error?.message || 'missing url'}`);
  }

  const res = await fetch(data.signedUrl);
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download storage object (${bucket}/${storagePath}): HTTP ${res.status}`);
  }

  const { Readable } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  await pipeline(
    Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
    fs.createWriteStream(destPath),
  );
}

export async function createSignedReadUrl(
  bucket: string,
  storagePath: string,
  expiresInSeconds = 3600,
  downloadFilename?: string,
): Promise<string> {
  const sb = getSupabaseAdmin();
  const options = downloadFilename ? { download: downloadFilename } : undefined;
  const { data, error } = await sb.storage.from(bucket).createSignedUrl(storagePath, expiresInSeconds, options);
  if (error || !data?.signedUrl) {
    throw new Error(`Signed URL generation failed: ${error?.message || 'unknown error'}`);
  }
  return data.signedUrl;
}

export async function removeStorageObjects(bucket: string, paths: Array<string | null | undefined>): Promise<void> {
  const cleanPaths = paths.filter((p): p is string => Boolean(p && p.trim().length > 0));
  if (cleanPaths.length === 0) return;
  const sb = getSupabaseAdmin();
  await sb.storage.from(bucket).remove(cleanPaths);
}

export async function checkSupabaseConnectivity(): Promise<{ ok: boolean; error?: string }> {
  const cfg = getMissingConfiguration();
  if (!cfg.supabaseConfigured) {
    return { ok: false, error: `Missing: ${cfg.missingSupabase.join(', ')}` };
  }
  try {
    const sb = getSupabaseAdmin();
    const { error } = await sb.from('projects').select('id', { count: 'exact', head: true }).limit(1);
    if (error) {
      return { ok: false, error: error.message };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
