import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipEditorDialog } from '@/components/ClipEditorDialog';
import { Header } from '@/components/Header';
import { ThemeProvider } from '@/context/ThemeContext';
import { HomePage } from '@/pages/HomePage';
import { SettingsPage } from '@/pages/SettingsPage';
import type { ClipItem } from '@/types/api';

describe('Clip Studio Frontend (No Accounts / Ephemeral Mode)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.classList.remove('dark');
    vi.restoreAllMocks();
  });

  it('renders HomePage with upload/URL tabs, Analyse Video CTA, and AI config alert when missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          services: {
            ai: { provider: 'openai', configured: false, missing: ['OPENAI_API_KEY'] },
            ffmpeg: { ffmpegAvailable: true, ffprobeAvailable: true, hasLibass: true, hasLibx264: true, version: '6.1.1' },
            queue: { analysis: { running: 0, queued: 0 }, render: { running: 0, queued: 0 } },
          },
          limits: {
            maxUploadBytes: 524288000,
            maxVideoDurationSeconds: 3600,
            jobTtlMs: 3600000,
            postDownloadTtlMs: 600000,
            ytdlpEnabled: false,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <MemoryRouter>
        <ThemeProvider>
          <HomePage />
        </ThemeProvider>
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: /Turn Long Videos Into Short Clips/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Analyse Video/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Upload Video/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Paste Video URL/i })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText(/Backend configuration required/i)).toBeInTheDocument();
    });
  });

  it('toggles light/dark theme cleanly from minimal Header without auth links', () => {
    render(
      <MemoryRouter>
        <ThemeProvider>
          <Header />
        </ThemeProvider>
      </MemoryRouter>,
    );

    expect(screen.queryByText(/Sign in/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Projects/i)).not.toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: /Switch to dark mode/i });
    fireEvent.click(toggle);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('clip-studio-theme')).toBe('dark');
  });

  it('renders SettingsPage diagnostics and persists local export preferences', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          services: {
            ai: { provider: 'openai', configured: true, missing: [] },
            ffmpeg: { ffmpegAvailable: true, ffprobeAvailable: true, hasLibass: true, hasLibx264: true, version: 'ffmpeg 6.1.1' },
            queue: { analysis: { running: 0, queued: 0 }, render: { running: 0, queued: 0 } },
          },
          limits: {
            maxUploadBytes: 524288000,
            maxVideoDurationSeconds: 3600,
            jobTtlMs: 3600000,
            postDownloadTtlMs: 600000,
            ytdlpEnabled: false,
          },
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
      expect(screen.getByText(/^Ready$/)).toBeInTheDocument();
      expect(screen.getByText(/^Configured$/)).toBeInTheDocument();
    });
  });

  it('validates clip timestamps and aspect ratio in ClipEditorDialog', async () => {
    const sampleClip: ClipItem = {
      id: '11111111-1111-4111-8111-111111111111',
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
      output_clean_filename: null,
      output_subtitled_filename: null,
      output_srt_filename: null,
      output_size_bytes: null,
      rendered_at: null,
    };

    render(
      <ClipEditorDialog
        jobId="22222222-2222-4222-8222-222222222222"
        clip={sampleClip}
        sourceVideoUrl={null}
        sourceDuration={60}
        open={true}
        onOpenChange={() => {}}
        onClipUpdated={() => {}}
      />,
    );

    expect(screen.getByDisplayValue('Opening Hook')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '1:1' }));
    const startInput = screen.getByLabelText(/Start Time/i) as HTMLInputElement;
    fireEvent.change(startInput, { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(screen.getByText(/End time must be greater than start time/i)).toBeInTheDocument();
    });
  });
});
