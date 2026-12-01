/**
 * 待发列表的虚拟滚动窗口计算 —— 纯函数，零依赖。
 *
 * 为什么单独成文件：`ui/app.js` 直接操作 DOM，Node 里 require 不了；
 * 而「第 i 行在哪」是虚拟滚动**唯一容易算错**的地方（差一行、越界、
 * 滚到底看不见最后一条），必须能被单测直接盯住。
 *
 * 浏览器侧挂 `window.queueViewport`，Node 侧走 `module.exports`
 * （与 `ui/imageIntake.js` 同一个 UMD 写法，见 `ui/tests/imageIntake.test.cjs`）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    // ⚠️ 挂的是**函数本身**，不是 `{queueViewport, OVERSCAN}` 这个包 ——
    //    `app.js` 里是 `queueViewport(...)` 直接调用。
    //    `OVERSCAN` 不挂全局：它是窗口计算的内部常量，外面没人该读它（ADR-0005）。
    root.queueViewport = api.queueViewport;
  }
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /**
   * 视口上下各多画几行：滚动时不留白。
   * 放在这里而不是 `app.js`：窗口计算和它是一件事，分开就会有人只改一处。
   */
  const OVERSCAN = 3;

  /**
   * 算出要画的下标区间 `[start, end)`。
   *
   * @param {number} scrollTop       滚动位置（px）
   * @param {number} viewportHeight  可见区高度（px）
   * @param {number} rowHeight       固定行高（px）
   * @param {number} total           总条数
   * @returns {{start: number, end: number}}
   */
  function queueViewport(scrollTop, viewportHeight, rowHeight, total) {
    if (!Number.isFinite(total) || total <= 0) return { start: 0, end: 0 };
    // 行高 / 视口高还没量出来（首次渲染、面板收起、CSS 未生效）：画一段够用的行数。
    // 这是「量不出来」不是「量出来是 0」，所以不当作错误，下一帧会纠正。
    if (!Number.isFinite(rowHeight) || rowHeight <= 0) {
      return { start: 0, end: Math.min(total, 30) };
    }
    const scroll = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
    const view = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0;

    const first = Math.floor(scroll / rowHeight);
    const count = Math.ceil(view / rowHeight);
    const start = Math.max(0, first - OVERSCAN);
    const end = Math.min(total, first + count + OVERSCAN);
    // 滚过内容末尾（内容变短时会出现）：贴住最后一段，别算出空窗口
    if (start >= total) {
      return { start: Math.max(0, total - count - OVERSCAN), end: total };
    }
    return { start, end };
  }

  return { queueViewport, OVERSCAN };
}));
