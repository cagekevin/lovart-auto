/**
 * 工作流 Definition 契约单测（零依赖，`node --test`）。
 *
 * 期望值来自 `docs/plan/41` §3.1 / §3.3.8 的形状与不变量，不从实现反推。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const W = require('../workflows.js');

function def(nodes, edges) {
  return { version: 1, nodes, edges: edges || [] };
}

function text(id, pos) {
  return W.makeNode('text', pos || { x: 0, y: 0 }, { id, title: id, content: '' });
}

function material(id, pos) {
  return W.makeNode('material', pos || { x: 0, y: 0 }, { id, title: id, file: '' });
}

function generate(id, pos, extra) {
  return W.makeNode('generate', pos || { x: 0, y: 0 }, {
    id,
    title: id,
    content: '',
    model: '',
    ratio: '1:1',
    size: '1K',
    ...(extra || {}),
  });
}

test('makeNode：字段集按类型封闭（text 没有 file/model）', () => {
  const t = W.makeNode('text', { x: 1, y: 2 }, { id: 't1', title: 't1', content: 'hi', file: 'x', model: 'm' });
  assert.deepStrictEqual(Object.keys(t).sort(), ['content', 'id', 'pos', 'title', 'type']);
  const m = W.makeNode('material', { x: 0, y: 0 }, { id: 'm1', title: 'm1', file: 'a.png', content: 'x' });
  assert.deepStrictEqual(Object.keys(m).sort(), ['file', 'id', 'pos', 'title', 'type']);
  const g = W.makeNode('generate', { x: 0, y: 0 }, { id: 'g1', title: 'g1' });
  assert.deepStrictEqual(
    Object.keys(g).sort(),
    ['content', 'id', 'model', 'pos', 'ratio', 'size', 'title', 'type'],
  );
});

test('validate：未知类型 / 多余字段 / id 含冒号 都拒绝', () => {
  assert.strictEqual(W.validateDefinition(def([{ id: 'x', type: 'video', title: 'x', pos: { x: 0, y: 0 } }])).code, 'bad-type');
  const extra = { ...text('t1'), file: 'x.png' };
  assert.strictEqual(W.validateDefinition(def([extra, generate('g1')])).code, 'extra-field');
  assert.strictEqual(W.validateDefinition(def([text('a:b'), generate('g1')])).code, 'bad-id');
});

test('validate：至少要一个生成节点；edge.to 只能是 generate；重复边拒绝', () => {
  assert.strictEqual(W.validateDefinition(def([text('t1')], [])).code, 'no-generate');

  const toText = def([text('t1'), text('t2'), generate('g1')], [{ from: 't1', to: 't2' }]);
  assert.strictEqual(W.validateDefinition(toText).code, 'bad-edge');

  const dup = def([text('t1'), generate('g1')], [
    { from: 't1', to: 'g1' },
    { from: 't1', to: 'g1' },
  ]);
  assert.strictEqual(W.validateDefinition(dup).code, 'dup-edge');
});

test('topoSort：同层按 nodes 序稳定；成环 / 悬空边分开报', () => {
  const ok = W.topoSort(def([text('t1'), material('m1'), generate('g1')], [
    { from: 't1', to: 'g1' },
    { from: 'm1', to: 'g1' },
  ]));
  assert.deepStrictEqual(ok.order, ['t1', 'm1', 'g1']);

  assert.strictEqual(W.topoSort(def([generate('g1'), generate('g2')], [
    { from: 'g1', to: 'g2' },
    { from: 'g2', to: 'g1' },
  ])).code, 'cycle');

  assert.strictEqual(W.topoSort(def([generate('g1')], [{ from: 'nope', to: 'g1' }])).code, 'dangling-edge');
});

test('incomingSources：顺序 = edges 数组序（不是节点顺序）', () => {
  const d = def([text('t1'), material('m1'), generate('g1')], [
    { from: 'm1', to: 'g1' },
    { from: 't1', to: 'g1' },
  ]);
  assert.deepStrictEqual(W.incomingSources(d, 'g1').map((item) => item.stepId), ['m1', 't1']);
});

test('connect：只能连 generate、不自连、不重复、不成环', () => {
  const d = def([text('t1'), generate('g1'), generate('g2')]);
  assert.strictEqual(W.connect(d, 't1', 't1').code, 'bad-edge');
  assert.strictEqual(W.connect(d, 'g1', 'g1').code, 'bad-edge');
  assert.strictEqual(W.connect(d, 'g1', 't1').code, 'bad-edge');

  const first = W.connect(d, 't1', 'g1');
  assert.ok(first.ok);
  assert.strictEqual(W.connect(first.definition, 't1', 'g1').code, 'dup-edge');

  const chain = W.connect(first.definition, 'g1', 'g2');
  assert.ok(chain.ok);
  assert.strictEqual(W.connect(chain.definition, 'g2', 'g1').code, 'cycle');
});

test('removeNode：连带边一起删，并清掉其它 prompt 里的芯片', () => {
  const d = def([
    material('m1'),
    generate('g1', null, { content: `画面 @{m1:素材1}` }),
  ], [{ from: 'm1', to: 'g1' }]);
  const next = W.removeNode(d, 'm1');
  assert.strictEqual(next.nodes.length, 1);
  assert.deepStrictEqual(next.edges, []);
  assert.strictEqual(next.nodes[0].content, '画面 ');
  assert.ok(!next.nodes[0].content.includes('@{m1:'));
});

test('renameNode：改标题并同步芯片 label，id 不动', () => {
  const d = def([
    material('m1'),
    generate('g1', null, { content: '@{m1:素材1} 与 @{other:别的}' }),
  ], [{ from: 'm1', to: 'g1' }]);
  const next = W.renameNode(d, 'm1', '竹林');
  assert.strictEqual(next.nodes[0].title, '竹林');
  assert.strictEqual(next.nodes[1].content, '@{m1:竹林} 与 @{other:别的}');
});

test('renameNode：标题里的 | 与 } 换成空格（芯片 token 的硬约束）', () => {
  const d = def([material('m1'), generate('g1')]);
  const next = W.renameNode(d, 'm1', '竹|林}黄昏');
  assert.strictEqual(next.nodes[0].title, '竹 林 黄昏');
});

test('makeNode：没有 id 直接抛（id 的唯一来源是 newNodeId）', () => {
  assert.throws(() => W.makeNode('text', { x: 0, y: 0 }, { title: 'x' }));
});

test('duplicateNode：新 id、偏移 36', () => {
  const d = def([generate('g1', { x: 10, y: 20 })]);
  const next = W.duplicateNode(d, 'g1');
  const clone = next.nodes[1];
  assert.notStrictEqual(clone.id, 'g1');
  assert.deepStrictEqual(clone.pos, { x: 46, y: 56 });
});

test('updateNode：只接受该类型允许的字段（patch 带 kind 无效）', () => {
  const d = def([text('t1')]);
  const next = W.updateNode(d, 't1', { content: 'x', kind: 'generate', file: 'a.png' });
  assert.strictEqual(next.nodes[0].content, 'x');
  assert.ok(!('kind' in next.nodes[0]));
  assert.ok(!('file' in next.nodes[0]));
});

test('autoLayout：按拓扑层级分列（列 320），同列不重叠（行 200）', () => {
  const d = def([text('t1'), text('t2'), generate('g1')], [
    { from: 't1', to: 'g1' },
    { from: 't2', to: 'g1' },
  ]);
  const next = W.autoLayout(d);
  const pos = new Map(next.nodes.map((node) => [node.id, node.pos]));
  assert.strictEqual(pos.get('t1').x, 24);
  assert.strictEqual(pos.get('t2').x, 24);
  assert.strictEqual(pos.get('t2').y - pos.get('t1').y, 200);
  assert.strictEqual(pos.get('g1').x, 344);
});

test('snapshot：同一形状序列化稳定（历史/脏标记的唯一口径）', () => {
  const d = def([text('t1'), generate('g1')], [{ from: 't1', to: 'g1' }]);
  assert.strictEqual(W.snapshot(d), W.snapshot(JSON.parse(JSON.stringify(d))));
});
