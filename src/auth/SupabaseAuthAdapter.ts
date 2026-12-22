import type { SupabaseLike } from '../api/supabaseLike';
import type { AuthAdapter } from './AuthProvider';

export class SupabaseAuthAdapter implements AuthAdapter {
  constructor(private readonly supabase: SupabaseLike) {}

  async signIn(email: string, password: string): Promise<void> {
    const { error } = await this.supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }

  async signUp(email: string, password: string): Promise<void> {
    const { data, error } = await this.supabase.auth.signUp({ email, password });
    if (error) throw error;
    if (!data?.session) throw new Error('Account created, but no session was started');
  }

  async getSession(): Promise<{ userId: string } | null> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error || !data.session) return null;
    return { userId: data.session.user.id };
  }

  async signOut(): Promise<void> {
    const { error } = await this.supabase.auth.signOut();
    if (error) throw error;
  }
}
