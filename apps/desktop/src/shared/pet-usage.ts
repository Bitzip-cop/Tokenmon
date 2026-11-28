// Token 用量 + 成本估算 + 心情(按最近产出)+ 累积账本 —— 全是纯逻辑,可单测。
// 数据来自 Claude Code 会话 JSONL 里 assistant 消息的 message.usage。
import type { PetState } from './types/pet';

export interface TokenTotals {
  input: number;
  output: number;
  cacheWrite: number; // cache_creation_input_tokens
  cacheRead: number; // cache_read_input_tokens
}

export function emptyTotals(): TokenTotals {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
}

export function addTotals(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheRead: a.cacheRead + b.cacheRead
  };
}

/** 一笔用量(带该笔的模型,逐条按模型计价用)。Claude 每行自带;Codex 的 usage 行不带(靠 ParsedModelLine 声明)。 */
export interface ParsedUsageLine {
  kind: 'usage';
  totals: TokenTotals;
  ts: string | null;
  id: string | null;
  model: string | null;
  quota?: PetQuota | null;
  /** Request metadata, never the configured maximum context window. */
  billing?: BillingContext;
}
/** 「此后该文件的用量都按此模型计价」(Codex turn_context 行;本行无用量)。 */
export interface ParsedModelLine {
  kind: 'model';
  model: string;
  serviceTier?: string;
}
export interface BillingContext {
  incompleteUsage?: boolean;
  thinkingTokens?: number;
  inputTokens?: number;
  serviceTier?: string;
  cacheWriteReported?: boolean;
}
export type ParsedLine = ParsedUsageLine | ParsedModelLine;

/**
 * 解析一行会话记录的 usage。返回 token 增量 + 原始 timestamp + **去重键 id** + 模型名(无 usage 则 null)。
 * id = `message.id` 优先、回退 `requestId`;Claude Code 会把同一条 assistant message 写成多行、
 * 且多行可能带同一份 usage,账本据此去重,避免重复累加(见 UsageLedger.ingest)。
 */
export function parseUsage(line: string): ParsedUsageLine | null {
  const s = line.trim();
  if (!s) return null;
  let d: {
    message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
    timestamp?: string;
    requestId?: unknown;
  };
  try {
    d = JSON.parse(s);
  } catch {
    return null;
  }
  const u = d.message?.usage;
  if (!u || typeof u !== 'object') return null;
  const num = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0);
  const totals: TokenTotals = {
    input: num('input_tokens'),
    output: num('output_tokens'),
    cacheWrite: num('cache_creation_input_tokens'),
    cacheRead: num('cache_read_input_tokens')
  };
  if (totals.input === 0 && totals.output === 0 && totals.cacheWrite === 0 && totals.cacheRead === 0) return null;
  const msgId = d.message && typeof d.message.id === 'string' ? d.message.id : null;
  const reqId = typeof d.requestId === 'string' ? d.requestId : null;
  const model = d.message && typeof d.message.model === 'string' ? d.message.model : null;
  return { kind: 'usage', totals, ts: typeof d.timestamp === 'string' ? d.timestamp : null, id: msgId ?? reqId, model };
}

/**
 * 解析 Codex 会话行:
 * · `turn_context` 行 → ParsedModelLine(payload.model 声明此后用量的模型;token_count 自身不带模型);
 * · `event_msg/token_count` 行 → ParsedUsageLine(`last_token_usage` 每回合增量,model=null 由账本按 turn_context 补)。
 * 映射到 TokenTotals:input=普通输入(input-cached-write)、output=产出(含 reasoning)、cacheRead/Write=缓存读写。
 * quota 与 token 增量彼此独立:即使本行没有 last_token_usage / token 全为 0,只要带 rate_limits 也要返回,
 * 否则会漏掉只刷新额度的事件。
 * id=null:Codex 是增量行、tail 一次读一行天然不重复,无需去重。
 */
