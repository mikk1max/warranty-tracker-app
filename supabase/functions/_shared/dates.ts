const DAY_MS = 86_400_000;

function parseIso(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return { y, m, d };
}

function fmt(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function utcMs(iso: string): number {
  const { y, m, d } = parseIso(iso);
  return Date.UTC(y, m - 1, d);
}

export function addMonthsClamped(isoDate: string, months: number): string {
  const { y, m, d } = parseIso(isoDate);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (((total % 12) + 12) % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return fmt(ny, nm, Math.min(d, last));
}

export function remainingDays(expiryIso: string, todayIso: string): number {
  return Math.round((utcMs(expiryIso) - utcMs(todayIso)) / DAY_MS);
}

export function todayUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}
