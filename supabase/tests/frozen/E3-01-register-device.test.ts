import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type DeviceRow = { device_id: number; user_id: string; push_token: string; platform: string };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

describe('E3-01 register_device and unregister_device', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const reg = (uid: string, token: unknown, platform: unknown) =>
    db.asUser(uid).rpc('register_device', { p_push_token: token, p_platform: platform });
  const unreg = (uid: string, token: unknown) => db.asUser(uid).rpc('unregister_device', { p_push_token: token });

  const devicesByToken = async (token: string) =>
    rows<DeviceRow>(
      await db.query(
        `SELECT device_id::int AS device_id, user_id::text AS user_id, push_token, platform
         FROM public.devices WHERE push_token = $1`,
        [token],
      ),
    );

  const deviceCount = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.devices`))[0].n;

  const maxLogId = async () =>
    rows<{ n: number }>(await db.query(`SELECT coalesce(max(error_id), 0)::int AS n FROM public.error_logs`))[0].n;

  const logsSince = async (id: number) =>
    rows<{ user_id: string | null; flow: string; error_code: string }>(
      await db.query(
        `SELECT user_id::text AS user_id, flow, error_code FROM public.error_logs WHERE error_id > $1`,
        [id],
      ),
    );

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('dev-a@example.com');
    userB = await db.createUser('dev-b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('registers a device for the current user', async () => {
    const token = 'ExponentPushToken[happy-a]';
    const res = await reg(userA, token, 'ios');
    expect(res).toMatchObject({ ok: true, device_id: expect.any(Number) });
    const stored = await devicesByToken(token);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ device_id: res.device_id, user_id: userA, platform: 'ios' });
  });

  it('accepts android and a token of exactly 500 characters', async () => {
    const token = 'a'.repeat(500);
    const res = await reg(userA, token, 'android');
    expect(res).toMatchObject({ ok: true, device_id: expect.any(Number) });
    expect(await devicesByToken(token)).toEqual([expect.objectContaining({ user_id: userA, platform: 'android' })]);
  });

  it('registering the same token again keeps one row and updates the platform', async () => {
    const token = 'ExponentPushToken[repeat-a]';
    const first = await reg(userA, token, 'ios');
    expect(first).toMatchObject({ ok: true });
    const second = await reg(userA, token, 'android');
    expect(second).toMatchObject({ ok: true, device_id: expect.any(Number) });
    const stored = await devicesByToken(token);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ device_id: second.device_id, user_id: userA, platform: 'android' });
  });

  it('a token registered by another user moves to the current user with the new platform', async () => {
    const token = 'ExponentPushToken[moved]';
    expect(await reg(userA, token, 'ios')).toMatchObject({ ok: true });
    const res = await reg(userB, token, 'android');
    expect(res).toMatchObject({ ok: true, device_id: expect.any(Number) });
    const stored = await devicesByToken(token);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ device_id: res.device_id, user_id: userB, platform: 'android' });
    const seenA = rows<{ push_token: string }>(await db.asUser(userA).query(`SELECT push_token FROM public.devices`));
    expect(seenA.map((d) => d.push_token)).not.toContain(token);
  });

  describe('validation', () => {
    const invalid: Array<[string, unknown, unknown, string]> = [
      ['empty push_token', '', 'ios', 'push_token'],
      ['null push_token', null, 'ios', 'push_token'],
      ['push_token over 500 characters', 'b'.repeat(501), 'ios', 'push_token'],
      ['unknown platform', 'ExponentPushToken[v-1]', 'web', 'platform'],
      ['empty platform', 'ExponentPushToken[v-2]', '', 'platform'],
      ['null platform', 'ExponentPushToken[v-3]', null, 'platform'],
    ];

    for (const [name, token, platform, field] of invalid) {
      it(`${name} gives VALIDATION_ERROR on ${field}, stores nothing and logs FLOW_4`, async () => {
        const count = await deviceCount();
        const logId = await maxLogId();
        const res = await reg(userA, token, platform);
        expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
        expect(res.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
        expect(await deviceCount()).toBe(count);
        expect(await logsSince(logId)).toEqual([
          expect.objectContaining({ user_id: userA, flow: 'FLOW_4', error_code: 'VALIDATION_ERROR' }),
        ]);
      });
    }

    it('both fields invalid reports both fields', async () => {
      const res = await reg(userA, '', 'windows');
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      const fields = (res.fields as Array<{ field: string }>).map((f) => f.field);
      expect(fields).toEqual(expect.arrayContaining(['push_token', 'platform']));
    });
  });

  it('without a session register_device gives UNAUTHENTICATED, stores and logs nothing', async () => {
    const count = await deviceCount();
    const logId = await maxLogId();
    const res = await db.asAnon().rpc('register_device', {
      p_push_token: 'ExponentPushToken[anon]',
      p_platform: 'ios',
    });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await deviceCount()).toBe(count);
    expect(await devicesByToken('ExponentPushToken[anon]')).toHaveLength(0);
    expect(await logsSince(logId)).toHaveLength(0);
  });

  it('without a session an invalid payload is still UNAUTHENTICATED', async () => {
    const res = await db.asAnon().rpc('register_device', { p_push_token: '', p_platform: 'web' });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
  });

  it('unregister_device removes the current user\'s device', async () => {
    const token = 'ExponentPushToken[unreg-own]';
    expect(await reg(userA, token, 'ios')).toMatchObject({ ok: true });
    expect(await unreg(userA, token)).toMatchObject({ ok: true });
    expect(await devicesByToken(token)).toHaveLength(0);
  });

  it('unregister_device of another user\'s token returns ok and keeps the device', async () => {
    const token = 'ExponentPushToken[unreg-other]';
    expect(await reg(userB, token, 'android')).toMatchObject({ ok: true });
    expect(await unreg(userA, token)).toMatchObject({ ok: true });
    expect(await devicesByToken(token)).toEqual([expect.objectContaining({ user_id: userB })]);
  });

  it('unregister_device of an unknown token returns ok and changes nothing', async () => {
    const count = await deviceCount();
    expect(await unreg(userA, 'ExponentPushToken[never-registered]')).toMatchObject({ ok: true });
    expect(await deviceCount()).toBe(count);
  });

  it('unregister_device twice returns ok both times', async () => {
    const token = 'ExponentPushToken[unreg-twice]';
    expect(await reg(userA, token, 'ios')).toMatchObject({ ok: true });
    expect(await unreg(userA, token)).toMatchObject({ ok: true });
    expect(await unreg(userA, token)).toMatchObject({ ok: true });
    expect(await devicesByToken(token)).toHaveLength(0);
  });

  it('without a session unregister_device gives UNAUTHENTICATED and deletes nothing', async () => {
    const token = 'ExponentPushToken[unreg-anon]';
    expect(await reg(userA, token, 'ios')).toMatchObject({ ok: true });
    const res = await db.asAnon().rpc('unregister_device', { p_push_token: token });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await devicesByToken(token)).toHaveLength(1);
  });
});
