// 桌宠悬浮窗摆放(纯函数,便于单测)。窗口 = 上方面板区 + 身体 + 下方面板区:
// 横向整窗不出界(hover 面板要横向放得下);纵向只要求「身体」在工作区内,透明面板区可以悬出屏幕
// → 宠物能贴着屏幕底边/顶边放,面板再按剩余空间朝反方向展开。

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 身体(精灵 + 名字 + HUD)在窗口内的纵向范围(窗口坐标,px)。 */
export interface BodySpan {
  top: number;
  bottom: number;
}

/** 身体在屏幕上的矩形(用于判断它落在哪块显示器)。 */
export function bodyRectOnScreen(x: number, y: number, width: number, body: BodySpan): Rect {
  return { x, y: y + body.top, width, height: body.bottom - body.top };
}

/** 把窗口左上角 (x, y) 夹到工作区内:横向整窗、纵向只看身体。冲突时(工作区比窗/身体还小)保左、保上。 */
export function clampPetWindow(x: number, y: number, width: number, body: BodySpan, wa: Rect): { x: number; y: number } {
  const nx = Math.max(Math.min(x, wa.x + wa.width - width), wa.x);
  const ny = Math.max(Math.min(y, wa.y + wa.height - body.bottom), wa.y - body.top);
  return { x: Math.round(nx), y: Math.round(ny) };
}

/** 身体上下各剩多少工作区空间(px,不为负)。 */
export function roomAroundBody(y: number, body: BodySpan, wa: Rect): { above: number; below: number } {
  return {
    above: Math.max(0, y + body.top - wa.y),
    below: Math.max(0, wa.y + wa.height - (y + body.bottom))
  };
}
