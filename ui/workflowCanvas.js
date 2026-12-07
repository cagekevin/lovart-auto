/**
 * 工作流画布骨架（plan 41 §3.3.2–§3.3.6）。
 *
 * ── 只做画布 ─────────────────────────────────────────────────────────
 * 视口变换（平移 / 缩放）· 节点骨架（卡头 / 卡框 / 端口 / 抽屉容器）· 连线绘制 ·
 * 框选 · 拖节点 · 拉线。**不读存储、不发命令、不改 Definition**：
 * 所有变更都是意图回交（`deps.onConnect` / `onNodesMoved` / `onContext` …），
 * 由 `workflowEditor` 走 `workflows.js` 的纯函数落下去（plan 41 §4）。
 *
 * ── DOM 从哪来 ───────────────────────────────────────────────────────
 * `el` / `clear` / `svgIcon` 由 `deps.dom` 注入（`app.js` 唯一一份），
 * 本文件不重写 helper；节点内容由 `deps.renderBody(node, host)` 与
 * `deps.renderDrawer(node, host)` 注入 —— 画布不认识 textarea / 芯片 / 下拉。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowCanvas = api;
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const MIN_SCALE = 0.35;
  const MAX_SCALE = 2;
  const GRID = 22;
  const DRAG_SLOP = 4;
  // 生成节点的基准形状：宽由 CSS 令牌给，高 = 宽 / 基准比例 ⇒ 面积固定。
  const GEN_BASE_RATIO = 16 / 9;

  function mount(host, deps) {
    const { el, clear } = deps.dom;

    const viewport = el('div', 'wf-viewport');
    const grid = el('div', 'wf-grid');
    const world = el('div', 'wf-world');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'wf-edges');
    world.appendChild(svg);
    viewport.appendChild(grid);
    viewport.appendChild(world);
    host.appendChild(viewport);

    const view = { x: 0, y: 0, scale: 1 };
    let definition = { version: 1, nodes: [], edges: [] };
    let urls = new Map();
    let selected = new Set();
    let collapsed = new Set();
    let nodeEls = new Map();
    let drag = null;
    let wire = null;
    let pan = null;
    let marquee = null;
    let spaceDown = false;
    let suppressClick = false;
    let widthCache = null;

    function ensureWidthCache() {
      if (widthCache) return;
      const styles = getComputedStyle(host);
      // 宽度只在 CSS 令牌里定义（`--wf-node-w` / `--wf-node-w-wide`），JS 不写第二份数字。
      widthCache = {
        base: parseFloat(styles.getPropertyValue('--wf-node-w')),
        wide: parseFloat(styles.getPropertyValue('--wf-node-w-wide')),
      };
    }

    function nodeWidth(node) {
      ensureWidthCache();
      if (node.type !== 'generate') return widthCache.base;
      return genBox(node).width;
    }

    /** 生成节点：面积固定（基准 wide × wide/ratio），只按 node.ratio 改变宽高。 */
    function genBox(node) {
      ensureWidthCache();
      const wide = widthCache.wide;
      const area = wide * wide / GEN_BASE_RATIO;
      const match = /^(\d+)\s*:\s*(\d+)$/.exec(node.ratio || '');
      const ratio = match && Number(match[2]) > 0
        ? Number(match[1]) / Number(match[2])
        : GEN_BASE_RATIO;
      const width = Math.round(Math.sqrt(area * ratio));
      return { width, height: Math.round(area / width) };
    }

    function nodeHeight(node) {
      if (node.type === 'generate') return genBox(node).height;
      // 素材高度按图片实际比例，没有固定值：读已渲染节点的真实高度（fitView 在 render 之后调用）。
      const el = nodeEls.get(node.id);
      return el ? el.offsetHeight : 176;
    }

    function applyTransform() {
      world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
      const size = GRID * view.scale;
      grid.style.backgroundSize = `${size}px ${size}px`;
      grid.style.backgroundPosition = `${view.x}px ${view.y}px`;
      if (deps.onZoom) deps.onZoom(view.scale);
    }

    function screenToWorld(clientX, clientY) {
      const rect = host.getBoundingClientRect();
      return {
        x: (clientX - rect.left - view.x) / view.scale,
        y: (clientY - rect.top - view.y) / view.scale,
      };
    }

    function portPoint(nodeEl, side) {
      const shell = nodeEl.querySelector('.wf-node-shell');
      const shellRect = shell.getBoundingClientRect();
      const worldRect = world.getBoundingClientRect();
      const x = side === 'out' ? shellRect.right : shellRect.left;
      return {
        x: (x - worldRect.left) / view.scale,
        y: (shellRect.top + shellRect.height / 2 - worldRect.top) / view.scale,
      };
    }

    function bezier(a, b) {
      const offset = Math.max(60, Math.abs(b.x - a.x) * 0.45);
      return `M ${a.x} ${a.y} C ${a.x + offset} ${a.y}, ${b.x - offset} ${b.y}, ${b.x} ${b.y}`;
    }

    function renderEdges() {
      clear(svg);
      for (const edge of definition.edges) {
        const fromEl = nodeEls.get(edge.from);
        const toEl = nodeEls.get(edge.to);
        if (!fromEl || !toEl) continue;
        const d = bezier(portPoint(fromEl, 'out'), portPoint(toEl, 'in'));
        const hot = selected.has(edge.from) || selected.has(edge.to);
        const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        hit.setAttribute('d', d);
        hit.setAttribute('class', 'wf-edge-hit');
        hit.addEventListener('pointerdown', (event) => {
          event.stopPropagation();
          deps.onDisconnect(edge.from, edge.to);
        });
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        line.setAttribute('d', d);
        line.setAttribute('class', `wf-edge${hot ? ' is-hot' : ''}`);
        svg.appendChild(hit);
        svg.appendChild(line);
      }
      if (wire) {
        const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        temp.setAttribute('d', bezier(wire.start, wire.current));
        temp.setAttribute('class', 'wf-edge is-temp');
        svg.appendChild(temp);
      }
    }

    function applySelection(next) {
      selected = new Set(next);
      for (const [id, nodeEl] of nodeEls) {
        const on = selected.has(id);
        nodeEl.classList.toggle('is-selected', on);
        nodeEl.classList.toggle('is-open', on && !collapsed.has(id));
        const drawer = nodeEl.querySelector('.wf-drawer');
        if (drawer) drawer.hidden = !(on && !collapsed.has(id));
      }
      renderEdges();
      if (deps.onSelect) deps.onSelect(Array.from(selected));
    }

    function toggleNode(id) {
      if (selected.has(id)) {
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        applySelection(selected);
        return;
      }
      applySelection([id]);
    }

    function buildNode(node) {
      const nodeEl = el('div', 'wf-node');
      nodeEl.dataset.id = node.id;
      nodeEl.dataset.type = node.type;
      nodeEl.style.left = `${node.pos.x}px`;
      nodeEl.style.top = `${node.pos.y}px`;

      const head = el('div', 'wf-node-head');
      const label = el('span', 'wf-node-label');
      const icon = { text: 'i-text', material: 'i-img', generate: 'i-img' }[node.type];
      if (icon && deps.dom.svgIcon) label.appendChild(deps.dom.svgIcon(icon, ''));
      const titleEl = el('span', 'wf-node-title', node.title);
      titleEl.title = '双击改名';
      titleEl.addEventListener('dblclick', (event) => {
        event.stopPropagation();
        const input = el('input', 'wf-node-title-input');
        input.value = node.title;
        titleEl.replaceWith(input);
        input.focus();
        input.select();
        let settled = false;
        const finish = (commit) => {
          if (settled) return;
          settled = true;
          const next = input.value.trim();
          if (commit && next && next !== node.title) {
            deps.onRename(node.id, next);
          } else {
            input.replaceWith(titleEl);
          }
        };
        input.addEventListener('blur', () => finish(true));
        input.addEventListener('keydown', (event2) => {
          event2.stopPropagation();
          if (event2.key === 'Enter') finish(true);
          if (event2.key === 'Escape') finish(false);
        });
      });
      label.appendChild(titleEl);
      head.appendChild(label);
      const tag = el('span', 'wf-node-tag', deps.tagOf ? deps.tagOf(node) : '');
      head.appendChild(tag);
      nodeEl.appendChild(head);

      const shell = el('div', 'wf-node-shell');
      const body = el('div', 'wf-node-body');
      shell.appendChild(body);
      deps.renderBody(node, body);
      nodeEl.appendChild(shell);

      if (node.type === 'generate') {
        const box = genBox(node);
        nodeEl.style.width = `${box.width}px`;
        shell.style.aspectRatio = `${box.width} / ${box.height}`;
        const inPort = el('span', 'wf-port wf-port-in');
        inPort.dataset.side = 'in';
        inPort.dataset.node = node.id;
        inPort.appendChild(el('i', ''));
        shell.appendChild(inPort);

        const drawer = el('div', 'wf-drawer');
        drawer.hidden = true;
        deps.renderDrawer(node, drawer);
        nodeEl.appendChild(drawer);
      }

      const outPort = el('span', 'wf-port wf-port-out');
      outPort.dataset.side = 'out';
      outPort.dataset.node = node.id;
      outPort.appendChild(el('i', ''));
      shell.appendChild(outPort);

      const hover = el('div', 'wf-hoverbar');
      const dup = el('button', 'wf-hover-btn');
      dup.type = 'button';
      dup.title = '复制节点';
      dup.setAttribute('aria-label', '复制节点');
      if (deps.dom.svgIcon) dup.appendChild(deps.dom.svgIcon('i-copy', ''));
      dup.addEventListener('click', (event) => {
        event.stopPropagation();
        deps.onDuplicate(node.id);
      });
      const del = el('button', 'wf-hover-btn is-danger');
      del.type = 'button';
      del.title = '删除节点';
      del.setAttribute('aria-label', '删除节点');
      if (deps.dom.svgIcon) del.appendChild(deps.dom.svgIcon('i-trash', ''));
      del.addEventListener('click', (event) => {
        event.stopPropagation();
        deps.onDelete(node.id);
      });
      hover.appendChild(dup);
      hover.appendChild(del);
      nodeEl.appendChild(hover);

      bindNode(nodeEl, node);
      return nodeEl;
    }

    function bindNode(nodeEl, node) {
      let press = null;
      const isInteractive = (target) => target.closest(
        '.wf-port, button, .wf-drawer, input, textarea, [contenteditable="true"]',
      );

      nodeEl.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || isInteractive(event.target)) return;
        event.stopPropagation();
        host.focus();
        press = { x: event.clientX, y: event.clientY, wasSelected: selected.has(node.id) };
        if (event.shiftKey) {
          const next = new Set(selected);
          if (next.has(node.id)) next.delete(node.id);
          else next.add(node.id);
          applySelection(next);
          press = null;
          return;
        }
        if (!selected.has(node.id)) applySelection([node.id]);
        drag = {
          start: { x: event.clientX, y: event.clientY },
          origin: new Map(),
          started: false,
        };
        for (const id of selected) {
          const target = nodeEls.get(id);
          if (!target) continue;
          drag.origin.set(id, { x: parseFloat(target.style.left) || 0, y: parseFloat(target.style.top) || 0 });
        }
      });

      nodeEl.addEventListener('click', (event) => {
        if (isInteractive(event.target)) return;
        if (event.target.closest('.wf-node-title')) return; // 双击改名，不折叠抽屉
        if (!press) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_SLOP) return;
        // 只有「按下前就已选中」的那次点击才是折叠开关（照 mockup 的 wasSelected）。
        if (press.wasSelected) toggleNode(node.id);
        press = null;
      });
    }

    world.addEventListener('pointerdown', (event) => {
      const port = event.target.closest('.wf-port');
      if (port && port.dataset.side === 'out') {
        event.stopPropagation();
        const nodeEl = port.closest('.wf-node');
        const start = portPoint(nodeEl, 'out');
        wire = { from: port.dataset.node, start, current: start };
        world.classList.add('is-wiring');
        return;
      }
    });

    window.addEventListener('pointermove', (event) => {
      if (drag) {
        const dx = event.clientX - drag.start.x;
        const dy = event.clientY - drag.start.y;
        if (!drag.started) {
          if (Math.hypot(dx, dy) < DRAG_SLOP) return;
          drag.started = true;
          if (deps.onDragStart) deps.onDragStart();
        }
        for (const [id, origin] of drag.origin) {
          const nodeEl = nodeEls.get(id);
          if (!nodeEl) continue;
          nodeEl.style.left = `${Math.round(origin.x + dx / view.scale)}px`;
          nodeEl.style.top = `${Math.round(origin.y + dy / view.scale)}px`;
        }
        renderEdges();
      }
      if (wire) {
        wire.current = screenToWorld(event.clientX, event.clientY);
        renderEdges();
      }
      if (pan) {
        if (Math.hypot(event.clientX - pan.sx, event.clientY - pan.sy) > DRAG_SLOP) pan.moved = true;
        view.x = event.clientX - pan.x;
        view.y = event.clientY - pan.y;
        applyTransform();
      }
      if (marquee) {
        const rect = host.getBoundingClientRect();
        const x = Math.min(marquee.x, event.clientX - rect.left);
        const y = Math.min(marquee.y, event.clientY - rect.top);
        const w = Math.abs(event.clientX - rect.left - marquee.x);
        const h = Math.abs(event.clientY - rect.top - marquee.y);
        marquee.el.style.left = `${x}px`;
        marquee.el.style.top = `${y}px`;
        marquee.el.style.width = `${w}px`;
        marquee.el.style.height = `${h}px`;
      }
    });

    // 拖动 / 平移 / 框选之后浏览器仍会补一次 click。在 host 捕获阶段吞掉它，
    // 否则会落到素材卡的「选图」按钮上（拖节点 = 弹上传窗口）。
    host.addEventListener('click', (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopPropagation();
    }, true);

    window.addEventListener('pointerup', (event) => {
      if (drag) {
        if (drag.started) {
          suppressClick = true;
          const positions = [];
          for (const [id, origin] of drag.origin) {
            const nodeEl = nodeEls.get(id);
            if (!nodeEl) continue;
            positions.push({ id, pos: { x: parseFloat(nodeEl.style.left) || 0, y: parseFloat(nodeEl.style.top) || 0 } });
          }
          deps.onNodesMoved(positions);
        }
        drag = null;
      }
      if (wire) {
        const from = wire.from;
        const target = document.elementFromPoint(event.clientX, event.clientY);
        const inPort = target && target.closest ? target.closest('.wf-port-in') : null;
        const worldPos = screenToWorld(event.clientX, event.clientY);
        wire = null;
        world.classList.remove('is-wiring');
        if (inPort && inPort.dataset.node !== from) {
          inPort.classList.add('is-accepted');
          setTimeout(() => inPort.classList.remove('is-accepted'), 600);
          deps.onConnect(from, inPort.dataset.node);
        } else {
          // 延后一拍：pointerup 之后浏览器还会派发 click，全局「点外部关菜单」会立刻把
          // 刚打开的菜单关掉 —— 先让那次 click 跑完再开。
          const client = { x: event.clientX, y: event.clientY };
          setTimeout(() => deps.onConnectBlank(from, worldPos, client), 0);
        }
        renderEdges();
      }
      if (pan) {
        if (pan.moved) suppressClick = true;
        pan = null;
        host.classList.remove('is-panning');
      }
      if (marquee) {
        suppressClick = true;
        const box = {
          left: Math.min(marquee.sx, event.clientX),
          right: Math.max(marquee.sx, event.clientX),
          top: Math.min(marquee.sy, event.clientY),
          bottom: Math.max(marquee.sy, event.clientY),
        };
        const hits = [];
        for (const [id, nodeEl] of nodeEls) {
          const r = nodeEl.getBoundingClientRect();
          if (r.right >= box.left && r.left <= box.right && r.bottom >= box.top && r.top <= box.bottom) {
            hits.push(id);
          }
        }
        marquee.el.remove();
        marquee = null;
        applySelection(new Set([...selected, ...hits]));
        renderEdges();
      }
    });

    viewport.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 && event.button !== 1) return;
      const onBackground = event.target === viewport || event.target === grid || event.target === world;
      if (!onBackground && event.button !== 1) return;
      if (event.shiftKey && event.button === 0 && onBackground) {
        const rect = host.getBoundingClientRect();
        const box = el('div', 'wf-marquee');
        box.style.left = `${event.clientX - rect.left}px`;
        box.style.top = `${event.clientY - rect.top}px`;
        viewport.appendChild(box);
        marquee = { el: box, sx: event.clientX, sy: event.clientY, x: event.clientX - rect.left, y: event.clientY - rect.top };
        return;
      }
      if (!spaceDown && event.button !== 1 && !onBackground) return;
      pan = { x: event.clientX - view.x, y: event.clientY - view.y, sx: event.clientX, sy: event.clientY, moved: false };
      host.classList.add('is-panning');
    });

    viewport.addEventListener('click', (event) => {
      if (event.target === viewport || event.target === grid || event.target === world) {
        applySelection([]);
        if (deps.onBackgroundClick) deps.onBackgroundClick();
      }
    });

    viewport.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const nodeEl = event.target.closest('.wf-node');
      if (nodeEl) {
        deps.onContext({ nodeId: nodeEl.dataset.id }, { x: event.clientX, y: event.clientY });
        return;
      }
      deps.onContext({ world: screenToWorld(event.clientX, event.clientY) }, { x: event.clientX, y: event.clientY });
    });

    viewport.addEventListener('wheel', (event) => {
      if (event.target.closest('.wf-drawer')) return;
      event.preventDefault();
      const rect = host.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.08 : 0.92;
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.scale * factor));
      view.x = mx - ((mx - view.x) / view.scale) * next;
      view.y = my - ((my - view.y) / view.scale) * next;
      view.scale = next;
      applyTransform();
      renderEdges();
    }, { passive: false });

    host.tabIndex = 0;
    // 上一次手势若在 host 外松开（没有 click 来消费），下一次按下时清掉标志。
    host.addEventListener('pointerdown', () => {
      suppressClick = false;
      host.focus();
    }, true);
    host.addEventListener('keydown', (event) => {
      if (event.code === 'Space' && !event.target.closest('input, textarea, [contenteditable="true"]')) {
        spaceDown = true;
      }
    });
    host.addEventListener('keyup', (event) => {
      if (event.code === 'Space') spaceDown = false;
    });

    function render(def, options) {
      definition = def;
      urls = (options && options.urls) || new Map();
      const keep = new Set((def.nodes || []).map((node) => node.id));
      selected = new Set([...(options && options.selection ? options.selection : selected)].filter((id) => keep.has(id)));
      collapsed = new Set([...collapsed].filter((id) => keep.has(id)));
      clear(world);
      world.appendChild(svg);
      nodeEls = new Map();
      for (const node of def.nodes) {
        const nodeEl = buildNode(node);
        world.appendChild(nodeEl);
        nodeEls.set(node.id, nodeEl);
      }
      for (const [id, nodeEl] of nodeEls) {
        const on = selected.has(id);
        nodeEl.classList.toggle('is-selected', on);
        nodeEl.classList.toggle('is-open', on && !collapsed.has(id));
        const drawer = nodeEl.querySelector('.wf-drawer');
        if (drawer) drawer.hidden = !(on && !collapsed.has(id));
      }
      renderEdges();
      applyTransform();
      if (deps.onSelect) deps.onSelect(Array.from(selected));
    }

    function setSelection(ids) {
      applySelection(ids);
    }

    function getSelection() {
      return Array.from(selected);
    }

    function setScale(next, clientX, clientY) {
      const rect = host.getBoundingClientRect();
      const mx = clientX == null ? rect.width / 2 : clientX - rect.left;
      const my = clientY == null ? rect.height / 2 : clientY - rect.top;
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
      view.x = mx - ((mx - view.x) / view.scale) * scale;
      view.y = my - ((my - view.y) / view.scale) * scale;
      view.scale = scale;
      applyTransform();
      renderEdges();
    }

    function zoomBy(factor) {
      setScale(view.scale * factor);
    }

    function resetView() {
      view.x = 0;
      view.y = 0;
      view.scale = 1;
      applyTransform();
      renderEdges();
    }

    function fitView() {
      const nodes = definition.nodes || [];
      if (!nodes.length) {
        resetView();
        return;
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const node of nodes) {
        minX = Math.min(minX, node.pos.x);
        minY = Math.min(minY, node.pos.y);
        maxX = Math.max(maxX, node.pos.x + nodeWidth(node));
        maxY = Math.max(maxY, node.pos.y + nodeHeight(node) + 60);
      }
      const pad = 40;
      const rect = host.getBoundingClientRect();
      const scale = Math.min(
        MAX_SCALE,
        Math.max(MIN_SCALE, Math.min(
          (rect.width - pad * 2) / Math.max(1, maxX - minX),
          (rect.height - pad * 2) / Math.max(1, maxY - minY),
        )),
      );
      view.scale = scale;
      view.x = (rect.width - (maxX - minX) * scale) / 2 - minX * scale;
      view.y = (rect.height - (maxY - minY) * scale) / 2 - minY * scale;
      applyTransform();
      renderEdges();
    }

    function getView() {
      return { ...view };
    }

    function scrollIntoView(id) {
      const nodeEl = nodeEls.get(id);
      if (!nodeEl) return;
      const rect = host.getBoundingClientRect();
      const r = nodeEl.getBoundingClientRect();
      if (r.left >= rect.left && r.right <= rect.right && r.top >= rect.top && r.bottom <= rect.bottom) return;
      view.x += rect.left + rect.width / 2 - (r.left + r.width / 2);
      view.y += rect.top + rect.height / 2 - (r.top + r.height / 2);
      applyTransform();
      renderEdges();
    }

    applyTransform();

    return {
      render, setSelection, getSelection, renderEdges,
      setScale, zoomBy, resetView, fitView, getView, scrollIntoView,
      screenToWorld, world, viewport,
    };
  }

  return { mount };
}));
