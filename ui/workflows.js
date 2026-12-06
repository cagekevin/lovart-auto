/**
 * 工作流命令代理 + Definition 纯变换（plan 41）。
 *
 * ── 边界 ──────────────────────────────────────────────────────────────
 * ① 六个 typed 命令（+ 运行用的 publish）的 invoke 代理 —— 唯一调用点走
 *    `window.Tauri.invoke`（失败形状只有 `ui/tauri.js` 一份，ADR-0001）。
 * ② Definition 的**全部**纯变换：建节点 / 改字段 / 删 / 复制 / 改名 / 连 / 断 /
 *    自动布局 / 形状校验 / 拓扑排序 / 入边来源。
 * 不碰 DOM、不持状态、不读存储；中文文案不在这里（回 code，由 app.js 的表翻）。
 *
 * ── 形状（plan 41 §3.1） ─────────────────────────────────────────────
 *   node.type ∈ {text, material, generate}
 *   text/material 是源（只 Out）；generate 可进可出（唯一能当 edge.to）
 *   文字统一在 node.content；图在 node.file；每个 generate 节点都会产出结果
 *   edge = {from,to}，同一对只允许一条；to 只能是 generate
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Workflows = api;
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const TYPES = ['text', 'material', 'generate'];
  const VERSION = 1;

  /** Node 侧的芯片工具（纯函数）；浏览器侧不加载模块系统，取 window 上的同一份。 */
  function chips() {
    if (typeof window !== 'undefined' && window.PromptChips) return window.PromptChips;
    if (typeof require === 'function') return require('./promptChips.js');
    throw new Error('Workflows: 找不到 PromptChips');
  }

  // ── 命令代理 ────────────────────────────────────────────────────────

  function invoke(cmd, args) {
    return window.Tauri.invoke(cmd, args || {});
  }

  function list() { return invoke('get_workflows'); }
  function create(name, definition) { return invoke('create_workflow', { name, definition }); }
  function update(id, name, definition) { return invoke('update_workflow', { id, name, definition }); }
  function remove(id) { return invoke('remove_workflow', { id }); }
  function importImages(inputs) { return invoke('import_workflow_images', { inputs }); }
  function resolveImages(files) { return invoke('resolve_workflow_images', { files }); }
  /** 运行执行器唯一入口（一次一步；`run_id`/`step_id` 由执行器填）。 */
  function publish(tasks) { return invoke('publish_queue', { tasks }); }

  function displayName(workflow) {
    if (!workflow) return '';
    return String(workflow.name || '').trim() || '未命名工作流';
  }

  // ── 形状 ────────────────────────────────────────────────────────────

  function emptyDefinition() {
    return { version: VERSION, nodes: [], edges: [] };
  }

  /** 每种节点允许的字段集 —— 多一个字段都不许（不是忽略）。 */
  const FIELDS = {
    text: ['id', 'type', 'title', 'pos', 'content'],
    material: ['id', 'type', 'title', 'pos', 'file'],
    generate: ['id', 'type', 'title', 'pos', 'content', 'model', 'ratio', 'size'],
  };

  /** id 不得含 `:` 或 `}` —— 芯片正则 `@{([^:]+):([^|}]*)}` 的硬约束。 */
  function validId(id) {
    return typeof id === 'string' && id.length > 0 && !/[:}]/.test(id);
  }

  function isPos(pos) {
    return !!pos && typeof pos.x === 'number' && Number.isFinite(pos.x)
      && typeof pos.y === 'number' && Number.isFinite(pos.y);
  }

  /**
   * 建节点 —— **唯一工厂**（ADR-0004：字段集封闭，调用方没有"自己拼一个
   * generate/text"的机会）。`init` 只认该类型允许的字段，其余忽略。
   */
  function makeNode(type, pos, init) {
    if (!TYPES.includes(type)) throw new Error(`未知节点类型：${type}`);
    const source = init || {};
    if (typeof source.id !== 'string' || !source.id) {
      throw new Error('makeNode 需要 id（唯一来源：workflows.newNodeId）');
    }
    const node = {
      id: source.id,
      type,
      title: source.title || '',
      pos: { x: Math.round(pos.x), y: Math.round(pos.y) },
    };
    if (type === 'text') node.content = typeof source.content === 'string' ? source.content : '';
    if (type === 'material') node.file = typeof source.file === 'string' ? source.file : '';
    if (type === 'generate') {
      node.content = typeof source.content === 'string' ? source.content : '';
      node.model = typeof source.model === 'string' ? source.model : '';
      node.ratio = typeof source.ratio === 'string' ? source.ratio : '';
      node.size = typeof source.size === 'string' ? source.size : '';
    }
    return node;
  }

  function nextTitle(def, type) {
    const label = { text: '文本', material: '素材', generate: '生图' }[type] || '节点';
    const used = new Set((def.nodes || []).map((node) => node.title));
    let index = 1;
    while (used.has(`${label}${index}`)) index += 1;
    return `${label}${index}`;
  }

  /** 拓扑排序：执行顺序的唯一来源 = edges 数组。 */
  function topoSort(def) {
    if (!def || !Array.isArray(def.nodes) || !Array.isArray(def.edges)) {
      return { ok: false, code: 'bad-shape' };
    }
    const ids = new Set();
    for (const node of def.nodes) {
      if (!node || !validId(node.id)) return { ok: false, code: 'bad-id' };
      if (ids.has(node.id)) return { ok: false, code: 'dup-id' };
      ids.add(node.id);
    }
    const indegree = new Map(def.nodes.map((node) => [node.id, 0]));
    const next = new Map(def.nodes.map((node) => [node.id, []]));
    for (const edge of def.edges) {
      if (!edge || !ids.has(edge.from) || !ids.has(edge.to)) return { ok: false, code: 'dangling-edge' };
      indegree.set(edge.to, indegree.get(edge.to) + 1);
      next.get(edge.from).push(edge.to);
    }
    const ready = def.nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
    const order = [];
    while (ready.length) {
      const id = ready.shift();
      order.push(id);
      for (const to of next.get(id)) {
        indegree.set(to, indegree.get(to) - 1);
        if (indegree.get(to) === 0) ready.push(to);
      }
    }
    if (order.length !== def.nodes.length) return { ok: false, code: 'cycle' };
    return { ok: true, order };
  }

  /**
   * 形状校验（读入 / 保存前）：只回 code，不回话（ADR-0003）。
   * 不查环 —— 那是 `topoSort` 的事（两个错误分开报，修法不同）。
   */
  function validateDefinition(def) {
    if (!def || typeof def !== 'object') return { ok: false, code: 'bad-shape' };
    if (def.version !== VERSION) return { ok: false, code: 'bad-version' };
    if (!Array.isArray(def.nodes) || !Array.isArray(def.edges)) return { ok: false, code: 'bad-shape' };

    const ids = new Set();
    let hasGenerate = false;
    for (const node of def.nodes) {
      if (!node || typeof node !== 'object') return { ok: false, code: 'bad-shape' };
      if (!validId(node.id)) return { ok: false, code: 'bad-id' };
      if (ids.has(node.id)) return { ok: false, code: 'dup-id' };
      ids.add(node.id);
      if (!TYPES.includes(node.type)) return { ok: false, code: 'bad-type' };
      if (typeof node.title !== 'string') return { ok: false, code: 'bad-shape' };
      if (!isPos(node.pos)) return { ok: false, code: 'bad-shape' };
      const allowed = FIELDS[node.type];
      for (const key of Object.keys(node)) {
        if (!allowed.includes(key)) return { ok: false, code: 'extra-field', at: key };
      }
      if (node.type === 'text' && typeof node.content !== 'string') return { ok: false, code: 'bad-shape' };
      if (node.type === 'material' && typeof node.file !== 'string') return { ok: false, code: 'bad-shape' };
      if (node.type === 'generate') {
        hasGenerate = true;
        if (typeof node.content !== 'string') return { ok: false, code: 'bad-shape' };
        if (typeof node.model !== 'string' || typeof node.ratio !== 'string' || typeof node.size !== 'string') {
          return { ok: false, code: 'bad-shape' };
        }
      }
    }

    const pairs = new Set();
    for (const edge of def.edges) {
      if (!edge || typeof edge !== 'object') return { ok: false, code: 'bad-shape' };
      if (typeof edge.from !== 'string' || typeof edge.to !== 'string') return { ok: false, code: 'bad-shape' };
      if (!ids.has(edge.from) || !ids.has(edge.to)) return { ok: false, code: 'bad-edge' };
      const target = def.nodes.find((node) => node.id === edge.to);
      if (!target || target.type !== 'generate') return { ok: false, code: 'bad-edge' };
      if (edge.from === edge.to) return { ok: false, code: 'bad-edge' };
      const pair = `${edge.from}\u0000${edge.to}`;
      if (pairs.has(pair)) return { ok: false, code: 'dup-edge' };
      pairs.add(pair);
    }
    if (!hasGenerate) return { ok: false, code: 'no-generate' };
    return { ok: true };
  }

  /** 入边来源（按 edges 数组序 = refs 位次）。 */
  function incomingSources(def, nodeId) {
    const byId = new Map((def.nodes || []).map((node) => [node.id, node]));
    return (def.edges || [])
      .filter((edge) => edge.to === nodeId)
      .map((edge) => {
        const node = byId.get(edge.from);
        return node ? { stepId: node.id, label: node.title, type: node.type } : null;
      })
      .filter(Boolean);
  }

  function nodeById(def, id) {
    return (def.nodes || []).find((node) => node.id === id) || null;
  }

  // ── 变换（全部返回新 Definition，不改入参）──────────────────────────

  function addNode(def, node) {
    return { ...def, nodes: [...def.nodes, node] };
  }

  /** 改字段：只认该类型允许的字段（防止 patch 带进 `kind` 这类旧字段）。 */
  function updateNode(def, id, patch) {
    return {
      ...def,
      nodes: def.nodes.map((node) => {
        if (node.id !== id) return node;
        const allowed = FIELDS[node.type];
        const next = { ...node };
        for (const key of Object.keys(patch || {})) {
          if (allowed.includes(key) && key !== 'id' && key !== 'type' && key !== 'pos') {
            next[key] = patch[key];
          }
        }
        return next;
      }),
    };
  }

  function moveNode(def, id, pos) {
    return {
      ...def,
      nodes: def.nodes.map((node) => (node.id === id
        ? { ...node, pos: { x: Math.round(pos.x), y: Math.round(pos.y) } }
        : node)),
    };
  }

  /** 删节点：连带它的所有边，并清掉其它 prompt 里引用它的芯片。 */
  function removeNode(def, id) {
    const tools = chips();
    return {
      ...def,
      nodes: def.nodes
        .filter((node) => node.id !== id)
        .map((node) => (node.type === 'generate'
          ? { ...node, content: tools.removeChipText(node.content, id) }
          : node)),
      edges: def.edges.filter((edge) => edge.from !== id && edge.to !== id),
    };
  }

  /** 复制节点：新 id、位置右下偏移；generate 的 prompt 与参数原样带过去。 */
  function duplicateNode(def, id) {
    const source = nodeById(def, id);
    if (!source) return def;
    const clone = makeNode(source.type, { x: source.pos.x + 36, y: source.pos.y + 36 }, {
      ...source,
      id: newNodeId(def),
      title: nextTitle(def, source.type),
    });
    return addNode(def, clone);
  }

  /** 改名：同步改写所有 generate prompt 里该 id 的芯片 label。 */
  function renameNode(def, id, title) {
    const tools = chips();
    // `|` 与 `}` 会破坏芯片 token 的格式（`@{id:label|thumb}`）⇒ 换成空格。
    const clean = String(title || '').replace(/[|}]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return def;
    return {
      ...def,
      nodes: def.nodes.map((node) => {
        if (node.id === id) return { ...node, title: clean };
        if (node.type === 'generate') {
          return { ...node, content: tools.renameChipLabel(node.content, id, clean) };
        }
        return node;
      }),
    };
  }

  /** 连边：to 必须是 generate、不自连、不重复、连完不成环。 */
  function connect(def, from, to) {
    const target = nodeById(def, to);
    if (!target || target.type !== 'generate') return { ok: false, code: 'bad-edge' };
    if (from === to) return { ok: false, code: 'bad-edge' };
    if (!nodeById(def, from)) return { ok: false, code: 'bad-edge' };
    if (def.edges.some((edge) => edge.from === from && edge.to === to)) {
      return { ok: false, code: 'dup-edge' };
    }
    const next = { ...def, edges: [...def.edges, { from, to }] };
    const sorted = topoSort(next);
    if (!sorted.ok) return { ok: false, code: sorted.code };
    return { ok: true, definition: next };
  }

  function disconnect(def, from, to) {
    return { ...def, edges: def.edges.filter((edge) => !(edge.from === from && edge.to === to)) };
  }

  function newNodeId(def) {
    const taken = new Set((def.nodes || []).map((node) => node.id));
    let n = 1;
    let id = `n${Date.now().toString(36)}`;
    while (taken.has(id)) {
      n += 1;
      id = `n${Date.now().toString(36)}-${n}`;
    }
    return id;
  }

  /** 自动布局：按拓扑层级排（列 320 / 行 200），只改 pos。 */
  function autoLayout(def) {
    const sorted = topoSort(def);
    if (!sorted.ok) return def;
    const level = new Map(def.nodes.map((node) => [node.id, 0]));
    for (const id of sorted.order) {
      const parents = def.edges.filter((edge) => edge.to === id);
      level.set(id, parents.length ? Math.max(...parents.map((edge) => level.get(edge.from) + 1)) : 0);
    }
    const rows = new Map();
    return {
      ...def,
      nodes: def.nodes.map((node) => {
        const column = level.get(node.id) || 0;
        const row = rows.get(column) || 0;
        rows.set(column, row + 1);
        return { ...node, pos: { x: 24 + column * 320, y: 24 + row * 200 } };
      }),
    };
  }

  /** 快照：历史栈与脏标记的**唯一**序列化入口。 */
  function snapshot(def) {
    return JSON.stringify(def);
  }

  return {
    TYPES,
    list, create, update, remove, importImages, resolveImages, publish, displayName,
    emptyDefinition, makeNode, nextTitle, newNodeId, nodeById,
    validateDefinition, topoSort, incomingSources,
    addNode, updateNode, moveNode, removeNode, duplicateNode, renameNode,
    connect, disconnect, autoLayout, snapshot,
  };
}));
