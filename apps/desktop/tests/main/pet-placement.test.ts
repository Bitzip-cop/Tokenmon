// 桌宠悬浮窗摆放:只要身体在工作区内,上下透明面板区可悬出屏幕;横向整窗不出界。
import { describe, it, expect } from 'vitest';
import { bodyRectOnScreen, clampPetWindow, roomAroundBody } from '../../src/main/pet/placement';

// 2560×1440 屏,菜单栏 30、Dock 59 → 工作区 y 30..1381
const WA = { x: 0, y: 30, width: 2560, height: 1351 };
const W = 212;
const BODY = { top: 170, bottom: 326 }; // 窗口 = 170 面板区 + 156 身体 + 170 面板区

describe('clampPetWindow', () => {
  it('屏内位置原样保留', () => {
    expect(clampPetWindow(800, 400, W, BODY, WA)).toEqual({ x: 800, y: 400 });
  });

  it('贴底:身体底边可以压到工作区底边,下方面板区悬出屏外', () => {
    const p = clampPetWindow(800, 5000, W, BODY, WA);
    expect(p.y + BODY.bottom).toBe(WA.y + WA.height);
    expect(p.y + 496).toBeGreaterThan(WA.y + WA.height); // 窗口底部确实在屏外
  });

  it('贴顶:身体顶边可以压到工作区顶边,上方面板区悬到菜单栏/屏幕上方', () => {
    const p = clampPetWindow(800, -5000, W, BODY, WA);
    expect(p.y + BODY.top).toBe(WA.y);
    expect(p.y).toBeLessThan(0);
  });

  it('横向整窗不出界', () => {
    expect(clampPetWindow(-50, 400, W, BODY, WA).x).toBe(0);
    expect(clampPetWindow(9999, 400, W, BODY, WA).x).toBe(2560 - W);
  });

  it('非主屏(负坐标)同样按其工作区夹', () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1050 };
    expect(clampPetWindow(-100, 2000, W, BODY, left)).toEqual({ x: -W, y: 1050 - BODY.bottom });
  });

  it('坐标取整(setPosition 只收整数)', () => {
    expect(clampPetWindow(10.6, 400.4, W, BODY, WA)).toEqual({ x: 11, y: 400 });
  });
});

describe('roomAroundBody', () => {
  it('贴底时下方无空间、上方空间充足 → 面板该朝上', () => {
    const y = WA.y + WA.height - BODY.bottom;
    const room = roomAroundBody(y, BODY, WA);
    expect(room.below).toBe(0);
    expect(room.above).toBe(WA.height - (BODY.bottom - BODY.top));
  });

  it('屏中:上下空间之和 = 工作区高 - 身体高', () => {
    const room = roomAroundBody(300, BODY, WA);
    expect(room.above + room.below).toBe(WA.height - (BODY.bottom - BODY.top));
  });

  it('不出现负数', () => {
    expect(roomAroundBody(-9999, BODY, WA).above).toBe(0);
    expect(roomAroundBody(9999, BODY, WA).below).toBe(0);
  });
});

describe('bodyRectOnScreen', () => {
  it('只取身体那段(判断落在哪块显示器)', () => {
    expect(bodyRectOnScreen(100, 200, W, BODY)).toEqual({ x: 100, y: 370, width: W, height: 156 });
  });
});
