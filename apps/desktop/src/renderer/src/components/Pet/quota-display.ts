import { quotaWindowLabel, quotaWindows, type AgyQuotaBucket, type AgyQuotaView, type PetQuota } from '@shared/pet-usage';

interface DisplayWindow {
  label: string;
  value: string | null;
  resetMs: number | null;
}

export interface QuotaGroup {
  name?: string;
  values: string[];
  resets: { label: string; at: number }[];
}

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const amount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function group(windows: DisplayWindow[], name?: string): QuotaGroup[] {
  const values: string[] = [];
  const resets: QuotaGroup['resets'] = [];
  for (const w of windows) {
    if (w.value !== null) values.push([w.label, w.value].filter(Boolean).join(' '));
    if (w.resetMs !== null && Number.isFinite(w.resetMs) && w.resetMs > 0) resets.push({ label: w.label, at: w.resetMs });
  }
  return values.length || resets.length ? [{ name, values, resets }] : [];
}

export function codexQuotaGroups(quota: PetQuota | null): QuotaGroup[] {
  if (!quota) return [];
  return group(quotaWindows(quota).map(w => ({
    label: w.windowMinutes > 0 ? quotaWindowLabel(w.windowMinutes) : '',
    value: Number.isFinite(w.usedPercent) ? number.format(w.usedPercent) + '%' : null,
    resetMs: w.resetsAt != null ? w.resetsAt * 1000 : null
  })));
}

function agyWindow(bucket: AgyQuotaBucket, now: number): DisplayWindow {
  const at = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
  const expired = at > 0 && at <= now;
  let value: string | null = null;
  if (bucket.disabled) value = 'Disabled';
  else if (!expired && bucket.remaining_fraction != null) value = number.format(bucket.remaining_fraction * 100) + '%';
  else if (!expired && bucket.remaining_amount != null) value = amount.format(bucket.remaining_amount);
  return {
    label: bucket.window === 'weekly' ? 'wk' : bucket.window || bucket.name,
    value, resetMs: at > now ? at : null
  };
}

export function agyQuotaGroups(view?: AgyQuotaView, now = Date.now()): QuotaGroup[] {
  return (view?.lastReport?.groups ?? []).flatMap(g => {
    // Use the same 5h, weekly order as Codex. Other windows retain their reported order.
    const windows = g.buckets.map(b => agyWindow(b, now));
    const order = (w: DisplayWindow) => w.label === '5h' ? 0 : w.label === 'wk' ? 1 : 2;
    return group(windows.sort((a, b) => order(a) - order(b)), g.name);
  });
}
