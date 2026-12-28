export const hour = 3600000;

export function validSlot(value: string, now = Date.now()) {
  const start = Date.parse(value);
  const local = new Date(start + 330 * 60000);
  return start > now && [9, 11, 14, 16, 18].includes(local.getUTCHours())
    && local.getUTCMinutes() === 0 && start % 60000 === 0;
}

export function dispatchAt(iso?: string | null, now = Date.now()) {
  const due = iso ? Date.parse(iso) - 24 * hour : 0;
  return due > now ? new Date(due).toISOString() : null;
}

export function overlaps(a?: string | null, b?: string | null, now = Date.now()) {
  const start = (s?: string | null) => Math.max(now, s ? Date.parse(s) : now);
  return Math.abs(start(a) - start(b)) < 2 * hour;
}
