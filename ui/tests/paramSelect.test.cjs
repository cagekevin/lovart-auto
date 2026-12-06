/**
 * 参数下拉候选逻辑单测（零依赖，`node --test`）。
 *
 * 为什么测 `withCurrent`：`renderParamSelect` 的「候选里没有当前值就补一项」如果写错，
 * 历史模板的模型/比例会**静默跳回第一项** —— 界面看着正常，发出去却不是用户存的。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { withCurrent } = require('../paramSelect.js');

const RATIOS = ['1:1', '3:4', '4:3'];
const SIZES = ['1K', '2K', '4K'];

test('当前值在候选里 ⇒ 原样返回', () => {
  assert.deepStrictEqual(withCurrent(RATIOS, '3:4'), RATIOS);
});

test('当前值不在候选里 ⇒ 补一项到末尾', () => {
  assert.deepStrictEqual(withCurrent(RATIOS, '21:9'), [...RATIOS, '21:9']);
});

test('不改原数组（RATIOS 是共享常量）', () => {
  withCurrent(RATIOS, '21:9');
  assert.deepStrictEqual(RATIOS, ['1:1', '3:4', '4:3']);
});

test('空当前值 ⇒ 不补', () => {
  assert.deepStrictEqual(withCurrent(SIZES, ''), SIZES);
  assert.deepStrictEqual(withCurrent(SIZES, null), SIZES);
});

test('空候选 + 有当前值 ⇒ 只有那一项', () => {
  assert.deepStrictEqual(withCurrent([], '2K'), ['2K']);
});
