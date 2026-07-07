import { createClient } from './supabase-server';
import { getServiceSupabase } from './supabase';

export async function getSessionUser() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user;
}

export async function getUserRole(userId: string): Promise<'admin' | 'user' | null> {
  const supabase = getServiceSupabase();
  const res = await supabase.from('profiles').select('role').eq('id', userId).single() as
    unknown as { data: { role: 'admin' | 'user' } | null };
  return res.data?.role ?? null;
}

export async function isAdmin(userId: string): Promise<boolean> {
  const role = await getUserRole(userId);
  return role === 'admin';
}
