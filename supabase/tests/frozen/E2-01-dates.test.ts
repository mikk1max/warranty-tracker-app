import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMonthsClamped, remainingDays, todayUtc } from '../../functions/_shared/dates.ts';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const ADD_CASES: Array<[string, number, string]> = [
  ['2026-01-31', 1, '2026-02-28'],
  ['2024-01-31', 1, '2024-02-29'],
  ['2024-02-29', 12, '2025-02-28'],
  ['2024-02-29', 48, '2028-02-29'],
  ['2024-02-29', 24, '2026-02-28'],
  ['2026-01-15', 24, '2028-01-15'],
  ['2026-08-31', 1, '2026-09-30'],
  ['2026-10-31', 2, '2026-12-31'],
  ['2026-11-30', 3, '2027-02-28'],
  ['2026-12-22', 0, '2026-12-22'],
  ['2026-12-31', 1, '2027-01-31'],
  ['2026-01-01', 120, '2036-01-01'],
  ['2026-03-31', -1, '2026-02-28'],
  ['2024-03-31', -1, '2024-02-29'],
  ['2024-02-29', -12, '2023-02-28'],
  ['2026-01-31', -2, '2025-11-30'],
  ['2026-12-22', -240, '2006-12-22'],
  ['2028-02-29', -240, '2008-02-29'],
  ['2027-02-28', -240, '2007-02-28'],
];

const REMAINING_CASES: Array<[string, string, number]> = [
  ['2026-12-22', '2026-12-22', 0],
  ['2026-12-23', '2026-12-22', 1],
  ['2026-12-21', '2026-12-22', -1],
  ['2027-01-21', '2026-12-22', 30],
  ['2026-03-01', '2026-02-28', 1],
  ['2024-03-01', '2024-02-28', 2],
  ['2025-02-28', '2024-02-29', 365],
  ['2024-02-28', '2028-02-29', -1462],
  ['2028-12-22', '2026-12-22', 731],
];

const TODAY_CASES: Array<[string, string]> = [
  ['2026-12-22T00:00:00.000Z', '2026-12-22'],
  ['2026-12-22T23:59:59.999Z', '2026-12-22'],
  ['2026-12-23T00:00:00.000Z', '2026-12-23'],
  ['2026-03-01T00:30:00+02:00', '2026-02-28'],
  ['2026-02-28T23:30:00-05:00', '2026-03-01'],
  ['2024-02-29T12:00:00Z', '2024-02-29'],
];

const REMAINING_AT_INSTANT: Array<[string, string, number]> = [
  ['2026-12-22', '2026-12-22T23:59:59.999Z', 0],
  ['2026-12-22', '2026-12-23T00:00:00.000Z', -1],
  ['2026-12-22', '2026-12-21T23:59:59.999Z', 1],
  ['2026-02-28', '2026-03-01T00:30:00+02:00', 0],
  ['2026-02-28', '2026-02-28T23:30:00-05:00', -1],
  ['2027-01-21', '2026-12-22T12:00:00Z', 30],
];

describe('E2-01 _shared/dates.ts', () => {
  it.each(ADD_CASES)('addMonthsClamped(%s, %i) = %s', (date, months, expected) => {
    expect(addMonthsClamped(date, months)).toBe(expected);
  });

  it.each(REMAINING_CASES)('remainingDays(%s, %s) = %i', (expiry, today, expected) => {
    expect(remainingDays(expiry, today)).toBe(expected);
  });

  it.each(TODAY_CASES)('todayUtc(%s) = %s', (instant, expected) => {
    expect(todayUtc(new Date(instant))).toBe(expected);
  });

  it.each(REMAINING_AT_INSTANT)('remainingDays(%s, todayUtc(%s)) = %i', (expiry, instant, expected) => {
    expect(remainingDays(expiry, todayUtc(new Date(instant)))).toBe(expected);
  });
});

describe('E2-01 SQL date functions', () => {
  let db: Db;

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000003' });
  });

  afterAll(async () => {
    await db.close();
  });

  it.each(ADD_CASES)('add_months_clamped(%s, %i) = %s', async (date, months, expected) => {
    const r = rows<{ d: string }>(
      await db.query(`SELECT public.add_months_clamped($1::date, $2::int)::text AS d`, [date, months]),
    );
    expect(r[0].d).toBe(expected);
  });

  it.each(REMAINING_CASES)('remaining_days(%s, %s UTC midnight) = %i', async (expiry, today, expected) => {
    const r = rows<{ n: number }>(
      await db.query(`SELECT public.remaining_days($1::date, $2::timestamptz)::int AS n`, [
        expiry,
        `${today}T00:00:00Z`,
      ]),
    );
    expect(r[0].n).toBe(expected);
  });

  it.each(REMAINING_AT_INSTANT)('remaining_days(%s, %s) uses the UTC day', async (expiry, instant, expected) => {
    const r = rows<{ n: number }>(
      await db.query(`SELECT public.remaining_days($1::date, $2::timestamptz)::int AS n`, [expiry, instant]),
    );
    expect(r[0].n).toBe(expected);
  });

  it('remaining_days ignores the session time zone', async () => {
    await db.query(`SET TimeZone = 'Pacific/Kiritimati'`);
    try {
      const late = rows<{ n: number }>(
        await db.query(`SELECT public.remaining_days('2026-12-22'::date, '2026-12-22T23:30:00Z'::timestamptz)::int AS n`),
      );
      expect(late[0].n).toBe(0);
      await db.query(`SET TimeZone = 'America/Los_Angeles'`);
      const early = rows<{ n: number }>(
        await db.query(`SELECT public.remaining_days('2026-12-22'::date, '2026-12-22T00:30:00Z'::timestamptz)::int AS n`),
      );
      expect(early[0].n).toBe(0);
    } finally {
      await db.query(`SET TimeZone = 'UTC'`);
    }
  });

  it('SQL and TS agree on every shared case', async () => {
    for (const [date, months] of ADD_CASES) {
      const r = rows<{ d: string }>(
        await db.query(`SELECT public.add_months_clamped($1::date, $2::int)::text AS d`, [date, months]),
      );
      expect(r[0].d).toBe(addMonthsClamped(date, months));
    }
    for (const [expiry, instant] of REMAINING_AT_INSTANT) {
      const r = rows<{ n: number }>(
        await db.query(`SELECT public.remaining_days($1::date, $2::timestamptz)::int AS n`, [expiry, instant]),
      );
      expect(r[0].n).toBe(remainingDays(expiry, todayUtc(new Date(instant))));
    }
  });
});
