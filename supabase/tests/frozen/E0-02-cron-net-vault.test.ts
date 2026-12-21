import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

describe('E0-02 cron, net and vault mocks', () => {
  let db: Db;

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000000' });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  const job = async (name: string) =>
    rows<{ jobid: number; jobname: string; schedule: string; command: string }>(
      await db.query(
        `SELECT jobid::int AS jobid, jobname::text AS jobname, schedule::text AS schedule, command::text AS command
         FROM cron.job WHERE jobname = $1`,
        [name],
      ),
    );

  it('cron.schedule creates a job and returns its jobid', async () => {
    const r = rows<{ id: number }>(
      await db.query(`SELECT cron.schedule('e0-02-job', '0 9 * * *', 'SELECT 1')::int AS id`),
    );
    expect(typeof r[0].id).toBe('number');
    const j = await job('e0-02-job');
    expect(j).toHaveLength(1);
    expect(j[0]).toMatchObject({ jobid: r[0].id, schedule: '0 9 * * *', command: 'SELECT 1' });
  });

  it('cron.schedule with the same name upserts instead of duplicating', async () => {
    const first = await job('e0-02-job');
    const r = rows<{ id: number }>(
      await db.query(`SELECT cron.schedule('e0-02-job', '* * * * *', 'SELECT 2')::int AS id`),
    );
    const j = await job('e0-02-job');
    expect(j).toHaveLength(1);
    expect(j[0]).toMatchObject({ schedule: '* * * * *', command: 'SELECT 2' });
    expect(r[0].id).toBe(first[0].jobid);
    expect(j[0].jobid).toBe(first[0].jobid);
  });

  it('jobname is unique in cron.job', async () => {
    await expect(
      db.query(`INSERT INTO cron.job (jobname, schedule, command) VALUES ('e0-02-job', '0 0 * * *', 'SELECT 3')`),
    ).rejects.toThrow();
  });

  it('different job names create separate jobs', async () => {
    await db.query(`SELECT cron.schedule('e0-02-other', '0 * * * *', 'SELECT 4')`);
    const a = await job('e0-02-job');
    const b = await job('e0-02-other');
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].jobid).not.toBe(b[0].jobid);
  });

  it('cron.unschedule removes the job by name', async () => {
    await db.query(`SELECT cron.unschedule('e0-02-other')`);
    expect(await job('e0-02-other')).toHaveLength(0);
    expect(await job('e0-02-job')).toHaveLength(1);
  });

  it('net.http_post records url, headers and body and returns an id', async () => {
    const r = rows<{ id: number }>(
      await db.query(
        `SELECT net.http_post(
           url := 'http://functions.test/functions/v1/e0-probe',
           body := '{"hello":"world"}'::jsonb,
           headers := '{"x-cron-secret":"s3cret","Content-Type":"application/json"}'::jsonb
         )::int AS id`,
      ),
    );
    expect(typeof r[0].id).toBe('number');
    const req = rows<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }>(
      await db.query(`SELECT url::text AS url, headers::jsonb AS headers, body::jsonb AS body FROM net.http_requests WHERE id = $1`, [
        r[0].id,
      ]),
    );
    expect(req).toHaveLength(1);
    expect(req[0].url).toBe('http://functions.test/functions/v1/e0-probe');
    expect(req[0].headers).toMatchObject({ 'x-cron-secret': 's3cret', 'Content-Type': 'application/json' });
    expect(req[0].body).toMatchObject({ hello: 'world' });
  });

  it('net.http_post works with only url and returns distinct ids', async () => {
    const a = rows<{ id: number }>(await db.query(`SELECT net.http_post('http://functions.test/a')::int AS id`));
    const b = rows<{ id: number }>(await db.query(`SELECT net.http_post('http://functions.test/b')::int AS id`));
    expect(a[0].id).not.toBe(b[0].id);
    const req = rows<{ url: string }>(
      await db.query(`SELECT url::text AS url FROM net.http_requests WHERE id IN ($1, $2)`, [a[0].id, b[0].id]),
    );
    expect(req.map((x) => x.url).sort()).toEqual(['http://functions.test/a', 'http://functions.test/b']);
  });

  it('vault.decrypted_secrets provides project_url and cron_secret', async () => {
    const r = rows<{ name: string; decrypted_secret: string }>(
      await db.query(
        `SELECT name::text AS name, decrypted_secret::text AS decrypted_secret FROM vault.decrypted_secrets
         WHERE name IN ('project_url', 'cron_secret')`,
      ),
    );
    expect(r.find((x) => x.name === 'project_url')?.decrypted_secret).toBe('http://functions.test');
    expect(r.find((x) => x.name === 'cron_secret')?.decrypted_secret).toBe('test-cron-secret');
  });

  it('a plpgsql function can post to the vault project url with the cron secret', async () => {
    await db.query(`
      CREATE FUNCTION public.e0_02_invoke(p_name text) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
      DECLARE
        v_url text;
        v_secret text;
      BEGIN
        SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'project_url';
        SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'cron_secret';
        RETURN net.http_post(
          url := v_url || '/functions/v1/' || p_name,
          headers := jsonb_build_object('x-cron-secret', v_secret)
        );
      END $$`);
    const r = rows<{ id: number }>(await db.query(`SELECT public.e0_02_invoke('send-reminders')::int AS id`));
    const req = rows<{ url: string; headers: Record<string, string> }>(
      await db.query(`SELECT url::text AS url, headers::jsonb AS headers FROM net.http_requests WHERE id = $1`, [
        r[0].id,
      ]),
    );
    expect(req[0].url).toBe('http://functions.test/functions/v1/send-reminders');
    expect(req[0].headers).toMatchObject({ 'x-cron-secret': 'test-cron-secret' });
  });

  it('pg_available_extensions does not list pg_cron', async () => {
    const r = rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM pg_available_extensions WHERE name = 'pg_cron'`),
    );
    expect(r[0].n).toBe(0);
  });

  it('conditional CREATE EXTENSION block from decisions runs without error', async () => {
    await expect(
      db.query(`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
          CREATE EXTENSION IF NOT EXISTS pg_cron;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_net') THEN
          CREATE EXTENSION IF NOT EXISTS pg_net;
        END IF;
      END $$;`),
    ).resolves.toBeDefined();
    await db.query(`SELECT cron.schedule('e0-02-after-do', '0 * * * *', 'SELECT 1')`);
    expect(await job('e0-02-after-do')).toHaveLength(1);
  });

  it('mock schemas also exist when all migrations are applied', async () => {
    const full = await createTestDb();
    try {
      const r = rows<{ nspname: string }>(
        await full.query(
          `SELECT nspname::text AS nspname FROM pg_namespace WHERE nspname IN ('storage', 'cron', 'net', 'vault')`,
        ),
      );
      expect(r.map((x) => x.nspname)).toEqual(expect.arrayContaining(['storage', 'cron', 'net', 'vault']));
    } finally {
      await full.close();
    }
  });
});
