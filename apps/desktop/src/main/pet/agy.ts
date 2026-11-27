import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ParsedUsageLine, UsageLedgerState } from '@shared/pet-usage';

/** The short transcript, full transcript and numbered chunks contain the same steps. */
export function listAgyTranscripts(brain: string): string[] {
  try {
    return readdirSync(brain, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl'))
      .filter(path => existsSync(path));
  } catch {
    return [];
  }
}

type TranscriptState = NonNullable<UsageLedgerState['agyTranscripts']>[string];

function signature(file: string): string {
  const s = statSync(file, { bigint: true });
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

/** agy may regenerate the transcript. A step index is stable within its conversation. */
export function readAgyTranscript(file: string, previous?: TranscriptState) {
  try {
    const stamp = signature(file);
    if (stamp === previous?.signature) return null;
    const text = readFileSync(file, 'utf8');
    if (signature(file) !== stamp) return null; // Writer raced the read. Retry next tick.
    const steps = new Set(previous?.steps);
    const events: ParsedUsageLine[] = [];
    for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
      const usage = parseAgyUsage(line);
      if (!usage) continue;
      const index = Number(usage.id);
      if (steps.has(index)) continue;
      steps.add(index);
      events.push(usage);
    }
    return { events, state: { signature: stamp, steps: [...steps] } };
  } catch {
    return null;
  }
}

export function parseAgyUsage(line: string): ParsedUsageLine | null {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  if (!row || !Number.isSafeInteger(row.step_index) || row.step_index < 0 ||
      !['DONE', 'ERROR', 'FAILED', 'CANCELED', 'CANCELLED'].includes(row.status) ||
      typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))) return null;

  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const count = (n: unknown): number => valid(n) ? n : 0;
  // The local transcript stores uncached input separately. Output already includes thinking.
  const totals = {
    input: count(row.input_tokens), output: count(row.output_tokens),
    cacheRead: count(row.cache_read_tokens), cacheWrite: count(row.cache_write_tokens)
  };
  if (!Object.values(totals).some(n => n > 0)) return null;
  const model = typeof row.model === 'string' ? row.model.trim() : '';
  return {
    kind: 'usage', id: String(row.step_index), ts: new Date(row.created_at).toISOString(), model: model || null, totals,
    billing: {
      thinkingTokens: valid(row.thinking_tokens) && row.thinking_tokens <= totals.output ? row.thinking_tokens : undefined,
      serviceTier: typeof row.service_tier === 'string' ? row.service_tier : undefined,
      cacheWriteReported: valid(row.cache_write_tokens),
      incompleteUsage: !valid(row.input_tokens) || !valid(row.output_tokens) || !valid(row.cache_read_tokens)
    }
  };
}
