/**
 * 参数下拉（模型 / 比例 / 尺寸）—— **唯一实现**（`docs/plan/41` §3.3.4）。
 *
 * 为什么单独成文件：编辑区的三个下拉与工作流生成节点抽屉里的下拉必须是**同一份逻辑**。
 * 原先 `renderParamSelect` / `buildSelectMenu` / `onSelectMenuKeydown` 只认全局 id，
 * 工作流要用就只能抄一遍 ⇒ 两份真相。这里把它们抽成接受 **`<select>` 元素** 的纯函数，
 * 两边都调这一份。
 *
 *   withCurrent(values, current)      -> string[]   候选里没有 current 就补一项（**不改原数组**）
 *   fillSelect(select, values, current) -> string   重画选项并落值（等价原 renderParamSelect）
 *   buildMenu(select, onPick)         -> HTMLElement 按选项画菜单，点一项回调 onPick(value, select)
 *   menuKeydown(event, anchor, opts)  -> void       ↑↓ 换焦点、Esc 收起（opts: { menu, close }）
 *   mount(opts)                       -> handle     在任意容器里装一个自绘下拉（工作流用）
 *
 * ⚠️ 不负责浮层定位 / 同一时刻只开一个：那两件事仍由宿主的 `showMenu` / `closeMenu`
 *    唯一实现承担（`app.js`）。这里只造 DOM、画选项、管键盘 —— 不复制定位逻辑。
 *
 * 浏览器侧挂 `window.ParamSelect`，Node 侧走 `module.exports`（与 `workflows.js` 同一 UMD 写法）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ParamSelect = api;
  }
}(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /** 候选里没有 `current` 就补一项；**不改原数组**（RATIOS / SIZES 是共享常量）。 */
  function withCurrent(values, current) {
    const list = Array.isArray(values) ? values.slice() : [];
    if (current && !list.includes(current)) list.push(current);
    return list;
  }

  function fillSelect(select, values, current, textOf) {
    const label = textOf || ((value) => value);
    const list = withCurrent(values, current);
    select.replaceChildren();
    for (const value of list) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label(value);
      select.appendChild(option);
    }
    select.value = list.includes(current) ? current : (list[0] || '');
    return select.value;
  }

  function buildMenu(select, onPick) {
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'listbox');
    for (const option of Array.from(select.options)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'menu-item';
      item.textContent = option.textContent;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.value === select.value));
      item.addEventListener('click', () => onPick(option.value, select, option, menu));
      menu.appendChild(item);
    }
    return menu;
  }

  function menuKeydown(event, anchor, options) {
    const menu = options && options.menu;
    if (!menu) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      options.close();
      anchor.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(menu.querySelectorAll('[role="option"]'));
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = index < 0
      ? (step > 0 ? 0 : items.length - 1)
      : (index + step + items.length) % items.length;
    items[next].focus();
  }

  /**
   * 在 `container` 里装一个自绘下拉。
   * `openMenu(menu, button)` / `closeMenu()` 由宿主注入（唯一浮层实现）。
   * `textOf(value)` 把值投成按钮文字（编辑区用模型本名，工作流用别名/原值）。
   */
  function mount(options) {
    const container = options.container;
    const openMenu = options.openMenu;
    const closeMenu = options.closeMenu;
    const textOf = options.textOf || ((value) => value);

    const select = document.createElement('select');
    select.className = 'visually-hidden';
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    fillSelect(select, options.values || [], options.current, textOf);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'select-btn';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');

    const sync = () => {
      const text = textOf(select.value);
      button.textContent = text;
      button.title = text;
    };
    sync();

    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const menu = buildMenu(select, (value) => {
        closeMenu();
        if (value !== select.value) {
          select.value = value;
          sync();
          if (options.onChange) options.onChange(value);
        }
        button.focus();
      });
      menu.addEventListener('keydown', (e) => menuKeydown(e, button, { menu, close: closeMenu }));
      menu.classList.add('menu-param');
      openMenu(menu, button);
      const current = menu.querySelector('[aria-selected="true"]') || menu.firstElementChild;
      if (current) current.focus();
    });

    container.appendChild(select);
    container.appendChild(button);

    return {
      get value() { return select.value; },
      setValues(values, current) {
        fillSelect(select, values, current, textOf);
        sync();
      },
      setValue(value) {
        select.value = value;
        sync();
      },
      element: button,
    };
  }

  return { withCurrent, fillSelect, buildMenu, menuKeydown, mount };
}));