export function parseCodexUsage(line: string): ParsedLine | null {
  const s = line.trim();
  if (!s) return null;
  let d: {
    type?: string;
    timestamp?: string;
    payload?: {
      type?: string;
      model?: unknown;
      service_tier?: unknown;
      info?: { last_token_usage?: Record<string, unknown> };
      rate_limits?: {
        primary?: Record<string, unknown>;
        secondary?: Record<string, unknown>;
        plan_type?: unknown;
        limit_id?: unknown;
      };
    };
  };
  try {
    d = JSON.parse(s);
  } catch {
    return null;
  }
  if (d.type === 'turn_context') {
    const m = d.payload?.model;
    return typeof m === 'string' && m
      ? { kind: 'model', model: m, ...(typeof d.payload?.service_tier === 'string' ? { serviceTier: d.payload.service_tier } : {}) }
      : null;
  }
  if (d.payload?.type !== 'token_count') return null;
  const quota = parseQuota(d.payload.rate_limits);
  const lt = d.payload.info?.last_token_usage;
  if ((!lt || typeof lt !== 'object') && !quota) return null;
  const usage = lt && typeof lt === 'object' ? lt : {};
  const num = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0);
  const cached = num('cached_input_tokens');
  const written = num('cache_write_input_tokens');
  const totals: TokenTotals = {
    input: Math.max(0, num('input_tokens') - cached - written), // 三类输入互斥，缓存写入不能重复计普通输入
    output: num('output_tokens'), // 含 reasoning_output_tokens
    cacheWrite: written,
    cacheRead: cached
  };
  if (totals.input === 0 && totals.output === 0 && totals.cacheWrite === 0 && totals.cacheRead === 0 && !quota) return null;
  return {
    kind: 'usage',
    totals,
    ts: typeof d.timestamp === 'string' ? d.timestamp : null,
    id: null,
    model: null,
    quota,
    billing: {
      inputTokens: num('input_tokens'),
      cacheWriteReported: typeof usage.cache_write_input_tokens === 'number',
      ...(typeof d.payload?.service_tier === 'string' ? { serviceTier: d.payload.service_tier } : {})
    }
  };
}

/**
 * 从 Codex token_count 的 rate_limits 取真实额度。
 * primary / secondary 只是协议槽位,不保证分别等于 5h / 周；按 window_minutes 从短到长规整后交给 UI。
 */
function parseQuota(
  rl:
    | {
        primary?: Record<string, unknown>;
        secondary?: Record<string, unknown>;
        plan_type?: unknown;
        limit_id?: unknown;
      }
    | undefined
): PetQuota | null {
  if (!rl || typeof rl !== 'object') return null;
  const n = (o: Record<string, unknown> | undefined, k: string): number | undefined =>
    o && typeof o[k] === 'number' ? (o[k] as number) : undefined;
  const windows = [rl.primary, rl.secondary]
    .map((raw, index) => ({
      index,
      usedPercent: n(raw, 'used_percent'),
      windowMinutes: n(raw, 'window_minutes') ?? 0,
      resetsAt: n(raw, 'resets_at') ?? null
    }))
    .filter((w): w is typeof w & { usedPercent: number } => w.usedPercent !== undefined)
    .sort((a, b) => {
      const am = a.windowMinutes > 0 ? a.windowMinutes : Number.POSITIVE_INFINITY;
      const bm = b.windowMinutes > 0 ? b.windowMinutes : Number.POSITIVE_INFINITY;
      return am - bm || a.index - b.index;
    });
  const [primary, secondary] = windows;
  if (!primary) return null;
  return {
    usedPercent: primary.usedPercent,
    windowMinutes: primary.windowMinutes,
    resetsAt: primary.resetsAt,
    secondaryPercent: secondary?.usedPercent,
    secondaryWindowMinutes: secondary?.windowMinutes,
    secondaryResetsAt: secondary?.resetsAt ?? null,
    planType: typeof rl.plan_type === 'string' ? rl.plan_type : null,
    limitId: typeof rl.limit_id === 'string' ? rl.limit_id : null
  };
}

