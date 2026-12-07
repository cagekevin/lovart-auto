/**
 * 弹窗外壳（标题栏）—— **唯一实现**。
 *
 * 预设 / 素材库 / 工作流三个弹窗的标题栏完全同构：
 *   `.dialog-head` = 标题 + 可选「加号」+ 关闭。
 * 之前三处各写一份 HTML，工作流那份还自己加了按钮组 ⇒ 长出了不一样的外壳。
 * 现在统一由这里生成，谁都不许再手写 `.dialog-head`。
 *
 * 调用（在 app.js 启动时、绑定按钮之前）：
 *   ModalShell.mountHead({
 *     dialogId: 'presetDialog', titleId: 'presetsTitle', title: '提示词预设',
 *     addId: 'btnPresetNew', addTitle: '新建预设',
 *     closeId: 'btnPresetClose',
 *     svgIcon,                       // 注入 app.js 的 SVG 助手，不复制
 *     extra,                         // 可选：插在标题与加号之间的节点（工作流把控件搬上标题栏）
 *   })
 *
 * 只负责外壳；弹窗内容（列表 / 表单 / 底栏）仍由各自 HTML 提供。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ModalShell = api;
  }
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  function mountHead(options) {
    const dialog = document.getElementById(options.dialogId);
    if (!dialog) throw new Error(`ModalShell: 找不到弹窗 ${options.dialogId}`);
    if (typeof options.svgIcon !== 'function') throw new Error('ModalShell: 需要 svgIcon');

    const previous = dialog.querySelector(':scope > .dialog-head');
    if (previous) previous.remove();

    const head = document.createElement('div');
    head.className = 'dialog-head';

    const title = document.createElement('h2');
    title.className = 'dialog-title';
    title.id = options.titleId;
    title.textContent = options.title || '';
    head.appendChild(title);

    // 可选插槽：工作流把名称 / 保存 / 撤销重做搬上标题栏。由调用方给节点，
    // 这里只负责插入位置（标题之后、加号之前），不认识任何业务控件。
    if (options.extra) head.appendChild(options.extra);

    if (options.addId) {
      const add = document.createElement('button');
      add.className = 'dialog-add';
      add.type = 'button';
      add.id = options.addId;
      add.title = options.addTitle || '新建';
      add.setAttribute('aria-label', add.title);
      add.appendChild(options.svgIcon('i-plus', ''));
      head.appendChild(add);
    }

    const close = document.createElement('button');
    close.className = 'dialog-close';
    close.type = 'button';
    close.id = options.closeId;
    close.title = '关闭（Esc）';
    close.setAttribute('aria-label', '关闭');
    close.appendChild(options.svgIcon('i-close', ''));
    head.appendChild(close);

    dialog.prepend(head);
    return { head, title, add: head.querySelector('.dialog-add'), close };
  }

  return { mountHead };
}));
