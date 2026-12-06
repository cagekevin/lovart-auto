/**
 * 提示词富文本的**芯片格式契约 + DOM 工具**（无框架、无构建）。
 * 浏览器侧挂 `window.PromptChips`；Node 侧走 `module.exports`（与 `workflows.js` 同一 UMD 写法，
 * 因为 `workflows.js` 的改名/删节点要调纯函数 `renameChipLabel` / `removeChipText`）。
 *
 * ── 从哪来 ──────────────────────────────────────────────────────────
 * 形态照搬 maomao 生图节点那一套（`src/components/canvas/shell/promptChipFormat.ts`
 * + `promptChips.ts`）：输入框是 `contentEditable`，`@` 调出素材，选中的素材变成
 * 行内**芯片**（图片芯片带缩略图），序列化成 `@{id:label|thumb}` 字符串存下来。
 *
 * ── 为什么用「字符串里的 token」而不是 DOM 快照 ─────────────────────
 * token 是**纯文本**：能进 JSONL、能进 state.jsonl、能在刷新后重建，
 * 而 DOM 快照不行。且它和"人写的话"共处一个字符串 ⇒ 粘贴、复制、发出去都是一条线。
 *
 * ── 只搬哪几件 ──────────────────────────────────────────────────────
 * 搬：格式契约（读/写同一个正则）· 序列化 / 反序列化 · 生成前解析 ·
 *     芯片插入 / 删除 / 按 id 清理（编辑区与工作流 prompt 共用这一份）。
 * 不搬：创作库预设芯片、上游文本芯片 —— 本工具的素材池**只有垫图**（参考图）。
 *
 * ⚠️ 正则必须是**工厂**（`promptChipRe()`）而不是模块级常量：`/g` 正则带 `lastIndex`
 *    可变状态，共享一个实例时任何一次 `exec` 中途返回都会让下次**从错位置开始**（静默丢匹配）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PromptChips = api;
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // 不用 `ELEMENT_NODE`：Node 侧单测没有浏览器全局，纯字符串函数要能直接 require。
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;

  /**
   * 芯片序列化正则（读侧唯一入口，禁止在别处手写）。
   * 格式：`@{id:label}` 或 `@{id:label|thumbUrl}`（thumb 可选，旧数据向后兼容）。
   * group1 = id · group2 = label · group3 = 可选缩略图 URL（已 encodeURIComponent）。
   */
  function promptChipRe() {
    return /@\{([^:]+):([^|}]*)(?:\|([^}]+))?\}/g;
  }

  /** 芯片串的**唯一构造函数**（写侧唯一入口，与 `promptChipRe` 成对）。 */
  function buildChipText(id, label, thumbUrl) {
    const thumb = thumbUrl ? encodeURIComponent(thumbUrl) : '';
    return thumb ? `@{${id}:${label}|${thumb}}` : `@{${id}:${label}}`;
  }

  /** 零宽空格：芯片前后的光标落点占位（否则行首芯片点不进去）。 */
  const ZWSP = '\u200B';

  function isChipEl(node) {
    return !!node && node.nodeType === ELEMENT_NODE && node.hasAttribute('data-ref-id');
  }

  function isBrEl(node) {
    return !!node && node.nodeType === ELEMENT_NODE && node.tagName === 'BR';
  }

  /** 确保芯片前有光标落点（零宽空格）。 */
  function ensureCaretSlotBeforeChip(chip) {
    const previous = chip.previousSibling;
    if (!previous || isBrEl(previous) || isChipEl(previous)) {
      chip.parentNode.insertBefore(document.createTextNode(ZWSP), chip);
    } else if (previous.nodeType === TEXT_NODE && !previous.textContent) {
      previous.textContent = ZWSP;
    }
  }

  /** 遍历根下所有芯片，补齐落点（删字/换行后调用）。 */
  function normalizeChipSlots(root) {
    for (const chip of Array.from(root.querySelectorAll('[data-ref-id]'))) {
      ensureCaretSlotBeforeChip(chip);
    }
  }

  /**
   * 序列化：`contentEditable` 根 DOM → `@{id:label}` 字符串。
   * 文本节点原样 · `<br>` → `\n` · 芯片 → token · 剔除零宽空格 · 去掉尾部换行。
   *
   * `options.thumb === false` ⇒ **不写缩略图 URL**（工作流模板用：模板只存 id:label，
   * 缩略图在渲染时由 metaMap 现给；编辑区的垫图仍照旧把 thumb 写进 token）。
   */
  function serializeDOM(root, options) {
    const withThumb = !(options && options.thumb === false);
    let result = '';
    const walk = (node) => {
      if (node.nodeType === TEXT_NODE) {
        result += node.textContent || '';
        return;
      }
      if (node.nodeType !== ELEMENT_NODE) return;
      if (node.hasAttribute('data-ref-id')) {
        result += buildChipText(
          node.getAttribute('data-ref-id') || '',
          node.getAttribute('data-ref-label') || '',
          withThumb ? (node.getAttribute('data-ref-thumb') || undefined) : undefined,
        );
        return;
      }
      if (node.tagName === 'BR') {
        result += '\n';
        return;
      }
      for (const child of Array.from(node.childNodes)) walk(child);
    };
    for (const child of Array.from(root.childNodes)) walk(child);
    return result.split(ZWSP).join('').replace(/\n+$/, '');
  }

  /**
   * 建芯片元素（`contentEditable=false` 的行内 span —— 浏览器会把它当**一个整体**删）。
   * 图片芯片带缩略图；缩略图地址写进 `data-ref-thumb` ⇒ 字符串自带，重建后不依赖外部列表。
   */
  function buildChipEl(id, label, thumbnailUrl) {
    const span = document.createElement('span');
    span.className = 'prompt-chip';
    span.contentEditable = 'false';
    span.setAttribute('data-ref-id', id);
    span.setAttribute('data-ref-label', label);
    if (thumbnailUrl) span.setAttribute('data-ref-thumb', thumbnailUrl);
    span.title = label;

    if (thumbnailUrl) {
      const img = document.createElement('img');
      img.className = 'prompt-chip-thumb';
      img.src = thumbnailUrl;
      img.alt = '';
      span.appendChild(img);
    } else {
      const icon = document.createElement('span');
      icon.className = 'prompt-chip-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '@';
      span.appendChild(icon);
    }

    const labelEl = document.createElement('span');
    labelEl.className = 'prompt-chip-label';
    labelEl.textContent = label.length > 16 ? `${label.slice(0, 14)}…` : label;
    span.appendChild(labelEl);
    return span;
  }

  /**
   * 反序列化：`@{id:label}` 文本 → Node[]（文本 + `<br>` + 芯片）。
   *
   * `metaMap` = **当前还有哪些垫图**（`id → {label, url}`）。
   * ⚠️ 没有 meta 的 token **当文字原样保留**，不做成芯片：芯片是"指向某张垫图"的引用，
   *    指空的芯片在发送时会被 `resolvePromptChips` 静默换成空 —— 用户看不到自己少了什么。
   *    传 `null` 就等于"这段文本里没有有效引用"（预设就是这么用的）。
   */
  function renderPromptToNodes(text, metaMap) {
    const nodes = [];
    const pushChip = (chip) => {
      const previous = nodes[nodes.length - 1];
      if (!previous || isBrEl(previous) || isChipEl(previous)) {
        nodes.push(document.createTextNode(ZWSP));
      }
      nodes.push(chip);
    };
    const pushTextWithBreaks = (chunk) => {
      if (!chunk) return;
      chunk.split('\n').forEach((line, index) => {
        if (index > 0) nodes.push(document.createElement('br'));
        if (line) nodes.push(document.createTextNode(line));
      });
    };

    let lastIndex = 0;
    let match;
    const re = promptChipRe();
    while ((match = re.exec(text)) !== null) {
      pushTextWithBreaks(text.slice(lastIndex, match.index));
      const id = match[1];
      const meta = metaMap ? metaMap.get(id) : undefined;
      // 没有 meta ⇒ 这段 token 没有对应的垫图，**当文字原样放回**（见函数头注释）
      if (!meta) {
        pushTextWithBreaks(match[0]);
        lastIndex = re.lastIndex;
        continue;
      }
      // label 以 metaMap（当前最新）为准，字符串里那个可能是旧的
      const label = meta.label || match[2];
      let thumb = '';
      if (match[3]) {
        try {
          thumb = decodeURIComponent(match[3]);
        } catch (error) {
          thumb = match[3];
        }
      }
      if (!thumb && meta.url) thumb = meta.url;
      pushChip(buildChipEl(id, label, thumb));
      lastIndex = re.lastIndex;
    }
    pushTextWithBreaks(text.slice(lastIndex));
    return nodes;
  }

  /**
   * 生成前解析：把 `@{id:label}` 芯片换成纯文本里的显式垫图引用 `[img=图片N]`。
   *
   * · N = **这张图的 url 在 `refImages` 里的位次 + 1** —— 与编辑区缩略图的序号角标、
   *   提交给后端的 `refs` 数组顺序是同一个口径（`refImages` 就传 `draft.refs`，顺序由人拖出来）；
   * · 找不到对应素材的芯片 → 替换为空（不产生垃圾字符）。
   *
   * ⚠️ N **不是「芯片在文本里首次出现的顺序」**：那样把第 3 张拖到最左，文本里还写着
   *    「图片3」，上游的参考图与引用对不上 —— 垫图排序功能等于白做。
   * ⚠️ 为什么不是裸词「图片N」：那样模型会把「图片1」当成画面描述词汇而忽略垫图。
   */
  function resolvePromptChips(rawPrompt, refImages) {
    const urlById = new Map();
    const indexByUrl = new Map();
    for (const ref of refImages || []) {
      if (!ref || !ref.url) continue;
      if (!indexByUrl.has(ref.url)) indexByUrl.set(ref.url, indexByUrl.size + 1);
      if (ref.id) urlById.set(ref.id, ref.url);
    }
    const text = String(rawPrompt || '').replace(
      promptChipRe(),
      (_match, id) => {
        const url = urlById.get(id);
        if (!url) return '';
        return `[img=图片${indexByUrl.get(url)}]`;
      },
    );
    return { text: text.trim() };
  }

  /**
   * 反序列化（[`resolvePromptChips`] 的**逆操作**）：纯文本里的 `[img=图片N]` → 芯片 token。
   *
   * 用途只有一个：把一条历史任务「载入编辑区」时，让文本里的垫图引用重新变回可点的芯片。
   *
   * ⚠️ 与正向是**同一份 `refImages` 顺序**：N 是「第几张垫图」，不是「第几次出现」。
   * ⚠️ N 越界（记录里垫图比文本引用的少）⇒ **原样保留** `[img=图片N]`：
   *    静默改成空等于偷偷删掉人写的一段，他看不出来少了什么。
   */
  function inflatePromptChips(text, refImages) {
    const refs = refImages || [];
    return String(text || '').replace(/\[img=图片(\d+)\]/g, (match, digits) => {
      const ref = refs[Number(digits) - 1];
      if (!ref || !ref.id) return match;
      return buildChipText(ref.id, ref.label || '');
    });
  }

  /**
   * 把一段文本落成编辑区 DOM —— **写提示词的唯一入口**（反序列化 + 芯片光标落点）。
   *
   * 谁在用：`applyDraft`（载入历史任务 / 预设）与「取用预设」。两处各自拼
   * `renderPromptToNodes` + `normalizeChipSlots` 等于两份"怎么写编辑区"，
   * 漏掉 `normalizeChipSlots` 的表现是"行首芯片点不进去"，很难看出来。
   */
  function writePrompt(root, text, metaMap) {
    root.replaceChildren(...renderPromptToNodes(text, metaMap));
    normalizeChipSlots(root);
    return root;
  }

  /**
   * 把芯片插到**当前光标处**（光标不在 root 里就插到末尾）。
   *
   * 谁在用：编辑区 `@` 候选、工作流抽屉的上游引用条 —— 同一个函数，不各写一份。
   * `thumbUrl` 由调用方给（模板不存 URL；渲染时现算）。
   */
  function insertChipAtCursor(root, chip) {
    if (!root || !chip) return;
    const selection = window.getSelection();
    let range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || !root.contains(range.startContainer)) {
      range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    const el = buildChipEl(chip.id, chip.label, chip.thumbUrl);
    range.insertNode(el);
    ensureCaretSlotBeforeChip(el);
    range.setStartAfter(el);
    range.collapse(true);
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    root.focus();
  }

  /** `Backspace`/`Delete` 贴着芯片 ⇒ 删**整个芯片**（返回是否删了）。 */
  function deleteChipNearCursor() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return false;
    const range = selection.getRangeAt(0);
    if (!range.collapsed) return false;
    const node = range.startContainer;
    const offset = range.startOffset;
    if (node.nodeType === TEXT_NODE && offset === 0) {
      const previous = node.previousSibling;
      if (previous && isChipEl(previous)) {
        previous.remove();
        return true;
      }
    }
    if (node.nodeType === ELEMENT_NODE && offset > 0 && isChipEl(node.childNodes[offset - 1])) {
      node.childNodes[offset - 1].remove();
      return true;
    }
    if (
      node.nodeType === TEXT_NODE
      && offset === (node.textContent || '').length
      && isChipEl(node.nextSibling)
    ) {
      node.nextSibling.remove();
      return true;
    }
    return false;
  }

  /** 垫图/上游被移除 ⇒ 富文本里引用它的芯片一并删掉；返回是否改过。 */
  function removeChipsById(root, id) {
    if (!root) return false;
    let changed = false;
    for (const chip of Array.from(root.querySelectorAll('[data-ref-id]'))) {
      if (chip.getAttribute('data-ref-id') !== id) continue;
      chip.remove();
      changed = true;
    }
    if (changed) normalizeChipSlots(root);
    return changed;
  }

  /**
   * 纯文本层：把指定 id 的芯片 label 换成新 label（保留 thumb，id 不动）。
   * 节点改名时由 `workflows.renameNode` 调用 —— 别处不许再手写 `@{}` 正则。
   */
  function renameChipLabel(text, id, label) {
    const re = promptChipRe();
    return String(text || '').replace(re, (match, chipId, _oldLabel, thumb) => {
      if (chipId !== id) return match;
      return thumb ? `@{${chipId}:${label}|${thumb}}` : `@{${chipId}:${label}}`;
    });
  }

  /** 纯文本层：删掉指定 id 的芯片 token（节点被删时清悬空引用）。 */
  function removeChipText(text, id) {
    const re = promptChipRe();
    return String(text || '').replace(re, (match, chipId) => (chipId === id ? '' : match));
  }

  /** 展示用：芯片 token → `@label`（卡片摘要用，不改存储里的原文）。 */
  function plainText(text) {
    return String(text || '').replace(promptChipRe(), (_match, _id, label) => `@${label}`);
  }

  return {
    isChipEl,
    ensureCaretSlotBeforeChip,
    normalizeChipSlots,
    serializeDOM,
    writePrompt,
    buildChipEl,
    resolvePromptChips,
    inflatePromptChips,
    insertChipAtCursor,
    deleteChipNearCursor,
    removeChipsById,
    renameChipLabel,
    removeChipText,
    plainText,
  };
}));
