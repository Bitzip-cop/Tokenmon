// 累积账本(今日 + 历史,自 pet 起算)+ 消耗服务。源(Claude/Codex)由 PetSource 决定(见 ./sources)。
// 增量摄取:扫该源所有会话 jsonl,每个文件只读 cursor 之后的新内容(只推进到完整行边界,半行留到下次;
// cursor 按「字节」推进)。持久化在 app_state(两源各一本账,键见 PetSource.ledgerKey)。
import { statSync, openSync, readSync, closeSync } from 'node:fs';
import { sep } from 'node:path';
import {
  dayKeyOf,
  applyUsage,
  emptyLedger,
  emptyTotals,
  costUSD,
  estimateUsageCost,
  pricingForModel,
  UNPRICED,
  type ParsedLine,
  mergeQuotaSnapshots,
  moodFromActivity,
  MOOD_HAPPY_WITHIN_MS,
  MOOD_SAD_AFTER_MS,
  EatingTracker,
  type MoodThresholds,
  type UsageLedgerState,
  type TokenTotals,
  type PetUsageSnapshot,
  type PetQuota,
  type CostWarning
} from '@shared/pet-usage';
import { PET_SOURCES, type PetSource } from './sources';
import { AgyQuotaMonitor } from './agy-quota';
import { recoverAgyModels } from './agy-model';
import { readAgyTranscript } from './agy';
import { createLogger } from '../logging/logger';

const log = createLogger('pet:usage-ledger');
const INGEST_MS = 2000;

/** 持久化最小接口(AppStateRepository 结构上满足;测试可塞内存假实现)。 */
export interface KVStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

function safeSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return -1;
  }
}
function readRange(file: string, start: number, end: number): string {
  if (end <= start) return '';
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const buf = Buffer.alloc(end - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8', 0, n);
  } catch {
    return '';
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}
/** ms 所在本地日的 0 点(与 dayKeyOf 的本地日期口径一致)。 */
function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function safeMtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** 通用 `codex` quota 优先于模型专属 quota；同一优先级内再取最新时间。 */
function shouldReplaceQuota(
  candidate: PetQuota,
  candidateTs: string,
  current: PetQuota | null,
  currentTs: string | null
): boolean {
  if (!current || !currentTs) return true;
  // 旧 Codex 日志没有 limit_id,视作通用额度保持向后兼容；明确命名的其他池才降级。
  const priority = (q: PetQuota): number => (q.limitId === 'codex' || q.limitId == null ? 1 : 0);
  const delta = priority(candidate) - priority(current);
  return delta !== 0 ? delta > 0 : candidateTs >= currentTs;
}

/** 扫最近若干会话文件的尾部(只读尾巴,便宜):取"最后产出时刻"+"首选真实额度"+"最近模型"。供基线/迁移用。 */
function scanTail(
  root: string,
  source: PetSource
): {
  lastOutputTs: string | null;
  lastQuota: PetQuota | null;
  lastQuotaTs: string | null;
  lastModel: string | null;
  lastModelTs: string | null;
} {
  const files = source
    .listFiles(root)
    .map((f) => ({ f, m: safeMtime(f) }))
    .sort((a, b) => b.m - a.m)
    .slice(0, 10)
    .map((x) => x.f);
  let lastOutputTs: string | null = null;
  let lastQuota: PetQuota | null = null;
  let lastQuotaTs: string | null = null;
  let lastModel: string | null = null;
  let lastModelTs: string | null = null;
  for (const f of files) {
    const size = safeSize(f);
    if (size < 0) continue;
    const text = readRange(f, Math.max(0, size - 131072), size); // 尾部 128KB
    let curModel: string | null = null; // 文件内顺序读:Codex turn_context 声明此后用量的模型
    for (const line of text.split('\n')) {
      const u = source.parseLine(line);
      if (!u) continue;
      if (u.kind === 'model') {
        curModel = u.model;
        continue;
      }
      if (u.totals.output > 0 && u.ts && (!lastOutputTs || u.ts > lastOutputTs)) lastOutputTs = u.ts;
      if (u.quota && u.ts && shouldReplaceQuota(u.quota, u.ts, lastQuota, lastQuotaTs)) {
        lastQuota = lastQuota ? mergeQuotaSnapshots(lastQuota, u.quota, u.ts) : u.quota;
        lastQuotaTs = u.ts;
      }
      const eff = u.model ?? curModel;
      if (eff && u.ts && (!lastModelTs || u.ts > lastModelTs)) {
        lastModel = eff;
        lastModelTs = u.ts;
      }
    }
  }
  return { lastOutputTs, lastQuota, lastQuotaTs, lastModel, lastModelTs };
}

export class UsageLedger {
  private state: UsageLedgerState;
  private readonly root: string;
  /** 首次基线后待补「当天 0 点以来」的用量(构造时就摄取掉,不算作刚喂食)。 */
  private backfillPending = false;
  private nextAgyModelCheck = 0;

  constructor(
    private readonly store: KVStore,
    private readonly now: () => number = Date.now,
    root?: string,
    private readonly source: PetSource = PET_SOURCES.claude
  ) {
    this.root = root ?? source.root;
    this.state = this.load();
    if (this.backfillPending) {
      this.backfillPending = false;
      this.ingest(); // 返回的 output 丢掉:这是装上之前的用量,不触发「正在吃」
    }
  }

  private load(): UsageLedgerState {
    const raw = this.store.get(this.source.ledgerKey);
    if (raw) {
      try {
        const s = JSON.parse(raw) as UsageLedgerState;
        if (s.lastOutputTs === undefined || s.lastQuota === undefined || s.lastModel === undefined) {
          const t = scanTail(this.root, this.source); // 旧账本迁移:补心情(最后产出)/额度/最近模型的尾部状态
          if (s.lastOutputTs === undefined) s.lastOutputTs = t.lastOutputTs;
          if (s.lastQuota === undefined) {
            s.lastQuota = t.lastQuota;
            s.lastQuotaTs = t.lastQuotaTs;
          }
          if (s.lastModel === undefined) {
            s.lastModel = t.lastModel;
            s.lastModelTs = t.lastModelTs;
          }
        }
        if (!Array.isArray(s.countedIds)) s.countedIds = []; // 旧账本迁移:去重键集合
        if (s.allTimeCostUSD === undefined) {
          // 旧账本迁移:历史聚合没有模型维度 → 按源默认单价折算一次作基线;此后增量逐条按真实模型计价
          const p = this.source.pricing;
          s.allTimeCostUSD = p ? costUSD(s.allTime, p) : 0;
          s.byDayCost = {};
          for (const [day, t] of Object.entries(s.byDay)) s.byDayCost[day] = p ? costUSD(t, p) : 0;
        }
        if (!s.fileModels) s.fileModels = {};
        if (!s.fileServiceTiers) s.fileServiceTiers = {};
        if (s.costAlgorithmVersion !== 2) {
          // 无逐请求历史/费率版本，不能安全重算旧聚合。保留原金额并标记口径边界。
          s.costWarningsByDay ??= {};
          for (const [day, cost] of Object.entries(s.byDayCost ?? {})) {
            if (cost > 0) s.costWarningsByDay[day] = [...new Set([...(s.costWarningsByDay[day] ?? []), 'legacy-cost' as const])];
          }
          s.costAlgorithmVersion = 2;
        }
        if (this.source.id === 'codex' && !s.quotaLimitAware) {
          // 旧版不记录 limit_id,可能把更晚到达的模型专属额度当成通用额度。
          // 从最近日志强制重选一次,修正已有错误缓存；此后增量按优先级维护。
          const t = scanTail(this.root, this.source);
          if (t.lastQuota) {
            s.lastQuota = t.lastQuota;
            s.lastQuotaTs = t.lastQuotaTs;
          }
          s.quotaLimitAware = true;
        }
        // 旧账本迁移:把当时未被 listFiles 列出、因而还没 cursor 的 subagents 子树文件按当前大小打基线
        // (与首装「不回算历史」一致;此后增量正常计入)。两个标记分别对应两次扫描范围扩张:
        //   subagentsBaselined          —— 0.80 首次引入 subagents/ 直属层扫描
        //   subagentsWorkflowsBaselined —— 本次扩到整棵子树(含 workflows/wf_*/,deep-research 等);
        //                                  老用户(已 subagentsBaselined)只有这些嵌套文件缺 cursor,只给它们打基线,
        //                                  不然会把历史 workflow 用量一次性读成尖峰。
        if (!s.subagentsBaselined || !s.subagentsWorkflowsBaselined) {
          for (const f of this.source.listFiles(this.root)) {
            if (f.includes(`${sep}subagents${sep}`) && s.cursors[f] === undefined) {
              s.cursors[f] = Math.max(0, safeSize(f));
            }
          }
          s.subagentsBaselined = true;
          s.subagentsWorkflowsBaselined = true;
        }
        return s;
      } catch {
        /* 损坏 → 重建基线 */
      }
    }
    // 首次:打基线 —— 从当天本地 0 点起算,不回算更早的历史 token。0 点后改过的文件 cursor 记 0(从头读,
    // 0 点前的行由 countFromMs 滤掉,只推进 cursor);其余文件不可能有今天的用量,当前大小记成 cursor。
    const led = emptyLedger(dayKeyOf(null, this.now()));
    const midnight = startOfLocalDay(this.now());
    led.countFromMs = midnight;
    for (const f of this.source.listFiles(this.root)) {
      led.cursors[f] = safeMtime(f) >= midnight ? 0 : Math.max(0, safeSize(f));
    }
    const t = scanTail(this.root, this.source); // 基线:读尾部的最后产出时刻 + 当前额度(只取,不计 token)
    led.lastOutputTs = t.lastOutputTs;
    led.lastQuota = t.lastQuota;
    led.lastQuotaTs = t.lastQuotaTs;
    led.lastModel = t.lastModel;
    led.lastModelTs = t.lastModelTs;
    this.store.set(this.source.ledgerKey, JSON.stringify(led)); // 先落盘(带 countFromMs):补今日前崩了,下次照样只补今天
    this.backfillPending = true;
    log.info('usage ledger baselined', {
      source: this.source.id,
      startDate: led.petStartDate,
      files: Object.keys(led.cursors).length,
      lastOutputTs: led.lastOutputTs
    });
    return led;
  }

  /** A price arriving after first launch can settle a pending cost without feeding the pet again. */
  private settleAgyCosts(): void {
    const pending = this.state.pendingAgyCosts;
    if (!pending) return;
    const unnamed = pending[':'];
    if (unnamed?.length && this.now() >= this.nextAgyModelCheck) {
      this.nextAgyModelCheck = this.now() + 60_000;
      const models = recoverAgyModels(unnamed, this.state.agyTranscripts);
      pending[':'] = unnamed.filter(request => {
        const model = models.get(request);
        if (!model) return true;
        (pending[':' + model] ??= []).push(request);
        return false;
      });
      if (!pending[':'].length) delete pending[':'];
    }
    for (const [key, requests] of Object.entries(pending)) {
      const model = key.slice(1); // Keys have a prefix so arbitrary model IDs are safe object keys.
      if (!model || pricingForModel('agy', model) === UNPRICED) continue;
      for (const { day, totals, billing } of requests) {
        const estimate = estimateUsageCost('agy', model, totals, billing);
        this.state.allTimeCostUSD = (this.state.allTimeCostUSD ?? 0) + estimate.cost;
        const byDay = (this.state.byDayCost ??= {});
        byDay[day] = (byDay[day] ?? 0) + estimate.cost;
        this.recordWarnings(day, estimate.warnings);
      }
      delete pending[key];
    }
  }

  private recordWarnings(day: string, warnings: CostWarning[]): void {
    if (!warnings.length) return;
    const byDay = (this.state.costWarningsByDay ??= {});
    byDay[day] = [...new Set([...(byDay[day] ?? []), ...warnings])];
  }

  private *readNewEvents(file: string): Generator<ParsedLine> {
    if (this.source.id === 'agy') {
      const snapshots = (this.state.agyTranscripts ??= {});
      if (!snapshots[file] && safeMtime(file) < (this.state.countFromMs ?? 0)) return;
      const batch = readAgyTranscript(file, snapshots[file]);
      if (batch) {
        yield* batch.events;
        snapshots[file] = batch.state;
      }
      return;
    }

    const size = safeSize(file);
    if (size < 0) return;
    let cursor = this.state.cursors[file] ?? 0;
    if (cursor > size) {
      cursor = 0;
      delete this.state.fileModels?.[file];
      delete this.state.fileServiceTiers?.[file];
    }
    if (size <= cursor) {
      this.state.cursors[file] = cursor;
      return;
    }
    const chunk = readRange(file, cursor, size);
    const complete = chunk.slice(0, chunk.lastIndexOf('\n') + 1);
    for (const line of complete.split('\n')) {
      const event = this.source.parseLine(line);
      if (event) yield event;
    }
    this.state.cursors[file] = cursor + Buffer.byteLength(complete, 'utf8');
  }

  /** 扫该源所有会话增量计入(成本逐条按模型单价)。返回本次新增的 output token(用于喂养)。 */
  ingest(): number {
    let newOutput = 0;
    const seen = new Set(this.state.countedIds); // 去重键(message.id/requestId),防同一 message 多行 usage 重复累加
    const fileModels = (this.state.fileModels ??= {}); // Codex:文件级「当前模型」(turn_context 声明,跨 tick 持久)
    const fileServiceTiers = (this.state.fileServiceTiers ??= {});
    const countFrom = this.state.countFromMs;
    const isAgy = this.source.id === 'agy';
    for (const f of this.source.listFiles(this.root)) {
      for (const u of this.readNewEvents(f)) {
        if (u.kind === 'model') {
          fileModels[f] = u.model;
          if (u.serviceTier) fileServiceTiers[f] = u.serviceTier;
          else delete fileServiceTiers[f]; // 新 turn 没声明档位，不能沿用上一个 turn 的 Fast
          continue;
        }
        if (countFrom !== undefined && u.ts && Date.parse(u.ts) < countFrom) continue; // 早于起算点:不回算历史
        if (!isAgy && u.id && seen.has(u.id)) continue; // 同一 message 多行 usage:已计过 → 跳过(成本/喂养都不重复)
        if (!isAgy && u.id) seen.add(u.id);
        // 逐条计价:Claude 行自带 model;Codex 用文件级 curModel。该源不按美元算(pricing=null)则成本恒 0。
        const eff = u.model ?? fileModels[f] ?? null;
        const billing = { ...u.billing, serviceTier: u.billing?.serviceTier ?? fileServiceTiers[f] };
        const estimate = this.source.pricing ? estimateUsageCost(this.source.id, eff, u.totals, billing) : { cost: 0, warnings: [] };
        const day = dayKeyOf(u.ts, this.now());
        applyUsage(this.state, u.totals, day, u.ts, estimate.cost);
        if (estimate.warnings.includes('pending-price')) {
          const pending = (this.state.pendingAgyCosts ??= {});
          const origin = !eff && u.id !== null ? { file: f, step: Number(u.id) } : undefined;
          (pending[':' + (eff ?? '')] ??= []).push({ day, totals: u.totals, billing, origin });
        } else if (Object.values(u.totals).some(n => n > 0)) {
          this.recordWarnings(day, estimate.warnings);
        }
        newOutput += u.totals.output;
        if (eff && eff !== '<synthetic>' && u.ts && (!this.state.lastModelTs || u.ts >= this.state.lastModelTs)) {
          this.state.lastModel = eff; // 最近一笔用量的模型(HUD 名字行)
          this.state.lastModelTs = u.ts;
        }
        if (u.quota && u.ts && shouldReplaceQuota(u.quota, u.ts, this.state.lastQuota ?? null, this.state.lastQuotaTs ?? null)) {
          this.state.lastQuota = this.state.lastQuota
            ? mergeQuotaSnapshots(this.state.lastQuota, u.quota, u.ts)
            : u.quota;
          this.state.lastQuotaTs = u.ts;
        }
      }
    }
    if (isAgy) this.settleAgyCosts();
    this.state.countedIds = Array.from(seen).slice(-3000); // 限长:只留最近 3000 个去重键
    this.store.set(this.source.ledgerKey, JSON.stringify(this.state));
    return newOutput;
  }

  snapshot(): {
    today: TokenTotals;
    allTime: TokenTotals;
    todayCostUSD: number;
    allTimeCostUSD: number;
    petStartDate: string;
    lastOutputTs: string | null;
    lastQuota: PetQuota | null;
    lastModel: string | null;
    costWarnings: CostWarning[];
    allTimePricePending: boolean;
  } {
    const todayKey = dayKeyOf(null, this.now());
    const pending = Object.values(this.state.pendingAgyCosts ?? {});
    const warnings = this.state.costWarningsByDay?.[todayKey] ?? [];
    return {
      today: this.state.byDay[todayKey] ?? emptyTotals(),
      allTime: this.state.allTime,
      // 摄取时按请求单价/档位累计，历史旧口径单独提示
      todayCostUSD: this.state.byDayCost?.[todayKey] ?? 0,
      allTimeCostUSD: this.state.allTimeCostUSD ?? 0,
      petStartDate: this.state.petStartDate,
      lastOutputTs: this.state.lastOutputTs,
      lastQuota: this.state.lastQuota ?? null,
      lastModel: this.state.lastModel ?? null,
      allTimePricePending: pending.length > 0,
      costWarnings: pending.some(requests => requests.some(r => r.day === todayKey)) ? [...warnings, 'pending-price'] : warnings
    };
  }
}

/** 串起账本摄取 + 心情(按最近产出)+ 定时推送 pet:usage。每个源一个实例。 */
export class PetUsageService {
  private readonly agyQuota: AgyQuotaMonitor | null;
  private readonly ledger: UsageLedger;
  private readonly eating = new EatingTracker();
  private readonly thresholds: MoodThresholds;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    store: KVStore,
    private readonly onUsage: (u: PetUsageSnapshot) => void,
    private readonly now: () => number = Date.now,
    private readonly source: PetSource = PET_SOURCES.claude,
    thresholds?: Partial<MoodThresholds>
  ) {
    this.ledger = new UsageLedger(store, now, undefined, source);
    this.agyQuota = source.id === 'agy' ? new AgyQuotaMonitor(store, undefined, now) : null;
    // 心情阈值可经环境变量调:TOKENMON_MOOD_HAPPY_MIN(分钟)/ TOKENMON_MOOD_SAD_HOURS(小时)。
    const happyMin = Number(process.env.TOKENMON_MOOD_HAPPY_MIN);
    const sadHours = Number(process.env.TOKENMON_MOOD_SAD_HOURS);
    this.thresholds = {
      happyWithinMs:
        thresholds?.happyWithinMs ?? (Number.isFinite(happyMin) && happyMin > 0 ? happyMin * 60_000 : MOOD_HAPPY_WITHIN_MS),
      sadAfterMs:
        thresholds?.sadAfterMs ?? (Number.isFinite(sadHours) && sadHours > 0 ? sadHours * 3_600_000 : MOOD_SAD_AFTER_MS)
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), INGEST_MS);
    this.tick();
  }
  stop(): void {
    this.agyQuota?.stop();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    try {
      void this.agyQuota?.refreshIfDue();
      const newOutput = this.ledger.ingest();
      const now = this.now();
      if (newOutput > 0) this.eating.fed(now);
      const { today, allTime, todayCostUSD, allTimeCostUSD, petStartDate, lastOutputTs, lastQuota, lastModel, costWarnings, allTimePricePending } =
        this.ledger.snapshot();
      const parsed = lastOutputTs ? Date.parse(lastOutputTs) : NaN;
      const lastOutputMs = Number.isNaN(parsed) ? null : parsed;
      const mood = moodFromActivity(lastOutputMs, now, this.eating.isEating(now), this.thresholds);
      this.onUsage({
        today,
        allTime,
        todayCostUSD,
        allTimeCostUSD,
        mood,
        lastOutputTs,
        petStartDate,
        source: this.source.id,
        quota: lastQuota,
        agyQuota: this.agyQuota?.snapshot(),
        showCost: this.source.pricing != null,
        lastModel,
        costWarnings,
        allTimePricePending
      });
    } catch (e) {
      log.warn('pet usage tick failed', { source: this.source.id, message: String(e).slice(0, 160) });
    }
  }
}