/** quota 窗口标签由真实分钟数生成,不再假定 primary 固定为 5h。 */
export function quotaWindowLabel(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return 'quota';
  if (minutes === 7 * 24 * 60) return 'wk';
  if (minutes % (7 * 24 * 60) === 0) return `${minutes / (7 * 24 * 60)}wk`;
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** 把 timestamp 归到「本地日期」桶键(YYYY-MM-DD);无效则 'unknown'。 */
export function dayKeyOf(ts: string | null, nowMs: number): string {
  const d = ts ? new Date(ts) : new Date(nowMs);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleDateString('en-CA'); // → YYYY-MM-DD(本地时区)
}

// ---- 成本(notional / API 等价,订阅用户不实扣)----

/** 各类 token 单价($/百万 token)。价格会变 → 估算 + 可配。 */
export interface TokenRates {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}
/** 按请求选择价格。远端规则保留阈值/服务档位，不从模型版本号推断未来费率。 */
export interface ModelRates extends TokenRates {
  reasoningOutput?: number;
}
export interface Pricing extends ModelRates {
  rulesVersion?: 2;
  longContext?: Array<{ aboveInputTokens: number; rates: Partial<ModelRates> }>;
  tiers?: Record<string, Pricing>;
  missingRates?: Array<keyof TokenRates>;
}

// 内置兜底单价($/Mtok)。OpenAI 2026-09-10 核对: https://developers.openai.com/api/docs/pricing
// 这里是离线/拉取失败时的安全网。
// Claude 按系列分档(同系列换版本价不变):Fable 5 是 $10/$50 新顶档;Opus 4.5+ 全是 $5/$25;Opus 4.1/4.0 才是 $15/$75 老档。
// GPT-5.6/Astra 开始收缓存写费；规则按已核实的模型配置，不推广到未知型号。
// OpenAI 按版本号独立定价(5.4→5.5 也涨价),所以 Codex 切模型必须分档。
export const DEFAULT_PRICING: Record<string, Pricing> = {
  fable: { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 }, // Fable 5(新顶档,Opus 之上)
  opus: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 }, // Opus 4.5/4.6/4.7/4.8 同档
  opusLegacy: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 }, // Opus 4.1/4.0/Claude 3 Opus
  sonnet: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  haiku: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  astra: modernOpenAIPricing(10, 50),
  sol: modernOpenAIPricing(4, 20),
  terra: modernOpenAIPricing(2, 12),
  luna: modernOpenAIPricing(0.2, 1.2),
  gpt55: {
    input: 5, output: 30, cacheWrite: 0, cacheRead: 0.5,
    longContext: [{ aboveInputTokens: 272_000, rates: { input: 10, output: 45, cacheRead: 1 } }]
  },
  gpt54: {
    input: 2.5, output: 15, cacheWrite: 0, cacheRead: 0.25,
    longContext: [{ aboveInputTokens: 272_000, rates: { input: 5, output: 22.5, cacheRead: 0.5 } }]
  },
  gpt54mini: { input: 0.75, output: 4.5, cacheWrite: 0, cacheRead: 0.075 }
};

function modernOpenAIPricing(input: number, output: number): Pricing {
  const rates = (scale: number): Pricing => ({
    input: input * scale, output: output * scale, cacheWrite: input * 1.25 * scale, cacheRead: input * 0.1 * scale,
    longContext: [{ aboveInputTokens: 272_000, rates: {
      input: input * 2 * scale, output: output * 1.5 * scale,
      cacheWrite: input * 2.5 * scale, cacheRead: input * 0.2 * scale
    } }]
  });
  return { ...rates(1), tiers: { priority: rates(2), flex: rates(0.5), batch: rates(0.5) } };
}

const OPENAI_BUILTINS: Record<string, string> = {
  'gpt-6-astra': 'astra', 'gpt-5.6': 'sol', 'gpt-5.6-sol': 'sol',
  'gpt-5.6-terra': 'terra', 'gpt-5.6-luna': 'luna',
  'gpt-5.5': 'gpt55', 'gpt-5.4': 'gpt54', 'gpt-5.4-mini': 'gpt54mini'
};

// ---- 远端价格表(自更新)----
// pricing-updater(主进程)定期拉社区维护的模型价目表后注入;键为模型 id 全名(小写)。
// 查价顺序:远端表精确命中 > 远端表去日期/后缀命中 > 内置分档启发式。厂商发新模型时远端表
// 通常当天更新 → 无需改代码即可按新价计费;真没命中也只是落到该源主力档兜底,不会算崩。
let PRICING_OVERRIDES: Record<string, Pricing> = Object.create(null);
const missingModels = new Set<string>();
/** Prefer published agy variants before falling back to the canonical model's context bands. */
function agyPricing(model: string): Pricing | undefined {
  const exact = normalizeModelId(model);
  const withoutEffort = exact.replace(/-(?:minimal|low|medium|high|xhigh|max|thinking)$/, '');
  const normalizedWithoutEffort = normalizeModelId(withoutEffort);
  const withoutTiered = normalizedWithoutEffort.replace(/-tiered$/, '');
  return PRICING_OVERRIDES[model] ?? PRICING_OVERRIDES[exact]
    ?? PRICING_OVERRIDES[withoutEffort] ?? PRICING_OVERRIDES[normalizedWithoutEffort]
    ?? PRICING_OVERRIDES[withoutTiered] ?? PRICING_OVERRIDES[normalizeModelId(withoutTiered)];
}

