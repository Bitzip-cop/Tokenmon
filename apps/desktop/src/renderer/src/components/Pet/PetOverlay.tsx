// 桌面悬浮宠物(独立置顶窗 #pet-overlay)。透明背景;只有看得见的部分接鼠标(其余穿透),按住宠物可拖动。
// 跟随真实 Claude Code 活动 + 心情(按最近产出);底部一条极简 HUD(心情 + 今日产出成本)。
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { PetSprite } from './PetSprite';
import { inRect, inUnion, spriteHit } from './hit-test';
import { petPanelSpace } from '@shared/constants';
import { AgyQuota } from './AgyQuota';
import { MoodIcon } from './MoodIcon';
import { COST_WARNING_LABELS, modelLabel, quotaWindowLabel, quotaWindows } from '@shared/pet-usage';
import { makeConfig, BUNDLED_SPRITES, DEFAULT_CHARACTER, SOURCE_LABEL } from './pets';
import type { PetState } from '@shared/types/pet';
import type { PetUsageSnapshot, PetSourceId, CharacterMapping, PetQuota } from '@shared/pet-usage';
import { useIpcEvent } from '../../hooks/use-ipc-event';
import './Pet.css';

/** hover 面板底部的数据范围小字:只统计本地会话 jsonl;App/网页聊天在云端、本地无落地,原理上看不到。 */
const SOURCE_NOTE: Record<PetSourceId, { text: string; title: string }> = {
  claude: {
    text: 'Local Claude Code sessions only',
    title: 'Counts session logs under ~/.claude/projects (CLI & desktop-app Code). Chat in the Claude app / claude.ai never lands locally, so it cannot be counted.'
  },
  agy: {
    text: 'Local Antigravity CLI sessions',
    title: 'Recorded steps in the local agy transcript. Costs use public API token rates.'
  },
  codex: {
    text: 'Local Codex CLI sessions only',
    title: 'Counts session logs under ~/.codex/sessions. ChatGPT app / web usage never lands locally, so it cannot be counted.'
  }
};

function fmtCost(n: number): string {
  return '$' + (n < 1 ? n.toFixed(3) : n.toFixed(2));
}
function fmtEstimate(usd: number, pending = false): string {
  if (!pending) return '≈' + fmtCost(usd);
  return usd > 0 ? fmtCost(usd) + ' + pending' : 'Price pending';
}
function fmtTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}
function fmtPct(p: number): string {
  return (p < 10 ? p.toFixed(1) : String(Math.round(p))) + '%';
}
function fmtResetRelative(sec: number | null | undefined): string {
  if (!sec) return '';
  const ms = sec * 1000 - Date.now();
  if (ms <= 0) return 'resets soon';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `resets in ${h}h${m}m` : `resets in ${m}m`;
}
/** reset 是 epoch 秒；按用户本机时区显示紧凑的绝对日期时间。 */
function fmtResetDateTime(sec: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(sec * 1000));
}
function quotaResetWindows(quota: PetQuota) {
  return quotaWindows(quota).filter(
    (window): window is typeof window & { resetsAt: number } =>
      typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0
  );
}
function fmtQuota(quota: PetQuota): string {
  const windows = quotaWindows(quota);
  const fiveHour = windows.find((w) => w.windowMinutes === 300);
  const weekly = windows.find((w) => w.windowMinutes === 10080);
  if (fiveHour || weekly) {
    return `5h ${fiveHour ? fmtPct(fiveHour.usedPercent) : '—'} · wk ${weekly ? fmtPct(weekly.usedPercent) : '—'}`;
  }
  return windows.map((w) => `${quotaWindowLabel(w.windowMinutes)} ${fmtPct(w.usedPercent)}`).join(' · ');
}
function fmtQuotaReset(quota: PetQuota): string {
  return quotaResetWindows(quota)
    .map((w) => `${quotaWindowLabel(w.windowMinutes)} ${fmtResetRelative(w.resetsAt)}`)
    .join(' · ');
}

