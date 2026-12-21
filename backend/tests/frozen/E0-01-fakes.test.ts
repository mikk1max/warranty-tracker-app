import { describe, it, expect } from 'vitest';
import type { Clock, Sleep } from '../../src/ports.js';
import { FakeClock, FakeSleep } from '../../src/testing/index.js';

describe('FakeClock', () => {
  it('returns the configured instant and its UTC date', () => {
    const clock: Clock = new FakeClock('2026-06-15T10:00:00Z');
    expect(clock.now()).toBeInstanceOf(Date);
    expect(clock.now().toISOString()).toBe('2026-06-15T10:00:00.000Z');
    expect(clock.today()).toBe('2026-06-15');
  });

  it('today() is the UTC date, not the local one', () => {
    const clock = new FakeClock('2026-06-15T23:59:59Z');
    expect(clock.today()).toBe('2026-06-15');
    clock.set('2026-06-16T00:00:00Z');
    expect(clock.today()).toBe('2026-06-16');
    clock.set('2026-12-31T23:30:00+00:00');
    expect(clock.today()).toBe('2026-12-31');
  });

  it('set() moves the clock to a new instant', () => {
    const clock = new FakeClock('2026-06-15T10:00:00Z');
    clock.set('2027-01-01T08:15:00Z');
    expect(clock.now().toISOString()).toBe('2027-01-01T08:15:00.000Z');
    expect(clock.today()).toBe('2027-01-01');
  });

  it('advanceDays() adds whole days keeping the time of day', () => {
    const clock = new FakeClock('2026-06-15T10:00:00Z');
    clock.advanceDays(1);
    expect(clock.now().toISOString()).toBe('2026-06-16T10:00:00.000Z');
    expect(clock.today()).toBe('2026-06-16');
    clock.advanceDays(30);
    expect(clock.today()).toBe('2026-07-16');
  });

  it('advanceDays() crosses month ends, year ends and leap days', () => {
    const clock = new FakeClock('2028-02-28T23:30:00Z');
    clock.advanceDays(1);
    expect(clock.today()).toBe('2028-02-29');
    clock.advanceDays(1);
    expect(clock.today()).toBe('2028-03-01');
    clock.set('2027-02-28T12:00:00Z');
    clock.advanceDays(1);
    expect(clock.today()).toBe('2027-03-01');
    clock.set('2026-12-31T10:00:00Z');
    clock.advanceDays(1);
    expect(clock.today()).toBe('2027-01-01');
  });

  it('does not follow real time', async () => {
    const clock = new FakeClock('2026-06-15T10:00:00Z');
    const first = clock.now().getTime();
    await new Promise((r) => setImmediate(r));
    expect(clock.now().getTime()).toBe(first);
  });
});

describe('FakeSleep', () => {
  it('is callable as Sleep, resolves immediately and records the delays', async () => {
    const fake = new FakeSleep();
    const sleep: Sleep = fake;
    await sleep(60_000);
    await sleep(300_000);
    await sleep(900_000);
    expect(fake.calls).toEqual([60_000, 300_000, 900_000]);
  });

  it('starts with no calls', () => {
    const fake = new FakeSleep();
    expect(fake.calls).toEqual([]);
  });

  it('onCall handler receives ms and is awaited before sleep resolves', async () => {
    const fake = new FakeSleep();
    const events: string[] = [];
    fake.onCall(async (ms) => {
      events.push(`start:${ms}`);
      await new Promise((r) => setImmediate(r));
      await Promise.resolve();
      events.push(`end:${ms}`);
    });
    await fake(60_000);
    events.push('resolved');
    expect(events).toEqual(['start:60000', 'end:60000', 'resolved']);
    expect(fake.calls).toEqual([60_000]);
  });

  it('onCall handler runs for every call', async () => {
    const fake = new FakeSleep();
    const seen: number[] = [];
    fake.onCall((ms) => {
      seen.push(ms);
    });
    await fake(1);
    await fake(2);
    expect(seen).toEqual([1, 2]);
    expect(fake.calls).toEqual([1, 2]);
  });

  it('separate instances do not share calls', async () => {
    const a = new FakeSleep();
    const b = new FakeSleep();
    await a(5);
    expect(a.calls).toEqual([5]);
    expect(b.calls).toEqual([]);
  });
});
