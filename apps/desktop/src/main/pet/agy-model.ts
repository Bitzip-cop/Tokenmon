import Database from 'better-sqlite3';
import { basename, dirname, join, resolve } from 'node:path';
import { dayKeyOf, type ParsedUsageLine, type PendingAgyCost, type TokenTotals, type UsageLedgerState } from '@shared/pet-usage';
import { readAgyTranscript } from './agy';

// Only inspect steps.metadata → CortexStepMetadata.model_usage (9) → ModelUsageStats.
// The model enum (1) is an internal ID, so derive its meaning from named steps in this
// conversation. Token counts (2–5) must agree with the transcript on every join.
function* fields(buf: Buffer): Generator<[number, number | Buffer]> {
  let pos = 0;
  function varint(): number {
    let value = 0;
    for (let shift = 0; shift < 70 && pos < buf.length; shift += 7) {
      const byte = buf[pos++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Truncated varint');
  }
  while (pos < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!Number.isSafeInteger(tag) || field < 1) throw new Error('Invalid field');
    if (wire === 0) {
      yield [field, varint()];
    } else {
      const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || size > buf.length - pos) throw new Error('Invalid wire field');
      if (wire === 2) yield [field, buf.subarray(pos, pos + size)];
      pos += size;
    }
  }
}

export function matchedUsageModel(metadata: Buffer, totals: TokenTotals): number | null {
  try {
    for (const [field, payload] of fields(metadata)) {
      if (field !== 9 || !Buffer.isBuffer(payload)) continue;
      const usage = new Map(fields(payload));
      const id = usage.get(1);
      if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 &&
          (usage.get(2) ?? 0) === totals.input && (usage.get(3) ?? 0) === totals.output &&
          (usage.get(4) ?? 0) === totals.cacheWrite && (usage.get(5) ?? 0) === totals.cacheRead) return id;
    }
  } catch { /* Unknown layout or an incomplete record. */ }
  return null;
}

function sessionModels(file: string, rows: ParsedUsageLine[]): Map<number, string> {
  const session = resolve(dirname(file), '../..'); // brain/<conversation>/.system_generated/logs
  const database = join(dirname(dirname(session)), 'conversations', basename(session) + '.db');
  const models = new Map<number, string>();
  let db: Database.Database | undefined;
  try {
    db = new Database(database, { readonly: true, fileMustExist: true, timeout: 50 });
    const query = db.prepare('SELECT metadata FROM steps WHERE idx = ?').pluck();
    db.transaction(() => {
      const names = new Map<number, string | null>();
      const missing = new Map<number, number>();
      for (const row of rows) {
        const step = Number(row.id);
        const bytes = query.get(step);
        const id = Buffer.isBuffer(bytes) ? matchedUsageModel(bytes, row.totals) : null;
        if (id === null) continue;
        if (!row.model) missing.set(step, id);
        else if (!names.has(id)) names.set(id, row.model);
        else if (names.get(id) !== row.model) names.set(id, null);
      }
      for (const [step, id] of missing) {
        const name = names.get(id);
        if (name) models.set(step, name);
      }
    })();
  } catch { /* Database absent, locked, or from an unsupported CLI version. */ }
  finally { db?.close(); }
  return models;
}

function signature(day: string, t: TokenTotals): string {
  return [day, t.input, t.output, t.cacheWrite, t.cacheRead].join('/');
}

/** Resolve old and new unpriced entries without re-ingesting any tokens. Old versions
 * retained just the day and counters, so require unambiguous, complete matching evidence. */
export function recoverAgyModels(
  pending: PendingAgyCost[],
  transcripts: UsageLedgerState['agyTranscripts'],
  readModels = sessionModels
): Map<PendingAgyCost, string> {
  const resolved = new Map<PendingAgyCost, string>();
  const legacy = new Map<string, PendingAgyCost[]>();
  const byFile = new Map<string, Map<number, PendingAgyCost>>();
  for (const request of pending) {
    if (request.origin) {
      const { file, step } = request.origin;
      const byStep = byFile.get(file) ?? new Map<number, PendingAgyCost>();
      byStep.set(step, request);
      byFile.set(file, byStep);
    } else {
      const key = signature(request.day, request.totals);
      const matches = legacy.get(key) ?? [];
      matches.push(request);
      legacy.set(key, matches);
    }
  }
  let complete = true;
  const legacyMatches = new Map<string, (string | null)[]>();
  for (const [file, state] of Object.entries(transcripts ?? {})) {
    const byStep = byFile.get(file);
    if (!legacy.size && !byStep) continue;
    const batch = readAgyTranscript(file);
    if (!batch) { complete = false; continue; }
    const seen = new Set(state.steps);
    const rows = batch.events.filter(r => seen.has(Number(r.id)));
    if (rows.length !== seen.size) complete = false;
    const candidates = rows.filter(r => byStep?.has(Number(r.id)) || legacy.has(signature(dayKeyOf(r.ts, 0), r.totals)));
    if (!candidates.length) continue;
    const models = candidates.some(r => !r.model) ? readModels(file, rows) : new Map<number, string>();
    for (const row of candidates) {
      const step = Number(row.id);
      const key = signature(dayKeyOf(row.ts, 0), row.totals);
      const name = row.model ?? models.get(step) ?? null;
      const request = byStep?.get(step);
      if (request) {
        if (name && key === signature(request.day, request.totals)) resolved.set(request, name);
      } else if (legacy.has(key)) {
        const matches = legacyMatches.get(key) ?? [];
        matches.push(name);
        legacyMatches.set(key, matches);
      }
    }
  }
  if (complete) {
    for (const [key, requests] of legacy) {
      const names = legacyMatches.get(key) ?? [];
      const name = names[0];
      if (name && names.length === requests.length && names.every(n => n === name)) {
        for (const request of requests) resolved.set(request, name);
      }
    }
  }
  return resolved;
}