export const UNPRICED: Pricing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const missingAgyModels = new Set<string>();

export function hasMissingModelPrices(): boolean { return missingModels.size > 0 || missingAgyModels.size > 0; }

export function setPricingOverrides(map: Record<string, Pricing>): void {
  const next: Record<string, Pricing> = Object.create(null);
  for (const [k, v] of Object.entries(map)) next[k.toLowerCase()] = v;
  PRICING_OVERRIDES = next;
  for (const model of missingAgyModels) {
    if (agyPricing(model)) missingAgyModels.delete(model);
  }
  for (const model of missingModels) {
    if (next[model] || next[normalizeModelId(model)]) missingModels.delete(model);
  }
}

/** 规整模型 id 供查表:去尾部日期戳(-20251001)与方括号变体后缀([1m])。 */
function normalizeModelId(m: string): string {
  return m.replace(/\[[^\]]*\]$/, '').replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
}

/**
 * 按「源 + 模型名」挑单价。摄取时逐条调用 → 用户中途切模型(Opus↔Sonnet、GPT-5.5↔5.4)也按各自单价精准计费。
 * 先查远端自更新表(精确 id),未命中再走内置分档;仍未识别按该源主力档兜底
 * (claude→opus 现价、codex→gpt-5.5;含 codex-auto-review / <synthetic>)。
 */
export function pricingForModel(source: PetSourceId, model: string | null): Pricing {
  const m = (model ?? '').toLowerCase();
  if (source === 'agy') {
    const price = agyPricing(m);
    if (!price && m) missingAgyModels.add(m);
    return price ?? UNPRICED;
  }
  const builtin = source === 'codex' ? DEFAULT_PRICING[OPENAI_BUILTINS[normalizeModelId(m)]] : undefined;
  if (m) {
    const hit = PRICING_OVERRIDES[m] ?? PRICING_OVERRIDES[normalizeModelId(m)];
    if (hit) return hit.rulesVersion === 2 ? hit : { ...builtin, ...hit }; // 仅旧缓存补离线规则，新表缺失的规则不能猜测
  }
  if (source === 'codex') {
    if (builtin) return builtin;
    if (m) missingModels.add(m);
    return DEFAULT_PRICING.gpt55;
  }
  if (m.includes('fable')) return DEFAULT_PRICING.fable;
  if (m.includes('opus-4-1') || m.includes('opus-4-0') || m.includes('opus-4-2025') || m.includes('3-opus'))
    return DEFAULT_PRICING.opusLegacy;
  if (m.includes('haiku')) return DEFAULT_PRICING.haiku;
  if (m.includes('sonnet')) return DEFAULT_PRICING.sonnet;
  return DEFAULT_PRICING.opus; // 含 opus 4.5+ 与默认
}

/** 兼容旧调用(Claude 侧)。 */
export function pricingFor(model: string | null): Pricing {
  return pricingForModel('claude', model);
}

/**
 * 模型展示名(HUD 名字行用):`claude-opus-4-8` → `Opus 4.8`、`claude-haiku-4-5-20251001` → `Haiku 4.5`、
 * `claude-fable-5`(含 `claude-fable-5[1m]` 变体)→ `Fable 5`、
 * `gpt-5.5` → `GPT-5.5`;`<synthetic>` → null(不展示);其余原样。
 */
export function modelLabel(model: string | null): string | null {
  if (!model || model === '<synthetic>') return null;
  const claude = model.match(/^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?/);
  if (claude) {
    const family = `${claude[1][0].toUpperCase()}${claude[1].slice(1)}`;
    // minor 位限 1-2 位数:单版本号模型(claude-fable-5-20260601)的日期戳不当 minor
    return claude[3] && claude[3].length <= 2 ? `${family} ${claude[2]}.${claude[3]}` : `${family} ${claude[2]}`;
  }
  if (/^gpt-/i.test(model)) return `GPT-${model.slice(4)}`; // gpt-5.5 → GPT-5.5(后缀如 -mini 保持原样)
  return model;
}

/** API token 成本，包括缓存读写。订阅额度和实际账单另算。 */
export function costUSD(t: TokenTotals, p: Pricing): number {
  return (t.input * p.input + t.output * p.output + t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead) / 1_000_000;
}

