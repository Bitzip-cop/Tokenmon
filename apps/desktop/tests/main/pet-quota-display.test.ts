import { describe, expect, it } from 'vitest';
import type { AgyQuotaBucket, AgyQuotaView } from '../../src/shared/pet-usage';
import { agyQuotaGroups, codexQuotaGroups } from '../../src/renderer/src/components/Pet/quota-display';

const now = Date.UTC(2026, 0, 1);
const next = now + 3_600_000;
const bucket: AgyQuotaBucket = { id: 'test', name: 'Weekly remaining', window: 'weekly',
  remaining_fraction: null, remaining_amount: null, reset_time: null, disabled: false };
function report(...buckets: AgyQuotaBucket[]): AgyQuotaView {
  return { status: 'ready', lastReport: { checkedAt: now, groups: [{ name: 'Test', buckets }] } };
}

describe('quota panel rows', () => {
  it('shows just the reported Codex window, including a real zero', () => {
    expect(codexQuotaGroups({ windowMinutes: 10080, usedPercent: 22, resetsAt: next / 1000 }))
      .toEqual([{ values: ['wk 22%'], resets: [{ label: 'wk', at: next }] }]);
    expect(codexQuotaGroups({ windowMinutes: 300, usedPercent: 0, resetsAt: null })[0].values).toEqual(['5h 0%']);
    expect(codexQuotaGroups(null)).toEqual([]);
  });

  it('orders agy like Codex and can show a value without a reset or a reset without a value', () => {
    const groups = agyQuotaGroups(report(
      { ...bucket, remaining_fraction: 1 },
      { ...bucket, id: 'short', window: '5h', remaining_fraction: 0 },
      { ...bucket, id: 'extra', window: '1d', reset_time: new Date(next).toISOString() }
    ), now);
    expect(groups).toEqual([{ name: 'Test', values: ['5h 0%', 'wk 100%'], resets: [{ label: '1d', at: next }] }]);
    expect(agyQuotaGroups(report({ ...bucket, remaining_amount: 0 }), now)[0].values).toEqual(['wk 0']);
  });

  it('omits unavailable, empty and expired data but preserves reported status', () => {
    expect(agyQuotaGroups({ status: 'unavailable', lastReport: null }, now)).toEqual([]);
    expect(agyQuotaGroups(report(bucket, { ...bucket, remaining_fraction: 0.9, reset_time: new Date(now).toISOString() }), now)).toEqual([]);
    expect(agyQuotaGroups(report({ ...bucket, disabled: true }), now)[0].values).toEqual(['wk Disabled']);
  });
});
