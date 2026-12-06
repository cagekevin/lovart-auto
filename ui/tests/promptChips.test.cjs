/**
 * 芯片格式的纯文本层单测（零依赖，`node --test`）。
 *
 * 期望值来自 `docs/plan/41` §3.3.8 与 `ui/promptChips.js` 头部的格式契约：
 * `@{id:label}` / `@{id:label|thumb}`；改名只动指定 id；`[img=图片N]` 的 N 按
 * `refImages` 位次，不按出现顺序。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const C = require('../promptChips.js');

test('renameChipLabel：只改指定 id，保留 thumb，其余 token 原样', () => {
  const text = 'A @{m1:素材1|thumb%2F1} B @{m2:素材2} C';
  assert.strictEqual(
    C.renameChipLabel(text, 'm1', '竹林'),
    'A @{m1:竹林|thumb%2F1} B @{m2:素材2} C',
  );
  assert.strictEqual(
    C.renameChipLabel(text, 'm2', '暖光'),
    'A @{m1:素材1|thumb%2F1} B @{m2:暖光} C',
  );
});

test('renameChipLabel：没有该 id 时一个字符都不改', () => {
  const text = 'A @{m1:素材1}';
  assert.strictEqual(C.renameChipLabel(text, 'nope', 'x'), text);
});

test('removeChipText：只删指定 id，不留多余分隔', () => {
  assert.strictEqual(C.removeChipText('前 @{m1:素材1} 后', 'm1'), '前  后');
  assert.strictEqual(C.removeChipText('@{m2:别的}', 'm1'), '@{m2:别的}');
});

test('plainText：token → @label（展示用，不改原文）', () => {
  assert.strictEqual(C.plainText('画一只猫 @{m1:竹林}'), '画一只猫 @竹林');
});

test('resolvePromptChips：N 按 refImages 位次，不按芯片出现顺序', () => {
  const refs = [
    { id: 'm1', url: '/a.png' },
    { id: 'm2', url: '/b.png' },
  ];
  const result = C.resolvePromptChips('@{m2:二} 与 @{m1:一}', refs);
  assert.strictEqual(result.text, '[img=图片2] 与 [img=图片1]');
});

test('resolvePromptChips：找不到对应垫图的芯片换成空', () => {
  assert.strictEqual(C.resolvePromptChips('@{gone:没了} 保留', []).text, '保留');
});

test('inflatePromptChips：N 越界时原样保留（不静默删字）', () => {
  const refs = [{ id: 'm1', label: '一' }];
  assert.strictEqual(C.inflatePromptChips('[img=图片1] [img=图片2]', refs), '@{m1:一} [img=图片2]');
});