export const COST_WARNING_LABELS = {
  'pending-price': 'The token total includes every model. The cost estimate appears once every request has a known price.',
  'missing-thinking': 'Thinking tokens have a separate rate. The transcript only reports total output.',
  'missing-usage': 'Some token counts were unavailable. Only recorded tokens are included.',
  'unknown-model': 'Model price unavailable; fallback estimate used.',
  'unknown-tier': 'Service tier not recorded; Standard estimate used.',
  'unsupported-tier': 'Service tier price unavailable; Standard estimate used.',
  'missing-cache-write': 'Cache write usage not recorded; estimate may be low.',
  'missing-rate': 'Some token rates are unavailable; estimate may be low.',
  'legacy-cost': 'Includes historical estimates from before the billing fix.'
} as const;
export type CostWarning = keyof typeof COST_WARNING_LABELS;

/** 每笔请求调用，不能拿每天/会话累计输入判断长上下文。 */
export function estimateUsageCost(source: PetSourceId, model: string | null, totals: TokenTotals, billing: BillingContext = {}): {
  cost: number; warnings: CostWarning[];
} {
  const p = pricingForModel(source, model);
  const warnings: CostWarning[] = [];
  const m = normalizeModelId((model ?? '').toLowerCase());
  if (source === 'codex' && !PRICING_OVERRIDES[(model ?? '').toLowerCase()] && !PRICING_OVERRIDES[m] && !OPENAI_BUILTINS[m]) {
    warnings.push('unknown-model');
  }
  if (billing.incompleteUsage) warnings.push('missing-usage');
  if (source === 'agy' && p === UNPRICED) return { cost: 0, warnings: [...warnings, 'pending-price'] };
  let tier = billing.serviceTier?.toLowerCase();
  if (tier === 'fast') tier = 'priority';
  if (source === 'codex' && (!tier || tier === 'auto')) warnings.push('unknown-tier');
  const nonstandard = !!tier && !['auto', 'default', 'standard'].includes(tier);
  const tierPrice = tier ? p.tiers?.[tier] : undefined;
  let selected: Pricing = nonstandard && tierPrice ? tierPrice : p;
  if (nonstandard && !tierPrice) warnings.push('unsupported-tier');
  if ((source === 'codex' || source === 'agy') && p.cacheWrite > 0 && !billing.cacheWriteReported) warnings.push('missing-cache-write');
  const inputTokens = billing.inputTokens ?? totals.input + totals.cacheRead + totals.cacheWrite;
  if (nonstandard && p.longContext?.some(b => inputTokens > b.aboveInputTokens) &&
      !selected.longContext?.some(b => inputTokens > b.aboveInputTokens)) {
    warnings.push('unsupported-tier');
    selected = p; // 未知的长上下文/档位组合，明确降为 Standard 估算
  }
  if (selected.missingRates?.some(k => totals[k] > 0)) warnings.push('missing-rate');
  const band = selected.longContext?.filter(b => inputTokens > b.aboveInputTokens)
    .sort((a, b) => b.aboveInputTokens - a.aboveInputTokens)[0];
  if (band && (['cacheRead', 'cacheWrite'] as const).some(k => totals[k] > 0 && selected[k] > 0 && band.rates[k] == null)) {
    warnings.push('missing-rate');
  }
  const rates = { ...selected, ...band?.rates };
  let cost = costUSD(totals, rates);
  // By default thinking is included in output. Only adjust when a distinct rate was published.
  if (source === 'agy' && totals.output > 0) {
    const reasoning = band?.rates.reasoningOutput ??
      (band?.rates.output !== undefined && selected.reasoningOutput === selected.output ? rates.output : selected.reasoningOutput);
    if (reasoning !== undefined && reasoning !== rates.output) {
      if (billing.thinkingTokens === undefined) warnings.push('missing-thinking');
      else cost += billing.thinkingTokens * (reasoning - rates.output) / 1e6;
    }
  }
  return { cost, warnings: [...new Set(warnings)] };
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheWrite: number;
  /** 缓存读取也计入 API token 成本。 */
  cacheRead: number;
  total: number;
}

/** 按 token 类型拆开的成本($)。 */
export function costBreakdown(t: TokenTotals, p: Pricing): CostBreakdown {
  const input = (t.input * p.input) / 1_000_000;
  const output = (t.output * p.output) / 1_000_000;
  const cacheWrite = (t.cacheWrite * p.cacheWrite) / 1_000_000;
  const cacheRead = (t.cacheRead * p.cacheRead) / 1_000_000;
  return { input, output, cacheWrite, cacheRead, total: input + output + cacheWrite + cacheRead };
}

