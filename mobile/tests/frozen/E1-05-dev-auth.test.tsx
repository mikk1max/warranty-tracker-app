import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename } from 'path';

const mockStore = new Map<string, string>();

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => (mockStore.has(key) ? mockStore.get(key)! : null)),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    mockStore.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockStore.delete(key);
  }),
}));

const SecureStore = jest.requireMock('expo-secure-store');
const srcDir = join(__dirname, '..', '..', 'src');

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function findExport(name: string): any {
  const re = new RegExp(
    `export\\s+(default\\s+)?(async\\s+)?(const|let|function|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
  );
  const files = walk(srcDir)
    .filter((f) => /\.(tsx?|jsx?)$/.test(f) && !/\.test\./.test(f) && !f.includes(`${join('src', 'app')}`))
    .filter((f) => re.test(readFileSync(f, 'utf8')))
    .sort((a, b) => Number(!basename(a).startsWith(name)) - Number(!basename(b).startsWith(name)));
  for (const f of files) {
    const mod = require(f);
    const value = mod[name] ?? (basename(f).startsWith(name) ? mod.default : undefined);
    if (value) return value;
  }
  throw new Error(`${name} is not exported from any module in src/`);
}

function makeAdapter(): { signIn(email?: string): Promise<void>; getToken(): Promise<string | null>; signOut(): Promise<void> } {
  const DevAuthAdapter = findExport('DevAuthAdapter');
  try {
    return new DevAuthAdapter();
  } catch {
    return DevAuthAdapter();
  }
}

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
});

describe('DevAuthAdapter', () => {
  it('has no token before sign in', async () => {
    const auth = makeAdapter();
    await expect(auth.getToken()).resolves.toBeNull();
  });

  it('signIn stores the dev:<email> token in expo-secure-store', async () => {
    const auth = makeAdapter();
    await auth.signIn('anna@example.com');
    await expect(auth.getToken()).resolves.toBe('dev:anna@example.com');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(expect.any(String), 'dev:anna@example.com');
  });

  it('the token survives a new adapter instance (app restart)', async () => {
    await makeAdapter().signIn('anna@example.com');
    const fresh = makeAdapter();
    await expect(fresh.getToken()).resolves.toBe('dev:anna@example.com');
  });

  it('signOut removes the token from secure store', async () => {
    const auth = makeAdapter();
    await auth.signIn('anna@example.com');
    await auth.signOut();
    await expect(auth.getToken()).resolves.toBeNull();
    await expect(makeAdapter().getToken()).resolves.toBeNull();
    expect(SecureStore.deleteItemAsync).toHaveBeenCalled();
  });

  it('signing in again replaces the token', async () => {
    const auth = makeAdapter();
    await auth.signIn('anna@example.com');
    await auth.signIn('bob@example.com');
    await expect(auth.getToken()).resolves.toBe('dev:bob@example.com');
  });
});
