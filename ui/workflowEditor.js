/**
 * 工作流编辑器控制器（plan 41 §3.2 / §3.4）。
 *
 * ── 职责 ──────────────────────────────────────────────────────────────
 * 持 Definition / 选中集 / 撤销栈 / 脏标记；把画布与节点的意图交给
 * `workflows.js` 的纯函数；绑快捷键；跑执行器（按拓扑层批量 publish）。
 * 进度与产物都不在本弹窗展示 —— 任务全部进任务中心（用户裁定）。
 *
 * ── 对外只有四个方法（ADR-0002：调用方要记的少）─────────────────────
 *   mount({ deps }) -> { open, close, isDirty,
 *                        handleExternalSources(sources, clientPoint, explicitTarget, baseWorld) }
 *
 * ── 依赖全部注入（不自己拿全局）──────────────────────────────────────
 *   deps.dom { el, clear, svgIcon } · imageSrc · defaults · paramOptions ·
 *   notice · openViewer · board · runCopies · libraryImages · showMenuAt ·
 *   menuItem · text · reason · openMenu · closeMenu · wirePromptPaste · onSaved
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowEditor = api;
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /**
   * `publish` 成功时 `Tauri.invoke` 解析为 `null`，失败才是 `{ok:false,...}`。
   * 只把「对象且 ok === false」判失败，避免成功时读 `null.ok` 抛 TypeError。
   */
  function publishFailed(result) {
    return Boolean(result && result.ok === false);
  }

  function mount(options) {
    const deps = options.deps;
    const Workflows = window.Workflows;
    const Chips = window.PromptChips;
    const { el, clear } = deps.dom;
    const $ = (id) => document.getElementById(id);

    let canvas = null;
    let state = null;          // { id, name, definition, selection:Set, past, future, savedSnapshot, savedName }
    let runSeq = 0;            // 同一毫秒连点两次时保证 run_id 不撞
    let imageCache = new Map();   // file -> { path, url, label }
    let unresolved = new Set();   // 取图失败的文件（避免每次 render 重复请求）
    let pickTarget = null;        // 文件选择器要换的是哪个素材节点
    let editing = false;          // prompt/textarea 聚焦中（快捷键让位给原生）

    // ── 基础 ──────────────────────────────────────────────────────────

    function nodeById(id) {
      return state ? Workflows.nodeById(state.definition, id) : null;
    }

    function isDirty() {
      if (!state) return false;
      return Workflows.snapshot(state.definition) !== state.savedSnapshot
        || state.name !== state.savedName;
    }

    function markDirty() {
      $('workflowUnsaved').hidden = !isDirty();
    }

    function pushHistory(baseline) {
      if (!state) return;
      state.past.push(baseline || Workflows.snapshot(state.definition));
      if (state.past.length > 50) state.past.shift();
      state.future.length = 0;
      markDirty();
      syncHistoryButtons();
    }

    function syncHistoryButtons() {
      $('btnWorkflowUndo').disabled = !state || state.past.length === 0;
      $('btnWorkflowRedo').disabled = !state || state.future.length === 0;
    }

    function mutate(transform, opts) {
      if (!state) return;
      const settings = opts || {};
      if (settings.history !== false) pushHistory();
      state.definition = transform(state.definition);
      markDirty();
      if (settings.render !== false) renderAll();
    }

    function applySnapshot(serialized) {
      if (!state) return;
      state.definition = JSON.parse(serialized);
      const ids = new Set(state.definition.nodes.map((node) => node.id));
      state.selection = new Set([...state.selection].filter((id) => ids.has(id)));
      markDirty();
      renderAll();
      syncHistoryButtons();
    }

    function undo() {
      if (!state || !state.past.length) return;
      state.future.push(Workflows.snapshot(state.definition));
      applySnapshot(state.past.pop());
    }

    function redo() {
      if (!state || !state.future.length) return;
      state.past.push(Workflows.snapshot(state.definition));
      applySnapshot(state.future.pop());
    }

    // ── 渲染 ──────────────────────────────────────────────────────────

    function renderAll() {
      if (!state) return;
      canvas.render(state.definition, { selection: state.selection });
      markDirty();
      syncHistoryButtons();
    }

    /** 把新出现的素材文件解析成可显示 URL；解析完再画一次。 */
    async function refreshImages() {
      if (!state) return;
      const files = state.definition.nodes
        .filter((node) => node.type === 'material' && node.file)
        .map((node) => node.file)
        .filter((file) => !imageCache.has(file) && !unresolved.has(file));
      if (!files.length) return;
      const result = await Workflows.resolveImages(files);
      if (!result.ok) {
        files.forEach((file) => unresolved.add(file));
        return;
      }
      for (const image of result.images) {
        imageCache.set(image.file, {
          path: image.path,
          url: deps.imageSrc(image.path),
          label: image.label,
        });
      }
      renderAll();
    }

    function tagOf(node) {
      if (node.type !== 'generate') return '';
      return [node.ratio, node.size].filter(Boolean).join(' · ');
    }

    function renderBody(node, host) {
      if (node.type === 'text') return renderTextBody(node, host);
      if (node.type === 'material') return renderMaterialBody(node, host);
      return renderGenerateBody(node, host);
    }

    function renderTextBody(node, host) {
      const area = el('textarea', 'wf-text-input');
      area.value = node.content;
      area.placeholder = '输入提示词或分镜脚本…';
      area.spellcheck = false;
      const meta = el('div', 'wf-text-meta');
      const count = el('span', 'wf-count', `${node.content.length} 字`);
      meta.appendChild(count);
      host.appendChild(area);
      host.appendChild(meta);

      let baseline = null;
      area.addEventListener('focus', () => {
        editing = true;
        baseline = Workflows.snapshot(state.definition);
      });
      area.addEventListener('input', () => {
        if (baseline) {
          pushHistory(baseline);
          baseline = null;
        }
        state.definition = Workflows.updateNode(state.definition, node.id, { content: area.value });
        count.textContent = `${area.value.length} 字`;
        markDirty();
      });
      area.addEventListener('blur', () => {
        editing = false;
      });
    }

    function renderMaterialBody(node, host) {
      const box = el('div', 'wf-material');
      box.tabIndex = 0;
      if (!node.file) {
        box.classList.add('is-empty');
        // 只有中间这个按钮点开选图；拖动卡片本身不会误触上传。
        const pick = el('button', 'wf-material-pick');
        pick.type = 'button';
        pick.title = '点击选择图片';
        if (deps.dom.svgIcon) pick.appendChild(deps.dom.svgIcon('i-img', ''));
        pick.appendChild(el('span', '', '选择图片'));
        pick.addEventListener('click', (event) => {
          event.stopPropagation();
          pickTarget = node.id;
          $('workflowImagePicker').click();
        });
        box.appendChild(pick);
      } else {
        const cached = imageCache.get(node.file);
        if (cached && cached.url) {
          const img = document.createElement('img');
          img.src = cached.url;
          img.alt = cached.label || '';
          img.draggable = false;
          box.appendChild(img);
          box.title = '双击看大图';
          box.addEventListener('dblclick', (event) => {
            event.stopPropagation();
            deps.openViewer(cached.path);
          });
        } else {
          box.classList.add('is-empty');
          if (deps.dom.svgIcon) box.appendChild(deps.dom.svgIcon('i-img', ''));
          box.appendChild(el('span', 'wf-material-name', node.file));
          box.title = '这张图不在盘上';
        }
      }
      host.appendChild(box);
    }

    function renderGenerateBody(node, host) {
      const preview = el('div', 'wf-gen-preview');
      const text = Chips.plainText(node.content).trim();
      preview.textContent = text || '在下方填写提示词';
      if (!text) preview.classList.add('is-empty');
      host.appendChild(preview);
    }

    function renderDrawer(node, host) {
      host.appendChild(renderRefStrip(node, host));
      const promptEl = el('div', 'wf-prompt');
      promptEl.contentEditable = 'true';
      promptEl.spellcheck = false;
      promptEl.setAttribute('role', 'textbox');
      promptEl.setAttribute('aria-multiline', 'true');
      host.appendChild(promptEl);
      const metaMap = new Map(
        state.definition.nodes.map((item) => [item.id, { label: item.title, url: materialUrl(item) }]),
      );
      Chips.writePrompt(promptEl, node.content, metaMap);

      let baseline = null;
      promptEl.addEventListener('focus', () => {
        editing = true;
        baseline = Workflows.snapshot(state.definition);
      });
      promptEl.addEventListener('input', () => {
        if (baseline) {
          pushHistory(baseline);
          baseline = null;
        }
        state.definition = Workflows.updateNode(state.definition, node.id, {
          content: Chips.serializeDOM(promptEl, { thumb: false }),
        });
        markDirty();
      });
      promptEl.addEventListener('blur', () => {
        editing = false;
      });
      promptEl.addEventListener('keydown', (event) => {
        if (event.key === 'Backspace' || event.key === 'Delete') {
          if (Chips.deleteChipNearCursor()) {
            event.preventDefault();
            Chips.normalizeChipSlots(promptEl);
            state.definition = Workflows.updateNode(state.definition, node.id, {
              content: Chips.serializeDOM(promptEl, { thumb: false }),
            });
            markDirty();
          }
        }
        event.stopPropagation();
      });
      deps.wirePromptPaste(promptEl, {
        onImages: (files) => handleExternalSources(files.map((file) => ({ kind: 'data', value: file })), null, node.id),
        onChange: () => {
          pushHistory();
          state.definition = Workflows.updateNode(state.definition, node.id, {
            content: Chips.serializeDOM(promptEl, { thumb: false }),
          });
          markDirty();
        },
      });

      // prompt 里的芯片跟着引用条即时变化的唯一交点：引用条操作后重画整个抽屉。
      host.appendChild(renderParams(node));
    }

    function materialUrl(node) {
      if (!node || node.type !== 'material' || !node.file) return '';
      const cached = imageCache.get(node.file);
      return cached ? cached.url : '';
    }

    function renderRefStrip(node) {
      const strip = el('div', 'wf-refs');
      const sources = Workflows.incomingSources(state.definition, node.id);
      const promptEl = () => nodeElPrompt(node.id);
      if (!sources.length) {
        strip.appendChild(el('span', 'wf-refs-empty', '上游：无'));
      }
      for (const source of sources) {
        const isImage = source.type === 'material';
        const insertable = source.type !== 'text'; // 文本上游会拼进 prompt，不需要芯片
        const chip = el('button', `wf-ref${isImage ? ' is-img' : ' is-text'}`);
        chip.type = 'button';
        chip.title = insertable ? '点击插入引用' : `文本会直接拼进提示词：${source.label}`;
        if (isImage) {
          const img = document.createElement('img');
          img.src = materialUrl(nodeById(source.stepId)) || '';
          img.alt = source.label;
          chip.appendChild(img);
        } else {
          chip.appendChild(el('span', 'wf-ref-label', `@${source.label}`));
        }
        if (insertable) {
          chip.addEventListener('click', (event) => {
            event.stopPropagation();
            const target = promptEl();
            if (!target) return;
            const thumb = isImage ? materialUrl(nodeById(source.stepId)) : '';
            Chips.insertChipAtCursor(target, { id: source.stepId, label: source.label, thumbUrl: thumb });
            pushHistory();
            state.definition = Workflows.updateNode(state.definition, node.id, {
              content: Chips.serializeDOM(target, { thumb: false }),
            });
            markDirty();
          });
        }
        const cut = el('span', 'wf-ref-cut', '×');
        cut.title = '断开这条上游引用';
        cut.addEventListener('click', (event) => {
          event.stopPropagation();
          mutate((def) => Workflows.disconnect(def, source.stepId, node.id));
        });
        chip.appendChild(cut);
        strip.appendChild(chip);
      }
      return strip;
    }

    function nodeElPrompt(nodeId) {
      const nodeEl = document.querySelector(`.wf-node[data-id="${nodeId}"]`);
      return nodeEl ? nodeEl.querySelector('.wf-prompt') : null;
    }

    function renderParams(node) {
      const row = el('div', 'wf-params');
      const opts = deps.paramOptions();
      const models = opts.models || [];
      const modelValues = models.map((model) => model.alias);
      const nameByAlias = new Map(models.map((model) => [model.alias, model.name || model.alias]));

      const add = (values, current, textOf, onChange) => {
        const wrap = el('div', 'wf-param');
        window.ParamSelect.mount({
          container: wrap,
          values,
          current,
          textOf,
          openMenu: deps.openMenu,
          closeMenu: deps.closeMenu,
          onChange,
        });
        row.appendChild(wrap);
      };

      add(modelValues, node.model, (alias) => nameByAlias.get(alias) || alias, (value) => {
        mutate((def) => Workflows.updateNode(def, node.id, { model: value }));
      });
      add(opts.ratios || [], node.ratio, (value) => value, (value) => {
        mutate((def) => Workflows.updateNode(def, node.id, { ratio: value }));
      });
      add(opts.sizes || [], node.size, (value) => value, (value) => {
        mutate((def) => Workflows.updateNode(def, node.id, { size: value }));
      });
      return row;
    }

    // ── 节点操作 ──────────────────────────────────────────────────────

    function defaultsFor(type) {
      const base = deps.defaults();
      const def = state.definition;
      const init = { title: Workflows.nextTitle(def, type) };
      if (type === 'generate') {
        const opts = deps.paramOptions();
        init.model = base.model || opts.models?.[0]?.alias || '';
        init.ratio = base.ratio || opts.ratios?.[0] || '';
        init.size = base.size || opts.sizes?.[0] || '';
      }
      return init;
    }

    function addNodeAt(type, worldPos) {
      const node = Workflows.makeNode(type, worldPos, {
        ...defaultsFor(type),
        id: Workflows.newNodeId(state.definition),
      });
      mutate((def) => Workflows.addNode(def, node));
      state.selection = new Set([node.id]);
      renderAll();
      canvas.scrollIntoView(node.id);
      return node;
    }

    function deleteNodes(ids) {
      if (!ids.length) return;
      mutate((def) => ids.reduce((acc, id) => Workflows.removeNode(acc, id), def));
      state.selection = new Set();
    }

    function duplicateNode(id) {
      const before = new Set(state.definition.nodes.map((node) => node.id));
      mutate((def) => Workflows.duplicateNode(def, id));
      const fresh = state.definition.nodes.find((node) => !before.has(node.id));
      if (fresh) {
        state.selection = new Set([fresh.id]);
        renderAll();
      }
    }

    function connect(from, to) {
      const result = Workflows.connect(state.definition, from, to);
      if (!result.ok) {
        flashPort(to, 'is-rejected');
        return;
      }
      mutate(() => result.definition);
    }

    function flashPort(nodeId, className) {
      const port = document.querySelector(`.wf-node[data-id="${nodeId}"] .wf-port-in`);
      if (!port) return;
      port.classList.add(className);
      setTimeout(() => port.classList.remove(className), 400);
    }

    function connectBlank(from, worldPos, clientPos) {
      if (!state) return;
      const menu = el('div', 'menu');
      const items = [
        ['文本节点', 'text'],
        ['素材节点', 'material'],
        ['图片生成节点', 'generate'],
      ];
      for (const [label, type] of items) {
        menu.appendChild(deps.menuItem(`${label} · 连接`, () => {
          deps.closeMenu();
          const node = Workflows.makeNode(type, worldPos, {
            ...defaultsFor(type),
            id: Workflows.newNodeId(state.definition),
          });
          const linked = Workflows.connect(Workflows.addNode(state.definition, node), from, node.id);
          if (!linked.ok) {
            deps.notice(deps.text.shape[linked.code] || deps.text.shape.fallback);
            return;
          }
          pushHistory();
          state.definition = Workflows.addNode(state.definition, node);
          state.definition = Workflows.connect(state.definition, from, node.id).definition;
          state.selection = new Set([node.id]);
          renderAll();
          markDirty();
        }));
      }
      deps.showMenuAt(menu, clientPos.x, clientPos.y);
    }

    function contextMenu(target, clientPoint) {
      if (!target.nodeId) {
        const menu = el('div', 'menu');
        const items = [
          ['新建文本节点', 'text'],
          ['新建素材节点', 'material'],
          ['新建图片生成节点', 'generate'],
        ];
        for (const [label, type] of items) {
          menu.appendChild(deps.menuItem(label, () => {
            deps.closeMenu();
            addNodeAt(type, target.world);
          }));
        }
        menu.appendChild(el('div', 'menu-sep'));
        menu.appendChild(deps.menuItem('从素材库导入…', () => {
          deps.closeMenu();
          importFromLibrary(target.world, clientPoint);
        }));
        menu.appendChild(deps.menuItem('自动整理画布', () => {
          deps.closeMenu();
          mutate((def) => Workflows.autoLayout(def));
        }));
        deps.showMenuAt(menu, clientPoint.x, clientPoint.y);
        return;
      }
      const node = nodeById(target.nodeId);
      if (!node) return;
      const menu = el('div', 'menu');
      if (node.type === 'material') {
        menu.appendChild(deps.menuItem('更换图片', () => {
          deps.closeMenu();
          pickTarget = node.id;
          $('workflowImagePicker').click();
        }));
        if (node.file) {
          menu.appendChild(deps.menuItem('移除图片', () => {
            deps.closeMenu();
            mutate((def) => Workflows.updateNode(def, node.id, { file: '' }));
          }));
        }
        menu.appendChild(el('div', 'menu-sep'));
      }
      menu.appendChild(deps.menuItem('复制节点', () => {
        deps.closeMenu();
        duplicateNode(node.id);
      }));
      menu.appendChild(deps.menuItem('删除节点', () => {
        deps.closeMenu();
        deleteNodes([node.id]);
      }, true));
      deps.showMenuAt(menu, clientPoint.x, clientPoint.y);
    }

    // ── 图片导入 ──────────────────────────────────────────────────────

    async function toInputs(sources) {
      const inputs = [];
      for (const source of sources) {
        if (source.kind === 'data' && typeof source.value !== 'string') {
          const urls = await window.ImageIntake.readAsDataUrls([source.value]);
          inputs.push(...urls);
        } else {
          inputs.push(String(source.value));
        }
      }
      return inputs;
    }

    function worldCenter() {
      const host = $('workflowCanvas').getBoundingClientRect();
      return canvas.screenToWorld(host.left + host.width / 2, host.top + host.height / 2);
    }

    /** 快键建节点：跟随当前选中的那个节点往右 320，否则落在视口中心（plan §3.2）。 */
    function spawnPos() {
      if (state && state.selection.size === 1) {
        const node = nodeById(Array.from(state.selection)[0]);
        if (node) return { x: node.pos.x + 320, y: node.pos.y };
      }
      return worldCenter();
    }

    async function handleExternalSources(sources, clientPoint, explicitTarget, baseWorld) {
      if (!state || !sources || !sources.length) return;
      let targetId = explicitTarget || null;
      if (!targetId && clientPoint) {
        const hit = document.elementFromPoint(clientPoint.x, clientPoint.y);
        const nodeEl = hit && hit.closest ? hit.closest('.wf-node') : null;
        if (nodeEl && nodeEl.dataset.type === 'material') targetId = nodeEl.dataset.id;
      }
      if (!targetId && state.selection.size === 1) {
        const only = nodeById(Array.from(state.selection)[0]);
        if (only && only.type === 'material') targetId = only.id;
      }

      // 错误出口只此一处：`toInputs` 解码与 `importImages` 命令失败都在这里说话，
      // 三个调用点（素材库下拉 / prompt 粘贴 / 文件选择器）不再各自 catch。
      let inputs;
      let result;
      try {
        inputs = await toInputs(sources);
        if (!inputs.length) return;
        result = await Workflows.importImages(inputs);
      } catch (error) {
        deps.notice(`${deps.text.importFailed}${error}`);
        return;
      }
      if (!result.ok) {
        deps.notice(`${deps.text.importFailed}${result.detail}`);
        return;
      }
      for (const image of result.images) {
        imageCache.set(image.file, {
          path: image.path,
          url: deps.imageSrc(image.path),
          label: image.label,
        });
      }
      if (targetId) {
        mutate((def) => Workflows.updateNode(def, targetId, { file: result.images[0].file }));
        if (result.images.length > 1) addImagesAsNodes(result.images.slice(1), clientPoint, 1, baseWorld);
        return;
      }
      addImagesAsNodes(result.images, clientPoint, 0, baseWorld);
    }

    function addImagesAsNodes(images, clientPoint, offsetIndex, baseWorld) {
      if (!images.length) return;
      const base = baseWorld || (clientPoint
        ? canvas.screenToWorld(clientPoint.x, clientPoint.y)
        : worldCenter());
      pushHistory();
      const fresh = [];
      images.forEach((image, index) => {
        const slot = offsetIndex + index;
        const pos = {
          x: Math.round(base.x + (slot % 3) * 280),
          y: Math.round(base.y + Math.floor(slot / 3) * 200),
        };
        const node = Workflows.makeNode('material', pos, {
          id: Workflows.newNodeId(state.definition),
          title: Workflows.nextTitle(state.definition, 'material'),
          file: image.file,
        });
        state.definition = Workflows.addNode(state.definition, node);
        fresh.push(node.id);
      });
      state.selection = new Set(fresh);
      markDirty();
      renderAll();
      const last = fresh[fresh.length - 1];
      if (last) canvas.scrollIntoView(last);
    }

    /** 素材库图片下拉：复用项目唯一菜单实现，点一张就走画布的导入路径。 */
    async function importFromLibrary(worldPos, clientPoint) {
      const listed = await deps.libraryImages();
      if (!listed.ok) {
        deps.notice(deps.reason(listed, 'library'));
        return;
      }
      if (!listed.images.length) {
        deps.notice(deps.text.libraryEmpty);
        return;
      }
      const menu = el('div', 'menu wf-library-menu');
      for (const image of listed.images) {
        menu.appendChild(deps.menuItem(image.name, () => {
          deps.closeMenu();
          void handleExternalSources([{ kind: 'path', value: image.path }], null, null, worldPos);
        }));
      }
      deps.showMenuAt(menu, clientPoint.x, clientPoint.y);
    }

    // ── 运行 ──────────────────────────────────────────────────────────
    // 本项目**没有取消语义**：已 publish 的任务撤不回来。「运行」只做一件事——发一批。
    // 进度**不在工作流弹窗里显示**：任务全部进待发/任务中心，用户去那里看
    // （用户裁定：不要在工作流弹窗另造一套批次进度）。

    function waitStep(runId, stepId) {
      return new Promise((resolve) => {
        const tick = () => {
          const board = deps.board();
          const tasks = (board && board.tasks) || [];
          const record = tasks.find((task) => task.runId === runId && task.stepId === stepId);
          if (record) {
            if (record.status === 'done') {
              const files = (record.filesPresent || [])
                .filter((item) => item.present)
                .map((item) => item.file);
              resolve({ ok: true, files });
              return;
            }
            // 终态判据只读后端下发的 group（group.rs 唯一真源）：
            // finished = 本轮终态（no_artifact / failed），waiting = needs_confirm；
            // 其余（active / queued，含 timeout / unresolved / download_failed）后端还在推进，继续等。
            if (record.group === 'finished' || record.group === 'waiting') {
              resolve({
                ok: false,
                status: record.status,
                reason: record.statusLabel || record.status,
              });
              return;
            }
          }
          setTimeout(tick, 1000);
        };
        tick();
      });
    }

    async function runWorkflow() {
      if (!state) return;
      // 本批按点「运行」这一刻的定义跑；之后改画布不影响在跑的批次（plan 38 §193）。
      const def = structuredClone(state.definition);
      const shape = Workflows.validateDefinition(def);
      if (!shape.ok) {
        deps.notice(deps.text.shape[shape.code] || deps.text.shape.fallback);
        return;
      }
      const sorted = Workflows.topoSort(def);
      if (!sorted.ok) {
        deps.notice(deps.text.shape[sorted.code] || deps.text.shape.fallback);
        return;
      }
      const copies = deps.runCopies();
      if (!copies) {
        deps.notice(deps.text.badCopies);
        return;
      }
      const generateCount = def.nodes.filter((node) => node.type === 'generate').length;
      deps.notice(deps.text.runStarted(generateCount, copies));

      // N 轮串行：上一轮整条链（含「生图1 的产物喂生图2」）走完，才发下一轮。
      // 每轮一个独立 runId；外面不 await 这个 IIFE ⇒ 再点「运行」仍会另发一批。
      void (async () => {
        const rounds = [];
        for (let i = 0; i < copies; i += 1) {
          runSeq += 1;
          const runId = `wf-${Date.now().toString(36)}-${runSeq}`;
          try {
            rounds.push(await executeRun(runId, def, sorted.order));
          } catch (error) {
            console.error('[workflow] 执行器异常：', error);
            rounds.push({ successIds: [], failIds: [], skipIds: [], reasons: new Map(), needsConfirm: new Set() });
          }
        }
        // 所有轮次结束后只发一条总汇总，不逐轮刷屏。
        const total = (key) => rounds.reduce((sum, r) => sum + r[key].length, 0);
        let message = deps.text.runSummary(
          total('successIds'), total('failIds'), total('skipIds'), copies,
        );
        const failedDetails = rounds.flatMap((r) => r.failIds.slice(0, 3).map((id) => {
          const node = Workflows.nodeById(def, id);
          const reason = r.reasons.get(id);
          return `${node && node.title ? node.title : id}${reason ? `（${reason}）` : ''}`;
        })).slice(0, 3);
        if (failedDetails.length) message += `；${deps.text.runFailedDetail}${failedDetails.join('、')}`;
        const skipped = rounds.find((r) => r.skipIds.length);
        if (skipped) {
          const id = skipped.skipIds[0];
          const node = Workflows.nodeById(def, id);
          const reason = skipped.reasons.get(id);
          message += `；${deps.text.runSkippedDetail}${node && node.title ? node.title : id}${reason ? `（${reason}）` : ''}`;
        }
        const needsConfirm = rounds.reduce((sum, r) => sum + r.needsConfirm.size, 0);
        if (needsConfirm) message += `；${needsConfirm}${deps.text.needsConfirmNote}`;
        deps.notice(message);
      })();
    }

    async function executeRun(runId, def, order) {
      const products = new Map();
      const failed = new Set();
      const skipped = new Set();
      const reasons = new Map();
      const needsConfirm = new Set();
      const generateIds = def.nodes
        .filter((node) => node.type === 'generate')
        .map((node) => node.id);

      // 按拓扑层级：同一层的生成节点**一次 publish_queue 发多条**（plan 38 §4/D5）。
      const levelOf = new Map();
      const levels = [];
      for (const id of order) {
        const parents = def.edges.filter((edge) => edge.to === id);
        const level = parents.length
          ? Math.max(...parents.map((edge) => (levelOf.get(edge.from) ?? 0) + 1))
          : 0;
        levelOf.set(id, level);
        if (!levels[level]) levels[level] = [];
        levels[level].push(id);
      }

      for (const ids of levels) {
        if (!ids) continue;
        const tasks = [];
        const batch = [];

        for (const id of ids) {
          const node = Workflows.nodeById(def, id);
          const incoming = Workflows.incomingSources(def, id);
          const blockedBy = incoming.find(
            (source) => failed.has(source.stepId) || skipped.has(source.stepId),
          );
          if (blockedBy) {
            skipped.add(id);
            // 跳过原因沿用最上游那条：用户看到的是「素材缺失」，不是笼统的「上游未成功」。
            reasons.set(id, reasons.get(blockedBy.stepId) || deps.text.skippedUpstream);
            continue;
          }

          if (node.type === 'text') {
            products.set(id, []);
            continue;
          }

          if (node.type === 'material') {
            if (!node.file) {
              skipped.add(id);
              reasons.set(id, deps.text.skippedMaterial);
              continue;
            }
            const resolved = await Workflows.resolveImages([node.file]);
            if (!resolved.ok || !resolved.images[0]) {
              skipped.add(id);
              reasons.set(id, deps.text.skippedMaterial);
              continue;
            }
            products.set(id, [resolved.images[0].path]);
            continue;
          }

          const refs = [];
          const refImages = [];
          const extras = [];
          for (const source of incoming) {
            if (source.type === 'text') {
              const upstream = Workflows.nodeById(def, source.stepId);
              if (upstream && upstream.content.trim()) extras.push(upstream.content.trim());
              continue;
            }
            for (const file of products.get(source.stepId) || []) {
              refs.push(file);
              refImages.push({ id: source.stepId, url: file });
            }
          }
          const resolved = Chips.resolvePromptChips(node.content, refImages).text;
          const prompt = [...extras, resolved].filter(Boolean).join('\n\n');
          if (!prompt) {
            skipped.add(id);
            reasons.set(id, deps.text.skippedEmptyPrompt);
            continue;
          }

          tasks.push({
            prompt,
            model: node.model,
            ratio: node.ratio,
            size: node.size,
            refs,
            run_id: runId,
            step_id: id,
          });
          batch.push(id);
        }

        if (!tasks.length) continue;

        let waitIds = batch.slice();
        const published = await Workflows.publish(tasks);
        if (publishFailed(published)) {
          // 一次 publish 是**全有全无**：回退为逐条发，避免一条坏任务拖死同层其它步。
          // 只有同步校验失败会走到这里（`publish` 在 `start_run` 之前返回 Err），
          // 所以重发不会造成同一任务被提交两次。
          waitIds = [];
          for (let index = 0; index < tasks.length; index += 1) {
            const id = batch[index];
            const one = await Workflows.publish([tasks[index]]);
            if (publishFailed(one)) {
              failed.add(id);
              const detail = one && one.detail ? `：${one.detail}` : '';
              reasons.set(id, `${deps.text.publishFailed}${detail}`);
            } else {
              waitIds.push(id);
            }
          }
        }

        if (!waitIds.length) continue;
        const outcomes = await Promise.all(waitIds.map((id) => waitStep(runId, id)));
        outcomes.forEach((outcome, index) => {
          const id = waitIds[index];
          if (outcome.ok && outcome.files.length) {
            products.set(id, outcome.files);
            return;
          }
          // done 但一张产物都没有、或终态失败：下游都不能拿空 refs 假装有垫图。
          failed.add(id);
          if (outcome.status === 'needs_confirm') {
            needsConfirm.add(id);
            reasons.set(id, deps.text.needsConfirm);
          } else {
            reasons.set(id, outcome.reason || deps.text.noArtifact);
          }
        });
      }

      // 统计交回 runWorkflow 合并成一条总汇总（N 遍只说一次），这里不发通知。
      const successIds = generateIds.filter((id) => (products.get(id) || []).length > 0);
      const failIds = generateIds.filter((id) => failed.has(id));
      const skipIds = generateIds.filter((id) => !failed.has(id) && !successIds.includes(id));
      skipIds.forEach((id) => {
        if (!reasons.has(id)) reasons.set(id, deps.text.skippedUnstarted);
      });
      return { successIds, failIds, skipIds, reasons, needsConfirm };
    }

    // ── 保存 / 开关 ───────────────────────────────────────────────────

    async function save() {
      if (!state) return;
      const name = $('workflowName').value.trim();
      if (!name) {
        deps.notice(deps.text.shape.emptyName);
        return;
      }
      state.name = name;
      const shape = Workflows.validateDefinition(state.definition);
      if (!shape.ok) {
        deps.notice(deps.text.shape[shape.code] || deps.text.shape.fallback);
        return;
      }
      const result = state.id
        ? await Workflows.update(state.id, name, state.definition)
        : await Workflows.create(name, state.definition);
      if (!result.ok) {
        deps.notice(deps.reason(result, 'workflows'));
        return;
      }
      if (!state.id) {
        // `create` 只回 {ok:true}、不回 id（后端现状）⇒ 重读列表认领最新那条（后端 insert(0)）。
        const listed = await Workflows.list();
        if (listed.ok && listed.workflows[0] && listed.workflows[0].name === name) {
          state.id = listed.workflows[0].id;
        }
      }
      state.savedSnapshot = Workflows.snapshot(state.definition);
      state.savedName = name;
      markDirty();
      deps.notice('已保存');
      if (deps.onSaved) deps.onSaved();
    }

    function open(workflow) {
      const definition = workflow && workflow.definition
        ? structuredClone(workflow.definition)
        : Workflows.emptyDefinition();
      state = {
        id: workflow ? workflow.id : null,
        name: workflow ? workflow.name : '',
        definition,
        selection: new Set(definition.nodes[0] ? [definition.nodes[0].id] : []),
        past: [],
        future: [],
        savedSnapshot: Workflows.snapshot(definition),
        savedName: workflow ? workflow.name : '',
      };
      imageCache = new Map();
      unresolved = new Set();
      $('workflowName').value = state.name;
      canvas.resetView();
      renderAll();
      refreshImages();
      // 进度与产物都不在弹窗里展示：任务中心（用户裁定）。
      $('workflowName').focus();
    }

    function close() {
      // **关弹窗不等于停流程**：执行器活在这个 app 里，只有退出 app 才会断。
      // 这里只收起界面；已发任务照跑，未发步骤继续发。
      state = null;
      imageCache = new Map();
      unresolved = new Set();
      $('workflowUnsaved').hidden = true;
    }

    // ── 事件绑定 ──────────────────────────────────────────────────────

    canvas = window.WorkflowCanvas.mount($('workflowCanvas'), {
      dom: deps.dom,
      imageSrc: deps.imageSrc,
      tagOf,
      renderBody,
      renderDrawer,
      onZoom: (scale) => {
        const label = $('workflowZoomLabel');
        if (!label) return;
        label.textContent = `${Math.round(scale * 100)}%`;
      },
      onSelect: (ids) => {
        if (!state) return;
        state.selection = new Set(ids);
      },
      onDragStart: () => pushHistory(),
      onNodesMoved: (positions) => {
        if (!state) return;
        let def = state.definition;
        for (const entry of positions) def = Workflows.moveNode(def, entry.id, entry.pos);
        state.definition = def;
        markDirty();
        canvas.renderEdges();
      },
      onConnect: connect,
      onConnectBlank: connectBlank,
      onDisconnect: (from, to) => mutate((def) => Workflows.disconnect(def, from, to)),
      onContext: contextMenu,
      onDuplicate: duplicateNode,
      onDelete: (id) => deleteNodes([id]),
      onRename: (id, title) => mutate((def) => Workflows.renameNode(def, id, title)),
    });

    $('btnWorkflowZoomOut').addEventListener('click', () => canvas.zoomBy(0.92));
    $('btnWorkflowZoomIn').addEventListener('click', () => canvas.zoomBy(1.08));
    $('btnWorkflowZoomFit').addEventListener('click', () => canvas.fitView());
    $('btnWorkflowUndo').addEventListener('click', undo);
    $('btnWorkflowRedo').addEventListener('click', redo);
    $('btnWorkflowSave').addEventListener('click', save);
    $('btnWorkflowRun').addEventListener('click', runWorkflow);
    $('workflowName').addEventListener('input', () => {
      if (!state) return;
      state.name = $('workflowName').value;
      markDirty();
    });

    $('workflowImagePicker').addEventListener('change', async (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (!files.length) return;
      const target = pickTarget;
      pickTarget = null;
      await handleExternalSources(
        files.map((file) => ({ kind: 'data', value: file })),
        null,
        target,
      );
    });

    document.addEventListener('keydown', (event) => {
      if (!state || $('workflowFormView').hidden) return;
      const inField = event.target.closest
        && event.target.closest('input, textarea, [contenteditable="true"]');
      const meta = event.metaKey || event.ctrlKey;

      if (meta && event.key.toLowerCase() === 's') {
        event.preventDefault();
        save();
        return;
      }
      if (meta && event.key === 'Enter') {
        event.preventDefault();
        runWorkflow();
        return;
      }
      if (inField) return;

      if (meta && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (meta && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        canvas.setSelection(state.definition.nodes.map((node) => node.id));
        return;
      }
      if (event.key === 'Escape') {
        canvas.setSelection([]);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        deleteNodes(Array.from(state.selection));
        return;
      }
      if (event.key.toLowerCase() === 'q') {
        addNodeAt('text', spawnPos());
        return;
      }
      if (event.key.toLowerCase() === 'w') {
        addNodeAt('generate', spawnPos());
        return;
      }
      if (event.key === '=' || event.key === '+') {
        canvas.zoomBy(1.08);
        return;
      }
      if (event.key === '-') {
        canvas.zoomBy(0.92);
        return;
      }
      if (event.key === '0') {
        canvas.resetView();
      }
    });

    return {
      open,
      close,
      isDirty,
      handleExternalSources,
    };
  }

  return { mount };
}));
