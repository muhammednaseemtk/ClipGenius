import { Router, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { getOrCreateUserSettings, getSupabaseAdmin } from '../services/supabase.js';

const updateSettingsSchema = z.object({
  default_aspect_ratio: z.enum(['9:16', '16:9', '1:1']).optional(),
  default_resolution: z.enum(['1080p', '720p']).optional(),
  default_captions_enabled: z.boolean().optional(),
  theme: z.enum(['light', 'dark']).optional(),
});

export const settingsRouter = Router();

settingsRouter.get('/', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const settings = await getOrCreateUserSettings(req.user!.id);
    res.json({ settings });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'SETTINGS_FETCH_FAILED',
        message: err instanceof Error ? err.message : 'Failed to load settings.',
      },
    });
  }
});

settingsRouter.put('/', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const parsed = updateSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid settings payload.',
        details: parsed.error.flatten(),
      },
    });
    return;
  }

  try {
    await getOrCreateUserSettings(req.user!.id);
    const sb = getSupabaseAdmin();
    const { data, error } = await sb
      .from('user_settings')
      .update(parsed.data)
      .eq('user_id', req.user!.id)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    res.json({ settings: data });
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'SETTINGS_UPDATE_FAILED',
        message: err instanceof Error ? err.message : 'Failed to update settings.',
      },
    });
  }
});
