// 桌宠鼠标命中判定:只有「看得见的东西」才接鼠标,其余透明处穿透给下面的窗口。

/** 精灵像素 alpha 超过它才算「看得见」(滤掉抗锯齿的半透明毛边)。 */
const ALPHA_MIN = 24;

/** 点 (x, y) 是否在元素矩形内(四周放宽 pad px)。 */
export function inRect(el: Element | null, x: number, y: number, pad = 0): boolean {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
}

/** 点 (x, y) 是否在这些元素的外接矩形内(面板展开时连同宠物与面板间的缝一起算,鼠标移过去面板不收)。 */
export function inUnion(els: (Element | null)[], x: number, y: number): boolean {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const el of els) {
    if (!el) continue;
    const rc = el.getBoundingClientRect();
    l = Math.min(l, rc.left);
    t = Math.min(t, rc.top);
    r = Math.max(r, rc.right);
    b = Math.max(b, rc.bottom);
  }
  return x >= l && x <= r && y >= t && y <= b;
}

/**
 * 光标是否落在精灵的不透明像素上:精灵帧四周大片透明留白(clawd 闲置帧不透明部分只占 ~1/4),
 * 按像素判才能让留白处点穿。光标 ±slop 屏幕 px 内有不透明像素即算命中,细胳膊细腿也好点中。
 * 读不到像素(canvas 被跨源图片污染等)时退化为整个 canvas 矩形。
 */
export function spriteHit(canvas: HTMLCanvasElement | null, x: number, y: number, slop = 3): boolean {
  if (!canvas || !inRect(canvas, x, y, slop)) return false;
  const r = canvas.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return true;
  const kx = canvas.width / r.width;
  const ky = canvas.height / r.height;
  const x0 = Math.max(0, Math.floor((x - r.left - slop) * kx));
  const y0 = Math.max(0, Math.floor((y - r.top - slop) * ky));
  const x1 = Math.min(canvas.width, Math.ceil((x - r.left + slop) * kx));
  const y1 = Math.min(canvas.height, Math.ceil((y - r.top + slop) * ky));
  if (x1 <= x0 || y1 <= y0) return false;
  try {
    const { data } = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
    for (let i = 3; i < data.length; i += 4) if (data[i] > ALPHA_MIN) return true;
    return false;
  } catch {
    return true;
  }
}
