import * as SecureStore from 'expo-secure-store';
import { SupabaseAuthAdapter } from '../../src/auth/SupabaseAuthAdapter';
import type { AuthAdapter } from '../../src/auth/AuthProvider';
import type { SupabaseLike } from '../../src/api/supabaseLike';
import { createSupabase } from '../../src/supabase';

const STORAGE_KEY = 'sb-fake-auth-token';
const USER_ID = '11111111-1111-4111-8111-111111111111';

function makeFakeSupabase(accounts: Record<string, { password: string; id: string }> = {}) {
  const read = async () => {
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { user: { id: string } }) : null;
  };
  const write = (session: { user: { id: string } }) => SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(session));
  const auth = {
    signInWithPassword: jest.fn(async ({ email, password }: { email: string; password: string }) => {
      const account = accounts[email];
      if (!account || account.password !== password) {
        return { data: { user: null, session: null }, error: Object.assign(new Error('Invalid login credentials'), { status: 400 }) };
      }
      const session = { access_token: 'token', user: { id: account.id } };
      await write(session);
      return { data: { user: session.user, session }, error: null };
    }),
    signUp: jest.fn(async ({ email, password }: { email: string; password: string }) => {
      if (accounts[email]) {
        return { data: { user: null, session: null }, error: Object.assign(new Error('User already registered'), { status: 422 }) };
      }
      const id = '22222222-2222-4222-8222-222222222222';
      accounts[email] = { password, id };
      const session = { access_token: 'token', user: { id } };
      await write(session);
      return { data: { user: session.user, session }, error: null };
    }),
    getSession: jest.fn(async () => ({ data: { session: await read() }, error: null })),
    getUser: jest.fn(async () => {
      const s = await read();
      return s ? { data: { user: s.user }, error: null } : { data: { user: null }, error: { message: 'Auth session missing!', status: 401 } };
    }),
    signOut: jest.fn(async () => {
      await SecureStore.deleteItemAsync(STORAGE_KEY);
      return { error: null };
    }),
    onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
  };
  const supabase = {
    rpc: jest.fn(async () => ({ data: { ok: true }, error: null })),
    functions: { invoke: jest.fn(async () => ({ data: { ok: true }, error: null })) },
    storage: {
      from: jest.fn(() => ({
        upload: jest.fn(async () => ({ data: null, error: null })),
        createSignedUrl: jest.fn(async () => ({ data: { signedUrl: 'https://signed.test/x' }, error: null })),
        remove: jest.fn(async () => ({ data: null, error: null })),
      })),
    },
    auth,
  };
  return { supabase: supabase as unknown as SupabaseLike, auth };
}

beforeEach(async () => {
  await SecureStore.deleteItemAsync(STORAGE_KEY);
});

