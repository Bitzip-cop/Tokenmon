import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listAgyTranscripts, parseAgyUsage } from '../../src/main/pet/agy';
import { matchedUsageModel, recoverAgyModels } from '../../src/main/pet/agy-model';
import { PricingUpdater, toOverrides } from '../../src/main/pet/pricing-updater';
import { PET_SOURCES } from '../../src/main/pet/sources';
import { UsageLedger } from '../../src/main/pet/usage-ledger';
import { estimateUsageCost, hasMissingModelPrices, petSourceId, pricingForModel, setPricingOverrides } from '../../src/shared/pet-usage';

const roots: string[] = [];
const now = new Date(2025, 4, 12, 12).getTime();
const day = 86_400_000;
const model = 'gemini-future-high';
const entry = {
  litellm_provider: 'gemini', input_cost_per_token: 2e-6, output_cost_per_token: 10e-6,
  cache_read_input_token_cost: 0.1e-6
};
const prices = { 'gemini/gemini-future': entry };
const totals = { input: 20, output: 8, cacheRead: 80, cacheWrite: 0 };
const cost = (20 * 2 + 8 * 10 + 80 * 0.1) / 1e6;

function line(step: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    step_index: step, status: 'DONE', type: 'PLANNER_RESPONSE', created_at: new Date(now).toISOString(),
    model, input_tokens: 20, output_tokens: 8, cache_read_tokens: 80, thinking_tokens: 5, ...extra
  }) + '\n';
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tokenmon-agy-'));
  roots.push(root);
  const path = (session: string) => join(root, session, '.system_generated', 'logs', 'transcript.jsonl');
  const file = path('a');
  const other = path('b');
  for (const f of [file, other]) mkdirSync(dirname(f), { recursive: true });
  const data = new Map<string, string>();
  const store = { get: (key: string) => data.get(key) ?? null, set: (key: string, value: string) => { data.set(key, value); } };
  return { root, file, other, store };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  setPricingOverrides({});
  vi.useRealTimers();
});