// ---- 心情(mood = 最近有没有 output;不再用"饱腹值/额度")----
//
// 设计:心情只看"距上次产出(output)多久",不看额度——绕开"每日额度上限"这个本地拿不到的分母,
// 也就不会出现"饱了卡住 token 计算"的问题。
//   · 正在吃(eating):刚有 output 流入(几秒内)→ 播吃的动画(消耗 token = 喂养)。
//   · 开心(happy):近期有产出(默认 30 分钟内)。
//   · 闲(idle):一阵子没产出(30 分钟 ~ 2 天)。
//   · 难过(sad):很久没回来干活(默认 ≥ 2 天没有任何 output)。

export type PetMood = 'eating' | 'happy' | 'idle' | 'sad';

/** 用量来源:Claude Code 或 Codex(各自一只桌宠)。 */
export const PET_SOURCE_LABELS = { claude: 'Claude', codex: 'Codex', agy: 'agy' } as const;
export type PetSourceId = keyof typeof PET_SOURCE_LABELS;

export function petSourceId(value: unknown): PetSourceId {
  return typeof value === 'string' && Object.hasOwn(PET_SOURCE_LABELS, value) ? value as PetSourceId : 'claude';
}

/** 角色的「精灵行 → 状态/心情」映射(右键「动作设置」可改;按角色 id 持久化)。 */
export interface CharacterMapping {
  stateRows: Record<PetState, number>;
  moodRows: Record<PetMood, number>;
}

/** 真实额度(Codex 的 rate_limits;Claude 本地拿不到)。usedPercent 单位为百分数(0..100)。 */
export interface PetQuota {
  usedPercent: number; // 较短窗口已用%;只有一个窗口时就是该窗口
  windowMinutes: number; // 窗口分钟(300=5h,10080=周)
  resetsAt: number | null; // 该窗口重置(epoch 秒)
  secondaryPercent?: number; // 第二个(通常更长)窗口已用%
  secondaryWindowMinutes?: number;
  secondaryResetsAt?: number | null;
  planType?: string | null;
  /** Codex 限额池。`codex` 是通用额度；`codex_*` 可能是某个模型的独立额度。 */
  limitId?: string | null;
}

export interface PetQuotaWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
}

/** 把兼容旧 IPC 结构的主/次字段展开成窗口列表。 */
export function quotaWindows(quota: PetQuota): PetQuotaWindow[] {
  const windows: PetQuotaWindow[] = [
    {
      usedPercent: quota.usedPercent,
      windowMinutes: quota.windowMinutes,
      resetsAt: quota.resetsAt
    }
  ];
  if (quota.secondaryPercent != null) {
    windows.push({
      usedPercent: quota.secondaryPercent,
      windowMinutes: quota.secondaryWindowMinutes ?? 0,
      resetsAt: quota.secondaryResetsAt ?? null
    });
  }
  return windows.sort((a, b) => {
    const am = a.windowMinutes > 0 ? a.windowMinutes : Number.POSITIVE_INFINITY;
    const bm = b.windowMinutes > 0 ? b.windowMinutes : Number.POSITIVE_INFINITY;
    return am - bm;
  });
}

/**
 * Codex 的 rolling rate-limit 事件可能只更新一个窗口。相同额度池、相同计划下按窗口合并，
 * 但不保留已在新事件时间之前重置的旧窗口；切计划/额度池时直接采用新快照，避免展示过期 quota。
 */
export function mergeQuotaSnapshots(current: PetQuota, next: PetQuota, nextTs: string): PetQuota {
  if (current.limitId && next.limitId && current.limitId !== next.limitId) return next;
  if (current.planType && next.planType && current.planType !== next.planType) return next;

  const observedSec = Date.parse(nextTs) / 1000;
  const windows = new Map<number, PetQuotaWindow>();
  for (const window of quotaWindows(current)) {
    const expired = Number.isFinite(observedSec) && window.resetsAt != null && window.resetsAt <= observedSec;
    if (!expired) windows.set(window.windowMinutes, window);
  }
  for (const window of quotaWindows(next)) windows.set(window.windowMinutes, window);
  const [primary, secondary] = Array.from(windows.values())
    .sort((a, b) => {
      const am = a.windowMinutes > 0 ? a.windowMinutes : Number.POSITIVE_INFINITY;
      const bm = b.windowMinutes > 0 ? b.windowMinutes : Number.POSITIVE_INFINITY;
      return am - bm;
    })
    .slice(0, 2);

  return {
    usedPercent: primary.usedPercent,
    windowMinutes: primary.windowMinutes,
    resetsAt: primary.resetsAt,
    secondaryPercent: secondary?.usedPercent,
    secondaryWindowMinutes: secondary?.windowMinutes,
    secondaryResetsAt: secondary?.resetsAt ?? null,
    planType: next.planType ?? current.planType ?? null,
    limitId: next.limitId ?? current.limitId ?? null
  };
}

