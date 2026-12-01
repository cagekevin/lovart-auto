/**
 * 虚拟滚动窗口计算单测（零依赖，`node --test`）。
 *
 * 为什么测它：虚拟滚动只画视口内那几行，「第 i 行在哪」算错的表现是
 * **滚到底看不见最后一条**、**中间少一段**、**越界取到 undefined** ——
 * 这三种都不会报错，只会在用户手里变成"列表坏了"。
 *
 * ⚠️ 这里不测 DOM：`queueViewport` 是纯函数，喂数字就行，
 *    不会因为样式改动而假红（与 `imageIntake.test.cjs` 同一口径）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { queueViewport, OVERSCAN } = require('../queueViewport.js');

const ROW = 84;
const VIEW = 459; // 1400×1000 窗口下实测的列表高度

// ── 基本形状 ──────────────────────────────────────────────────────────

test('空列表 ⇒ 空窗口', () => {
  assert.deepStrictEqual(queueViewport(0, VIEW, ROW, 0), { start: 0, end: 0 });
});

test('总数为负 / 非数字 ⇒ 空窗口（不抛）', () => {
  assert.deepStrictEqual(queueViewport(0, VIEW, ROW, -5), { start: 0, end: 0 });
  assert.deepStrictEqual(queueViewport(0, VIEW, ROW, NaN), { start: 0, end: 0 });
});

test('行高为 0 / 负数 / 非数字 ⇒ 退回画前 30 行（不除零）', () => {
  for (const bad of [0, -1, NaN, undefined]) {
    const win = queueViewport(0, VIEW, bad, 1000);
    assert.strictEqual(win.start, 0);
    assert.strictEqual(win.end, 30);
  }
});

test('滚到顶部 ⇒ 从 0 开始，条数不足时 end 不超过 total', () => {
  const win = queueViewport(0, VIEW, ROW, 5);
  assert.strictEqual(win.start, 0);
  assert.strictEqual(win.end, 5);
});

// ── 关键：滚到底必须能看见最后一条 ────────────────────────────────────

test('滚到底 ⇒ end 恰好等于 total（能画到最后一条）', () => {
  const total = 300;
  const scrollTop = total * ROW - VIEW; // 滚到最底
  const win = queueViewport(scrollTop, VIEW, ROW, total);
  assert.strictEqual(win.end, total, 'end 必须等于总数，否则最后一条画不出来');
  assert.ok(win.start < total, 'start 必须小于总数');
  assert.ok(total - 1 >= win.start, '最后一条的下标必须落在窗口里');
});

test('滚到底（300 条）⇒ 窗口里含下标 299', () => {
  const total = 300;
  const win = queueViewport(total * ROW - VIEW, VIEW, ROW, total);
  assert.ok(299 >= win.start && 299 < win.end, `299 不在 [${win.start}, ${win.end}) 里`);
});

test('滚过末尾（内容变短）⇒ 贴住最后一段，不返回空窗口', () => {
  const total = 100;
  // 用户之前在 300 条时滚到底，后来清到 100 条，scrollTop 还停在旧位置
  const win = queueViewport(300 * ROW - VIEW, VIEW, ROW, total);
  assert.ok(win.end === total, 'end 必须贴到总数');
  assert.ok(win.start < total, 'start 必须小于总数');
  assert.ok(win.end > win.start, '不能是空窗口');
});

// ── 窗口大小与覆盖 ────────────────────────────────────────────────────

test('窗口至少覆盖一屏（视口高 / 行高 向上取整）', () => {
  const total = 1000;
  const scrollTop = 50 * ROW;
  const win = queueViewport(scrollTop, VIEW, ROW, total);
  const covered = (win.end - win.start) * ROW;
  assert.ok(covered >= VIEW, `窗口 ${covered}px 覆盖不了视口 ${VIEW}px`);
});

test('窗口含 OVERSCAN 的上下余量', () => {
  const total = 1000;
  const win = queueViewport(50 * ROW, VIEW, ROW, total);
  const first = Math.floor((50 * ROW) / ROW);
  assert.strictEqual(win.start, first - OVERSCAN);
});

test('相邻两个滚动位置 ⇒ 窗口连续，中间不漏行', () => {
  const total = 1000;
  const a = queueViewport(50 * ROW, VIEW, ROW, total);
  const b = queueViewport(51 * ROW, VIEW, ROW, total);
  assert.ok(b.start <= a.end, '后一个窗口必须接上前一个，不能漏行');
});

// ── 边界不越界 ────────────────────────────────────────────────────────

test('窗口永远不越界：start >= 0 且 end <= total', () => {
  const total = 250;
  for (const scrollTop of [0, 1, ROW, 100 * ROW, total * ROW, total * ROW * 2, -100]) {
    const win = queueViewport(scrollTop, VIEW, ROW, total);
    assert.ok(win.start >= 0, `start ${win.start} < 0（scrollTop=${scrollTop}）`);
    assert.ok(win.end <= total, `end ${win.end} > total ${total}（scrollTop=${scrollTop}）`);
    assert.ok(win.start <= win.end, `start > end（scrollTop=${scrollTop}）`);
  }
});

test('负 scrollTop 当 0 处理（不返回负下标）', () => {
  const win = queueViewport(-500, VIEW, ROW, 100);
  assert.strictEqual(win.start, 0);
});

test('视口高为 0 ⇒ 只画 OVERSCAN 那段（不崩）', () => {
  const win = queueViewport(10 * ROW, 0, ROW, 100);
  assert.ok(win.start >= 0);
  assert.ok(win.end <= 100);
  assert.ok(win.end > win.start);
});

// ── 规模无关 ──────────────────────────────────────────────────────────

test('窗口大小与总条数无关（100 条与 8000 条画的行数一样多）', () => {
  const small = queueViewport(0, VIEW, ROW, 100);
  const big = queueViewport(0, VIEW, ROW, 8000);
  assert.strictEqual(
    small.end - small.start,
    big.end - big.start,
    '画的行数必须只由视口高决定，不能随总条数增长',
  );
});
