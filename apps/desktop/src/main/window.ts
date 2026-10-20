// 桌宠悬浮窗创建(Pet 版:旧主窗口 createMainWindow 已随画布/工作台移出,见 docs/legacy-canvas-ui.md)。
import { app, BrowserWindow, screen, Menu, clipboard, dialog, type Rectangle } from 'electron';
import { join } from 'node:path';
import type { PetSourceId } from '@shared/pet-usage';
import { PET_PANEL_SPACE } from '@shared/constants';
import { listCharacters, parsePetId, importCharacter } from './pet/characters';
import { bodyRectOnScreen, clampPetWindow, roomAroundBody, type BodySpan } from './pet/placement';

/** 从剪贴板读 codex-pets 下载指令 → 确认 → 下载新形象 → 把这只桌宠换成它。 */
async function importFromClipboard(win: BrowserWindow): Promise<void> {
  const text = clipboard.readText().trim();
  const id = parsePetId(text);
  if (!id) {
    await dialog.showMessageBox(win, {
      type: 'warning',
      message: 'No valid codex-pets command in clipboard',
      detail: 'Copy an install command from the codex-pets site first (e.g. "npx codex-pets add <name>"), then click Import again.'
    });
    return;
  }
  const confirm = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Download', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: `Download character "${id}"?`,
    detail: `From clipboard: ${text}`
  });
  if (confirm.response !== 0) return;
  const r = await importCharacter(id);
  if (r.ok) {
    win.webContents.send('pet:set-character', { characterId: r.id }); // 这只桌宠直接换成新形象
    await dialog.showMessageBox(win, {
      type: 'info',
      message: `Imported "${r.name ?? r.id}"`,
      detail: 'This pet now uses the new character. Right-click → Change Character to switch again.'
    });
  } else {
    await dialog.showMessageBox(win, { type: 'error', message: 'Import failed', detail: r.error ?? 'Unknown error' });
  }
}

const PRELOAD = join(__dirname, '../preload/index.js');

/**
 * 桌宠悬浮窗:透明、无边框、置顶、跨 Space/全屏、不进 Dock。
 * 载渲染层的 #pet-overlay 路由。窗口小、贴右下角。
 *
 * 鼠标:默认整窗穿透(setIgnoreMouseEvents + forward,仍收得到 mousemove);渲染层按光标是否落在
 * 可见内容(精灵不透明像素/名字/HUD/展开的面板)上切换 pet:set-interactive → 透明处点得到下面的窗口。
 * 拖动:自绘(pet:drag),不用 -webkit-app-region —— 原生拖动在 macOS 上会把窗口顶边卡在菜单栏下,
 * 且拖动区会吞掉鼠标、和穿透打架。
 */
// 桌宠尺寸由一个 scale 统一驱动(窗口 + 精灵都用它,免得各调各的对不上)。
// 默认 0.55(比旧版 0.9 小约 40%);`TOKENMON_PET_SCALE` 可调(0.3~1.2)。
const FRAME_W = 192;
const FRAME_H = 208;
const PET_SCALE = Math.min(1.2, Math.max(0.3, Number(process.env.TOKENMON_PET_SCALE) || 0.55));
const OVERLAY_W = Math.max(Math.round(FRAME_W * PET_SCALE) + 28, 212); // 精灵宽 + 边距,且容得下 hover 面板最宽行(英文 Cache/Quota ≈17 字符值,免截断)
/** 身体(精灵 + 名字 + HUD)高度的估计值;渲染层量到真实值后经 pet:body 上报覆盖。 */
const BODY_H_EST = Math.round(FRAME_H * PET_SCALE) + 42;
/** 窗口 = 上方面板区 + 身体 + 下方面板区,**固定**不 resize(macOS 上 transparent 窗口 resize 会丢透明、露白底)。
 *  面板区平时透明且穿透;hover 时面板按屏幕剩余空间朝下或朝上展开 → 宠物可以贴屏幕底边放。 */