/** 刚喂过多久内算"正在吃"(应 > 摄取 tick,使连续产出时持续显示吃)。 */
export const PET_EAT_WINDOW_MS = 3000;

/** 距上次产出在此之内 = 开心(默认 10 分钟;太长会让 idle 行——如 clawd 的耳机——几乎永远轮不到)。 */
export const MOOD_HAPPY_WITHIN_MS = 10 * 60_000;
/** 距上次产出超过此值 = 难过(默认 2 天)。 */
export const MOOD_SAD_AFTER_MS = 48 * 60 * 60_000;

export interface MoodThresholds {
  happyWithinMs: number;
  sadAfterMs: number;
}
export const DEFAULT_MOOD_THRESHOLDS: MoodThresholds = {
  happyWithinMs: MOOD_HAPPY_WITHIN_MS,
  sadAfterMs: MOOD_SAD_AFTER_MS
};

/**
 * 心情:正在吃 > 开心(近期有产出)> 闲(一阵没产出)> 难过(很久没产出)。
 * @param lastOutputMs 上次有 output 的时刻(ms);null = 没有任何产出记录。
 */
export function moodFromActivity(
  lastOutputMs: number | null,
  now: number,
  eating: boolean,
  th: MoodThresholds = DEFAULT_MOOD_THRESHOLDS
): PetMood {
  if (eating) return 'eating';
  if (lastOutputMs == null) return 'idle'; // 没产出记录 → 中性闲着
  const gap = now - lastOutputMs;
  if (gap < th.happyWithinMs) return 'happy'; // 含刚产出(gap≈0)
  if (gap < th.sadAfterMs) return 'idle';
  return 'sad';
}

/** "正在吃"判定:最近有 output 流入即吃。now 注入,确定性。 */
export class EatingTracker {
  private lastFedAt = -Infinity;
  constructor(private readonly windowMs = PET_EAT_WINDOW_MS) {}
  fed(now: number): void {
    this.lastFedAt = now;
  }
  isEating(now: number): boolean {
    return now - this.lastFedAt < this.windowMs;
  }
}

// ---- 累积账本(今日 + 历史,自 pet 起算)----

export interface PendingAgyCost {
  day: string;
  totals: TokenTotals;
  billing?: BillingContext;
  origin?: { file: string; step: number };
}
export interface UsageLedgerState {
  /** 首次使用 pet 的基线日期(YYYY-MM-DD)。 */
  petStartDate: string;
  /** 只计 ts 不早于此刻(epoch ms)的用量。新账本 = 首次启动当天本地 0 点:装上之前当天已用的也算进今日,
   *  更早的历史不回算。旧账本无此字段 = 不过滤(它们的基线 cursor 已经挡住了历史)。 */
  countFromMs?: number;
  /** 会话文件 → 已计入的字节偏移(增量摄取用)。 */
  cursors: Record<string, number>;
  /** Rewritten agy transcripts can contain previously seen steps, even after a restart. */
  agyTranscripts?: Record<string, { signature: string; steps: number[] }>;
  /** Retain only the billing fields needed to price unresolved requests exactly once. */
  pendingAgyCosts?: Record<string, PendingAgyCost[]>;
  /** 自 pet 起的总计。 */
  allTime: TokenTotals;
  /** 按天分桶。 */
  byDay: Record<string, TokenTotals>;
  /** 最近一次有 output 的时间戳(ISO);驱动心情。含基线前的历史(只取时间,不计 token)。 */
  lastOutputTs: string | null;
  /** 已计入的 usage 去重键(message.id / requestId);防同一 message 多行 usage 重复累加。限长保留最近若干。 */
  countedIds: string[];
  /** 最近一次真实额度(Codex);取最新 ts 那条。Claude 恒为 null。 */
  lastQuota?: PetQuota | null;
  lastQuotaTs?: string | null;
  /** 累计成本($)。摄取时**逐条按当时模型单价**算好再累加(切模型也准);旧账本迁移按源默认价折算一次。 */
  allTimeCostUSD?: number;
  byDayCost?: Record<string, number>;
  /** 文件 → 最近声明的模型(Codex turn_context;跨 tick 持久,后续 token_count 按此计价)。 */
  fileModels?: Record<string, string>;
  fileServiceTiers?: Record<string, string>;
  costAlgorithmVersion?: number;
  costWarningsByDay?: Record<string, CostWarning[]>;
  /** 最近一笔用量的模型(按 ts 取最新;HUD 名字行展示「Claude · Opus 4.8」用)。 */
  lastModel?: string | null;
  lastModelTs?: string | null;
  /** 已迁移到按 limit_id 选择通用 Codex quota 的账本格式。 */
  quotaLimitAware?: boolean;
  /** 迁移标记:引入 sub-agent 转录扫描时,现存 subagents/*.jsonl 已按当前大小打过基线(只计此后增量)。 */
  subagentsBaselined?: boolean;
  /** 迁移标记:扫描扩到 subagents/ 整棵子树(含 workflows 下的嵌套 agent 转录)后,新列出的文件已按当前大小打过基线。 */
  subagentsWorkflowsBaselined?: boolean;
}

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: string;
  remaining_fraction: number | null;
  remaining_amount: number | null;
  reset_time: string | null;
  disabled: boolean;
}
export interface AgyQuotaGroup {
  name: string;
  buckets: AgyQuotaBucket[];
}
export interface AgyQuotaSnapshot {
  checkedAt: number;
  groups: AgyQuotaGroup[];
}
export interface AgyQuotaView {
  status: 'loading' | 'ready' | 'unavailable';
  lastReport: AgyQuotaSnapshot | null;
}

