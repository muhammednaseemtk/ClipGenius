import { useEffect, useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { fetchHealth, fetchUserSettings, saveUserSettings } from '@/lib/api';
import type { AspectRatio, ExportResolution, HealthResponse } from '@/types/api';

function StatusPill({ ok, label }: { ok: boolean; label: string }) {
  return (
    <Badge variant={ok ? 'success' : 'destructive'} className="gap-1">
      {ok ? <CheckCircle2 className="h-3 w-3" /> : <XCircle className="h-3 w-3" />}
      {label}
    </Badge>
  );
}

export function SettingsPage() {
  const { user } = useAuth();
  const { theme, setTheme } = useTheme();

  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');
  const [resolution, setResolution] = useState<ExportResolution>('1080p');
  const [captionsEnabled, setCaptionsEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);

  useEffect(() => {
    fetchHealth()
      .then(setHealth)
      .catch((err) => setHealthError(err instanceof Error ? err.message : 'Unable to reach backend API.'));

    if (user) {
      fetchUserSettings()
        .then((s) => {
          setAspectRatio(s.default_aspect_ratio);
          setResolution(s.default_resolution);
          setCaptionsEnabled(s.default_captions_enabled);
          setTheme(s.theme);
        })
        .catch(() => {});
    }
  }, [user, setTheme]);

  const handleSave = async () => {
    if (!user) return;
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      await saveUserSettings({
        default_aspect_ratio: aspectRatio,
        default_resolution: resolution,
        default_captions_enabled: captionsEnabled,
        theme,
      });
      setSavedNotice('Settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
        <p className="text-xs text-muted-foreground">
          Default clip export preferences and backend service diagnostics.
        </p>
      </div>

      {/* Export & Appearance Preferences */}
      <Card>
        <CardHeader>
          <CardTitle>Default Export & Appearance</CardTitle>
          <CardDescription>Applied automatically to newly detected clips.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="default-aspect">Default Aspect Ratio</Label>
              <Select
                id="default-aspect"
                className="w-full"
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value as AspectRatio)}
              >
                <option value="9:16">9:16 Vertical (Shorts / Reels)</option>
                <option value="16:9">16:9 Landscape</option>
                <option value="1:1">1:1 Square</option>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="default-res">Default Resolution</Label>
              <Select
                id="default-res"
                className="w-full"
                value={resolution}
                onChange={(e) => setResolution(e.target.value as ExportResolution)}
              >
                <option value="1080p">1080p Full HD</option>
                <option value="720p">720p HD</option>
              </Select>
            </div>
          </div>

          <div className="flex items-center justify-between rounded-md border px-3 py-2.5">
            <div>
              <p className="text-xs font-medium">Enable captions by default</p>
              <p className="text-[11px] text-muted-foreground">Burn generated speech subtitles into clips</p>
            </div>
            <Switch checked={captionsEnabled} onCheckedChange={setCaptionsEnabled} />
          </div>

          <div className="flex items-center justify-between rounded-md border px-3 py-2.5">
            <div>
              <p className="text-xs font-medium">Dark Mode</p>
              <p className="text-[11px] text-muted-foreground">Toggle neutral dark interface theme</p>
            </div>
            <Switch
              checked={theme === 'dark'}
              onCheckedChange={(checked) => setTheme(checked ? 'dark' : 'light')}
            />
          </div>

          {error && <p className="text-xs text-destructive">{error}</p>}
          {savedNotice && <p className="text-xs text-emerald-700 dark:text-emerald-400">{savedNotice}</p>}

          {user ? (
            <div className="flex justify-end">
              <Button type="button" size="sm" disabled={saving} onClick={() => void handleSave()}>
                {saving ? 'Saving...' : 'Save Preferences'}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Sign in to persist default export settings to your profile.
            </p>
          )}
        </CardContent>
      </Card>

      {/* Live Backend Service Status */}
      <Card>
        <CardHeader>
          <CardTitle>Backend & Processing Status</CardTitle>
          <CardDescription>Live verification of required services and environment configuration.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {healthError ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-destructive">
              Could not reach backend API: {healthError}
            </div>
          ) : !health ? (
            <p className="text-muted-foreground">Checking service status...</p>
          ) : (
            <div className="divide-y rounded-md border">
              <div className="flex items-center justify-between p-3">
                <div>
                  <p className="font-medium">FFmpeg & FFprobe</p>
                  <p className="text-muted-foreground">
                    {health.services.ffmpeg.version || 'Binary status'}
                    {health.services.ffmpeg.hasLibass ? ' · libass subtitles enabled' : ' · libass missing'}
                  </p>
                </div>
                <StatusPill
                  ok={health.services.ffmpeg.ffmpegAvailable && health.services.ffmpeg.ffprobeAvailable}
                  label={
                    health.services.ffmpeg.ffmpegAvailable && health.services.ffmpeg.ffprobeAvailable
                      ? 'Ready'
                      : 'Unavailable'
                  }
                />
              </div>

              <div className="flex items-center justify-between p-3">
                <div>
                  <p className="font-medium">Supabase (Auth, PostgreSQL, Storage)</p>
                  <p className="text-muted-foreground">
                    {health.services.supabase.error
                      ? health.services.supabase.error
                      : 'Database and storage accessible'}
                  </p>
                </div>
                <StatusPill
                  ok={health.services.supabase.configured && health.services.supabase.connected}
                  label={
                    health.services.supabase.connected
                      ? 'Connected'
                      : health.services.supabase.configured
                        ? 'Error'
                        : 'Missing env'
                  }
                />
              </div>

              <div className="flex items-center justify-between p-3">
                <div>
                  <p className="font-medium">Redis / BullMQ Queue</p>
                  <p className="text-muted-foreground">
                    {health.services.redis.error
                      ? health.services.redis.error
                      : 'Background job queue connected'}
                  </p>
                </div>
                <StatusPill
                  ok={health.services.redis.configured && health.services.redis.connected}
                  label={
                    health.services.redis.connected
                      ? 'Connected'
                      : health.services.redis.configured
                        ? 'Offline'
                        : 'Missing env'
                  }
                />
              </div>

              <div className="flex items-center justify-between p-3">
                <div>
                  <p className="font-medium">AI Transcription & Hook Detection ({health.services.ai.provider})</p>
                  <p className="text-muted-foreground">
                    {health.services.ai.configured
                      ? `Provider "${health.services.ai.provider}" API key configured`
                      : `Missing: ${health.services.ai.missing.join(', ')}`}
                  </p>
                </div>
                <StatusPill
                  ok={health.services.ai.configured}
                  label={health.services.ai.configured ? 'Configured' : 'Missing key'}
                />
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