const OVERLAY_H = PET_PANEL_SPACE * 2 + BODY_H_EST;
const OVERLAY_GAP = 12; // 多只宠物并排时的间距
const DRAG_TICK_MS = 8; // 自绘拖动时读光标的间隔(~120Hz,ProMotion 屏上也跟手)
const PET_SOURCE_LABELS: Record<PetSourceId, string> = { claude: 'Claude', codex: 'Codex' };

/** 桌宠窗的鼠标/拖动/摆放控制(按 webContents.id 索引,供 IPC 处理器找到发请求的那只窗)。 */
export interface PetOverlayControl {
  setInteractive(interactive: boolean): void;
  dragStart(): void;
  dragEnd(): void;
  setBody(top: number, bottom: number): void;
}
const overlayControls = new Map<number, PetOverlayControl>();
export function petOverlayControl(webContentsId: number): PetOverlayControl | undefined {
  return overlayControls.get(webContentsId);
}

export function createPetOverlay(source: PetSourceId = 'claude', index = 0): BrowserWindow {
  const win = new BrowserWindow({
    width: OVERLAY_W,
    height: OVERLAY_H, // 固定为「上下面板区 + 身体」高度,从不 resize(避免 macOS 透明窗 resize 丢透明)
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    enableLargerThanScreen: true, // 允许窗口(透明面板区)悬到菜单栏/屏幕外;否则 macOS 把窗口顶边夹在菜单栏下
    acceptFirstMouse: true, // 别的 app 在前台时,第一下按住宠物就能拖(否则第一下只用来激活窗口)
    backgroundColor: '#00000000',
    webPreferences: {
      preload: PRELOAD,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // 浮在所有窗口(含全屏 app)之上,并跟随所有 Space。
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // 默认整窗穿透;forward 让渲染层仍收到 mousemove,好判断光标是否移到了可见内容上。
  win.setIgnoreMouseEvents(true, { forward: true });

  // 右键 → 原生菜单(不会被透明小窗裁切):「更换形象」子菜单。选中即通知本窗口切换(渲染层再持久化)。
  win.webContents.on('context-menu', () => {
    const menu = Menu.buildFromTemplate([
      {
        label: 'Change Character',
        submenu: [
          ...listCharacters().map((c) => ({
            label: c.name,
            click: () => win.webContents.send('pet:set-character', { characterId: c.id })
          })),
          { type: 'separator' as const },
          { label: 'Import from Clipboard…', click: () => void importFromClipboard(win) }
        ]
      },
      // 动作设置:让被右键的桌宠把自己当前角色 id 报上来,再开设置窗口(渲染层知道自己的 source/角色)。
      { label: 'Action Mapping…', click: () => win.webContents.send('pet:tune-request', {}) },
      { type: 'separator' as const },
      { label: `Close ${PET_SOURCE_LABELS[source]} pet`, click: () => win.close() },
      // 无 Dock/菜单栏(贴全屏的副作用),右键和托盘是仅有的退出口。
      { label: 'Quit Tokenmon', click: () => app.quit() }
    ]);
    menu.popup({ window: win });
  });

  // 身体在窗口内的纵向范围:先用估计值,渲染层量到真实值后(pet:body)覆盖。
  let body: BodySpan = { top: PET_PANEL_SPACE, bottom: PET_PANEL_SPACE + BODY_H_EST };
  const workAreaAt = (x: number, y: number): Rectangle =>
    screen.getDisplayMatching(bodyRectOnScreen(x, y, OVERLAY_W, body)).workArea;
  /** 把窗口挪到 (x, y),按身体所在显示器的工作区夹紧(只要身体在屏内,面板区可悬出屏外)。 */
  const place = (x: number, y: number): void => {
    if (win.isDestroyed()) return;
    const p = clampPetWindow(x, y, OVERLAY_W, body, workAreaAt(x, y));
    const [cx, cy] = win.getPosition();
    if (p.x !== cx || p.y !== cy) win.setPosition(p.x, p.y);
  };
  /** 告诉渲染层身体上下各剩多少屏幕空间 → hover 面板朝哪边展开。 */
  const sendRoom = (): void => {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    win.webContents.send('pet:room', roomAroundBody(y, body, workAreaAt(x, y)));
  };
  const replace = (): void => {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    place(x, y);
    sendRoom();
  };

  // 默认贴右下角(主显示器工作区内,身体底边离工作区底 24px);多只宠物按 index 从右往左排。
  const { workArea } = screen.getPrimaryDisplay();
  win.setPosition(
    workArea.x + workArea.width - 24 - (index + 1) * OVERLAY_W - index * OVERLAY_GAP,
    workArea.y + workArea.height - 24 - body.bottom
  );

  // 自绘拖动:按下时记光标相对窗口的偏移,之后定时读光标挪窗,边走边夹在屏内(不会拖丢、也不会拖完再弹回)。
  let dragTimer: ReturnType<typeof setInterval> | null = null;
  const dragEnd = (): void => {
    if (!dragTimer) return;
    clearInterval(dragTimer);
    dragTimer = null;
    sendRoom();
  };
  const dragStart = (): void => {
    dragEnd();
    if (win.isDestroyed()) return;
    const [wx, wy] = win.getPosition();
    const c = screen.getCursorScreenPoint();
    const dx = c.x - wx;
    const dy = c.y - wy;
    dragTimer = setInterval(() => {
      if (win.isDestroyed()) return dragEnd();
      const p = screen.getCursorScreenPoint();
      place(p.x - dx, p.y - dy);
    }, DRAG_TICK_MS);
  };
  // 兜底:渲染层万一没收到松开(失焦/渲染进程挂了),别让窗口一直粘着光标。
  win.on('blur', dragEnd);
  win.webContents.on('render-process-gone', dragEnd);

  // 外部挪动(显示器拔插、系统整理窗口等)后夹回屏内:**停止移动后**才夹(debounce);自绘拖动时 place 已边走边夹。
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  win.on('moved', () => {
    if (dragTimer) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(replace, 220);
  });
  // 工作区变化(Dock 大小/位置、显示器增减、分辨率)→ 重新夹,贴底的宠物不会被 Dock 盖住。
  screen.on('display-metrics-changed', replace);
  screen.on('display-removed', replace);

  const wcId = win.webContents.id;
  overlayControls.set(wcId, {
    setInteractive: (interactive) => {
      if (!win.isDestroyed()) win.setIgnoreMouseEvents(!interactive, { forward: true });
    },
    dragStart,
    dragEnd,
    setBody: (top, bottom) => {
      if (!(Number.isFinite(top) && Number.isFinite(bottom) && top >= 0 && bottom > top && bottom <= OVERLAY_H)) return;
      body = { top, bottom };
      replace();
    }
  });
  win.on('closed', () => {
    if (dragTimer) clearInterval(dragTimer);
    if (settleTimer) clearTimeout(settleTimer);
    screen.off('display-metrics-changed', replace);
    screen.off('display-removed', replace);
    overlayControls.delete(wcId);
  });

  win.on('ready-to-show', () => {
    win.show();
    sendRoom();
  });
  loadRoute(win, `pet-overlay?scale=${PET_SCALE}&source=${source}`); // scale + 来源传给渲染层
  return win;
}

/** 「动作设置」窗口(普通不透明小窗):为某角色配置 行→状态/心情 映射。每角色单实例。 */
const tuneWindows = new Map<string, BrowserWindow>();
export function createTuneWindow(source: PetSourceId, id: string): BrowserWindow {
  const existing = tuneWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.focus();
    return existing;
  }
  const win = new BrowserWindow({
    width: 440,
    height: 540,
    show: false,
    title: `Actions · ${id}`,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#0b0d12',
    webPreferences: { preload: PRELOAD, sandbox: false, contextIsolation: true, nodeIntegration: false }
  });
  tuneWindows.set(id, win);
  win.on('closed', () => tuneWindows.delete(id));
  win.on('ready-to-show', () => win.show());
  loadRoute(win, `pet-tune?source=${source}&id=${encodeURIComponent(id)}`);
  return win;
}

/** 把渲染层载到某个 hash 路由(dev 走 vite URL,prod 走打包 index.html)。 */
function loadRoute(win: BrowserWindow, hash: string): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    void win.loadURL(`${devUrl}#${hash}`);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), { hash });
  }
}
