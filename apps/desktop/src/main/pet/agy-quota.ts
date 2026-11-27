import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgyQuotaBucket, AgyQuotaGroup, AgyQuotaSnapshot, AgyQuotaView } from '@shared/pet-usage';
import { dataDir } from '../config/paths';
import { agyHome } from './sources';
import type { KVStore } from './usage-ledger';

const exec = promisify(execFile);
const REFRESH_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const label = (v: unknown): string => typeof v === 'string' ? v.trim() : '';

function parseBucket(raw: unknown, checkedAt: number): AgyQuotaBucket | null {
  if (!object(raw) || !label(raw.id)) return null;
  const fraction = raw.remaining_fraction;
  const amount = raw.remaining_amount;
  const absolute = Date.parse(label(raw.reset_time));
  const remaining = raw.reset_in_seconds;
  // agy emits the Unix epoch for an unused window whose reset is not scheduled.
  const reset = absolute > 0 ? absolute : finite(remaining) && remaining > 0 ? checkedAt + remaining * 1000 : NaN;
  const date = new Date(reset);
  return {
    id: label(raw.id), name: label(raw.name) || label(raw.id), window: label(raw.window),
    remaining_fraction: finite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null,
    remaining_amount: finite(amount) && amount >= 0 ? amount : null,
    reset_time: Number.isFinite(date.getTime()) ? date.toISOString() : null,
    disabled: raw.disabled === true
  };
}

// Also used when restoring our cache. Persist only display fields, never the entire CLI result.
function parseGroups(raw: unknown, checkedAt: number): AgyQuotaSnapshot {
  if (!Array.isArray(raw)) throw new Error('Missing agy quota groups');
  const groups: AgyQuotaGroup[] = [];
  for (const group of raw) {
    if (!object(group) || !label(group.name) || !Array.isArray(group.buckets)) throw new Error('Invalid agy quota group');
    const buckets = group.buckets.map(b => parseBucket(b, checkedAt));
    if (buckets.some(b => b === null)) throw new Error('Invalid agy quota bucket');
    if (buckets.length) groups.push({ name: label(group.name), buckets: buckets.filter(b => b !== null) });
  }
  return { checkedAt, groups };
}

export function parseAgyQuota(raw: unknown, checkedAt: number): AgyQuotaSnapshot {
  if (!object(raw) || raw.status !== 'SUCCESS' || !object(raw.command) ||
      raw.command.name !== 'usage' || !object(raw.command.data)) throw new Error('agy quota query did not succeed');
  return parseGroups(raw.command.data.groups, checkedAt);
}

function agyExecutable(): string {
  // Finder typically omits ~/.local/bin from PATH.
  const dirs = [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of new Set(dirs.filter(isAbsolute))) {
    const path = join(dir, 'agy');
    try { accessSync(path, constants.X_OK); return path; } catch { /* try next location */ }
  }
  throw new Error('agy executable unavailable');
}

async function queryAgyUsage(signal: AbortSignal): Promise<unknown> {
  const invocation = exec(agyExecutable(), ['--output-format', 'json', '--print', '/usage'], {
    cwd: dataDir(), signal, timeout: 25_000, maxBuffer: 512 * 1024, encoding: 'utf8'
  });
  // A headless slash command has no piped prompt. Let agy see EOF immediately.
  invocation.child.stdin?.end();
  const { stdout } = await invocation;
  return JSON.parse(stdout);
}

export class AgyQuotaMonitor {
  private readonly key = 'pet-agy-quota-v1:' + agyHome();
  private request: AbortController | null = null;
  private nextCheck = 0;
  private state: AgyQuotaView = { status: 'loading', lastReport: null };

  constructor(private readonly store: KVStore, private readonly query = queryAgyUsage, private readonly now = Date.now) {
    const cached = store.get(this.key);
    if (!cached) return;
    try {
      const value: unknown = JSON.parse(cached);
      if (object(value) && finite(value.checkedAt) && value.checkedAt > 0 && value.checkedAt <= this.now()) {
        this.accept(parseGroups(value.groups, value.checkedAt));
      }
    } catch { /* Fetch again if an older cache is unreadable. */ }
  }

  private accept(report: AgyQuotaSnapshot): void {
    this.state = { status: 'ready', lastReport: report };
    this.nextCheck = report.checkedAt + REFRESH_MS;
    for (const group of report.groups) {
      for (const bucket of group.buckets) {
        const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : 0;
        if (reset > report.checkedAt) this.nextCheck = Math.min(this.nextCheck, reset);
      }
    }
  }

  snapshot(): AgyQuotaView { return this.state; }

  async refreshIfDue(): Promise<void> {
    if (this.request || this.now() < this.nextCheck) return;
    const request = new AbortController();
    this.request = request;
    try {
      const raw = await this.query(request.signal);
      if (request.signal.aborted) return;
      const report = parseAgyQuota(raw, this.now());
      this.store.set(this.key, JSON.stringify(report));
      this.accept(report);
    } catch {
      if (request.signal.aborted) return;
      this.state = { status: 'unavailable', lastReport: this.state.lastReport };
      this.nextCheck = this.now() + RETRY_MS;
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  stop(): void {
    this.request?.abort();
    this.request = null;
  }
}
