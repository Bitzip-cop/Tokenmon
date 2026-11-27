// Run with pnpm --dir apps/desktop test:pet-panel in a graphical session.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const profile = mkdtempSync(join(tmpdir(), 'tokenmon-panel-'));
app.setPath('userData', profile);
app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
const out = join(__dirname, '../out');
const timeout = setTimeout(() => { console.error('Panel test timed out'); app.exit(1); }, 20000);
const tokens = { input: 2270000, output: 412300, cacheRead: 55840000, cacheWrite: 0 };
const now = Date.now();
const buckets = ['5h', 'weekly'].map((window, i) => ({
  name: window, window, remaining_fraction: i ? 0.939 : 0.765,
  reset_time: new Date(now + (i + 1) * 86400000).toISOString()
}));
const names = ['Gemini Models', 'Claude and GPT models', 'Additional models'];

app.whenReady().then(async () => {
  for (const action of ['watch', 'unwatch', 'get-character', 'get-mapping', 'body', 'set-interactive']) {
    ipcMain.handle('pet:' + action, () => ({ characterId: null, mapping: null }));
  }
  const win = new BrowserWindow({
    width: 212, height: 808, frame: false, show: false, transparent: true, enableLargerThanScreen: true,
    webPreferences: { preload: join(out, 'preload/index.js'), backgroundThrottling: false }
  });
  const web = win.webContents;
  await win.loadFile(join(out, 'renderer/index.html'), { hash: 'pet-overlay?source=agy' });
  // Non-overlay scrollbars take layout width, which made the old quota list wrap and clip.
  await web.insertCSS('::-webkit-scrollbar { width: 15px; height: 15px; }');
  const paint = () => web.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  await paint();
  const cases = [
    { above: 0, below: 600, count: 2, status: 'ready' },
    { above: 600, below: 0, count: 2, status: 'ready' },
    { above: 140, below: 198, count: 2, status: 'unavailable' },
    { above: 140, below: 198, count: 3, status: 'unavailable' }
  ];
  for (const { above, below, count, status } of cases) {
    web.send('pet:room', { above, below });
    const groups = names.slice(0, count).map(name => ({ name, buckets }));
    web.send('pet:usage', {
      source: 'agy', mood: 'happy', showCost: true, today: tokens, allTime: tokens,
      todayCostUSD: 18.32, allTimeCostUSD: 18.32, agyQuota: { status, lastReport: { checkedAt: now, groups } }
    });
    await paint();
    const layout = await web.executeJavaScript(`(() => {
      const panel = document.querySelector('.petoverlay__more');
      const quota = panel.querySelector('.petoverlay__quotaGroups');
      const body = document.querySelector('.petoverlay__body').getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      return {
        top: bounds.top, bottom: bounds.bottom, bodyTop: body.top, bodyBottom: body.bottom, viewport: innerHeight,
        overflow: [panel, quota].some(el => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1),
        groupNames: [...quota.querySelectorAll('.petoverlay__quotaGroup')].map(el => el.textContent),
        resetCount: quota.querySelectorAll('time').length
      };
    })()`);
    assert.equal(layout.overflow, false);
    assert.deepEqual(layout.groupNames, names.slice(0, count));
    assert.equal(layout.resetCount, count * buckets.length);
    assert(layout.top >= Math.max(0, layout.bodyTop - above) - 1);
    assert(layout.bottom <= Math.min(layout.viewport, layout.bodyBottom + below) + 1);
    if (!above) assert(layout.top >= layout.bodyBottom);
    if (!below) assert(layout.bottom <= layout.bodyTop);
  }
  clearTimeout(timeout);
  console.log('Pet panel fits at both edges, during retry and after a live quota group update.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
