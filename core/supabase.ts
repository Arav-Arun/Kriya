// Supabase client for all Kriya data access. Uses the service-role key, so
// it runs server-side only and bypasses Row Level Security. Credentials come
// from core/env.ts (SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL, plus
// SUPABASE_SERVICE_ROLE_KEY).
import { createClient } from '@supabase/supabase-js';
import { config } from './env.ts';

const url = config.supabaseUrl;
const key = config.supabaseServiceRoleKey;

if (!url || !key) {
  throw new Error(
    'Supabase credentials missing. Set SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY in .env.',
  );
}

export const supabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});