describe('agy local ledger', () => {
  it('reads disjoint counters, includes thinking once and ignores partial or malformed steps', () => {
    expect(parseAgyUsage(line(0))).toMatchObject({ model, totals, id: '0' });
    expect(parseAgyUsage(line(0, { cache_write_tokens: 7 }))?.totals.cacheWrite).toBe(7);
    expect(parseAgyUsage(line(0, { input_tokens: -4 }))?.billing?.incompleteUsage).toBe(true);
    for (const bad of ['null', '{}', '{', line(-1), line(1, { status: 'ACTIVE' }), line(1, { created_at: 'invalid' })]) {
      expect(parseAgyUsage(bad)).toBeNull();
    }
    expect(petSourceId('agy')).toBe('agy');
    expect(petSourceId('constructor')).toBe('claude');
  });

  it('counts each completed step once across mirrors, rewrites, sessions, restart and midnight', () => {
    setPricingOverrides(toOverrides(prices));
    const { root, file, other, store } = fixture();
    const logDir = dirname(file);
    mkdirSync(join(logDir, 'chunks', 'transcript'), { recursive: true });
    writeFileSync(join(logDir, 'transcript_full.jsonl'), line(0));
    writeFileSync(join(logDir, 'chunks', 'transcript', '00000000.jsonl'), line(1));
    const old = line(0, { created_at: new Date(now - day).toISOString() });
    writeFileSync(file, old + line(1) + line(2, { status: 'ACTIVE' }));
    writeFileSync(other, line(1));
    expect(listAgyTranscripts(root).sort()).toEqual([file, other]);
    let clock = now;
    const open = () => new UsageLedger(store, () => clock, root, PET_SOURCES.agy);
    let ledger = open();
    expect(ledger.snapshot().today.output).toBe(16);
    expect(ledger.snapshot().todayCostUSD).toBeCloseTo(2 * cost, 12);
    expect(ledger.ingest()).toBe(0);
    writeFileSync(file, line(1) + line(2).trimEnd());
    expect(ledger.ingest()).toBe(0);
    appendFileSync(file, '\n');
    expect(ledger.ingest()).toBe(8);
    ledger = open();
    expect(ledger.ingest()).toBe(0);
    clock += day;
    writeFileSync(file, line(2) + line(3, { created_at: new Date(clock).toISOString() }));
    expect(ledger.ingest()).toBe(8);
    expect(ledger.snapshot()).toMatchObject({ today: totals, allTime: { output: 32 }, lastModel: model });
    expect(ledger.snapshot().allTimeCostUSD).toBeCloseTo(4 * cost, 12);
  });

  it('remembers a rewritten conversation past the append-only ledger deduplication window', () => {
    const { root, file, store } = fixture();
    setPricingOverrides(toOverrides(prices));
    const history = Array.from({ length: 3010 }, (_, i) => line(i)).join('');
    writeFileSync(file, history);
    const ledger = new UsageLedger(store, () => now, root, PET_SOURCES.agy);
    expect(ledger.snapshot().allTime.output).toBe(3010 * 8);
    writeFileSync(file, history + line(3010));
    expect(ledger.ingest()).toBe(8);
    expect(ledger.snapshot().allTime.output).toBe(3011 * 8);
  });

  it('refreshes a missing model automatically, settles the original day once and preserves old prices after a rate change', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { root, file, store } = fixture();
    const fetched = vi.fn().mockResolvedValue({ ok: true, json: async () => prices });
    store.set('model-pricing-cache', JSON.stringify({ schemaVersion: 3, fetchedAt: now, overrides: {
      'claude-test': { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
    } }));
    const updater = new PricingUpdater(store, fetched);
    updater.start();
    try {
      writeFileSync(file, line(0));
      let ledger = new UsageLedger(store, Date.now, root, PET_SOURCES.agy);
      expect(ledger.snapshot()).toMatchObject({ today: totals, allTimePricePending: true, costWarnings: ['pending-price'] });
      expect(fetched).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetched).toHaveBeenCalledTimes(1);
      vi.setSystemTime(now + day);
      ledger = new UsageLedger(store, Date.now, root, PET_SOURCES.agy);
      expect(ledger.ingest()).toBe(0);
      expect(ledger.snapshot().allTimeCostUSD).toBeCloseTo(cost, 12);
      expect(ledger.snapshot().todayCostUSD).toBe(0);
      expect(ledger.snapshot().allTimePricePending).toBe(false);
      fetched.mockResolvedValue({ ok: true, json: async () => ({
        'gemini/gemini-future': { ...entry, output_cost_per_token: 20e-6 }
      }) });
      await vi.advanceTimersByTimeAsync(60_000);
      appendFileSync(file, line(1, { created_at: new Date(Date.now()).toISOString() }));
      expect(ledger.ingest()).toBe(8);
      expect(ledger.snapshot().todayCostUSD).toBeCloseTo(cost + 80 / 1e6, 12);
      expect(ledger.snapshot().allTimeCostUSD).toBeCloseTo(2 * cost + 80 / 1e6, 12);
      expect(ledger.ingest()).toBe(0);
    } finally { updater.stop(); }
  });

  it('checks the model-usage field and all four counters before using a database model ID', () => {
    // model_usage { model: 1427, input: 20, output: 8, cache_write: 0, cache_read: 80 }
    const message = Buffer.from([74, 9, 8, 147, 11, 16, 20, 24, 8, 40, 80]);
    expect(matchedUsageModel(message, totals)).toBe(1427);
    for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      expect(matchedUsageModel(message, { ...totals, [field]: totals[field] + 1 })).toBeNull();
    }
    expect(matchedUsageModel(message.subarray(0, -1), totals)).toBeNull();
    expect(matchedUsageModel(Buffer.from([66, ...message.subarray(1)]), totals)).toBeNull();
  });

  it('combines different model rates and settles a late model name once on the original day', () => {
    const { root, file, store } = fixture();
    setPricingOverrides(toOverrides({ ...prices, 'gemini/other': { ...entry, mode: 'chat', output_cost_per_token: 20e-6 } }));
    writeFileSync(file, line(1) + line(2, { model: null }));
    let clock = now;
    const open = () => new UsageLedger(store, () => clock, root, PET_SOURCES.agy);
    const ledger = open();
    expect(ledger.snapshot()).toMatchObject({ today: { output: 16 }, allTimePricePending: true });
    const raw = JSON.parse(store.get(PET_SOURCES.agy.ledgerKey)!);
    expect(raw.pendingAgyCosts[':'][0].origin).toEqual({ file, step: 2 });
    writeFileSync(file, line(1) + line(2, { model: 'other' }));
    clock += day;
    expect(ledger.ingest()).toBe(0);
    const expected = 2 * cost + totals.output * 10e-6;
    expect(ledger.snapshot().allTimeCostUSD).toBeCloseTo(expected, 12);
    expect(ledger.snapshot()).toMatchObject({ todayCostUSD: 0, allTime: { output: 16 }, allTimePricePending: false });
    expect(Object.values(JSON.parse(store.get(PET_SOURCES.agy.ledgerKey)!).byDayCost)).toEqual([expect.closeTo(expected, 12)]);
    const reopened = open();
    expect(reopened.ingest()).toBe(0);
    expect(reopened.snapshot()).toEqual(ledger.snapshot());
  });

  it('recovers a legacy entry only when all tracked sessions account for a unique priceable match', () => {
    const { file, other } = fixture();
    const request = { day: '2025-05-12', totals };
    const state = { signature: '', steps: [1] };
    const sources = { [file]: state, [other]: state };
    const lookup = () => new Map([[1, model]]);
    writeFileSync(file, line(1, { model: null }));
    expect(recoverAgyModels([request], sources, lookup).size).toBe(0);
    writeFileSync(other, line(1, { model: 'another-family' }));
    expect(recoverAgyModels([request], sources, lookup).size).toBe(0);
    writeFileSync(other, line(1, { input_tokens: totals.input + 1 }));
    expect(recoverAgyModels([request], sources, lookup).get(request)).toBe(model);
    writeFileSync(file, line(1));
    expect(recoverAgyModels([request], sources, () => new Map()).get(request)).toBe(model);
  });

  it('loads a new Google model family, sparse context bands and a published reasoning rate', () => {
    const tokens = { ...totals, input: 21 };
    setPricingOverrides(toOverrides({ 'gemini/new-family': {
      ...entry, mode: 'chat', output_cost_per_reasoning_token: 12e-6,
      cache_read_input_token_cost_above_100_tokens: 0.3e-6,
      input_cost_per_token_above_120_tokens: 5e-6
    } }));
    const expected = (21 * 2 + 3 * 10 + 5 * 12 + 80 * 0.3) / 1e6;
    expect(estimateUsageCost('agy', 'new-family-high', tokens, { thinkingTokens: 5 }).cost).toBeCloseTo(expected, 12);
    expect(estimateUsageCost('agy', 'new-family-high', { ...tokens, input: 41 }, { thinkingTokens: 5 }).cost)
      .toBeCloseTo((41 * 5 + 3 * 10 + 5 * 12 + 80 * 0.3) / 1e6, 12);
    expect(estimateUsageCost('agy', 'new-family-low', tokens).warnings).toContain('missing-thinking');
  });

  it('uses the exact variant first and follows published context and service-tier rates per request', () => {
    const band = {
      ...entry, input_cost_per_token_above_100_tokens: 4e-6,
      output_cost_per_token_above_100_tokens: 20e-6, cache_read_input_token_cost_above_100_tokens: 0.2e-6,
      input_cost_per_token_priority: 6e-6, output_cost_per_token_priority: 30e-6, cache_read_input_token_cost_priority: 0.3e-6
    };
    setPricingOverrides(toOverrides({ 'gemini/gemini-future': band, ['gemini/' + model]: entry }));
    expect(estimateUsageCost('agy', model, totals).cost).toBeCloseTo(cost, 12);
    expect(estimateUsageCost('agy', model, totals, { serviceTier: 'priority' }).warnings).toContain('unsupported-tier');
    const price = (input: number, serviceTier?: string) => estimateUsageCost('agy', 'gemini-future-low', { ...totals, input }, { serviceTier });
    expect(price(20, 'priority').cost).toBeCloseTo(3 * cost, 12);
    expect(price(20).cost).toBeCloseTo(cost, 12);
    expect(price(21).cost).toBeCloseTo((21 * 4 + 8 * 20 + 80 * 0.2) / 1e6, 12);
  });

  it('prefers published effort and tiered rates before using the canonical context bands', () => {
    const base = 'gemini-4-hydrogen';
    const tiered = base + '-tiered';
    const exact = tiered + '-high';
    const datedTiered = tiered + '-20261128';
    const overrides = toOverrides({
      [base]: { ...entry, input_cost_per_token_above_100_tokens: 4e-6 },
      [tiered]: { ...entry, input_cost_per_token: 6e-6 },
      [exact]: { ...entry, input_cost_per_token: 8e-6 },
      [datedTiered]: { ...entry, input_cost_per_token: 9e-6 }
    });
    setPricingOverrides(overrides);
    expect(pricingForModel('agy', exact)).toBe(overrides[exact]);
    expect(pricingForModel('agy', exact + '-2026-11-28[1m]')).toBe(overrides[exact]);
    expect(pricingForModel('agy', datedTiered + '-low')).toBe(overrides[datedTiered]);
    expect(pricingForModel('agy', tiered + '-low')).toBe(overrides[tiered]);
    expect(pricingForModel('agy', tiered)).toBe(overrides[tiered]);

    setPricingOverrides({ [base]: overrides[base] });
    expect(estimateUsageCost('agy', exact, totals).cost).toBeCloseTo(cost, 12);
    for (const id of [tiered, exact, exact + '-2026-11-28[1m]', base + '-20261128-tiered-high']) {
      expect(pricingForModel('agy', id)).toBe(overrides[base]);
      expect(estimateUsageCost('agy', id, { ...totals, input: 21 }).cost)
        .toBeCloseTo((21 * 4 + 8 * 10 + 80 * 0.1) / 1e6, 12);
    }
  });

  it('settles a pending tiered request once on its original day when the canonical rate arrives', () => {
    const id = 'gemini-4-hydrogen-tiered-high';
    const { root, file, store } = fixture();
    const saved = () => JSON.parse(store.get(PET_SOURCES.agy.ledgerKey)!);
    let clock = now;
    const open = () => new UsageLedger(store, () => clock, root, PET_SOURCES.agy);
    writeFileSync(file, line(0, { model: id }));
    setPricingOverrides(toOverrides(prices));
    const ledger = open();
    expect(estimateUsageCost('agy', id, totals)).toEqual({ cost: 0, warnings: ['pending-price'] });
    expect(hasMissingModelPrices()).toBe(true);
    expect(saved().pendingAgyCosts[':' + id]).toHaveLength(1);
    expect(ledger.snapshot()).toMatchObject({ allTime: totals, allTimeCostUSD: 0, allTimePricePending: true });

    clock += day;
    setPricingOverrides(toOverrides({ 'gemini-4-hydrogen': entry }));
    expect(hasMissingModelPrices()).toBe(false);
    expect(ledger.ingest()).toBe(0);
    const settled = ledger.snapshot();
    expect(settled).toMatchObject({ allTime: totals, todayCostUSD: 0, allTimePricePending: false });
    expect(settled.allTimeCostUSD).toBeCloseTo(cost, 12);
    expect(saved().byDayCost).toEqual({ '2025-05-12': expect.closeTo(cost, 12) });
    expect(saved().pendingAgyCosts).toEqual({});
    const reopened = open();
    expect(reopened.ingest()).toBe(0);
    expect(reopened.snapshot()).toEqual(settled);
  });
});
