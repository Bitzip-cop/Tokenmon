import { describe, expect, it, vi } from 'vitest';
import { AgyQuotaMonitor, parseAgyQuota } from '../../src/main/pet/agy-quota';
import type { KVStore } from '../../src/main/pet/usage-ledger';

const now = Date.UTC(2026, 0, 2, 10);
const bucket = { id: 'test-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.625 };
function response(buckets: unknown[]) {
  return { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Test models', buckets }] } } };
}
function store(): KVStore {
  const entries = new Map<string, string>();
  return { get: key => entries.get(key) ?? null, set: (key, value) => { entries.set(key, value); } };
}

describe('agy account quota', () => {
  it('keeps each model group and independent limit, with a real localizable reset or no scheduled reset', () => {
    const reply = response([
      { ...bucket, reset_time: '2026-01-02T13:34:00+02:00' },
      { id: 'test-weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
    ]);
    reply.command.data.groups.push({ name: 'Other', buckets: [
      { id: 'balance', remaining_amount: 0, reset_in_seconds: 30 }, { id: 'paused', disabled: true }
    ] });
    const { groups } = parseAgyQuota(reply, now);
    expect(groups).toHaveLength(2);
    expect(groups[0].buckets[0]).toMatchObject({ remaining_fraction: 0.625, reset_time: '2026-01-02T11:34:00.000Z' });
    expect(groups[0].buckets[1]).toMatchObject({ remaining_fraction: 1, reset_time: null });
    expect(groups[1].buckets[0]).toMatchObject({ remaining_amount: 0, remaining_fraction: null, reset_time: new Date(now + 30_000).toISOString() });
    expect(groups[1].buckets[1].disabled).toBe(true);
    expect(parseAgyQuota(response([{ ...bucket, remaining_fraction: 2, reset_time: 'invalid' }]), now).groups[0].buckets[0])
      .toMatchObject({ remaining_fraction: null, reset_time: null });
  });

  it('distinguishes known-empty quotas from a malformed report or an authentication failure', () => {
    expect(parseAgyQuota(response([]), now).groups).toEqual([]);
    for (const invalid of [null, { status: 'ERROR' }, { ...response([]), command: { name: 'usage', data: {} } },
      response([{}]), { status: 'SUCCESS', command: { name: 'other', data: { groups: [] } } }]) {
      expect(() => parseAgyQuota(invalid, now)).toThrow();
    }
  });

  it('reuses the last good report across restart, polls at reset, and recovers after a failed refresh', async () => {
    let clock = now;
    const kv = store();
    const report = response([{ ...bucket, remaining_fraction: 0, reset_in_seconds: 10 }]);
    const query = vi.fn().mockResolvedValueOnce(report).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response([{ ...bucket, remaining_fraction: 1 }]));
    let monitor = new AgyQuotaMonitor(kv, query, () => clock);
    expect(monitor.snapshot()).toEqual({ status: 'loading', lastReport: null });
    await monitor.refreshIfDue();
    monitor = new AgyQuotaMonitor(kv, query, () => clock);
    await monitor.refreshIfDue();
    expect(query).toHaveBeenCalledTimes(1);
    clock += 10_000;
    await monitor.refreshIfDue();
    expect(monitor.snapshot()).toMatchObject({ status: 'unavailable', lastReport: { checkedAt: now } });
    await monitor.refreshIfDue();
    expect(query).toHaveBeenCalledTimes(2);
    clock += 60_000;
    await monitor.refreshIfDue();
    expect(monitor.snapshot().lastReport?.groups[0].buckets[0].remaining_fraction).toBe(1);
    expect(monitor.snapshot().status).toBe('ready');
  });

  it('coalesces ticks and drops a result from a closed pet', async () => {
    let finish!: (v: unknown) => void;
    let usedSignal!: AbortSignal;
    const query = vi.fn((signal: AbortSignal) => {
      usedSignal = signal;
      return new Promise(resolve => { finish = resolve; });
    });
    const monitor = new AgyQuotaMonitor(store(), query, () => now);
    const work = monitor.refreshIfDue();
    await monitor.refreshIfDue();
    expect(query).toHaveBeenCalledTimes(1);
    monitor.stop();
    expect(usedSignal.aborted).toBe(true);
    finish(response([bucket]));
    await work;
    expect(monitor.snapshot().lastReport).toBeNull();
  });
});