describe('E1-09 SupabaseAuthAdapter on a fake supabase.auth', () => {
  const accounts = () => ({ 'anna@example.com': { password: 'correct-horse-1', id: USER_ID } });

  it('implements the AuthAdapter contract', () => {
    const { supabase } = makeFakeSupabase();
    const adapter: AuthAdapter = new SupabaseAuthAdapter(supabase);
    expect(typeof adapter.signIn).toBe('function');
    expect(typeof adapter.signUp).toBe('function');
    expect(typeof adapter.getSession).toBe('function');
    expect(typeof adapter.signOut).toBe('function');
  });

  it('getSession is null when nobody is signed in', async () => {
    const { supabase } = makeFakeSupabase(accounts());
    const adapter = new SupabaseAuthAdapter(supabase);
    await expect(adapter.getSession()).resolves.toBeNull();
  });

  it('signIn uses signInWithPassword with email and password and getSession returns the userId', async () => {
    const { supabase, auth } = makeFakeSupabase(accounts());
    const adapter = new SupabaseAuthAdapter(supabase);
    await adapter.signIn('anna@example.com', 'correct-horse-1');
    expect(auth.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(auth.signInWithPassword).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'anna@example.com', password: 'correct-horse-1' }),
    );
    await expect(adapter.getSession()).resolves.toMatchObject({ userId: USER_ID });
  });

  it('signIn rejects on wrong credentials and leaves no session', async () => {
    const { supabase } = makeFakeSupabase(accounts());
    const adapter = new SupabaseAuthAdapter(supabase);
    await expect(adapter.signIn('anna@example.com', 'wrong-password')).rejects.toBeTruthy();
    await expect(adapter.getSession()).resolves.toBeNull();
  });

  it('signUp uses supabase.auth.signUp with email and password and signs the user in', async () => {
    const { supabase, auth } = makeFakeSupabase(accounts());
    const adapter = new SupabaseAuthAdapter(supabase);
    await adapter.signUp('new@example.com', 'new-password-1');
    expect(auth.signUp).toHaveBeenCalledWith(expect.objectContaining({ email: 'new@example.com', password: 'new-password-1' }));
    await expect(adapter.getSession()).resolves.toMatchObject({ userId: '22222222-2222-4222-8222-222222222222' });
  });

  it('signUp rejects when supabase returns an error', async () => {
    const { supabase } = makeFakeSupabase(accounts());
    const adapter = new SupabaseAuthAdapter(supabase);
    await expect(adapter.signUp('anna@example.com', 'whatever-1')).rejects.toBeTruthy();
  });

  it('the session survives a new adapter instance and signOut removes it', async () => {
    const first = makeFakeSupabase(accounts());
    await new SupabaseAuthAdapter(first.supabase).signIn('anna@example.com', 'correct-horse-1');

    const second = makeFakeSupabase(accounts());
    const restored = new SupabaseAuthAdapter(second.supabase);
    await expect(restored.getSession()).resolves.toMatchObject({ userId: USER_ID });

    await restored.signOut();
    expect(second.auth.signOut).toHaveBeenCalled();
    await expect(restored.getSession()).resolves.toBeNull();

    const third = makeFakeSupabase(accounts());
    await expect(new SupabaseAuthAdapter(third.supabase).getSession()).resolves.toBeNull();
  });
});

describe('E1-09 SupabaseAuthAdapter on createSupabase: session persisted in expo-secure-store', () => {
  const env = { EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', EXPO_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key' };
  const originalFetch = globalThis.fetch;
  const clients: SupabaseLike[] = [];

  function client(): SupabaseLike {
    const c = createSupabase(env);
    clients.push(c);
    return c;
  }

  afterEach(async () => {
    for (const c of clients.splice(0)) await (c.auth as any).stopAutoRefresh?.();
    globalThis.fetch = originalFetch;
  });

  it('signIn stores the session via expo-secure-store; a new client restores it; signOut clears it', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const session = {
      access_token: 'header.payload.signature',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: nowSeconds + 3600,
      refresh_token: 'refresh-token',
      user: {
        id: USER_ID,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'anna@example.com',
        app_metadata: {},
        user_metadata: {},
        created_at: '2026-01-01T00:00:00Z',
      },
    };
    const fetchMock = jest.fn(async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/auth/v1/token')) {
        return new Response(JSON.stringify(session), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/auth/v1/logout')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ message: 'unexpected' }), { status: 404, headers: { 'content-type': 'application/json' } });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const setItem = SecureStore.setItemAsync as jest.Mock;
    setItem.mockClear();

    await new SupabaseAuthAdapter(client()).signIn('anna@example.com', 'correct-horse-1');
    expect(fetchMock.mock.calls.some(([u]) => String(u instanceof Request ? u.url : u).includes('grant_type=password'))).toBe(true);
    expect(setItem.mock.calls.some(([, value]) => typeof value === 'string' && value.includes(USER_ID))).toBe(true);

    const restored = new SupabaseAuthAdapter(client());
    await expect(restored.getSession()).resolves.toMatchObject({ userId: USER_ID });

    await restored.signOut();
    await expect(new SupabaseAuthAdapter(client()).getSession()).resolves.toBeNull();
  });
});