/** 推给渲染层的消耗快照(账本数字 + 实时心情)。 */
export interface PetUsageSnapshot {
  today: TokenTotals;
  allTime: TokenTotals;
  todayCostUSD: number;
  allTimeCostUSD: number;
  mood: PetMood;
  /** 上次有 output 的时刻(ISO);null = 暂无记录。用于"距上次产出多久 / 心情"。 */
  lastOutputTs: string | null;
  petStartDate: string;
  /** 用量来源(claude / codex);渲染层据此过滤到对应那只宠物。 */
  source: PetSourceId;
  /** 真实额度(仅 Codex 有;Claude 为 null)。 */
  quota: PetQuota | null;
  agyQuota?: AgyQuotaView;
  /** 是否展示美元成本(该源有单价才 true;Codex 单价未定 → false,改看 token/额度)。 */
  showCost: boolean;
  /** 最近一笔用量的模型(原始 id;渲染层用 modelLabel 美化;null = 暂未知)。 */
  lastModel: string | null;
  costWarnings?: CostWarning[];
  allTimePricePending?: boolean;
}

export function emptyLedger(startDate: string): UsageLedgerState {
  return {
    petStartDate: startDate,
    cursors: {},
    allTime: emptyTotals(),
    byDay: {},
    lastOutputTs: null,
    countedIds: [],
    lastQuota: null,
    lastQuotaTs: null,
    allTimeCostUSD: 0,
    byDayCost: {},
    fileModels: {},
    fileServiceTiers: {},
    costAlgorithmVersion: 2,
    costWarningsByDay: {},
    lastModel: null,
    lastModelTs: null,
    quotaLimitAware: true,
    subagentsBaselined: true, // 新账本:基线本来就覆盖所有现存文件(含 subagents 整棵子树)
    subagentsWorkflowsBaselined: true
  };
}

/** 把一笔用量计入账本(总计 + 当天桶 + 成本 + 维护 lastOutputTs)。cost 已按该笔的模型单价算好。就地修改。 */
export function applyUsage(
  ledger: UsageLedgerState,
  totals: TokenTotals,
  day: string,
  ts?: string | null,
  cost = 0
): void {
  ledger.allTime = addTotals(ledger.allTime, totals);
  ledger.byDay[day] = addTotals(ledger.byDay[day] ?? emptyTotals(), totals);
  ledger.allTimeCostUSD = (ledger.allTimeCostUSD ?? 0) + cost;
  if (!ledger.byDayCost) ledger.byDayCost = {};
  ledger.byDayCost[day] = (ledger.byDayCost[day] ?? 0) + cost;
  if (totals.output > 0 && ts && (!ledger.lastOutputTs || ts > ledger.lastOutputTs)) {
    ledger.lastOutputTs = ts; // ISO UTC 字典序=时间序;取最大
  }
}
