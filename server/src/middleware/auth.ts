import type { NextFunction, Request, Response } from 'express';
import { getMissingConfiguration } from '../config/env.js';
import { MissingConfigError, verifyBearerToken } from '../services/supabase.js';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
  };
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const cfg = getMissingConfiguration();
  if (!cfg.supabaseConfigured) {
    res.status(503).json({
      error: {
        code: 'MISSING_CONFIGURATION',
        message: `Supabase authentication is not configured. Missing: ${cfg.missingSupabase.join(', ')}`,
        missing: cfg.missingSupabase,
      },
    });
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Missing or invalid Authorization header.' },
    });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Empty bearer token.' },
    });
    return;
  }

  try {
    const user = await verifyBearerToken(token);
    if (!user) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Invalid or expired session token.' },
      });
      return;
    }
    req.user = { id: user.id, email: user.email };
    next();
  } catch (err) {
    if (err instanceof MissingConfigError) {
      res.status(503).json({
        error: { code: 'MISSING_CONFIGURATION', message: err.message, missing: err.missing },
      });
      return;
    }
    res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Failed to verify authentication token.' },
    });
  }
}