export function PetOverlay({ scale = 0.55, source = 'claude' }: { scale?: number; source?: PetSourceId }): JSX.Element {
  const [state, setState] = useState<PetState>('idle');
  const [usage, setUsage] = useState<PetUsageSnapshot | null>(null);
  const [characterId, setCharacterId] = useState<string | null>(null);
  const id = characterId ?? DEFAULT_CHARACTER[source];
  const [diskSprite, setDiskSprite] = useState<string | null>(null);
  const [mapping, setMapping] = useState<CharacterMapping | null>(null);
  // 内置形象用打包资源;其余(导入到 ~/.codex/pets 的)向主进程取 data URL 显示。
  useEffect(() => {
    if (BUNDLED_SPRITES[id]) {
      setDiskSprite(null);
      return;
    }
    let alive = true;
    void window.tokenmon.invoke('pet:character-sprite', { id }).then((r) => {
      if (alive) setDiskSprite(r.dataUrl);
    });
    return () => {
      alive = false;
    };
  }, [id]);
  // 该角色的「行→状态/心情」映射(「动作设置」存的;无则用默认)。
  useEffect(() => {
    void window.tokenmon.invoke('pet:get-mapping', { id }).then((r) => setMapping(r.mapping));
  }, [id]);
  const spriteUrl = BUNDLED_SPRITES[id] ?? diskSprite ?? BUNDLED_SPRITES[DEFAULT_CHARACTER[source]];
  const config = useMemo(() => makeConfig(id, spriteUrl, mapping), [id, spriteUrl, mapping]);
  const label = SOURCE_LABEL[source];
  const currentModel = modelLabel(usage?.lastModel ?? null);
  const resetWindows = usage?.quota ? quotaResetWindows(usage.quota) : [];

  useEffect(() => {
    void window.tokenmon.invoke('pet:watch', { source });
    return () => {
      void window.tokenmon.invoke('pet:unwatch', {});
    };
  }, [source]);

  // 载入持久化的形象选择(右键「更换形象」保存过的)。
  useEffect(() => {
    void window.tokenmon.invoke('pet:get-character', { source }).then((r) => setCharacterId(r.characterId));
  }, [source]);

  useIpcEvent('pet:state', (p) => {
    if (p.source === source) setState(p.state);
  });
  useIpcEvent('pet:usage', (u) => {
    if (u.source === source) setUsage(u);
  });
  // 右键菜单选了新形象 → 切换并持久化(菜单只发给被右键的那个窗口)。
  useIpcEvent('pet:set-character', (p) => {
    setCharacterId(p.characterId);
    void window.tokenmon.invoke('pet:save-character', { source, characterId: p.characterId });
  });
  // 右键「动作设置」→ 为这只桌宠的当前角色开设置窗口。
  useIpcEvent('pet:tune-request', () => {
    void window.tokenmon.invoke('pet:open-tune', { source, id });
  });
  // 该角色映射被改 → 重载,使桌宠立即用新映射。
  useIpcEvent('pet:mapping-changed', (p) => {
    if (p.id === id) void window.tokenmon.invoke('pet:get-mapping', { id }).then((r) => setMapping(r.mapping));
  });

  // ---- 鼠标:命中可见内容才接鼠标(其余穿透)、hover 展开面板、按住拖动 ----
  const bodyRef = useRef<HTMLDivElement>(null);
  const petRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLDivElement>(null);
  const hudRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [dragging, setDragging] = useState(false);
  // 事件回调里读最新值用 ref(state 只驱动渲染)。
  const hoverRef = useRef(false);
  const draggingRef = useRef(false);
  const interactiveRef = useRef(false);
  // 身体上下各剩多少屏幕空间(主进程推);首包前默认朝下展开。
  const [room, setRoom] = useState({ above: 0, below: Infinity });
  useIpcEvent('pet:room', setRoom);

  /** 光标 (x, y) 是否落在「看得见的东西」上。面板开着时宠物 + 面板的外接矩形都算(含两者间的缝)。 */
  const hitTest = (x: number, y: number): boolean => {
    const canvas = petRef.current?.querySelector('canvas') ?? null;
    if (hoverRef.current && !draggingRef.current && moreRef.current) {
      return inUnion([canvas, nameRef.current, hudRef.current, moreRef.current], x, y);
    }
    return inRect(nameRef.current, x, y) || inRect(hudRef.current, x, y) || spriteHit(canvas, x, y);
  };
  /** 接不接鼠标 = hover 或拖动中;只在变化时通知主进程。 */
  const syncInteractive = (): void => {
    const on = hoverRef.current || draggingRef.current;
    if (on === interactiveRef.current) return;
    interactiveRef.current = on;
    void window.tokenmon.invoke('pet:set-interactive', { interactive: on });
  };
  const setHovering = (h: boolean): void => {
    if (h !== hoverRef.current) {
      hoverRef.current = h;
      setHover(h);
    }
    syncInteractive();
  };
  const endDrag = (x?: number, y?: number): void => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    void window.tokenmon.invoke('pet:drag', { phase: 'end' });
    // 松手处可能已不在宠物上(拖到屏幕边被夹住时光标会滑出去)→ 按松手位置重判。
    setHovering(x !== undefined && y !== undefined && hitTest(x, y));
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    // 只认左键按在看得见的地方;ctrl+单击在 macOS 是右键菜单,不拖。
    if (e.button !== 0 || e.ctrlKey || !hoverRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setDragging(true);
    syncInteractive();
    void window.tokenmon.invoke('pet:drag', { phase: 'start' });
  };

  useEffect(() => {
    // 穿透状态下 mousemove 由主进程 forward 过来,照样能判断光标是否移到了宠物上。
    const onMove = (e: MouseEvent): void => {
      if (!draggingRef.current) setHovering(hitTest(e.clientX, e.clientY));
    };
    const onLeave = (): void => {
      if (!draggingRef.current) setHovering(false);
    };
    const onBlur = (): void => endDrag();
    document.addEventListener('mousemove', onMove);
    document.documentElement.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.documentElement.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('blur', onBlur);
    };
  }, []); // 回调只读 ref,挂一次即可

  // 身体(精灵 + 名字 + HUD)在窗口内的纵向范围 → 主进程据此夹屏(HUD 出现/换行等尺寸变化时重报)。
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      void window.tokenmon.invoke('pet:body', { top: Math.round(r.top), bottom: Math.round(r.bottom) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 面板朝哪边展开:下方放得下就朝下,否则朝空间大的一边(贴屏幕底边时朝上)。
  const panelH = moreRef.current?.offsetHeight ?? 0;
  const panelDir = room.below >= panelH + 8 || room.below >= room.above ? 'down' : 'up';
  const open = hover && !dragging;
  const todayPending = usage?.costWarnings?.includes('pending-price');

  return (
    <div
      className="petoverlay"
      onPointerDown={onPointerDown}
      onPointerUp={(e) => endDrag(e.clientX, e.clientY)}
      onPointerCancel={() => endDrag()}
    >
      <div className="petoverlay__body" ref={bodyRef} style={{ top: petPanelSpace(source) }}>
        <div className="petoverlay__pet" ref={petRef}>
          <PetSprite config={config} state={state} mood={usage?.mood} scale={scale} />
        </div>
        {/* agent 名 + 当前模型(最近一笔用量的)一行在上;消耗数据单独一条在下;hover 再展开「今日用量」。 */}
        <div className="petoverlay__name" ref={nameRef}>
          {label}
          {currentModel && <span className="petoverlay__modelTag"> · {currentModel}</span>}
        </div>
        {usage && (
          <div className="petoverlay__hud" ref={hudRef}>
            <MoodIcon mood={usage.mood} />
            {usage.showCost && (
              <span title="API token estimate including cache reads and writes; not a subscription bill. Hover for details.">
                🍽 {fmtEstimate(usage.todayCostUSD, todayPending)}
              </span>
            )}
          </div>
        )}
        {usage && (
          <div className={`petoverlay__more petoverlay__more--${panelDir}${open ? ' is-open' : ''}`} ref={moreRef}>
            <div className="petoverlay__moreHead">Today</div>
            <div className="petoverlay__moreRow">
              <span>↓ Output</span>
              <span>{fmtTokens(usage.today.output)}</span>
            </div>
            <div className="petoverlay__moreRow">
              <span>↑ Input</span>
              <span>{fmtTokens(usage.today.input)}</span>
            </div>
            <div className="petoverlay__moreRow">
              <span>⟳ Cache</span>
              {/* 只在记录到缓存写入时显示写入 token 数 */}
              <span>
                {usage.today.cacheWrite > 0 ? `w ${fmtTokens(usage.today.cacheWrite)} · ` : ''}r{' '}
                {fmtTokens(usage.today.cacheRead)}
              </span>
            </div>
            {usage.showCost && (
              <div className="petoverlay__moreRow">
                <span>≈ Cost</span>
                <span>{todayPending ? fmtEstimate(usage.todayCostUSD, true) : fmtCost(usage.todayCostUSD)}</span>
              </div>
            )}
            {source === 'agy' && (
              <div className="petoverlay__moreRow" title={`Since ${usage.petStartDate} · Input ${usage.allTime.input} · Output ${usage.allTime.output} · Cache read ${usage.allTime.cacheRead} · Cache write ${usage.allTime.cacheWrite}`}>
                <span>All time</span>
                <span>{fmtTokens(Object.values(usage.allTime).reduce((sum, n) => sum + n, 0))} tok · {fmtEstimate(usage.allTimeCostUSD, usage.allTimePricePending)}</span>
              </div>
            )}
            {source === 'agy' && <AgyQuota view={usage.agyQuota} />}
            {usage.quota && (
              <div className="petoverlay__moreRow">
                <span>⏳ Quota</span>
                <span className="petoverlay__quota">{fmtQuota(usage.quota)}</span>
              </div>
            )}
            {usage.quota && resetWindows.length > 0 && (
              <div className="petoverlay__moreRow petoverlay__moreRow--reset" title={fmtQuotaReset(usage.quota)}>
                <span>↻ Reset</span>
                <span className="petoverlay__quota petoverlay__resetValues">
                  {resetWindows.map((window) => (
                    <span key={window.windowMinutes}>
                      {quotaWindowLabel(window.windowMinutes)} {fmtResetDateTime(window.resetsAt)}
                    </span>
                  ))}
                </span>
              </div>
            )}
            {usage.showCost && (
              <div className="petoverlay__moreNote" title={(usage.costWarnings ?? []).map(w => COST_WARNING_LABELS[w]).join(' ')}>
                API token estimate · includes cache
                {(usage.costWarnings?.length ?? 0) > 0 && <span> · ⚠ assumptions</span>}
              </div>
            )}
            <div className="petoverlay__moreNote" title={SOURCE_NOTE[source].title}>
              {SOURCE_NOTE[source].text}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
