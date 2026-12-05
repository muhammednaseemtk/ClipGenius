import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipEditorDialog } from '@/components/ClipEditorDialog';
import { Header } from '@/components/Header';
import { AuthProvider } from '@/context/AuthContext';
import { ThemeProvider } from '@/context/ThemeContext';
import { HomePage } from '@/pages/HomePage';
import { SettingsPage } from '@/pages/SettingsPage';
import type { ClipItem } from '@/types/api';

describe('Clip Studio Frontend', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    vi.restoreAllMocks();
  });

  it('renders minimal HomePage with heading, upload/url tabs, and Analyse Video CTA', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          services: {
            supabase: { configured: false, connected: false, error: 'Missing env', missing: ['SUPABASE_URL'] },
            redis: { configured: false, connected: false, error: 'Missing env', missing: ['REDIS_URL'] },
            ai: { provider: 'openai', configured: false, missing: ['OPENAI_API_KEY'] },
            ffmpeg: { ffmpegAvailable: true, ffprobeAvailable: true, hasLibass: true, hasLibx264: true, version: '6.1.1' },
          },
          limits: { maxUploadBytes: 2147483648, ytdlpEnabled: false },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <MemoryRouter>
        <ThemeProvider>
          <AuthProvider>
            <HomePage />
          </AuthProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: /Turn Long Videos Into Short Clips/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Analyse Video/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Upload Video/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Paste Video URL/i })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText(/Backend services require configuration/i)).toBeInTheDocument();
    });
  });

  it('toggles light/dark theme cleanly from Header', () => {
    render(
      <MemoryRouter>
        <ThemeProvider>
          <Header />
        </ThemeProvider>
      </MemoryRouter>,
    );

    const toggle = screen.getByRole('button', { name: /Switch to dark mode/i });
    fireEvent.click(toggle);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('clip-studio-theme')).toBe('dark');
  });

  it('renders SettingsPage diagnostics from /api/health', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          services: {
            supabase: { configured: true, connected: true, error: null, missing: [] },
            redis: { configured: true, connected: true, error: null, missing: [] },
            ai: { provider: 'openai', configured: true, missing: [] },
            ffmpeg: { ffmpegAvailable: true, ffprobeAvailable: true, hasLibass: true, hasLibx264: true, version: 'ffmpeg 6.1.1' },
          },
          limits: { maxUploadBytes: 2147483648, ytdlpEnabled: false },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <MemoryRouter>
        <ThemeProvider>
          <SettingsPage />
        </ThemeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/FFmpeg & FFprobe/i)).toBeInTheDocument();
      expect(screen.getAllByText(/^Connected$/).length).toBe(2);
      expect(screen.getByText(/^Configured$/)).toBeInTheDocument();
    });
  });

  it('validates and updates clip timestamps and aspect ratio in ClipEditorDialog', async () => {
    const sampleClip: ClipItem = {
      id: '11111111-1111-1111-1111-111111111111',
      project_id: '22222222-2222-2222-2222-222222222222',
      title: 'Opening Hook',
      description: 'Strong hook.',
      hook_explanation: 'Immediate question.',
      category: 'hook',
      score: 92,
      start_time: 10,
      end_time: 25,
      aspect_ratio: '9:16',
      resolution: '1080p',
      captions_enabled: true,
      subtitles: [{ id: 'c1', start: 0.2, end: 2.0, text: 'Watch this carefully.' }],
      status: 'detected',
      render_progress: 0,
      render_error: null,
      output_path_subtitled: null,
      output_path_clean: null,
      output_srt_path: null,
      output_size_bytes: null,
      rendered_at: null,
      created_at: new Date().toISOString(),
    };

    render(
      <ClipEditorDialog
        clip={sampleClip}
        sourceVideoUrl={null}
        sourceDuration={60}
        open={true}
        onOpenChange={() => {}}
        onClipUpdated={() => {}}
      />,
    );

    expect(screen.getByDisplayValue('Opening Hook')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Watch this carefully.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '1:1' }));
    const startInput = screen.getByLabelText(/Start Time/i) as HTMLInputElement;
    fireEvent.change(startInput, { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(screen.getByText(/End time must be greater than start time/i)).toBeInTheDocument();
    });
  });
});
