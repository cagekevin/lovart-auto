/**
 * lovart —— 前端逻辑。
 *
 * ── 三条设计约束 ────────────────────────────────────────────────────
 * ① **不重新实现业务规则**：校验走 Rust 的 `parse_prompts`，看板数据走
 *    `build_status_json`，与 CLI 是同一份代码。这里只负责画。
 * ② **轮询而不是事件**：状态文件是唯一真相，每秒重读一次最省事、不会漂移。
 * ③ **不自动开跑**：手工攒货只在用户点「发布任务」时提交；工作流在用户点「运行」时
 *    一次性授权整批（后续步骤自动发，那次点击就是授权）。
 *
 * ── 零内联样式（硬约束）──────────────────────────────────────────────
 * 本文件**不出现任何 `el.style.*`**，也不拼 `style="…"`：
 *   · 显示/隐藏 → `hidden` 属性；
 *   · 选中态 → `classList`；
 *   · 进度 → 纯 CSS 动画（本来就没有真实进度可显示，见 style.css 的说明）。
 *
 * ⚠️ 唯一例外是**浮层坐标**：`placeMenu`（菜单）与 `renderMentions`（`@` 弹层）必须把
 *    运行期量到的像素写进去 —— 位置本来就取决于按钮在哪、窗口多大，CSS 里写不出来。
 *    这是"要算的东西算一次"，不是"用内联样式做样式"。
 */

const { invoke } = window.__TAURI__.core;

// ── 常量 ─────────────────────────────────────────────────────────────

// 主界面比例下拉的候选：只放最常用的几个（下拉不额外占宽度，但选项太多反而要翻）。
const RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16'];
// 设置页兜底比例的下拉候选：横竖版都覆盖。解析器本身接受任意 `w:h`，
// 这里只是把常用值列全，省得用户去猜能填什么。
const RATIO_CHOICES = [
  '1:1',
  '4:3',
  '3:4',
  '16:9',
  '9:16',
  '3:2',
  '2:3',
  '21:9',
  '5:4',
  '4:5',
];
const SIZES = ['1K', '2K', '4K'];

/**
 * 导入时可选的**份数**上限。
 *
 * 份数 = 同一批把这几条**各提交 N 次**，上游会出 N 张不同的图。
 * 每份占一个并发槽位（硬上限 7），20 已经远超单批抽卡的合理量，再大基本是误输入。
 */
const MAX_COPIES = 20;

/**
 * 粘贴图片的边界：单次张数与单张大小。
 *
 * 超过就**提示并丢弃**，不静默截断 —— `data:` URL 会原样进 IPC 与任务队列，
 * 一张 10MB 的截图已经够大，再放任就会几十 MB 一起过桥。
 */
const MAX_PASTE_IMAGES = 8;
const MAX_PASTE_BYTES = 10 * 1024 * 1024;

/**
 * ⚠️ **这里刻意不定义任何状态清单。**
 *
 * 分组（`group`）· 异常三件套（`abnormal`）· **可做的动作（`actions`）**·
 * 说完成却没图（`missingArtifact`）**全部由 Rust 下发**
 * （`run.rs` 的 `build_status_json`，判据一律读 `engine/state.rs` 的 `STATUS_TABLE`）。
 *
 * ⚠️ 曾经下发的是一个 `retryable` 布尔 —— 它与 `actions` 说的是同一件事
 * （"这条能不能重跑"），是**同一事实的两份投影**，已删；界面改读 `actions`。
 * 不要再往这个 payload 里加"某状态能不能做某事"的布尔。
 *
 * 更早这里还手写过 `IN_FLIGHT` / `ACTIVE` / `ABNORMAL` / `RETRYABLE` 四份集合 ——
 * 那是**第二份真源**：Rust 那边已经有一份，口径还得两边各自维护。
 * 本仓栽过的坑就是这个（两处同名不同口径，终端与窗口各说各话）。
 * 前端只负责画，不负责判。
 */

// ── 状态 ─────────────────────────────────────────────────────────────

// ⚠️ `refs` 的元素是 **`{ id, url, label }`**，不是裸字符串：提示词里的 `@` 芯片按 `id`
//    引用垫图（token 形如 `@{ref-3:猫.png}`）—— 只存 url 的话，"删掉第 2 张"会让后面
//    所有芯片**错位到别的图**上（芯片是文本里的固定 token，不会跟着数组下标走）。
/**
 * 新建任务的参数。
 *
 * ⚠️ 这里的 `3:4` / `2K` **只是启动占位**：真正生效的兜底参数来自后端设置
 * （`get_settings` 的 `defaultRatio` / `defaultSize`，由 `applyDefaultSettings` 覆盖）。
 * 之所以留字面量，是因为 `get_settings` 也可能失败 —— 那时总得有个可用的初值，
 * 而不是让新任务带着空参数去发布（解析器会报 "ratio 必须是 w:h"）。
 */
const draft = { model: '', ratio: '3:4', size: '2K', refs: [] };

/** 垫图 id 计数器：**只增不减**（删一张不复用编号 ⇒ 已有芯片不会突然指到新图上）。 */
let refSeq = 0;
const queue = [];
let models = [];
let inboxFiles = [];
/** `list_inbox` 实际扫的目录 —— 空列表时把它显示出来，用户才知道程序在找哪儿。 */
let inboxDir = '';
let doneOpen = false;
let queuedOpen = false;
let busy = false;

// ── 小工具 ───────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

/** 建元素。**只接受 class / text**，不接 style —— 这是零内联样式的守门人。 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function show(node, visible) {
  node.hidden = !visible;
}

/**
 * 解析导入份数：**只接受 1..MAX_COPIES 的整数**，其余一律 `null`。
 *
 * 为什么不夹到边界：把 `0` 静默改成 1、把 `99` 改成 20，用户会以为"我设的生效了"
 * —— 本仓头号伪装型债就是「失败伪装成成功」。调用方拿到 `null` 必须报错且不入队。
 */
function parseCopies(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 && value <= MAX_COPIES ? value : null;
}

/**
 * 报告一次「用户主动发起的动作失败了」。
 *
 * ⚠️ 为什么不能静默：这些动作（复制 / 拖放 / 打开文件夹 / 读模型表）**都是用户点的**，
 * 静默 = 让他以为成功了。本仓头号伪装型债就是「失败伪装成成功」。
 *
 * 用弹窗而不是提示条，是因为提示条会被每秒一次的 `refreshBoard` 立刻清掉
 * （那一条只用于「读不到任务状态」这个会持续存在的状况）。
 */
function notice(message) {
  // 所有提示共用**一个居顶宿主**：各自 `fixed` 会完全重叠，后来的把前一条盖死。
  let host = document.getElementById('toastHost');
  if (!host) {
    host = el('div', 'toast-host');
    host.id = 'toastHost';
    document.body.appendChild(host);
  }
  const box = el('div', 'toast', message);
  box.addEventListener('click', () => box.remove());
  host.appendChild(box);
  setTimeout(() => box.remove(), 8000);
}

/**
 * 应用内确认框 —— 返回 `Promise<boolean>`。
 *
 * ⚠️ **不能用 `window.confirm`**：Tauri 的 webview **不实现**它 —— `confirm()` 直接
 *    返回 `false` ⇒ 所有"确认后才继续"的动作**全部静默取消**
 *    （2026-10-01 实测：「确认并继续」点了没反应）。花钱的动作更不能押在它上面。
 */
function askConfirm(title, detail) {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal');
    const panel = el('div', 'modal-panel');
    panel.appendChild(el('div', 'modal-title', title));
    if (detail) panel.appendChild(el('pre', 'modal-detail', detail));

    const row = el('div', 'modal-actions');
    const cancel = el('button', 'btn btn-sm btn-quiet', '取消');
    const ok = el('button', 'btn btn-sm btn-primary', '确定');
    cancel.type = 'button';
    ok.type = 'button';

    const close = (answer) => {
      overlay.remove();
      resolve(answer);
    };
    cancel.addEventListener('click', () => close(false));
    ok.addEventListener('click', () => close(true));
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close(false);
    });

    row.appendChild(cancel);
    row.appendChild(ok);
    panel.appendChild(row);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    ok.focus();
  });
}

// ── 看板 ─────────────────────────────────────────────────────────────

let lastSignature = '';

/**
 * 结构签名 —— **只有它变了才重建 DOM**。
 *
 * ⚠️ 刻意**不含「已跑多久」**：那个每秒都在变，含进去就等于每秒把整块列表
 * 拆了重建（⋯ 菜单一秒就没、滚动位置每秒被重置、图片每秒重新请求）。
 * 时长单独原地更新（见下面的 `[data-elapsed]`）。
 */
function boardSignature(data) {
  const tasks = data.tasks || [];
  const body = tasks
    .map((task) => {
      const present = (task.filesPresent || []).filter((entry) => entry.present).length;
      // ⚠️ `following` **必须进签名**：批次开始/结束时，任务状态一个字都没变，
      //    变的是「谁在被跟」。签名漏了它就等于进度条停不下来（结构没变 ⇒ 不重建 DOM）。
      // 垫图条数同理：换垫图重跑时状态可能原地不动，但卡片内容必须变。
      return `${task.id}:${task.status}:${present}:${task.following ? 'f' : '-'}:${taskRefFiles(task).length}`;
    })
    .join('|');
  return [
    tasks.length,
    body,
    data.runningBatch ? 'r' : '-',
    // ⚠️ `clearing` **必须进签名**：点「取消所有未完成任务」那一刻，tasks / running 一个都没变，
    //    变的只是 clearing。签名漏了它 ⇒ 结构"没变" ⇒ 早退 ⇒ 界面上没有任何反馈，
    //    用户看到的是"点了没反应"（与 stopRun 那段注释同一个教训）。
    data.clearing ? 'c' : '-',
    doneOpen ? 'D' : '-',
    queuedOpen ? 'Q' : '-',
    // 上游探针的结论也进签名：它到了 ⇒ 要重画（否则标题行永远停在「正在探测…」）。
    upstreamSummary(),
  ].join('#');
}

/**
 * 只更新「已持续 X」那几格（`[data-elapsed]`），**不重建任何卡片**。
 *
 * 两个调用点：① 后端回 `unchanged`（最常见的一秒，载荷只有这几条）；
 * ② 数据变了但结构签名没变（卡片不用重建，计时仍要走）。
 *
 * ⚠️ 用 `Map` 而不是逐格 `tasks.find`：后者是 O(卡片数 × 任务数)，
 *    而这里是每秒都跑一次的路径。文案仍由 Rust 给（`stateSinceText` / `elapsed`），
 *    前端只负责把字放进去。
 */
function applyElapsed(items) {
  if (!items || !items.length) return;
  const textById = new Map(items.map((item) => [item.id, item.text]));
  for (const node of document.querySelectorAll('[data-elapsed]')) {
    const text = textById.get(node.dataset.elapsed);
    if (text) node.textContent = `已持续 ${text}`;
  }
}

/**
 * 最近一次「已持续」文案（id → text）。**计时的唯一来源**。
 *
 * ── 为什么必须单独存 ──────────────────────────────────────────────────
 * 后端只在**全量**载荷里带 `stateSinceText`，而跑批时每 3 秒回的是
 * `{unchanged, elapsed}` —— 那之后 `lastBoardData` 就停在原地不动了。
 * 展开 / 收起（`renderBoardNow`）却要用它重画，于是会把**那一刻的旧文案**
 * 写回界面：点一下「排队中」计时跳回 6 分钟，再点一下又变回来（实测反馈）。
 *
 * 所以计时不许从 `lastBoardData` 里取，只从这份**每次轮询都刷新**的缓存取。
 */
let latestElapsed = [];

/** 记下这一轮的时间文案（唯一的写入点，两处调用它）。 */
function rememberElapsed(items) {
  if (items && items.length) latestElapsed = items;
}

/**
 * 上游探针结果 —— **自动探测**，不靠人去查。
 *
 * ── 为什么前端必须自己探 ──────────────────────────────────────────
 * `state.jsonl` 里的 `running` 只说明「本地上次提交过」，**不说明上游现在是什么样**：
 * 可能早就出图了（本地没去取）、可能还在排队、也可能已被中止 —— 三种情况下一步动作
 * 完全不同。没有它，想知道答案只能**手工拿密钥去上游问一遍**；
 * **要人去查，就是设计缺陷。**
 *
 * `key` = 本批数据的指纹（id+status）：**同一批数据只探一次**，不跟着每秒的轮询打上游。
 */
let upstream = { key: '', byId: new Map(), error: '' };

function upstreamKey(data) {
  return (data.tasks || []).map((task) => `${task.id}:${task.status}`).join('|');
}

/** 上次真正探测的时刻（毫秒）。节流用 —— 探针是旁路，不许跟着每次刷新打上游。 */
let upstreamAt = 0;
/** 两次探测之间的最小间隔。 */
const UPSTREAM_MIN_INTERVAL_MS = 60000;

/**
 * 有人没跟的未完成任务 ⇒ 探一次上游；都有人跟 / 没有未完成 ⇒ 不探。
 *
 * ⚠️ 调用方**不 await**（见 `refreshBoardOnce`）：它是旁路信息，
 * 不能挡住看板刷新与「发布」按钮的解锁。以前它挂在刷新链上，探针一慢
 * 整块界面就停在「探测中…」，按钮永远 disabled。
 *
 * ⚠️ 节流放在**改 `upstream.key` 之前**：先改 key 再被节流挡住，
 * 会让这批数据永远不再探测（key 相同 ⇒ 每次早退）。
 */
async function probeUpstreamIfNeeded(data) {
  const tasks = data.tasks || [];
  const unfinished = tasks.filter((task) => task.group !== 'finished');
  const key = upstreamKey(data);
  const needed = unfinished.some((task) => !task.following);
  if (upstream.key === key) return; // 这版数据探过了
  if (!needed) {
    upstream = { key, byId: new Map(), error: '' };
    return;
  }
  // 60 秒内最多探一次：跑批时任务状态每秒都在变，不节流就是每秒一整轮 HTTP。
  if (Date.now() - upstreamAt < UPSTREAM_MIN_INTERVAL_MS) return;
  upstreamAt = Date.now();
  upstream = { key, byId: new Map(), error: '' };
  try {
    const probes = await invoke('probe_unfinished');
    for (const probe of probes) upstream.byId.set(probe.id, probe);
  } catch (error) {
    // 探测失败**必须可见** —— 否则界面会拿"探不到"当"没事"（读不到 ≠ 没有）。
    upstream.error = String(error);
  }
  // 结论到了要重画一次（标题行那句是结论拼的）；节流挡住递归，不会自激。
  void refreshBoard();
}

/** 把探针结论压成一句人话（进了签名，所以只在真的变时重画）。 */
function upstreamSummary() {
  if (upstream.error) return `上游探测失败：${upstream.error}`;
  if (upstream.byId.size === 0) return '探测中…';
  const label = {
    done: '已出图',
    running: '仍在跑',
    abort: '已中止',
    pending_confirmation: '待确认',
  };
  const tally = new Map();
  for (const probe of upstream.byId.values()) {
    const key = probe.error ? '探测失败' : probe.upstream || '未提交过';
    tally.set(key, (tally.get(key) || 0) + 1);
  }
  return `上游：${[...tally].map(([key, n]) => `${label[key] || key} ${n}`).join('、')}`;
}

/**
 * 取走**尚未读过的**批次级告警并显示。
 *
 * ⚠️ 这是后端 `take_alerts` 的**唯一消费者** —— 与「有产无消」的旧 `get_log`
 * 相对（那次是：后端写了 300 条日志，前端一次都没调，于是批次失败在界面上完全不可见）。
 *
 * 取走即清（后端 `std::mem::take`），所以不会重复弹。
 * 多条合并成一次弹窗 —— 逐条弹会连点好几次「确定」，反而让人不去看内容。
 */
/** 上次弹告警的时刻（毫秒）。节流用 —— 告警连续弹会一直盖在按钮上。 */
let alertShownAt = 0;
/** 两次弹窗之间的最小间隔。 */
const ALERT_MIN_INTERVAL_MS = 60000;

/**
 * 看板顶部那条「读不到 / 失败」提示 —— **唯一写入口**。
 *
 * ⚠️ `hideMain` 只在**看板数据本身不可信**时给（读不到 `get_state` / 发布失败）：
 *    那时不藏起列表，就等于把上一轮的旧列表当成现状。告警通道 / 停止失败则**不藏** ——
 *    任务状态仍然有效，藏起来反而像是数据没了。
 */
function showBoardError(text, hideMain = false) {
  $('boardNoticeText').textContent = text;
  show($('boardNotice'), true);
  if (hideMain) show($('boardMain'), false);
}

/** 关掉那条提示、把列表放回来（每轮全量刷新成功后调用）。 */
function clearBoardError() {
  show($('boardNotice'), false);
  show($('boardMain'), true);
}

async function flushAlerts() {
  // ⚠️ 节流判断必须在**取走之前**：`take_alerts` 是取走即清，
  //    取了却不弹 = 丢告警，那比弹窗频繁更糟（用户错过失败原因）。
  if (Date.now() - alertShownAt < ALERT_MIN_INTERVAL_MS) return;
  let alerts = [];
  try {
    alerts = await invoke('take_alerts');
  } catch (error) {
    // 取告警这条**通道本身**坏了：不能静默（否则告警机制一坏就回到「什么都看不见」）。
    // 但也**不能**再借告警通道报告 —— 那正是它坏掉的地方。
    showBoardError(`读不到告警通道：${error}`);
    return;
  }
  if (!alerts.length) return;
  alertShownAt = Date.now();
  notice(alerts.join('\n'));
}

// ── 自动确认开关（顶栏常驻）───────────────────────────────────────────
//
// 真源在后端（`get_state.autoConfirm`）；这里只做两件事：
// ① 把后端给的值画出来；② 点击时调用唯一写命令，成功后**立即**用返回值刷新，
// 不等下一轮轮询（轮询失败时 chip 会停在旧值，那是假象）。

let autoConfirmState = false;
let autoConfirmedCount = 0;
let autoConfirmBusy = false;
let lastWaitingCount = 0;

function renderAutoConfirm(enabled, count) {
  autoConfirmState = Boolean(enabled);
  autoConfirmedCount = Number(count) || 0;
  const chip = $('btnAutoConfirm');
  if (!chip) return;
  chip.setAttribute('aria-pressed', autoConfirmState ? 'true' : 'false');
  let label = autoConfirmState ? '自动确认中' : '自动确认关';
  if (autoConfirmState && autoConfirmedCount > 0) {
    label += ` · 本批 ${autoConfirmedCount}`;
  }
  $('autoConfirmLabel').textContent = label;
}

async function applyAutoConfirm(enabled) {
  try {
    const value = await invoke('set_auto_confirm', { enabled });
    renderAutoConfirm(value, autoConfirmedCount);
    // 历史待确认**不会**被自动处理 —— 打开后必须说一次，否则用户以为开关没生效。
    if (value && lastWaitingCount > 0) {
      notice(`历史 ${lastWaitingCount} 条待确认不会被自动处理，需要逐条确认`);
    }
  } catch (error) {
    // 失败原样透传；界面保持原状态（后端也没改内存）。
    notice(`切换自动确认失败：${error}`);
  }
}

async function toggleAutoConfirm() {
  // 整个流程（弹窗 + 命令）都上锁：否则连点会开两个弹窗 / 发两次写请求。
  if (autoConfirmBusy) return;
  autoConfirmBusy = true;
  try {
    if (autoConfirmState) {
      // 关闭永不弹窗：安全方向不该有摩擦。
      await applyAutoConfirm(false);
      return;
    }
    const ok = await askConfirm(
      '开启自动确认？',
      '开启后，所有批次遇到上游要求确认的高成本操作时，将自动确认并继续。会扣积分，且不逐条展示报价；同一任务每批最多自动确认一次，再遇到会转人工。',
    );
    if (!ok) return;
    await applyAutoConfirm(true);
  } catch (error) {
    // ⚠️ 只有 `finally` 没有 `catch` ⇒ 失败会变成无人处理的 rejection（界面毫无反应）。
    notice(`切换自动确认失败：${error.message || error}`);
  } finally {
    autoConfirmBusy = false;
  }
}

// ── 花积分模式（顶栏常驻）──────────────────────────────────────────────
//
// ⚠️ 与自动确认**不是**一回事：
//   · 花积分 = **提交时**走 fast 通道（不排队、按张扣积分）；
//   · 自动确认 = **轮询中**上游要求确认时，替不替人点。
//   前者**不跳过**后者（`lovart/task.rs` 的 `pending_confirmation` 与模式无关）。
//
// 真源在后端（`get_state.spendMode`）；这里只做三件事：画、点击时调**唯一写命令**、
// 用返回值立刻刷新（不等轮询 —— 轮询失败时 chip 会停在旧值，那是假象）。
// 不落盘：后端不写 `.env`，重启恒关。

let spendModeState = false;
let spendModeBusy = false;

function renderSpendMode(enabled) {
  spendModeState = Boolean(enabled);
  const chip = $('btnSpendMode');
  if (!chip) return;
  chip.setAttribute('aria-pressed', spendModeState ? 'true' : 'false');
  $('spendModeLabel').textContent = spendModeState ? '花积分中' : '花积分关';
}

async function toggleSpendMode() {
  // 整个流程（弹窗 + 命令）都上锁：连点会开两个弹窗 / 发两次写请求。
  if (spendModeBusy) return;
  spendModeBusy = true;
  try {
    // 关永不弹窗：安全方向不该有摩擦。
    if (!spendModeState) {
      const ok = await askConfirm(
        '开启花积分模式？',
        '开启后，每条任务提交时都会把服务端切成 fast 通道：不排队、很快出图，但按张扣积分。\n'
          + '它不等于「自动确认」：上游要求确认时仍会停下来等你，除非也开着自动确认。\n'
          + '不持久化：重启后回到关闭。',
      );
      if (!ok) return;
    }
    // 命令只改内存（服务端由每条提交前的 `ensure_mode` 投影），返回值就是新状态。
    renderSpendMode(await invoke('set_spend_mode', { enabled: !spendModeState }));
  } catch (error) {
    notice(`切换花积分模式失败：${error.message || error}`);
  } finally {
    spendModeBusy = false;
  }
}

/**
 * 轮询间隔。`REFRESH_MS` 是"上一轮**结束后**再等这么久"，不是 fixedRate。
 *
 * 窗口不可见时降到 `HIDDEN_REFRESH_MS`：后台每秒拉一次全量看板是纯白干
 * （用户看不见，还占着 CPU 与 IPC）。
 *
 * ⚠️ 2026-11-09：1 秒改 3 秒。`get_state` 是**全量**重算 + 序列化（记录上千条时
 * 单次百毫秒级），1 秒一次等于每秒把主线程压一次。状态变化的可感知延迟从 1 秒
 * 变成 3 秒，换来的是追加/点击期间不再抢资源 —— 这个交换在几百到两千条规模下划算。
 */
const REFRESH_MS = 3000;
const HIDDEN_REFRESH_MS = 5000;

let boardTimer = null;
let refreshInFlight = false;
let refreshAgain = false;

/**
 * 排下一轮。
 *
 * ⚠️ 用 `setTimeout` 自排而不是 `setInterval`：`setInterval` 不管上一轮回来没有，
 * 数据一大单轮就可能超过 1s，于是请求**叠加**——排得越多越慢，越慢排得越多。
 */
function scheduleRefresh() {
  clearTimeout(boardTimer);
  const delay = document.hidden ? HIDDEN_REFRESH_MS : REFRESH_MS;
  boardTimer = setTimeout(async () => {
    await refreshBoard();
    scheduleRefresh();
  }, delay);
}

/**
 * 刷一次看板 —— **不重入**。
 *
 * 有一轮在飞时，不再发第二轮，只记一笔「结束后再跑一次」：
 * 调用方（点按钮、跑完命令）的意图不会被丢掉，但永远不会有两个请求同时压后端。
 */
async function refreshBoard() {
  if (refreshInFlight) {
    refreshAgain = true;
    return;
  }
  refreshInFlight = true;
  try {
    await refreshBoardOnce();
  } catch (error) {
    // ⚠️ 异常**不许逃出去**：调用方是自排定时器（`scheduleRefresh`）和按钮点击，
    //    逃出去 = 下一轮不再排 + 无人处理的 rejection ⇒ 看板永久不动、零提示。
    //    `refreshBoardOnce` 自己只兜了「读不到状态」，画的过程中抛错归这里管。
    notice(`刷新看板失败：${error}`);
  } finally {
    refreshInFlight = false;
    if (refreshAgain) {
      refreshAgain = false;
      void refreshBoard();
    }
  }
}

async function refreshBoardOnce() {
  let data;
  try {
    data = await invoke('get_state');
  } catch (error) {
    // 查7：读不到 ≠ 没有。保留错误 + 给重试，绝不渲染成空态。
    showBoardError(`读不到任务状态：${error}`, true);
    return;
  }
  clearBoardError();

  // 草稿：独立于看板指纹（不在 `get_state` 里），所以必须在 `unchanged` 早退**之前**拉。
  // 不 await：草稿同步慢不该把看板一起拖住。
  void syncDrafts();

  // 批次级告警：**必须显示**，所以放在「结构没变就早退」之前 ——
  // 告警的出现与任务列表的结构无关（跑批失败时列表往往一点没变）。
  await flushAlerts();

  // ── 后端说「什么都没变」：只改计时，别的都不动 ────────────────────
  // 拿到的是 `{ unchanged, elapsed }`（几十字节），没有任务列表：
  // 这一秒省掉的是整条链 —— 4MB 载荷 + JSON 解析 + 签名 + 可能的整块重建。
  //
  // ⚠️ 这条分支里**不许读** `data.autoConfirm` / `data.tasks` 之类的字段：
  //    它们不在载荷里（`undefined` 会被当成「关 / 空」画出去，界面就会撒谎）。
  //    自动确认开关与清空状态都进了后端的指纹 ⇒ 它们一变必然走全量，
  //    所以这里的 DOM 一定还是上一轮画好的那个状态。
  if (data.unchanged) {
    rememberElapsed(data.elapsed);
    applyElapsed(data.elapsed);
    return;
  }

  // 这一份是全量载荷 ⇒ 存下来给**纯前端**的重画用（见 `renderBoardNow`）。
  lastBoardData = data;
  // ⚠️ 全量载荷里的 `stateSinceText` 是**这一刻**的，同样记进实时缓存 ——
  //    否则首次全量之后、第一轮 `unchanged` 之前，`latestElapsed` 还是空的。
  rememberElapsed(
    (data.tasks || [])
      .filter((task) => task.stateSinceText)
      .map((task) => ({ id: task.id, text: task.stateSinceText })),
  );

  // 顶栏开关状态（切换后另有命令返回值即时刷新）。
  renderAutoConfirm(data.autoConfirm, data.autoConfirmed);
  renderSpendMode(data.spendMode);

  // **自动探测上游**（只读、同一批数据 60 秒最多探一次）：给「本地没跟的那几条」
  // 一个交代，而不是让用户（或维护者）自己拿密钥去上游问一遍。
  // ⚠️ **不 await**：探针慢的时候不许把整块看板（以及「发布」按钮）一起拖住。
  void probeUpstreamIfNeeded(data);

  const signature = boardSignature(data);
  if (signature === lastSignature) {
    // 结构没变 ⇒ 只把「已跑多久」原地改掉。
    // `stateSinceText` 只有生产中的任务才有值；变 null 时靠签名（含 status）重建整卡。
    const fresh = (data.tasks || [])
      .filter((task) => task.stateSinceText)
      .map((task) => ({ id: task.id, text: task.stateSinceText }));
    rememberElapsed(fresh);
    applyElapsed(fresh);
    return;
  }
  lastSignature = signature;

  // 重建会丢滚动位置 —— 记下来再放回去
  const scroller = $('boardBody');
  const keepScroll = scroller.scrollTop;
  renderBoard(data);
  scroller.scrollTop = keepScroll;
}

/**
 * 最近一份**全量**载荷（`get_state` 的非 `unchanged` 返回）。
 *
 * 存在的唯一理由：**展开 / 收起是纯前端状态，不在后端指纹里**。
 * 后端空闲时每秒都回 `{unchanged, elapsed}`，那条分支直接早退 ⇒ 点「已结束」的箭头
 * 走 `refreshBoard()` 根本到不了 `renderBoard`，箭头与列表一动不动
 * （用户看到的就是"点了没反应 / 像卡住了"）。所以这类点击必须用这份缓存就地重画。
 */
let lastBoardData = null;

/**
 * 用**上一份全量载荷**重画一次，不请求后端。
 *
 * 只给「纯前端开关」（`doneOpen` / `queuedOpen`）用；数据真变了仍由轮询那条路重画。
 * 还没有任何全量载荷时（首帧）退回正常刷新，不能假装画得出来。
 */
function renderBoardNow() {
  if (!lastBoardData) {
    void refreshBoard();
    return;
  }
  const scroller = $('boardBody');
  const keepScroll = scroller.scrollTop;
  renderBoard(lastBoardData);
  scroller.scrollTop = keepScroll;
}

/**
 * 有没有批次在跑 —— 后端 `get_state.running` 的镜像（只用于显示和禁用）。
 *
 * 唯一需要的场合是「清空所有已完成任务」：清空已改成锁内同步完成，
 * 但跑批中点它仍然会打断当前会话，所以照旧提示一句。
 */
let boardLive = false;

function renderBoard(data) {
  const tasks = data.tasks || [];
  boardLive = Boolean(data.running);
  // 分组判据来自 Rust（见文件头的说明），前端不自己算。
  const running = tasks.filter((task) => task.group === 'active');
  const queued = tasks.filter((task) => task.group === 'queued');
  const finished = tasks.filter((task) => task.group === 'finished');

  // ⚠️ 「在跑」的判据**由后端给**（`get_state` 已把「磁盘未完成」与「本地有批次在跟」
  // 收口成一个 `running` 布尔）。前端**不再**从两个字段自己推 ——
  // 那正是「左边写 5 在跑、右边停止却点不了」的成因：两句话各来自一个来源。
  //
  // `running === false` 时，`active` 组里的那几条真实含义是
  // 「**上游可能还在生成，本地没跟**」，不是「正在跑」。
  const live = Boolean(data.running);

  // ⚠️ **逐条**看有没有人跟（`task.following` 由 Rust 下发，见 `get_state`）——
  //    批次级那个 `live` 不够用：批次在跑 ≠ 这几条都在被跟。
  //    残记录（上次被中断留下的 `running`，不在本批次的提示词里）就是"有批次在跑、
  //    但它永远没人查"的那种，必须在界面上被点出来，而不是混进「5 在跑」。
  const followed = running.filter((task) => task.following).length;
  // 没批次时，`active` + `queued` 全都是待续跑的；有批次时，只有没人跟的那几条要接。
  const stranded = live ? running.length - followed : running.length + queued.length;

  $('boardCount').textContent = `${tasks.length} 条`;
  $('runningTitle').textContent = live ? '处理中' : '未完成';
  // 本地没人跟的那几条：把**上游的真实情况**一并说出来（自动探测的结论）。
  // 只说「未跟进」只讲了本地半边 —— 用户真正要知道的是"那几条还有没有戏"。
  const upstreamNote = stranded > 0 ? ` · ${upstreamSummary()}` : '';
  $('runningMeta').textContent =
    (live
      ? `${followed} 在跑 · ${queued.length} 排队${stranded > 0 ? ` · ${stranded} 未跟进` : ''}`
      : `${running.length + queued.length} 条待续跑 · 本地未跟进`) + upstreamNote;
  $('runningDot').classList.toggle('dot-idle', !live);

  // 「接着查」= README 里「下次自动复查」的兑现按钮。
  // 只在**真有没人跟的**未完成记录时出现：正常跑批时它根本不显示，不会诱导乱点。
  show($('btnResume'), stranded > 0);
  $('btnResume').textContent = `接着查 ${stranded}`;

  // 在跑：卡片
  const runningList = $('runningList');
  if (running.length === 0) {
    clear(runningList);
    runningCards.clear();
    runningList.appendChild(el('div', 'empty', tasks.length ? '无进行中任务' : '暂无任务'));
  } else {
    // ⚠️ **按 id 复用**：处理中 = 待发发出去的那批，2000 条很常见，
    //    而跑批时每 3 秒都会走到这里。整块重建 2000 张卡会占满主线程（plan 35）。
    reconcileCards(runningList, running, runningCards);
  }

  // 「要你处理」—— **你不点它就不动**的那些（判据在 Rust：`task_group` 的 `waiting`）。
  // 刻意**排在最上面、默认展开**：它原先躺在「已结束」里，用户以为"它自己完成了"。
  const waiting = tasks.filter((task) => task.group === 'waiting');
  lastWaitingCount = waiting.length;
  show($('waitingGroup'), waiting.length > 0);
  $('waitingMeta').textContent = `${waiting.length} 条`;
  const waitingList = $('waitingList');
  if (waiting.length > 0) {
    reconcileCards(waitingList, waiting, waitingCards);
  } else {
    clear(waitingList);
    waitingCards.clear();
  }

  // 排队中：一个计数条
  show($('btnQueued'), queued.length > 0);
  $('queuedCount').textContent = queued.length;
  $('btnQueued').classList.toggle('is-open', queuedOpen);
  $('queuedHint').textContent = queuedOpen ? '收起' : '展开';
  const queuedList = $('queuedList');
  show(queuedList, queuedOpen && queued.length > 0);
  if (queuedOpen && queued.length > 0) {
    reconcileCards(queuedList, queued, queuedCards);
  } else {
    clear(queuedList);
    queuedCards.clear();
  }

  // 已完成
  // ⚠️ 判据用 Rust 下发的 `actions`（状态表那一列），不再读 `retryable` ——
  //    后者只是它的投影（`is_retryable` 现在就是"actions 里有没有 Retry"），
  //    留一份在 JSON 里给外部脚本，界面这边只认 `actions`。
  const retryable = finished.filter((task) => (task.actions || []).includes('retry'));
  $('doneCount').textContent = finished.length;
  $('btnDone').classList.toggle('is-open', doneOpen);
  $('btnDone').setAttribute('aria-expanded', String(doneOpen));
  show($('btnRetry'), retryable.length > 0);
  $('btnRetry').textContent = `重跑异常 ${retryable.length}`;
  // 「发布」的判据只有一份（`syncPublishButton`）：清空开始/结束都要重算，
  // 否则清空结束后按钮会一直灰着（那一次没有队列变化来触发 renderQueue）。
  syncPublishButton();

  const doneList = $('doneList');
  show(doneList, doneOpen && finished.length > 0);
  if (doneOpen) {
    if (finished.length === 0) {
      clear(doneList);
      doneCards.clear();
      doneList.appendChild(el('div', 'empty', '暂无已结束任务'));
    } else {
      // 同样按 id 复用：已完成可能几千张，而展开时每轮轮询都会走到这里。
      reconcileCards(doneList, finished, doneCards);
    }
  } else {
    clear(doneList);
    doneCards.clear();
  }

  // 「停止」只在**真的能停**的时候出现 —— 没有批次在跑时它是个死按钮，
  // 常驻只会让人以为「点了能停」（上一版就是这样：显示 5 在跑 + 灰按钮）。
  // 藏起来不是「少了功能」：那 5 条要的不是停止，是**续跑**（再发布一次就会续上）。
  const stop = $('btnStop');
  stop.hidden = !live;
  stop.disabled = !live;
  stop.textContent = '停止';

  // 提示词「有没有被裁」要量一次才知道（CSS 判不了溢出）。
  // ⚠️ **推到 rAF**，且只量视口内 —— 同步量会让「建 N 张卡」退化成 O(N²)（plan 33）。
  scheduleClipMeasure($('boardBody'));

  // ⚠️ **计时只从 `latestElapsed` 取，绝不用 `tasks[].stateSinceText`**：
  //    `renderBoard` 除了轮询，还被 `renderBoardNow`（展开 / 收起）用
  //    `lastBoardData` 这份**陈旧快照**调用。快照里的 `stateSinceText` 是
  //    「全量那一刻」算出来的死字符串 —— 拿它写界面，点一下「排队中」计时
  //    就跳回 6 分钟，再点一下又变回来（实测反馈的正是这个）。
  //    `latestElapsed` 每次轮询都刷新，是唯一的实时来源（ADR-0001）。
  applyElapsed(latestElapsed);
}

/** 这条能不能做某动作 —— **判据来自 Rust 下发的 `actions`**（状态表那一列），前端不判。 */
const canDo = (task, name) => (task.actions || []).includes(name);

/**
 * 把同一 `runId` 的任务排在一起；没有 `runId` 的任务各自平铺。
 *
 * 批次身份由卡片上的徽章显示（`taskCard`），这里只管相邻，不产生组头 DOM。
 *
 * 组的落点 = 该 `runId` 第一次出现的位置，因此不重排没有关系的任务。
 * 一个 run 的步骤若横跨不同状态段，会在各自段里分别成组（不搬卡片）。
 *
 * 返回**平铺**的任务数组（同 run 相邻）：任务中心 2000 条是常态，
 * 不再包一层 group 对象，省掉每轮多造的对象（plan 35）。
 */
function clusterByRun(tasks) {
  const items = [];
  const groups = new Map();
  for (const task of tasks) {
    if (!task.runId) {
      items.push(task);
      continue;
    }
    let group = groups.get(task.runId);
    if (!group) {
      group = [];
      groups.set(task.runId, group);
      items.push(group);
    }
    group.push(task);
  }
  return items.flat();
}

/**
 * 按 id **复用**已有卡片，只重建真正变了的那几张（plan 35）。
 *
 * ── 为什么必须这样 ────────────────────────────────────────────────────
 * 处理中 = 待发发出去的那批：**草稿有多少条，处理中就有多少条**（2000 条很常见）。
 * 而 `boardSignature` 含所有任务状态 ⇒ 跑批时每 3 秒签名必变 ⇒ 整块重建。
 * 2000 张卡每 3 秒重建一次，主线程被占满，界面就是"卡"。
 *
 * 但每轮真正变的只有几条（那几条进度 / 状态动了），其余 1990 多条一个字节都没变。
 * 所以按 id 把**没变的 DOM 直接挪过来**，只给变了的重建。
 *
 * ── 为什么用「内容指纹」而不是「只比 status」──────────────────────────
 * 卡片上还有「已持续 X」「产物文件名」「垫图」「错误块」等，只比 status 会漏掉
 * 它们的变化（那正是「换垫图重跑，卡片没更新」的成因）。
 * 指纹用一个**廉价**的字段拼串：只拼卡片真的会渲染、且可能变的那些。
 *
 * @param {Element}        list   容器
 * @param {object[]}       tasks  这一轮要显示的任务
 * @param {Map<string,{node:Element,sig:string}>} cache 上一轮的缓存（会被原地更新）
 */
function reconcileCards(list, tasks, cache) {
  const next = new Map();
  const frag = document.createDocumentFragment();

  const appendCard = (task) => {
    const sig = cardSignature(task);
    const hit = cache.get(task.id);
    // ⚠️ **不能用 `node.isConnected` 判断可复用**：节点被 appendChild 到 Fragment
    //    之后就不在文档里了，`isConnected` 是 false —— 拿它当条件等于永远不复用
    //    （实测：每轮仍然全量重建，这个优化白做）。判据只看内容指纹。
    if (hit && hit.sig === sig) {
      // 内容没变：把**已有的 DOM 节点**挪过来，不重建。
      next.set(task.id, hit);
      frag.appendChild(hit.node);
    } else {
      const node = taskCard(task);
      next.set(task.id, { node, sig });
      frag.appendChild(node);
    }
  };

  clusterByRun(tasks).forEach(appendCard);
  // 先清空再落位：此时旧节点都已被搬进 frag（或已被丢弃），list 里剩下的
  // 只有「这一轮不再出现的任务」的卡片。
  clear(list);
  list.appendChild(frag);
  cache.clear();
  for (const [id, entry] of next) cache.set(id, entry);
}

/**
 * 一张卡的「内容指纹」—— 只拼**卡片真的会渲染**且**可能变**的字段。
 *
 * ⚠️ 漏字段 = 卡片不更新（比慢更糟）；多字段 = 白重建（只是慢一点）。
 *    所以这里宁可多拼几个，但绝不拼 `elapsed` 那种每秒都变的（它走
 *    `[data-elapsed]` 原地更新，不进指纹 —— 否则每秒全量重建）。
 */
function cardSignature(task) {
  const files = task.filesPresent || [];
  const present = files.filter((entry) => entry.present).length;
  return [
    task.status,
    task.statusLabel || '',
    task.group,
    task.runId || '',
    present,
    files.length,
    task.following ? 'f' : '-',
    taskRefFiles(task).length,
    task.attempts || 0,
    task.timeoutCount || 0,
    // 已结束的显示绝对时刻（静态，可以进）；active 的「已持续」是动态的，不进。
    task.group === 'finished' ? (task.stateSince || 0) : '',
    task.abnormal ? `${task.abnormal.kind}:${task.abnormal.reason}` : '',
    task.error || '',
    // `missingArtifact` 决定要不要画「产物缺失」那块占位，变了就得重建。
    task.missingArtifact ? 'm' : '-',
    // `actions` 决定卡片上有哪些按钮，变了就得重建。
    (task.actions || []).join(','),
    // 提示词与垫图本身：换了就要重建（换垫图重跑时状态可能不动）。
    task.prompt || '',
  ].join('\u0001');
}

/** 三组列表各自的卡片缓存（id → {node, sig}）。分组切换时清空，避免串组。 */
const runningCards = new Map();
const waitingCards = new Map();
const queuedCards = new Map();
const doneCards = new Map();

/**
 * 「确认并继续」的完整流程（卡片上那个常显按钮用它）。
 *
 * **刻意两步**：① 先问上游「要花什么」（`preview_confirm`，**只读、不花钱**）；
 * ② 把上游原话摊给用户看，他明确点了「确定」才真的确认。
 * 官方要求就是这个顺序（先告诉花费、等他回答）—— 一步到位等于替他做了决定。
 */
async function confirmFlow(task) {
  try {
    const preview = await invoke('preview_confirm', { id: task.id });
    // Rust 那边刻意分成 `found` + `detail` 两件（不归一成一个 null）：
    // 「上游没给这个字段」与「上游给了个 null」是两回事，这里分开说。
    const shown = preview && preview.found
      ? JSON.stringify(preview.detail, null, 2)
      : '上游未返回确认明细';
    const ok = await askConfirm('将消耗积分，确认继续？', `上游原话：\n${shown}`);
    if (!ok) return;
    const note = await invoke('confirm_task', { id: task.id });
    if (note) notice(note);
    await refreshBoard();
  } catch (error) {
    notice(`确认失败：${error}`);
  }
}

/**
 * 顶排：垫图列 + 内容列 —— **看板与待发的唯一一份**。
 *
 * ── 为什么只抽顶排，不抽整张卡 ──────────────────────────────────────
 * 两边的**尾部**本来就不同：看板是产物缩略图 / 错误块 / 确认按钮，待发是
 * 「编辑」+「×」。抽整卡只能靠参数把差异塞回来，比现在更难读（ADR-0006）。
 *
 * ── 行高由垫图列决定，提示词吃掉剩余高度 ────────────────────────────
 * 垫图 N 张 ⇒ 垫图列高 N×`--ref-thumb` + (N−1)×`--sp-1`；`.task-main` 是
 * `flex: 1 1 0` 的同一行兄弟，`.task-prompt` 再 `flex: 1 1 0` ⇒ 文字自然填满。
 * **没有「一张垫图等于几行字」的换算**，也没有任何写死的行数。
 *
 * @param {object}   input
 * @param {string[]} input.refs   垫图（本机路径 / URL / `data:`），**全部**竖排；空数组不渲染这一列
 * @param {Element?} input.head   内容列首行（看板给状态行；待发没有状态 ⇒ null）
 * @param {string}   input.prompt 提示词
 * @param {Element?} input.facts  事实行（`.task-facts`）；空的就不渲染
 * @param {boolean}  input.moreRefs 只画第一张 + 「+N」角标（固定行高时用，见 `queueRow`）
 */
function taskTop({ refs, head, prompt, facts, moreRefs = false }) {
  const top = el('div', 'task-top');

  // 垫图在最左。没有垫图就不渲染这一列（文生图不该多出一块空白）。
  if (refs && refs.length) {
    const col = el('div', 'task-refs');
    // ⚠️ `moreRefs`：行高固定的列表（待发）只画第一张，其余折成角标 ——
    //    **张数不丢**，只是不再撑高整行。这是「几千条」的代价（plan 33 §4.1）。
    const shown = moreRefs ? refs.slice(0, 1) : refs;
    for (const url of shown) {
      const item = el('button', 'task-ref');
      item.type = 'button';
      item.title = `垫图：${url}\n（点击看大图，拖进垫图区可复用）`;
      const img = document.createElement('img');
      // ⚠️ 必须走 [`refSrc`]：`refFiles` 存的是**本机绝对路径**，
      //    裸路径塞进 `src` 会被当成相对地址（`file://` 又被 webview 禁掉）⇒ 一片破图。
      img.src = refSrc(url);
      img.alt = '垫图';
      img.loading = 'lazy';
      img.decoding = 'async';
      // ⚠️ 关掉浏览器原生的图片拖拽：它会在 `pointerdown` 之后抢走整个手势
      //    （与 `renderRefs` 里那条同一个理由）。
      img.draggable = false;
      item.appendChild(img);
      item.addEventListener('pointerdown', (event) => startRefPull(event, url));
      item.addEventListener('click', () => openRefViewer(url, prompt));
      col.appendChild(item);
    }
    if (moreRefs && refs.length > 1) {
      // ⚠️ 角标是**第一张图按钮的子元素**，不是这一列的子元素：
      //    `.task-ref` 有 `overflow: hidden`（图要裁圆角），挂在列上会被图的盒子挡在外面，
      //    而且列高被图撑满后角标没有落脚处（实测会压到下面的事实行上）。
      const more = el('span', 'task-ref-more', `+${refs.length - 1}`);
      more.title = `另有 ${refs.length - 1} 张垫图`;
      col.lastElementChild.appendChild(more);
    }
    top.appendChild(col);
  }

  const main = el('div', 'task-main');
  if (head) main.appendChild(head);
  main.appendChild(el('div', 'task-prompt', prompt));
  // 「有就显示」：空的事实行不留一条空线。
  if (facts && facts.childNodes.length) main.appendChild(facts);
  top.appendChild(main);
  return top;
}

/**
 * 给**真被裁掉**的提示词加 `.is-clipped`（CSS 自己判断不了「有没有溢出」）。
 *
 * ⚠️ 只量、不改结构：量一次 `scrollHeight > clientHeight` 就够，不加 Observer、
 *    不存状态。短提示词不会命中 ⇒ 底部不会有渐隐把字遮掉半行。
 */
/**
 * 提示词「有没有被裁」—— 量一次才知道（CSS 判不了溢出）。
 *
 * ⚠️ **只许量单个元素，不许量一个容器**。它每读一次 `scrollHeight` 都会让下一次
 * 写 DOM 必须先把整页重新布局 ⇒ 拿它遍历一个列表就退化成 O(N²)。
 * 实测（plan 33）：已完成 3200 张卡建卡 306ms，同步量裁剪 19110ms（98%）。
 *
 * 列表一律走 `scheduleClipMeasure`（IntersectionObserver，只量进入视口的）。
 * 本函数是给它内部用的「量一个」原语。
 */
function clipPrompt(prompt) {
  prompt.classList.toggle('is-clipped', prompt.scrollHeight > prompt.clientHeight + 1);
}

/**
 * 把「量裁剪」推到视口可见时，**只量真正露出来的那十几条**。
 *
 * ── 为什么不能用 getBoundingClientRect 筛 ──────────────────────────────
 * 已完成的卡片带 `content-visibility: auto`（`style.css` 的 `.task-card`），
 * 读它的几何属性会**强制浏览器把视口外的卡也布局出来**，等于没筛。
 * 实测（plan 33）：1600 张卡用 rect 筛 9429ms，跟不筛（9400ms）一模一样。
 *
 * ── IntersectionObserver 才对 ─────────────────────────────────────────
 * 它由浏览器在合成线程上算可见性，**不触发布局**。只在真正进入视口时才回调，
 * 回调里量一次 `scrollHeight` —— 每个可见元素只量一次，代价与总条数脱钩。
 *
 * ⚠️ 旧实现去重用的是全局变量但接受 `root` 参数 ⇒ 后调用者的 root 被前一次吞掉，
 *    队列的提示词永远量不到（plan 31 体检查出的缺陷）。这里按 root 分别建 observer。
 */

/** root → IntersectionObserver。一个滚动容器一个，不共用。 */
const clipObservers = new Map();

function clipObserverFor(root) {
  let observer = clipObservers.get(root);
  if (observer) return observer;
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      // 只在「进入视口」那一刻量一次；量完就取消观察，不重复付代价。
      if (!entry.isIntersecting) continue;
      clipPrompt(entry.target);
      observer.unobserve(entry.target);
    }
  }, { root: root === document.body ? null : root, rootMargin: '0px' });
  clipObservers.set(root, observer);
  return observer;
}

function scheduleClipMeasure(root) {
  if (!root) return;
  const observer = clipObserverFor(root);
  // ⚠️ **先停掉上一轮还挂着的节点**：列表每次重建都会造一批新节点，
  //    旧节点已从 DOM 移除却仍在 observer 的观察列表里（`unobserve` 只在
  //    「进入过视口」时才调）⇒ 反复刷新会一直攒着。`disconnect()` 一次清干净。
  observer.disconnect();
  for (const prompt of root.querySelectorAll('.task-prompt')) observer.observe(prompt);
}

/**
 * 一条任务的垫图：记录里的 `refFiles`（本机路径，**唯一真相**）。
 *
 * ⚠️ 记录里**没有第二种来源**：CDN 地址是发送那一刻现取的产物，不落盘
 *    （见 `engine/state.rs` 的 `TaskRecord::ref_files`）⇒ 这里不做任何回退。
 * ⚠️ **唯一出处**：看板签名、卡片缩略图、「复制垫图地址」、「载入编辑区」四处都读它。
 */
function taskRefFiles(task) {
  return task.refFiles || [];
}

/**
 * 看板记录 → 前端参数三件套（`aspectRatio` / `imageSize` → `ratio` / `size`）。
 *
 * ⚠️ **只用于「记录 → 草稿」这一个方向**。记录（`state.jsonl` 的 `TaskRecord`）与
 *    任务契约（`intake::TaskInput`、`prompts.jsonl`）是**两个 schema**：
 *    契约侧统一叫 `ratio`/`size`（`gui.rs::task_input_json` 一处投影），
 *    记录侧仍是 `aspectRatio`/`imageSize`。除了这里，别处不许再改名。
 */
function paramsOf(record) {
  return { model: record.model, ratio: record.aspectRatio, size: record.imageSize };
}

/**
 * 任务卡（处理中 / 排队中 / 已完成**共用同一套**）。
 *
 * ⚠️ 这是**图片工具**，每条任务的主角是**那张图**。
 * 参照实现（maomao 的 TaskCenter）：缩略图**整行宽**、点击开大图，
 * 文字只是图下面的说明。做成「一行文字 + 32px 小方块」那是日志行，不是任务卡。
 */
function taskCard(task) {
  const card = el('div', 'task-card');

  // 顶行：状态点 + 状态文案 · 模型 | 操作
  const head = el('div', 'task-head');
  head.appendChild(el('span', `dot ${dotClass(task)}`));
  head.appendChild(el('span', 'task-status', task.statusLabel || task.status));
  // 工作流批次徽章：跟着卡片走，跨段 / 折叠后仍认得出是哪一批。
  if (task.runId) {
    const badge = el('span', 'batch-badge', task.runId);
    badge.title = '工作流批次';
    head.appendChild(badge);
  }
  head.appendChild(el('span', 'sep', '·'));
  head.appendChild(el('span', 'task-model', `${task.model} · ${task.aspectRatio} ${task.imageSize}`));

  const first = (task.filesPresent || []).find((entry) => entry.present);

  const actions = el('div', 'head-actions');
  actions.appendChild(iconButton('i-copy', '复制提示词', () => copyPrompt(task.prompt)));
  // ⚠️ ⋯ **所有任务都给**（含还没出图的）—— 原先这里是 `if (first)`：
  //    只有已经出了图的任务才有菜单 ⇒ 没图的未完成任务**一个操作入口都没有**。
  //    而「删除」恰恰是那些残记录最需要的东西（后端早就允许删，是界面把它藏了）。
  actions.appendChild(moreButton(task, first ? first.file : null));
  head.appendChild(actions);

  // ── 事实行：这一条任务的**真实数据** ────────────────────────────────
  //
  // ⚠️ 规则是「**有就显示**」，**不按状态挑字段** —— 挑字段就是前端在做状态判断，
  //    而状态判断只许有一份（`engine/state.rs` 的 `STATUS_TABLE`）。
  //    数据本来就都在下发的记录里，原先**一个字都没显示**。
  // ⚠️ 卡片里**不画任何进度条、不留扫动动画**（旧的 `.bar` + `@keyframes sweep` 已删）：
  //    转的永远不是进度，只会看着像卡住。单条能给的真话是下面这几格。
  const facts = el('div', 'task-facts');

  // ① 时间 —— **只有正在生产（`active`）才"走"**。
  //
  // ⚠️ `stateSinceText` 由 Rust 按 `task_group` 派生：active 才有值，其余是 null。
  //    前端不再判 `'—'`，也不判"哪些状态该计时" —— 那两份判断都在 `run.rs` 一处。
  // · active   ⇒ `已持续 X`（每秒原地更新，见 `[data-elapsed]`）
  // · finished ⇒ `结束 MM-DD HH:MM`（静态绝对时刻）
  // · queued / waiting ⇒ 无时间格（没开始生产 / 停住等人，都不该有"持续"）
  if (task.group === 'finished') {
    if (task.stateSince) {
      facts.appendChild(el('span', 'fact', `结束 ${formatTime(task.stateSince)}`));
    }
  } else if (task.stateSinceText) {
    const since = el('span', 'fact', `已持续 ${task.stateSinceText}`);
    // data-elapsed：刷新时**原地**改这一格，不必重建整块 DOM
    since.dataset.elapsed = task.id;
    facts.appendChild(since);
  }
  // ② 试了几次 / 超时几次（1 次不算信息，0 次不显示）
  if (task.attempts > 1) facts.appendChild(el('span', 'fact', `第 ${task.attempts} 次尝试`));
  if (task.timeoutCount > 0) facts.appendChild(el('span', 'fact', `超时 ${task.timeoutCount} 次`));
  // ③ 产物文件名 —— 现在窗口里只看到图，**看不到它存成了什么名字**（终端看板有）
  for (const entry of task.filesPresent || []) {
    const name = entry.file.split('/').pop();
    facts.appendChild(
      el('span', `fact${entry.present ? '' : ' is-missing'}`,
        `${name}${entry.present ? '' : '（缺失）'}`),
    );
  }
  // 顶排：垫图列 + 内容列 —— 与待发**同一份实现**（`taskTop`）。
  //
  // 路径来自记录里的 `refFiles`（`TaskRecord::ref_files`），不是每次现算：
  //    原先记录里只有指纹，指纹是单向哈希、**反推不出图** ⇒ 界面上连看一眼都做不到。
  //    路径仍拿得到：悬停缩略图看 tooltip，或 ⋯ 菜单里的「复制垫图地址」。
  card.appendChild(taskTop({
    refs: taskRefFiles(task),
    head,
    prompt: task.prompt,
    facts,
  }));

  // 异常：带底色的说明块（文案来自 Rust，正常状态为 null ⇒ 不渲染）。
  // ⚠️ 只渲染**一句人话** —— 状态名在卡片头部，这里不再重复一遍。
  const bad = task.abnormal;
  if (bad) {
    const box = el('div', `task-error is-${bad.kind}`);
    box.appendChild(el('span', '', bad.reason));
    card.appendChild(box);
  }

  // 上游原文 —— **原先一个字都没显示**：出问题时你只看到一句人话（`abnormal.reason`），
  // 看不到**上游到底说了什么**。人话是给用户看的，这一句是证据。
  // 规则同上：**有就显示**，不按状态挑。
  if (task.error) {
    // **默认收起**：它是证据、不是正文。常显会把卡片撑满，而"人话"那句已经在上面了。
    const raw = el('details', 'task-raw');
    raw.appendChild(el('summary', 'raw-label', '上游原文'));
    raw.appendChild(el('code', 'raw-text', task.error));
    card.appendChild(raw);
  }

  // 「确认并继续」—— **常显在卡上**，不藏 ⋯ 菜单：
  //    它是**花钱的那一下**，藏起来就等于"没有确认按钮"（2026-10-01 实测反馈）。
  //    判据来自 Rust 下发的 `actions`（状态表那一列），前端不判。
  if (canDo(task, 'confirm')) {
    const row = el('div', 'task-actions');
    const go = el('button', 'btn btn-sm btn-primary', '消费积分继续');
    go.type = 'button';
    go.addEventListener('click', () => confirmFlow(task));
    row.appendChild(go);
    card.appendChild(row);
  }

  // 缩略图 —— **整行宽**，查看大图。这是「怎么看图片」的入口。
  if (first) {
    const thumb = el('button', 'task-thumb');
    thumb.type = 'button';
    thumb.title = '查看大图（拖进垫图区可复用）';
    const img = document.createElement('img');
    img.src = toFileUrl(first.file);
    img.alt = '';
    img.loading = 'lazy';
    // 解码放到别的线程：几千张卡重建时，主线程不该被图片解码占住
    img.decoding = 'async';
    // ⚠️ 同 `.task-ref`：原生图片拖拽会抢走 `pointerdown` 之后的手势。
    img.draggable = false;
    thumb.appendChild(img);
    thumb.addEventListener('pointerdown', (event) => startRefPull(event, first.file));
    thumb.addEventListener('click', () => openViewer(first.file, task.prompt));
    card.appendChild(thumb);
  } else if (task.missingArtifact) {
    // 说完成却没图 —— 不许静默留白（查7：读不到 ≠ 没有）。
    // ⚠️ 判据是 Rust 下发的 `missingArtifact`（表列 `not_done` 算出来的），
    //    不是前端比状态字面量（原先写的是 `task.status === 'done'` ——
    //    "done 是什么"不该由前端知道）。
    const thumb = el('div', 'task-thumb');
    const holder = el('div', 'placeholder');
    holder.appendChild(svgIcon('i-img', 'icon'));
    thumb.appendChild(holder);
    card.appendChild(thumb);
  }

  return card;
}

/** 状态点配色 —— 判据全部来自 Rust 下发的 `group` / `abnormal`。 */
function dotClass(task) {
  // 占着槽位但**没人跟** ⇒ 蓝点会撒谎（蓝点 = 正在跑），退成灰点与标题行一致。
  if (task.group === 'active') return task.following ? '' : 'dot-idle';
  if (task.group === 'queued') return 'dot-idle';
  if (task.abnormal) return task.abnormal.kind === 'bad' ? 'dot-bad' : 'dot-warn';
  return 'dot-ok';
}

function svgIcon(symbolId, className) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function iconButton(symbolId, title, onClick) {
  const button = el('button', 'icon-btn');
  button.type = 'button';
  button.title = title;
  button.appendChild(svgIcon(symbolId, ''));
  button.addEventListener('click', onClick);
  return button;
}

/**
 * ⋯ 菜单：**常显入口**（查8），动作不藏在 hover 里。
 *
 * ⚠️ 关闭监听**全局只挂一次**（见文件末尾的 `document.addEventListener`）。
 * 曾经这里每建一张卡就 `document.addEventListener('click', close)` ——
 * 而列表**每秒重建**，一分钟能挂上千个监听器，全都不回收。
 */
let openMenu = null;
/** 当前菜单的锚点。自绘下拉靠它回写 `aria-expanded`（关菜单时不回写就是"一直展开"）。 */
let openAnchor = null;

function closeMenu() {
  if (!openMenu) return;
  openMenu.remove();
  openMenu = null;
  // 临时锚点（拉线弹菜单用的零尺寸定位点）随菜单一起清，点空白关也不留 DOM。
  if (openAnchor && openAnchor.classList.contains('menu-anchor')) openAnchor.remove();
  // 只回写**本来就有**这个属性的按钮：想给纯图标按钮加 `aria-expanded` 的地方自己声明
  if (openAnchor && openAnchor.hasAttribute('aria-expanded')) {
    openAnchor.setAttribute('aria-expanded', 'false');
  }
  openAnchor = null;
}

// 滚动或改窗口大小时关掉：`fixed` 菜单不会跟着锚点走，留着就是错位。
// 捕获阶段能收到**滚动容器**（`.panel-body`）的滚动事件。
window.addEventListener('scroll', () => closeMenu(), true);
window.addEventListener('resize', () => closeMenu());

// 窗口宽度变了 ⇒ 提示词能放下的行数变了 ⇒ 「有没有被裁」要重新量一次。
// rAF 节流：拖动窗口时 resize 每秒几十次，逐次量 scrollHeight 会把主线程占满。
let clippedRaf = 0;
window.addEventListener('resize', () => {
  if (clippedRaf) return;
  clippedRaf = requestAnimationFrame(() => {
    clippedRaf = 0;
    scheduleClipMeasure(document.body);
  });
});

/**
 * 把菜单摆在按钮下方；下方空间不够就翻到上方。
 *
 * `align`：`'right'` = 菜单右边缘贴按钮右边缘（⋯ 菜单，靠右的按钮）；
 * `'left'` = 左边缘贴按钮左边缘（**下拉**，与原生 select 的候选列表同一个落点）。
 */
function placeMenu(menu, button, align = 'right') {
  const rect = button.getBoundingClientRect();
  const gap = 4;
  const below = window.innerHeight - rect.bottom;
  // 参数下拉一律朝下（与原生 select 一致），按下方剩余空间限高滚动；
  // 不让不同项数的下拉各自翻转成「一个朝上一个朝下」。其余菜单仍按空间自动翻。
  const isParam = menu.classList.contains('menu-param');
  if (isParam) {
    menu.style.maxHeight = `${Math.max(72, below - gap - 8)}px`;
  }
  const height = menu.offsetHeight;
  const top = isParam
    ? rect.bottom + gap
    : (below >= height + gap ? rect.bottom + gap : Math.max(gap, rect.top - height - gap));
  menu.style.top = `${top}px`;
  if (isParam) {
    // 参数下拉：水平居中于按钮（与「一律朝下」同一口径），靠边时夹回视口内。
    const centered = rect.left + rect.width / 2 - menu.offsetWidth / 2;
    const maxLeft = Math.max(gap, window.innerWidth - menu.offsetWidth - gap);
    menu.style.left = `${Math.min(Math.max(gap, centered), maxLeft)}px`;
    menu.style.right = 'auto';
  } else if (align === 'left') {
    // 右边放不下就往左挪（模型下拉在工具条最左，菜单比按钮宽）
    const maxLeft = Math.max(gap, window.innerWidth - menu.offsetWidth - gap);
    menu.style.left = `${Math.min(Math.max(gap, rect.left), maxLeft)}px`;
    menu.style.right = 'auto';
  } else {
    menu.style.right = `${Math.max(gap, window.innerWidth - rect.right)}px`;
    menu.style.left = 'auto';
  }
}

/**
 * 打开一个浮层菜单 —— **挂载 + 定位 + 登记的唯一入口**。
 *
 * 三件事必须一起做，分开写就一定会漏（`⋯` 菜单曾经少做了定位与登记）：
 * ① 挂到 `body`：祖先 `.panel-body` 是 `overflow: auto`，留在原地会被裁掉；
 * ② 定位：`fixed` 的坐标只能等挂上去、量到真实尺寸才敢算（`placeMenu`）；
 * ③ 登记 `openMenu` / `openAnchor` + `aria-expanded`：全局只允许一个浮层，
 *    关的时候才知道该把 `aria-expanded` 回写给谁。
 *
 * ⚠️ 先藏一帧再定位：否则会在 (0,0) 上闪一下（菜单比按钮宽时尤其明显）。
 */
function showMenu(menu, anchor, align = 'right') {
  closeMenu(); // 同一时刻只允许一个浮层
  menu.style.visibility = 'hidden';
  document.body.appendChild(menu);
  placeMenu(menu, anchor, align);
  menu.style.visibility = '';
  openMenu = menu;
  openAnchor = anchor;
  // 只回写**声明过** `aria-expanded` 的锚点（与 `closeMenu` 对称）：
  // 纯图标按钮（卡片 / 板级 ⋯）不是展开式控件，硬塞一个 true/false 是假信息。
  if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'true');
  return menu;
}

/**
 * 在**视口坐标**处弹菜单（右键 / 拉线落空白）：零尺寸 `.menu-anchor` 当锚点，
 * 定位仍走 `showMenu` / `placeMenu` 唯一实现；`closeMenu` 里早就有它的清理分支。
 */
function showMenuAt(menu, x, y) {
  const anchor = el('div', 'menu-anchor');
  anchor.style.left = `${x}px`;
  anchor.style.top = `${y}px`;
  document.body.appendChild(anchor);
  return showMenu(menu, anchor, 'left');
}

function moreButton(task, file) {
  const button = el('button', 'icon-btn');
  button.type = 'button';
  button.title = '更多操作';
  button.appendChild(svgIcon('i-more', ''));

  button.addEventListener('click', (event) => {
    // 必须拦住冒泡，否则立刻被全局那个 closeMenu 关掉
    event.stopPropagation();
    if (openMenu) {
      closeMenu();
      return;
    }
    const menu = el('div', 'menu');
    // 「打开所在位置」只在**真有图**时给 —— 没有文件时点了也只会报错。
    if (file) {
      menu.appendChild(menuItem('打开所在位置', () => {
        closeMenu();
        invoke('reveal_path', { path: file }).catch((error) => notice(`打开所在位置失败：${error}`));
      }));
    }
    menu.appendChild(menuItem('复制提示词', () => {
      closeMenu();
      copyPrompt(task.prompt);
    }));
    // threadId —— 报问题 / 去上游核对时要的就是它。放菜单里，不占卡片版面。
    if (task.threadId) {
      menu.appendChild(menuItem('复制 threadId', () => {
        closeMenu();
        copyPrompt(task.threadId);
      }));
    }
    const actions = [];
    // 「载入编辑区」：想改一版再发时的出口 —— 把整条内容**替换**进编辑区
    // （垫图 / 提示词 / 模型 / 比例 / 尺寸，见 `loadTaskIntoEditor`）。
    // 不花钱、不改这条任务 ⇒ 放在「重跑」前面：它才是"再发一次"的常规入口。
    actions.push(menuItem('载入编辑区', () => {
      closeMenu();
      void loadTaskIntoEditor(task);
    }));
    // 垫图地址：**"我需要能查"** 的出口 —— 复制走。优先本地路径（永远有效）。
    const refForCopy = taskRefFiles(task);
    if (refForCopy.length) {
      actions.push(menuItem('复制垫图地址', () => {
        closeMenu();
        copyPrompt(refForCopy.join('\n'));
      }));
    }
    // 「重跑 / 接着查」**由 Rust 下发的 `actions` 决定**（状态表那一列）——
    // 前端不再自己判"这个状态能不能重跑"（原先读的是 `task.retryable`）。
    // 两者的差别是钱：重跑 = 重新生成（再花一次额度）；接着查 = 不重复提交。
    //
    // ⚠️ 「确认并继续」**不在这里** —— 它是**花钱的那一下**，必须常显在卡上
    //    （见 `taskCard` 里的 `.task-actions` 按钮）：藏进 ⋯ 菜单等于"没有按钮"
    //    （2026-10-01 实测反馈）。**一个动作只留一个入口。**
    if (canDo(task, 'retry')) {
      actions.push(menuItem('重跑这一条', () => {
        closeMenu();
        invoke('retry_one', { id: task.id }).catch((error) => notice(`重跑失败：${error}`));
      }));
    }
    if (canDo(task, 'resume')) {
      actions.push(menuItem('接着查这一条', () => {
        closeMenu();
        invoke('resume_one', { id: task.id })
          .then(() => refreshBoard())
          .catch((error) => notice(`接着查失败：${error}`));
      }));
    }
    // 删除入口对**所有**任务开放。
    //
    // 原先后端拒绝删未完成的（理由「删了会复活」），前端也就干脆不给入口 —— 结果：
    // 程序重启后 `state.jsonl` 里留下的 `running` 残记录，**既显示成「处理中」、又删不掉**。
    // 而复活只在跑批时发生，跑批时本来就不许删 ⇒ 那道闸只剩下「让你收拾不掉烂摊子」。
    //
    // 代价（上游可能还在生成、那张图会变成孤儿）放在**确认框**里说，
    // 而不是靠「不给按钮」把它藏起来 —— 藏起来用户只会以为程序坏了。
    actions.push(menuItem('删除这条', async () => {
      closeMenu();
      if (task.group !== 'finished' && !(await askConfirm(
        '任务未结束',
        '删除后本地不再获取该任务产物；上游可能仍在生成。',
      ))) return;
      removeTasks([task.id], '删除');
    }, true));
    // 「取消所有未完成任务」**不在这里**：已搬到板级 ⋯（见 `bindBoardMenu`）。
    //
    // 原设计只在 `task.group === 'active'` 的卡片上给入口，理由是"在正在跑的地方就能停"。
    // 实测反面：**没有处理中任务时它根本不存在** —— 而"一条 `needs_confirm` / 排队记录
    // 卡着、想全部清掉"恰恰是最需要它的时候（后端作用域本就含这三组）。
    // 板级入口始终可达；同一个动作只留一个入口。
    if (actions.length) {
      menu.appendChild(el('div', 'menu-sep'));
      for (const item of actions) menu.appendChild(item);
    }

    // 挂载 + 定位 + 登记只在 `showMenu` 里做一次（那边注释写了为什么要一起做）
    showMenu(menu, button);
  });

  return button;
}

/**
 * 删任务。**只删记录，不动磁盘上的图。**
 *
 * ⚠️ 后端只有一道闸（**跑批中不许删** —— 删除要重写整个状态文件，和跑批写的是同一个），
 * 失败会带原因回来，这里必须显示出来、不能吞掉：删不掉而界面看着像删掉了，是最坏的一种。
 */
async function removeTasks(ids, label) {
  if (!ids.length) return;
  try {
    await invoke('remove_tasks', { ids });
  } catch (error) {
    notice(`${label}失败：${error}`);
  }
  await refreshBoard();
}

function menuItem(label, onClick, danger, disabled) {
  const button = el('button', `menu-item${danger ? ' is-danger' : ''}`, label);
  button.type = 'button';
  // 禁用的菜单项**仍然显示**：藏起来会让人以为功能没了。
  button.disabled = Boolean(disabled);
  button.addEventListener('click', onClick);
  return button;
}

/**
 * 板级 ⋯ 菜单（2026-10-20）：**三个板级清理动作的唯一入口**。
 *
 * 三者作用域**不重叠**：`queued`（还没提交）⊂ `open`（未结束），`finished` 是 `open` 的补集；
 * 「取消排队」只清前者，所以它不停批次、也不碰已提交的任务。
 *
 * 为什么从卡片搬到这里：原入口只在 `task.group === 'active'` 的卡片菜单里，
 * **没有处理中任务时它根本不存在**。而"一条 `needs_confirm` 卡着、取消不掉"
 * 恰恰是最需要它的时候 —— 后端 `cancel_all_tasks` 的作用域本来就是
 * 「未结束 = 处理中 + 排队 + 待处理」，前端却把入口绑在了其中一个分组上。
 *
 * 两个动作的作用域**互补**（Rust 侧是 [`is_board_open`] 与它的补集），
 * 加起来正好是整张表 —— 一个删未结束、一个删已结束，不会重叠也不会漏。
 *
 * 板级按钮始终可见；`clearing` 期间菜单项置灰（与卡片 ⋯ 同一套 `openMenu`）。
 * 「清空已完成」另有一条：**跑批中置灰**（后端会拒，别让人白点）。
 */
function bindBoardMenu() {
  const button = $('btnBoardMore');
  if (!button) return;
  button.type = 'button';

  button.addEventListener('click', (event) => {
    // 拦住冒泡，否则立刻被全局那个 closeMenu 关掉（与卡片 ⋯ 同一处理）。
    event.stopPropagation();
    if (openMenu) {
      closeMenu();
      return;
    }
    const menu = el('div', 'menu');
    // 禁用的菜单项仍然渲染：藏起来会让人以为功能没了。
    menu.appendChild(menuItem('取消排队中的任务', () => {
      closeMenu();
      cancelQueuedTasks();
    }, true, false));
    menu.appendChild(menuItem('取消所有未完成任务', () => {
      closeMenu();
      cancelAllTasks();
    }, true, false));
    menu.appendChild(el('div', 'menu-sep'));
    menu.appendChild(menuItem('清空所有已完成任务', () => {
      closeMenu();
      clearFinishedTasks();
    }, true, boardLive));
    // 与卡片 ⋯ 同一个挂载点（`showMenu`）：不自己 append，免得再漏一次定位/登记
    showMenu(menu, button);
  });
}

// ── 看大图 ───────────────────────────────────────────────────────────

let viewerFile = '';
let viewerPrompt = '';

function openViewer(file, prompt) {
  openViewerSrc(toFileUrl(file), file, prompt);
}

/** 看**网上**的图（垫图在 Lovart CDN 上）。传不了本地路径 ⇒ 禁用「打开所在位置」。 */
function openViewerRemote(url, prompt) {
  openViewerSrc(url, '', prompt);
}

/**
 * 看一张垫图的大图。垫图有三种形态：本机路径（`refFiles`）· `data:`（文件选择器）· `http(s):`。
 *
 * ⚠️ 本机路径**必须走 [`openViewer`]**：内部 `convertFileSrc` 才加载得出来，
 *    而且能带上路径让「打开所在位置」可用；塞给 `openViewerRemote` 是白板 + 按钮恒灰。
 */
function openRefViewer(ref, prompt) {
  if (isRemoteSrc(ref)) openViewerRemote(ref, prompt);
  else openViewer(ref, prompt);
}

function openViewerSrc(src, file, prompt) {
  viewerFile = file;
  viewerPrompt = prompt || '';
  $('viewerImg').src = src;
  $('viewerDims').textContent = '';
  $('viewer').classList.remove('is-actual');
  $('viewerFit').classList.add('is-on');
  $('viewerActual').classList.remove('is-on');
  // ⚠️ 没有本地文件时必须**禁用**这个按钮：点了只会报错，比没有按钮更糟。
  $('viewerReveal').disabled = !file;
  // 「添加到素材库」= 把这张**复制**进 `data/library/`：来源只有 `file`（本机图）
  // 或 `data:`（粘贴进来还没落盘）。URL 图没有"复制"语义 ⇒ 禁用，不到后端。
  $('viewerSendToLibrary').disabled = !file && !/^data:/.test(src);
  show($('viewer'), true);
}

function closeViewer() {
  show($('viewer'), false);
  $('viewerImg').removeAttribute('src');
}

async function copyPrompt(text) {
  try {
    await navigator.clipboard.writeText(text || '');
  } catch (error) {
    // ⚠️ 原先这里是空 `catch`（注释写「不是关键路径」）—— 但对用户来说**是**：
    //    他点了「复制提示词」，以为复制好了，粘出来却是旧内容。
    //    失败必须说，只是不必用弹窗打断（用提示条）。
    notice(`复制失败（剪贴板不可用）：${error}`);
  }
}

function formatTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  // 与 CLI 的 `format_clock` 同口径：解析不了就写「未知」，不把原始串丢给用户。
  if (Number.isNaN(date.getTime())) return '未知';
  const pad = (value) => String(value).padStart(2, '0');
  // 与 CLI 的 `format_clock` 同格式：`MM-DD HH:MM`（月份也补零）。
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 本机绝对路径 → 能让 `<img>` 加载的 URL。
 *
 * ⚠️ **必须走 `convertFileSrc`，不能自己拼 `file://`** ——
 * Tauri v2 的 webview **默认禁用 `file://`**（安全策略），拼出来的地址
 * 图片一律加载失败、且不报错，只是白板。`convertFileSrc` 走的是
 * `asset:` 协议，配合 `tauri.conf.json` 里的 `assetProtocol.enable` 才通。
 */
function toFileUrl(path) {
  return window.__TAURI__.core.convertFileSrc(path);
}

/**
 * 垫图的可显示地址（三种形态都要认）。
 *
 * ⚠️ `data:`（文件选择器给）· `http(s):`（网址）· **本机绝对路径**（拖进窗口给的是路径）。
 *    原先只认 `data:` ⇒ **拖进来的垫图在界面上是一块空白**（缩略图渲染不出来），
 *    用户根本看不到自己垫的是哪张 —— 那条抱怨就是从这儿来的。
 *    本机路径必须走 `convertFileSrc`（[`toFileUrl`]），不能自己拼 `file://`：
 *    webview 默认禁用 `file://`，拼出来的地址图片一律白板、且不报错。
 */
function refSrc(ref) {
  return isRemoteSrc(ref) ? ref : toFileUrl(ref);
}

/** 这段地址能不能直接喂给 `<img src>`／浏览器（`data:` / `http(s):`）；其余一律当本机路径。 */
function isRemoteSrc(ref) {
  return /^(data:|https?:)/.test(ref);
}

// ── 待发队列 ─────────────────────────────────────────────────────────

/**
 * 「发布」按钮的**唯一**判据：队列空 / 正在发布 / 正在取消全部。
 *
 * 单独抽出来是因为它有两个触发来源：队列变化（`renderQueue`）与清空状态变化
 * （`renderBoard`）。两处各写一份表达式，迟早会有一处漏掉清空那一项。
 */
function syncPublishButton() {
  $('btnPublish').disabled = queue.length === 0 || busy;
}

// ── 待发列表的虚拟滚动 ───────────────────────────────────────────────
//
// 为什么必须虚拟滚动（plan 33 实测）：待发「加一条」= 整块重建 N 行。
// 8000 条时一次 470ms，连发 8000 次累计 1600 秒 —— 用户说的「扛不起来几千条」就是这个。
// 只画视口内那十几行之后，单次代价与总条数脱钩（实测恒为 33ms / 9 行）。
//
// ⚠️ 虚拟滚动要求「第 i 行在哪」可算 ⇒ 行高必须固定。
//    行高**唯一真相是 CSS 的 `--queue-row-h`**（ADR-0001），这里只读不写。

/**
 * 从 CSS 读行高（`--queue-row-h`）—— JS 里不许再写一个数字。
 *
 * ⚠️ 读不到时**必须让人看见**，不许悄悄用一个数字顶上：
 *    行高与 CSS 不一致时，滚动条高度是错的（滚到底看不到最后一条），
 *    但界面"看着正常" ⇒ 这种错最难查。读不到只可能是 CSS 变量被改名 / 样式没加载。
 */
let queueRowHeightWarned = false;
function queueRowHeight() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--queue-row-h');
  const px = Number.parseFloat(raw);
  if (Number.isFinite(px) && px > 0) return px;
  if (!queueRowHeightWarned) {
    queueRowHeightWarned = true;
    notice('待发行高读不到（--queue-row-h），列表滚动可能不准');
  }
  // 仍然给一个值让界面能用；提示已经发过一次，不重复打扰。
  return 84;
}

/** 当前待发窗口的缓存：滚动只重画这一窗口，不重建状态。 */
let queueWindow = { start: 0, end: 0 };

function renderQueue() {
  $('queueCount').textContent = `${queue.length} 条`;
  syncPublishButton();

  const list = $('queueList');
  // ⚠️ **先把滚动位置存下来**：`clear(list)` 会清空内容，浏览器随即把
  //    `scrollTop` 归零 ⇒ 下面算窗口时读到的就是 0，滚到底永远画顶部。
  const keepScroll = list.scrollTop;

  clear(list);
  // 非空 ⇒ 走虚拟滚动（固定行高 + spacer）。空态不需要，也不该有固定行高。
  list.classList.toggle('is-virtual', queue.length > 0);
  if (queue.length === 0) {
    queueWindow = { start: 0, end: 0 };
    list.appendChild(el('div', 'empty', '待发为空'));
    return;
  }

  const rowH = queueRowHeight();
  const viewH = list.clientHeight || 0;
  // 视口还没量出来（首次渲染 / 面板收起）：先画前几十行，下一帧滚动事件会纠正。
  const win = viewH > 0
    ? queueViewport(keepScroll, viewH, rowH, queue.length)
    : { start: 0, end: Math.min(queue.length, 30) };
  queueWindow = win;

  // 上下 spacer 撑出真实滚动高度 —— **不许用容器 padding**：
  // `clientHeight` 含 padding，会污染视口计算（plan 31 第一版就是这么错的）。
  const frag = document.createDocumentFragment();
  if (win.start > 0) {
    const top = el('div', 'queue-spacer');
    top.style.height = `${win.start * rowH}px`;
    frag.appendChild(top);
  }
  for (let index = win.start; index < win.end; index += 1) {
    frag.appendChild(queueRow(queue[index], index));
  }
  if (win.end < queue.length) {
    const bottom = el('div', 'queue-spacer');
    bottom.style.height = `${(queue.length - win.end) * rowH}px`;
    frag.appendChild(bottom);
  }
  list.appendChild(frag);

  // 内容重建后把滚动位置放回去（上面算窗口用的就是这个值，两者必须一致）。
  list.scrollTop = keepScroll;

  // 只量刚画出来的这十几行（推到 rAF + IntersectionObserver，见 `scheduleClipMeasure`）。
  scheduleClipMeasure(list);
}

/**
 * 待发的一行。
 *
 * ⚠️ 行高固定（CSS `--queue-row-h`），所以垫图**只画第一张 + 「+N」角标** ——
 *    张数没丢，只是不再撑高整行。这是「几千条」的代价，用户已裁定接受（plan 33 §4.1）。
 */
function queueRow(item, index) {
  const row = el('div', 'queue-row');
  row.dataset.index = String(index);

  // 顶排：垫图列 + 内容列 —— 与看板任务卡**同一份实现**（`taskTop`）。
  const facts = el('div', 'task-facts');
  facts.appendChild(el('span', 'fact', [item.model, item.ratio, item.size].join(' · ')));
  // 垫图读不到：**必须写出来**（图是白板，不写原因等于界面撒谎）。
  if (item.refsError) {
    facts.appendChild(el('span', 'fact is-missing', `垫图读不到：${item.refsError}`));
  }
  row.appendChild(taskTop({
    refs: item.refs || [],
    head: null, // 待发没有状态：草稿不是任务，没有状态可显示
    prompt: item.prompt,
    facts,
    moreRefs: true, // 固定行高：多出来的垫图折成「+N」
  }));

  // 「编辑」：载入编辑区改提示词 / 换垫图，改完再发（草稿与手动任务都能改）。
  const edit = el('button', 'queue-edit', '编辑');
  edit.title = '载入编辑区，改完再发';
  edit.addEventListener('click', () => {
    void editQueueItem(item);
  });
  row.appendChild(edit);

  // 查8：删除键**常显**（不做 hover 才出现）
  const remove = el('button', 'queue-remove', '×');
  remove.title = '从待发移除';
  remove.addEventListener('click', () => {
    // ⚠️ 按下标删：虚拟滚动下 DOM 里只有一部分行，按对象找会找不到。
    queue.splice(index, 1);
    renderQueue();
    // 草稿还要从后端删：不删的话下一轮 `syncDrafts` 会把它加回来。
    if (item.draftId) forgetDrafts([item.draftId]);
  });
  row.appendChild(remove);
  return row;
}

/**
 * 待发列表滚动 —— 只重画可见窗口，rAF 合并（滚动事件一秒能来几十次）。
 *
 * ⚠️ 滚动位置的保存与恢复**只在 `renderQueue` 里做**（它 `clear()` 前存、
 *    append 后回填）。这里不许再存一次 —— 同一件事两处做，改一处就会分叉。
 */
let queueScrollRaf = 0;
function onQueueScroll() {
  if (queueScrollRaf) return;
  queueScrollRaf = requestAnimationFrame(() => {
    queueScrollRaf = 0;
    const list = $('queueList');
    const win = queueViewport(list.scrollTop, list.clientHeight, queueRowHeight(), queue.length);
    // 窗口没变就不重画（同一窗口内滚动不该有代价）。
    if (win.start === queueWindow.start && win.end === queueWindow.end) return;
    renderQueue();
  });
}

// ── 草稿（外部递送进来、等人确认）──────────────────────────────────────

/** 草稿同步进行中（防重入：看板 3 秒一轮，上一轮没回来就跳过）。 */
let draftsSyncing = false;
/** 草稿通道失败只提示一次（老后端没有 `get_drafts` 时不该每 3 秒弹一次）。 */
let draftsSyncingErrorShown = false;
/** 正在从后端删的草稿 id：删除与下一轮 `syncDrafts` 之间的窗口里别再把它加回来。 */
const draftsRemoving = new Set();
/** 上一次同步的草稿 id 列表：没变就**不重建队列 DOM**（每 3 秒重建会把滚动位置弹回顶部）。 */
let draftsSignature = '';

/**
 * 从后端删草稿（删单条传 `[id]`；不是全清）。
 *
 * ⚠️ 先记进 `draftsRemoving` 再发请求：`clear_drafts` 是异步的，这期间
 *    下一轮 `syncDrafts` 可能拿到旧列表、把刚删的加回队列（"删了又回来"）。
 */
function forgetDrafts(ids) {
  for (const id of ids) draftsRemoving.add(id);
  invoke('clear_drafts', { ids })
    .catch((error) => notice(`删除草稿失败：${error}`))
    .finally(() => {
      for (const id of ids) draftsRemoving.delete(id);
    });
}

/**
 * 从待发里清掉若干项（**唯一入口**）：手动「清空」、JSONL「保存并应用」、
 * 发布成功后的收尾都走它。
 *
 * ⚠️ 必须**同时**删后端草稿：草稿真身在 `Workbench.drafts`（内存，不随队列变化），
 *    只清数组的话，下一轮 `syncDrafts` 一旦发现草稿 id 列表有变化就会把它们全部加回来
 *    （表现就是"清空了过一会又回来"）。
 *
 * @param {Set<object>|null} only 只清这些队列项（按对象身份）；不给 = 全清。
 *   发布用得上：`await` 期间 `syncDrafts` 可能刚加进新草稿，那些不能连后端一起删。
 */
function clearQueue(only = null) {
  const gone = only ? queue.filter((item) => only.has(item)) : [...queue];
  const rest = only ? queue.filter((item) => !only.has(item)) : [];
  queue.length = 0;
  queue.push(...rest);
  const draftIds = gone.filter((item) => item.draftId).map((item) => item.draftId);
  if (draftIds.length) forgetDrafts(draftIds);
  renderQueue();
}

/**
 * 拉草稿并同步进待发队列。
 *
 * ⚠️ 草稿**不在** `get_state` 里（§2.3），所以跟着看板刷新一起拉 —— 每轮几百字节。
 * ⚠️ 只有带 `draftId` 的队列项参与联动：人手动加的任务不受影响。
 */
async function syncDrafts() {
  if (draftsSyncing) return;
  draftsSyncing = true;
  try {
    const drafts = await invoke('get_drafts');
    // 草稿只在「收到」时变（没有更新端点）⇒ id 列表没变就不重建队列 DOM。
    const signature = drafts.map((draft) => draft.id).join(',');
    if (signature === draftsSignature) return;
    draftsSignature = signature;
    // ⚠️ 两条循环都用 **Set** 判存在，不许用 `queue.some(...)` / `drafts.some(...)`：
    //    那是 O(草稿数 × 队列长度)。4000 条时每来一条要 99.8ms，
    //    而 Set 版恒为 33ms（plan 33 体检修正）。
    const backendIds = new Set(drafts.map((draft) => draft.id));
    // ① 后端已经没有的草稿：从队列移除（别人删了 / 已经发掉）。
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const id = queue[index].draftId;
      if (id && !backendIds.has(id)) queue.splice(index, 1);
    }
    // ② 后端有、队列里没有的：走唯一入队入口 `enqueue`（每份独立 refs 数组）。
    const queuedIds = new Set();
    for (const item of queue) if (item.draftId) queuedIds.add(item.draftId);
    for (const draft of drafts) {
      if (draftsRemoving.has(draft.id)) continue;
      if (queuedIds.has(draft.id)) continue;
      enqueue(
        {
          prompt: draft.prompt,
          model: draft.model,
          ratio: draft.ratio,
          size: draft.size,
          refs: draft.refs || [],
          draftId: draft.id,
          // `refsState` 是 `"ready"` 或 `{ unavailable: "原因" }`；原因要显示出来。
          refsError: draft.refsState && draft.refsState.unavailable ? draft.refsState.unavailable : '',
        },
        1,
      );
    }
    renderQueue();
  } catch (error) {
    if (!draftsSyncingErrorShown) {
      draftsSyncingErrorShown = true;
      notice(`草稿同步失败：${error}`);
    }
  } finally {
    draftsSyncing = false;
  }
}

/**
 * 「编辑」（待发行）：回填提示词 / 参数 / 垫图，改完再发。
 *
 * ⚠️ 编辑即**取走**：从队列移除（改完再发送）；草稿还要从后端删 ——
 *    不删的话下一轮 `syncDrafts` 会把它加回来。
 */
async function editQueueItem(item) {
  if (!(await loadInputIntoEditor(item))) return;
  const at = queue.indexOf(item);
  if (at >= 0) queue.splice(at, 1);
  renderQueue();
  if (item.draftId) forgetDrafts([item.draftId]);
}

/**
 * 编辑区草稿 → 一条待发任务（= 线上契约 `intake::TaskInput` 的形状）。
 *
 * ⚠️ **顺序是语义**：`refs` 的数组顺序 = 上游参考图列表顺序 = 文本里 `[img=图片N]` 的 N，
 *    唯一来源是 `draft.refs`（人拖出来的顺序）。这里**不许排序**：
 *    原先按「芯片引用的在前」重排过一次，条里看到的顺序和发出去的不是一回事。
 */
function draftToTask() {
  const chips = window.PromptChips;
  // 输入框是**富文本**（含 `@` 芯片）⇒ 先序列化成 `@{id:label}` 串，再解析成纯文本。
  // 芯片在文本里的位置换成 `[img=图片N]`（N = 该图在**垫图条里的位次**）。
  const prompt = chips.resolvePromptChips(chips.serializeDOM($('promptInput')), draft.refs).text;
  return { prompt, model: draft.model, ratio: draft.ratio, size: draft.size, refs: draft.refs.map((ref) => ref.url) };
}

/**
 * 入队（**唯一入口**）：编辑区、inbox 导入、JSONL 回填三条路都走它。
 *
 * ⚠️ 份数在这里展开：N 份 = N 条独立任务，且**每份一个独立 `refs` 数组** ——
 *    共用同一个数组会让「改一条」联动全部。
 */
function enqueue(task, copies) {
  for (let copy = 0; copy < copies; copy += 1) {
    queue.push({ ...task, refs: [...task.refs] });
  }
}

function addToQueue() {
  const input = $('promptInput');
  const task = draftToTask();
  if (!task.prompt) return;
  // 数量**先校验再入队**，与「从 inbox 导入」的份数同一口径（`parseCopies`）：
  // 不夹到边界、也不静默按 1 发 —— 否则用户会以为「我设的生效了」。
  const copies = parseCopies($('copiesInput').value);
  if (copies === null) {
    notice(`数量要填 1–${MAX_COPIES} 的整数，这条没有加入待发`);
    return;
  }
  enqueue(task, copies);
  // ⚠️ **不清空编辑框**：文字与垫图留着，只有人点删除才消失（需求 2）。
  //    代价：同一条再点发送会命中同一个 id，后端会明确拒绝并说明原因，不会静默重复。
  closeMentions();
  input.focus();
  renderQueue();
  syncComposerState(); // 输入框仍有内容 ⇒ 占位符隐藏、「发送」保持可用
  if (copies > 1) notice(`已加入待发 ${copies} 条`);
}

/**
 * 看板记录 → 任务契约（`intake::TaskInput`，与 `draftToTask` 同一个形状）。
 *
 * ⚠️ 只做两件投影：垫图取 `refFiles`（本机路径）、参数键名换成 `ratio`/`size`
 *    （`paramsOf`）。方向是**记录 → 契约**，不是"记录 → 编辑区" —— 编辑区怎么落，
 *    由 [`applyDraft`] 决定。
 */
function recordToTaskInput(task) {
  return { prompt: task.prompt || '', ...paramsOf(task), refs: taskRefFiles(task) };
}

/**
 * 把一份任务契约（`TaskInput`）落成编辑区：垫图 / 提示词 / 模型 / 比例 / 尺寸 ——
 * **"换一批内容"的唯一入口**，入参形状与 [`draftToTask`] 的输出完全一致。
 *
 * 谁在用：只有 `loadTaskIntoEditor`。人手动输入不走这里 —— 打字是浏览器自己管 DOM，
 * 加一张 / 删一张 / 换顺序各走 `addRefs` / 删除键 / `RefStrip` 的排序回调，四种语义各一个入口。
 *
 * ⚠️ **不写回设置**（不调 `persistDraftDefaults`）：借一条任务的参数发一次，
 *    不等于把下次启动的默认值也改掉。写回设置的唯一入口是三个 `change` 监听。
 * ⚠️ 参数必须**重画下拉**（`renderParamSelect`）：这条的比例/尺寸可能不在候选里，
 *    直接 `.value = x` 会静默跳回第一项（看着像"参数没带上"）。
 */
function applyDraft(next) {
  const chips = window.PromptChips;
  const input = $('promptInput');

  // ① 垫图：**传了 refs 键才替换**（plan 18：无图预设不动编辑区已有垫图）。
  // 载入任务总是传全量 refs ⇒ 覆盖行为不变；预设无图时不传 ⇒ 保持现状。
  if (Object.prototype.hasOwnProperty.call(next, 'refs')) {
    draft.refs = [];
    addRefs(next.refs || []);
    renderRefs();
    renderMentions();
  }

  // ② 参数走唯一写入口；模型失效时 `setParams` 会保持当前值，这里只补一句说明
  //    （"模型没带上"和"它已改名/下架"是两件事，不说清就会被当成前者）。
  if (next.model && !hasModel(next.model)) {
    notice(`模型 ${next.model} 不在当前模型表里，沿用「${draft.model}」`);
  }
  // 键缺失 = 不动（预设取用只换文本 + 垫图，不改模型/比例/尺寸）。
  const params = {};
  for (const key of ['model', 'ratio', 'size']) {
    if (Object.prototype.hasOwnProperty.call(next, key)) params[key] = next[key];
  }
  if (Object.keys(params).length) setParams(params);

  // ③ 提示词：`[img=图片N]` 还原成芯片。逆操作在 `promptChips.js`，本文件不另写一份正则
  //    （格式契约只有那一个出处）。缩略图走 `refSrc`：垫图是本机路径，裸路径当图片地址是破图。
  const tokens = chips.inflatePromptChips(next.prompt, draft.refs);
  const meta = new Map(draft.refs.map((ref) => [ref.id, { label: ref.label, url: refSrc(ref.url) }]));
  // 写编辑区只有一个入口（`chips.writePrompt`）：反序列化 + 光标落点一起做，
  // 上一次"两处各写一遍"的代价是漏了 `normalizeChipSlots`，行首芯片点不进去。
  chips.writePrompt(input, tokens, meta);

  closeMentions();
  syncComposerState(); // 占位符 +「发送」的可用性同一个判据
  input.focus();
}

/**
 * 「载入编辑区」：把一条任务当成**新输入**填回来，改一版再发。
 *
 * ⚠️ 只动前端草稿：不碰这条任务、不进待发队列、不花额度。
 */
async function loadTaskIntoEditor(task) {
  await loadInputIntoEditor(recordToTaskInput(task));
}

/**
 * 「任务契约 → 编辑区」的**唯一入口**（看板记录与草稿共用）。
 *
 * ⚠️ 编辑区非空时先问一句 —— 被替换掉的是人刚写的东西，没有后悔药。
 * 返回有没有真的载入（用户取消 = false）。
 */
async function loadInputIntoEditor(input) {
  if (!isComposerClean() && !(await askConfirm('载入编辑区', '编辑区当前内容会被这一条替换。'))) return false;
  applyDraft(input);
  return true;
}

// ── 提示词预设（界面侧）──────────────────────────────────────────────
/**
 *形状 / 仓储在 Rust；`ui/presets.js` 是唯一命令调用点；这里只画两态 + 翻译 reason。
 *
 * ── 两态 ─────────────────────────────────────────────────────────────
 * presetEditor: null = 列表态；{ id, images } = 编辑态（id=null ⇒ 新建）。
 * images = 面板本地垫图态（{id,url,label,file}），不写 draft.refs。
 *
 * ── 与编辑区的关系 ───────────────────────────────────────────────────
 * 存/改**只读面板自己的两个输入 + 本地图片**，不读编辑区（用户裁定）。
 * 取用则**复用 applyDraft**（唯一"写编辑区"入口），有图才传 refs，无图不动已有垫图。
 */
let presetEditor = null;
let presetRefSeq = 0;

/** `Presets` 的失败原因 → 一句话（唯一措辞出处）。 */
/**
 * 后端 `reason` → 用户话 —— **唯一翻译入口**（预设 / 素材库 / 工作流共用，ADR-0001）。
 * 三张表只存字，不含逻辑；`storage` 必带 `detail`（后端 `*_err` 与 Tauri 包装都会给），
 * 缺了就是 bug —— 不写 `|| ''` 兜底（ADR-0003）。
 */
const REASON_TEXT = {
  presets: {
    empty: '内容不能为空',
    missing: '这条预设已经不在存储里了',
    storage: '预设读写失败',
    fallback: '预设操作失败',
  },
  library: {
    missing: '这张图已经不在了（可能刚被删掉）',
    storage: '素材库读写失败',
    fallback: '素材库操作失败',
  },
  workflows: {
    storage: '工作流文件读不了或格式不对（草稿未动）',
    missing: '这条工作流已不存在',
    empty: '工作流名称不能为空',
    fallback: '工作流操作失败',
  },
};

function reasonMessage(result, domain) {
  const texts = REASON_TEXT[domain];
  if (result && result.reason === 'storage') return `${texts.storage}：${result.detail}`;
  return texts[(result && result.reason) || ''] || texts.fallback;
}

function renderPresetRefs() {
  const box = $('presetRefs');
  if (!box || !presetEditor) return;
  window.RefStrip.render(box, presetEditor.images, {
    src: refSrc,
    onRemove: (id) => {
      const at = presetEditor.images.findIndex((item) => item.id === id);
      if (at >= 0) presetEditor.images.splice(at, 1);
      renderPresetRefs();
    },
    onReorder: (ids) => {
      const byId = new Map(presetEditor.images.map((item) => [item.id, item]));
      const next = ids.map((id) => byId.get(id)).filter(Boolean);
      if (next.length !== ids.length) { notice('垫图顺序没对上，请重试'); return; }
      presetEditor.images = next;
      renderPresetRefs();
    },
  });
  // 「+」由调用方放（不归组件）；它接预设面板自己的 input。
  const add = el('button', 'ref-add', '+');
  add.type = 'button';
  add.title = '添加参考图（可多选）';
  add.addEventListener('click', () => $('presetRefPicker').click());
  box.appendChild(add);
}

/** 列表渲染的**唯一写者令牌**：旧的那次发现 token 变了就直接放弃，不 append。
 *  否则两个 `await Presets.list()` 重叠 ⇒ 两次 clear + 两次 append ⇒ 卡片翻倍（实测过）。 */
let presetListToken = 0;

async function renderPresetList() {
  const token = ++presetListToken;
  const stored = await window.Presets.list();
  if (token !== presetListToken) return; // 已有更新的渲染在飞，丢弃这次结果
  const box = $('presetList');
  clear(box);
  if (!stored.ok) { notice(reasonMessage(stored, 'presets')); return; }
  if (!stored.presets.length) { box.appendChild(el('div', 'preset-empty', '还没有预设')); return; }

  // 一次解析全部卡片的垫图（plan 26 §3.3）：N 张卡只发一次命令。
  // 失败只影响缩略图，列表照常渲染（ADR-0010：不弹解释层）。
  const files = stored.presets.flatMap((p) => p.images.map((i) => i.file));
  const pathByFile = new Map();
  if (files.length) {
    const resolved = await window.Presets.resolveImages(files);
    if (token !== presetListToken) return; // 第二次 await 之后也要复查
    if (resolved.ok) {
      for (const item of resolved.images) pathByFile.set(item.file, item.path);
    }
  }

  const grid = el('div', 'preset-grid');
  for (const preset of stored.presets) {
    const card = el('article', 'preset-card');
    card.title = '取用这条预设';

    const top = el('div', 'card-top');
    top.appendChild(el('span', 'card-name', window.Presets.displayName(preset)));

    const edit = el('button', 'icon-btn');
    edit.type = 'button';
    edit.title = '修改';
    edit.setAttribute('aria-label', '修改');
    edit.appendChild(svgIcon('i-edit', ''));
    edit.addEventListener('click', (event) => {
      event.stopPropagation(); // 整卡是「取用」，图标不能连带触发
      openPresetEditor(preset);
    });

    const del = el('button', 'icon-btn is-danger');
    del.type = 'button';
    del.title = '删除';
    del.setAttribute('aria-label', '删除');
    del.appendChild(svgIcon('i-trash', ''));
    del.addEventListener('click', (event) => {
      event.stopPropagation();
      removePreset(preset);
    });

    top.appendChild(edit); top.appendChild(del);
    card.appendChild(top);

    const preview = el('p', 'card-text', preset.text);
    preview.title = preset.text;
    card.appendChild(preview);

    // 左下角垫图缩略图：用 resolveImages 的 path（与素材库同一 toFileUrl 入口）；
    // 解析失败 / 图被删 ⇒ 不渲染 img，只留固定高度的空位，卡片不错位。
    const meta = el('div', 'card-meta');
    for (const image of preset.images) {
      const path = pathByFile.get(image.file);
      if (!path) continue;
      const thumb = el('span', 'card-ref');
      const img = el('img');
      img.src = toFileUrl(path);
      img.alt = image.file;
      img.loading = 'lazy';
      img.decoding = 'async';
      thumb.appendChild(img);
      meta.appendChild(thumb);
    }
    card.appendChild(meta);

    card.addEventListener('click', () => applyPreset(preset));
    grid.appendChild(card);
  }
  box.appendChild(grid);
}

/**
 * 把**当前编辑区**的文字和垫图存成一份新预设（编辑区 ⋯ →「存为预设」）。
 *
 * ── 方向 ──────────────────────────────────────────────────────────────
 * 编辑区 → 预设。与 [`applyPreset`]（预设 → 编辑区）正好相反，别搞混。
 *
 * ── 为什么不新写命令 ──────────────────────────────────────────────────
 * 三步都是现成的：
 *   ① `draftToTask()` 拿编辑区文字 + 垫图（富文本已序列化成纯文本）；
 *   ② `Presets.importImages` 把图复制进预设目录（本机路径与 `data:` 两种都认）；
 *   ③ `Presets.create` 落盘。
 * 与弹窗里「新建」走**同一条路**（ADR-0005：一个能力一个入口）。
 */
async function saveComposerAsPreset() {
  const input = draftToTask();
  if (!input.prompt.trim()) {
    // 后端也会拒 `Empty`，但前端先说更直接（省一次往返，用户也不用猜）。
    notice('编辑区是空的，没有可存的预设');
    return;
  }

  // 垫图：没有就不调 `importImages`（空数组进后端也是空转）。
  let images = [];
  if (input.refs.length) {
    const imported = await window.Presets.importImages(input.refs);
    if (!imported.ok) { notice(reasonMessage(imported, 'presets')); return; }
    images = imported.images;
  }

  // 名字取文字首行前 16 字（`displayName` 同一套规则）；首行为空时兜「未命名」，
  // 不许把空串交给后端 —— 那会存成一条没有名字的预设。
  const name = window.Presets.displayName({ text: input.prompt }) || '未命名';

  const created = await window.Presets.create(name, input.prompt, images);
  if (!created.ok) { notice(reasonMessage(created, 'presets')); return; }
  notice(`已存为预设「${name}」`);
}

/** 取用：重读 → 解析图 → 复用 applyDraft（有图才传 refs）。 */
async function applyPreset(preset) {
  const fresh = await window.Presets.list();
  if (!fresh.ok) { notice(reasonMessage(fresh, 'presets')); return; }
  const latest = fresh.presets.find((item) => item.id === preset.id);
  if (!latest) { notice(reasonMessage({ reason: 'missing' }, 'presets')); return; }

  let paths = [];
  // 不写 `latest.images || []`：Rust 侧 `#[serde(default)]` 保证该字段一定在（契约），
  // 兜底只会把"清单被外部改坏"说成"没有垫图"，悄悄丢掉用户数据（ADR-0003）。
  if (latest.images.length) {
    const resolved = await window.Presets.resolveImages(latest.images.map((i) => i.file));
    if (!resolved.ok) { notice(reasonMessage(resolved, 'presets')); return; }
    // ⚠️ 后端只拼路径、不判存在 ⇒ 文件被删了这里照样传，缩略图显示破图，用户自己处理。
    paths = resolved.images.map((i) => i.path);
  }
  // 有图 ⇒ 整体替换（applyDraft 内部清空 refs）；无图 ⇒ 不传 refs 键，不动已有垫图。
  const input = paths.length ? { prompt: latest.text, refs: paths } : { prompt: latest.text };
  applyDraft(input);
  closeMask('maskPresets');
}

async function openPresetEditor(preset) {
  let images = [];
  if (preset && preset.images.length) {
    const resolved = await window.Presets.resolveImages(preset.images.map((i) => i.file));
    if (resolved.ok) {
      images = resolved.images.map((item) => ({
        id: `ref-${++presetRefSeq}`,
        url: item.path,
        label: item.label || item.file,
        file: item.file,
      }));
    }
  }
  presetEditor = { id: preset ? preset.id : null, images };
  $('presetsTitle').textContent = preset ? '修改预设' : '新建预设';
  const name = $('presetName');
  const input = $('presetText');
  name.value = preset ? preset.name || '' : '';
  input.value = preset ? preset.text : '';
  show($('presetListView'), false);
  show($('presetFormView'), true);
  renderPresetRefs();
  if (preset) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  } else {
    name.focus();
  }
}

/** 回列表态 = **唯一重绘入口**（plan 26 收口：openPresets 曾另画一遍 ⇒ 两次 append 出 6 张卡）。 */
async function closePresetEditor() {
  presetEditor = null;
  $('presetsTitle').textContent = '提示词预设';
  $('presetName').value = '';
  $('presetText').value = '';
  show($('presetFormView'), false);
  show($('presetListView'), true);
  await renderPresetList();
}

async function savePresetForm() {
  if (!presetEditor) return;
  const name = $('presetName').value;
  const text = $('presetText').value;
  const files = presetEditor.images.filter((i) => i.file).map((i) => ({ file: i.file }));
  const editingId = presetEditor.id;
  const result = editingId
    ? await window.Presets.update(editingId, name, text, files)
    : await window.Presets.create(name, text, files);
  if (!result.ok) { notice(reasonMessage(result, 'presets')); return; }
  notice(editingId ? '已更新' : '已保存');
  await closePresetEditor();
}

async function removePreset(preset) {
  const result = await window.Presets.remove(preset.id);
  if (!result.ok) { notice(reasonMessage(result, 'presets')); return; }
  await renderPresetList();
}

/** 面板「+」选图 → 落盘到 data/presets/ → 进本地态。 */
/**
 * 图片来源 → 后端能收的**一条**形状（`data:` 字符串或本机绝对路径字符串）。
 *
 * - `{kind:'path'}`（拖放给的本机路径）⇒ 原样交给后端 `ImageSource::Path`；
 * - `{kind:'data'}`（粘贴给的 `File`）⇒ `FileReader` 转 `data:`。
 *
 * ⚠️ 这是**唯一**把 `File` 变成可提交值的地方（`ImageIntake.readAsDataUrls` 是它的实现）；
 *    拖放路径不经过 FileReader —— 大图不白读一遍。
 */
async function toImageInputs(sources) {
  const files = [];
  const passthrough = [];
  for (const source of sources || []) {
    if (!source) continue;
    if (source.kind === 'path' && source.value) {
      passthrough.push(source.value);
    } else if (source.kind === 'data' && source.value) {
      files.push(source.value);
    }
  }
  const dataUrls = files.length ? await window.ImageIntake.readAsDataUrls(files) : [];
  return [...passthrough, ...dataUrls];
}

/**
 * 两个落点的统一入参：**图片来源数组** `[{ kind:'path'|'data', value }]`。
 *
 * 为什么不是 `File[]`：粘贴给的是 `File`（要 FileReader 转 `data:`），
 * 拖放给的是**本机绝对路径**（Tauri 直接给，不用读内容）。两种形态都存在，
 * 硬统一成 `File[]` 会让拖放白读一遍大图。改成「来源」这一层抽象：
 * 生产者各给各的形态，落点只认一种形状，`kind` 分派一次（ADR-0003）。
 */
async function addPresetImages(sources) {
  if (!presetEditor || !sources.length) return;
  const inputs = await toImageInputs(sources);
  if (!inputs.length) return;
  const result = await window.Presets.importImages(inputs);
  if (!result.ok) { notice(reasonMessage(result, 'presets')); return; }
  for (const img of result.images) {
    presetEditor.images.push({
      id: `ref-${++presetRefSeq}`,
      url: img.path,
      label: img.label,
      file: img.file,
    });
  }
  renderPresetRefs();
}

/** 打开面板：回列表态（真相只有后端 manifest.json，无 localStorage 迁移）。 */
async function openPresets() {
  closeMenu();
  closeMentions();
  openMask('maskPresets');
  // 回列表态的唯一实现仍是 closePresetEditor；令牌保证重叠的渲染只留最后一份。
  await closePresetEditor();
  $('btnPresetNew').focus();
}

/** 三个弹窗的标题栏统一由 `ui/modalShell.js` 生成，不再各写一份 HTML。 */
function mountModalShells() {
  window.ModalShell.mountHead({
    dialogId: 'presetDialog', titleId: 'presetsTitle', title: '提示词预设',
    addId: 'btnPresetNew', addTitle: '新建预设', closeId: 'btnPresetClose', svgIcon,
  });
  window.ModalShell.mountHead({
    dialogId: 'libraryDialog', titleId: 'libraryTitle', title: '素材库',
    addId: 'btnLibraryAdd', addTitle: '添加到素材库', closeId: 'btnLibraryClose', svgIcon,
  });
  window.ModalShell.mountHead({
    dialogId: 'workflowDialog', titleId: 'workflowsTitle', title: '工作流',
    addId: 'btnWorkflowNew', addTitle: '新建工作流', closeId: 'btnWorkflowClose', svgIcon,
    extra: $('workflowHeadExtra'),
  });
}

// ── 素材库（界面侧）──────────────────────────────────────────────────
/**
 * 库 = 后端 `data/library/` **目录本身**（不建索引）：这里只做「列 → 画格 → 点图走 pushRef」。
 * 命令调用点在 `ui/library.js`（唯一 invoke 点）；形状不在前端定义。
 *
 * 「添加到素材库」有**两个触发点、一条路径**（ADR-0005：实现线唯一，不限制按钮个数）：
 * viewer 底部（看本机图时顺手存）· 弹窗「＋」（主动加图）—— 都调 `sendToLibrary(source)`。
 */

async function openLibrary() {
  closeMenu();
  closeMentions();
  openMask('maskLibrary');
  // 焦点落到弹窗本身：`paste` 只发给可聚焦元素或 document，
  // 不落焦点的话「打开素材库直接 Ctrl+V」收不到事件（plan 27）。
  $('maskLibrary').focus();
  await renderLibrary();
}

/** 网格渲染的唯一写者令牌（与预设列表同理：两次 await 重叠会 append 两份）。 */
let libraryToken = 0;

/** 重扫目录并重画网格（加/删之后都走它 —— 目录是唯一真相，没有本地缓存要同步）。 */
async function renderLibrary() {
  const token = ++libraryToken;
  const listed = await window.Library.list();
  if (token !== libraryToken) return;
  const box = $('libraryGrid');
  clear(box);
  // 读不到 ≠ 没有：不画空网格（那会把"读不了"说成"库是空的"）。
  if (!listed.ok) { box.appendChild(el('div', 'empty', reasonMessage(listed, 'library'))); return; }
  if (!listed.images.length) {
    box.appendChild(el('div', 'empty', '素材库还是空的：看大图时点「添加到素材库」'));
    return;
  }

  for (const image of listed.images) {
    const tile = el('div', 'library-tile');

    // 整格可点 = 取用：**引用路径**进编辑区（不复制文件），面板用完即关。
    const pick = el('button', 'library-pick');
    pick.type = 'button';
    pick.title = image.name;
    const thumb = el('img');
    thumb.src = toFileUrl(image.path);
    thumb.alt = image.name;
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    pick.appendChild(thumb);
    pick.addEventListener('click', () => {
      if (pushRef(image.path, refLabelOf(image.path, draft.refs.length + 1))) {
        closeMask('maskLibrary');
      } else {
        notice('这张已经在垫图里了');
      }
    });

    // 删除只删文件：编辑区里正用着的那张会变破图（可见反馈，不提示、不查引用）。
    const del = el('button', 'library-del');
    del.type = 'button';
    del.title = '删除';
    del.setAttribute('aria-label', '删除');
    del.appendChild(svgIcon('i-trash', ''));
    del.addEventListener('click', () => removeLibraryImage(image, del));

    tile.appendChild(pick);
    tile.appendChild(del);
    box.appendChild(tile);
  }
}

async function removeLibraryImage(image, button) {
  button.disabled = true;
  const result = await window.Library.remove(image.name);
  if (!result.ok) {
    button.disabled = false;
    notice(reasonMessage(result, 'library'));
    return;
  }
  await renderLibrary(); // 面板不关：还能继续删/加
}

/**
 * 发送的**唯一实现**：只管"发 + 失败怎么说"（`reasonMessage(_, 'library')` 是唯一措辞处）。
 *
 * 成功**不播报**、只回文件名 —— 播报归调用点：单张（viewer）说名字，
 * 批量（弹窗「＋」）说汇总，否则一次选 5 张会刷 5 条提示。
 * 返回文件名 / `null`（失败，原因已经报过）。
 */
async function sendToLibrary(source) {
  const result = await window.Library.send(source);
  if (!result.ok) { notice(reasonMessage(result, 'library')); return null; }
  return result.name;
}

/** viewer 按钮：来源只从已有两个变量取，不另存第三份（plan 20 §3.3 入口 A）。 */
async function sendViewerToLibrary() {
  const source = viewerFile
    ? { kind: 'path', value: viewerFile }
    : { kind: 'data', value: $('viewerImg').src };
  const name = await sendToLibrary(source);
  if (name) notice(`已添加到素材库：${name}`);
}

// ── AI 对话（宿主侧接线，业务全在插件与 `gui.rs`）────────────────────

/**
 * 打开面板：右侧吸附浮层归宿主，内容归插件；打开即重读一次真相文件。
 *
 * ⚠️ 不是模态：不铺遮罩 ⇒ 打开期间仍能点素材库、看大图、往对话里塞图。
 * （做成 `.mask` 时，"点图进对话"必须先在别处点图 —— 而遮罩正好把别处挡住了。）
 */
async function openAssistant() {
  // 形态照参考实现：对话**只在自己那台窗口里**跑。
  // 主窗口不做面板 —— 它每秒轮询看板并重画，和对话抢同一个 webview 就是卡的主因。
  try {
    await invoke('open_assistant_window');
  } catch (error) {
    notice(`打不开对话窗口：${error}`);
  }
}

function closeAssistant() {
  assistantOpen = false;
  const dock = $('assistantDock');
  if (dock) show(dock, false);
  if (assistant) assistant.close();
}

/** `File` → 本机路径：先读 data URL，再走 `save_ref_image`（plan 18 的唯一落盘入口）。 */
async function fileToPath(file) {
  const dataUrls = await window.ImageIntake.readAsDataUrls([file]);
  const dataUrl = dataUrls && dataUrls[0];
  if (!dataUrl) return '';
  return saveRefImage(dataUrl);
}

/** 粘贴板里的图 → 本机路径数组。没图就返回空数组（默认粘贴行为不变）。
 *
 *  ⚠️ 「clipboardData.items → File[]」的解析只在 `ImageIntake.readPastedFiles` 一份
 *     （plan 27）；这里是**对话面板 adapter** `pathsFromClipboard` 的实现，
 *     契约（event → 路径[]）不变 ⇒ 插件侧零改动。
 */
async function clipboardImagePaths(event) {
  const files = window.ImageIntake.readPastedFiles(event);
  const paths = [];
  for (const file of files) {
    const path = await fileToPath(file);
    if (path) paths.push(path);
  }
  return paths;
}

/**
 * 图片投喂的两个出口（plan 27）——**裁剪播报**与**选落点**各一层，职责不混。
 */

/**
 * 裁剪 + 播报（**唯一**播报点）。
 *
 * 数量 / 体积上限是业务数字，常量留在本文件（`MAX_PASTE_IMAGES` / `MAX_PASTE_BYTES`），
 * 传进通用模块的 `limitFiles`。被拒原因由这里播报一次（ADR-0003 一次法则），
 * 落点不再判、不再说第二遍。
 */
function admitFiles(files) {
  const { files: kept, rejected } =
    window.ImageIntake.limitFiles(files, MAX_PASTE_IMAGES, MAX_PASTE_BYTES);
  if (rejected.length) {
    const count = rejected.filter((item) => item.reason === 'count').length;
    const bytes = rejected.filter((item) => item.reason === 'bytes').length;
    if (count) notice(`一次最多 ${MAX_PASTE_IMAGES} 张图片，超出的已忽略`);
    if (bytes) notice(`有 ${bytes} 张超过 10MB，已跳过`);
  }
  return kept;
}

/**
 * **粘贴**的图归谁：按「哪个弹窗开着」选落点。
 *
 * ⚠️ 只有粘贴走这里：拖放不走网页层（见 `routeDroppedPaths` 的说明）。
 *    两条通道不合并 —— 事件源不同、给的形态也不同（`File` vs 本机路径）。
 * ⚠️ 弹窗分支顺序：工作流**编辑态** → 素材库 → 预设 → 编辑区垫图。
 *    工作流只在打开编辑器时接图（列表态不接）；拖放同理（见 `routeDroppedPaths`）。
 * ⚠️ 不判 `presetEditor`：预设图片条只存在于编辑态，`addPresetImages` 自己就
 *    `if (!presetEditor || !sources.length) return;` ⇒ 列表态粘贴自然无反应
 *    （用户裁定：不自动进编辑态、不提示）。同一判据只留一处（ADR-0003）。
 */
async function routePastedFiles(files) {
  const admitted = admitFiles(files);
  if (!admitted.length) return;
  const sources = admitted.map((file) => ({ kind: 'data', value: file }));
  if (!$('maskWorkflows').hidden && !$('workflowFormView').hidden) {
    await workflowEditorApi.handleExternalSources(sources, null);
    return;
  }
  if (!$('maskLibrary').hidden) {
    await addLibraryImages(sources);
    return;
  }
  if (!$('maskPresets').hidden) {
    await addPresetImages(sources);
    return;
  }
  addRefs(await window.ImageIntake.readAsDataUrls(admitted));
}

/**
 * 弹窗「＋」：选图 → `data:` → 复制进库 → 网格重列；**面板不关**。
 *
 * ⚠️ 可以一次选多张，但**一张一张发、每张自己说话**：失败由 `sendToLibrary` 逐条报原因，
 *    成功不播报（网格里看得见）。**不许加"已放入 N 张 / M 张没进"这类汇总或计数** ——
 *    多选不等于需要有人替它们总结（用户裁定 2026-11-26；ADR-0003 一次法则）。
 */
async function addLibraryImages(sources) {
  let inputs;
  try {
    // 唯一转换点（`toImageInputs`）：整批读不出来（权限 / 文件被移走）时一次说清。
    inputs = await toImageInputs(sources);
  } catch (error) {
    notice(`读不了这些图片：${error}`);
    return;
  }
  for (const value of inputs) {
    // 一张失败不拦其余；原因已由 `sendToLibrary` 报过，这里不再补第二句。
    await sendToLibrary({ kind: 'data', value });
  }
  await renderLibrary();
}

// ── 垫图 ─────────────────────────────────────────────────────────────

/** 垫图的可读名字（芯片上显示、`@` 弹层里显示）。 */
function refLabelOf(url, index) {
  if (/^https?:/.test(url)) {
    const name = url.split('?')[0].split('/').pop();
    if (name) return decodeURIComponent(name);
  }
  if (/^data:/.test(url)) return `图片${index}`;
  // ⚠️ 两种分隔符都要认：Windows 的本机路径是 `\`，只按 `/` 切会得到**整条路径**当名字。
  const name = url.split(/[/\\]/).pop() || '';
  // ⚠️ `var/refs` 里的文件名是纯内容哈希（`engine/refs.rs::materialize_image` 按目录定命名），
  //    拿它当芯片名等于让人对着一串十六进制认图。
  if (/^[0-9a-f]{16}(\.[a-z]+)?$/i.test(name)) return `图片${index}`;
  const stem = name.replace(/\.[^.]+$/, '');
  // `data/presets` / `data/library` 的文件名是「原名-8 位内容哈希」⇒ 尾巴要剥掉。
  // ⚠️ 这条规则的**真身**是 `engine::refs::label_of`（Rust）：这里是与它逐字一致的镜像，
  //    两处必须同时改（两个运行时共用不了一份），样例由两边的用例各锁一遍。
  const named = /^(.*)-([0-9a-f]{8})$/i.exec(stem);
  if (named && named[1]) return named[1];
  return stem || `图片${index}`;
}

/** `data:` 垫图 → 本机路径的缓存（同一张图只落盘一次）。 */
const refPathCache = new Map();
/** 仍在落盘的垫图。发布前必须等它们，否则这一批会**静默少图**。 */
const pendingRefSaves = new Set();

/**
 * `data:` 垫图落盘换成本机路径（同一张只落一次）。
 *
 * **所有入口共用这一个实现**：编辑区（`addRefs`）与导入（`toRefUrls`）。
 * 各写一份的话，两处迟早有一处忘了换，发布时又炸。
 */
async function saveRefImage(dataUrl) {
  const cached = refPathCache.get(dataUrl);
  if (cached) return cached;
  const path = await invoke('save_ref_image', { data: dataUrl });
  refPathCache.set(dataUrl, path);
  return path;
}

/**
 * 一张垫图 url → 可提交的 url：`data:` 落成本机文件（同一张只落一次）。
 *
 * **唯一换算点**：编辑区（`addRefs`）与导入（`toRefUrls`）都走这里。
 * 各写一份的话，迟早有一处把裸 base64 直接塞进队列 —— 发布时整批超字符串上限，
 * 或者换个分支就静默退化成文生图。
 */
async function toRefUrl(url) {
  return url.startsWith('data:') ? saveRefImage(url) : url;
}

/**
 * 一批垫图 url → 可提交的 url 数组（`data:` 先落盘）。
 *
 * ⚠️ 空项**报错**，不静默跳过：给了空串说明上游没校验
 *    （「没有垫图」的合法写法是省略 refs 字段，不是塞个空串）。
 */
async function toRefUrls(urls) {
  const out = [];
  for (const url of urls || []) {
    if (!url) throw new Error('导入的 refs 里有空项');
    out.push(await toRefUrl(url));
  }
  return out;
}

/**
 * 加垫图：**入口就把 `data:` 落成文件**，再进编辑区。
 *
 * ⚠️ 为什么不等到发布时再换（2026-11-09 实测）：同一张 base64 会被塞进 N 条任务，
 * 发布时序列化 N 遍直接超 V8 的字符串上限（`RangeError: Invalid string length`），
 * 整批发不出去。入口落盘 ⇒ 队列 / 导出 / 发布三条路都只有路径，**只有一个转换点**。
 *
 * ⚠️ 落盘是异步的：粘贴 / 选择 / 拖入的调用方拿不到结果，所以发布前要
 * `await` [`pendingRefSaves`]（见 `publish`）。漏了就是"图没进队列还发得出去"。
 */
function addRefs(list) {
  for (const url of list) {
    if (typeof url !== 'string' || !url) continue;
    if (!url.startsWith('data:')) {
      if (!pushRef(url, refLabelOf(url, draft.refs.length + 1))) notice('这张已经在垫图里了');
      continue;
    }
    // 命中缓存时 `saveRefImage` 内部直接返回 —— 这里不再先查一遍（同一件事两处判）。
    // 名字在落盘前算好：落盘后的文件名是内容哈希，界面上不该显示哈希。
    const label = refLabelOf(url, draft.refs.length + 1);
    const saving = toRefUrl(url)
      .then((path) => {
        if (!pushRef(path, label)) notice('这张已经在垫图里了');
      })
      .catch((error) => notice(`垫图保存失败：${error}`))
      .finally(() => pendingRefSaves.delete(saving));
    pendingRefSaves.add(saving);
  }
}

/**
 * 放一张垫图进编辑区（**按 url 去重**：同一张图加两次没有意义，还会占两份参考图额度）。
 *
 * 返回有没有真的加进去：重复时由调用方提示一句 —— 静默丢弃会让
 * 「拖进来了吗？」永远得不到回答（`addRefs` 的四个入口共用这一条判据）。
 */
function pushRef(url, label) {
  if (!url || draft.refs.some((ref) => ref.url === url)) return false;
  refSeq += 1;
  draft.refs.push({ id: `ref-${refSeq}`, url, label });
  renderRefs();
  renderMentions();
  return true;
}

// ⚠️ 拖拽期间**不许调 `renderRefs()`**：节点会被整个换掉，手势当场断。
//    进行中状态不存全局变量 —— `RefStrip.startPointerDrag` 用闭包持着，只此一份。

function renderRefs() {
  const box = $('refs');
  // ⚠️ 渲染 / 手势 / 序号角标全在 `RefStrip`（`plan 18` §4）；这里只给回调。
  window.RefStrip.render(box, draft.refs, {
    src: refSrc,
    onRemove: (id) => {
      // ⚠️ 按 **id** 删，不是按下标：提示词里可能已经有指向它的芯片。
      const at = draft.refs.findIndex((item) => item.id === id);
      if (at >= 0) draft.refs.splice(at, 1);
      if (window.PromptChips.removeChipsById($('promptInput'), id)) syncComposerState();
      renderRefs();
      renderMentions();
    },
    onReorder: (ids) => {
      const byId = new Map(draft.refs.map((ref) => [ref.id, ref]));
      draft.refs = ids.map((id) => {
        const hit = byId.get(id);
        if (!hit) throw new Error(`拖拽排序后找不到垫图 ${id}`);
        return hit;
      });
      renderRefs();
      renderMentions();
    },
  });

  // 「+」和缩略图一起换行 —— 垫图可以有任意多张，它必须跟在最后而不是被挤出去。
  // ⚠️ 「+」**不归组件**：它接的是编辑区自己的 `#refPicker`（预设面板有另一个）。
  const add = el('button', 'ref-add', '+');
  add.type = 'button';
  add.title = '添加参考图（可多选）';
  add.addEventListener('click', () => $('refPicker').click());
  box.appendChild(add);
}

// 指针手势骨架 / 落点 / 排序回写已抽进 `ui/refStrip.js`（`plan 18` §4）：
// 编辑区排序与「从看板拖进垫图区」共用同一份；这里只通过 window.RefStrip 调它。

/**
 * 从看板卡片把一张图拖进垫图区（结果图、卡片上的垫图都能拖）。
 *
 * ⚠️ 只认 `url`：`refFiles` 是本机路径、老记录是 CDN 地址，`addRefs` 两种都接
 *    —— 在这里按形态分支写一遍，等于给同一件事造第二份判据。
 * ⚠️ 落点判据是**整块** `.composer-top` 而不是 `#refs`：垫图条为空时高度是 0，
 *    只认它等于"怎么拖都拖不进去"。
 */
function startRefPull(event, url) {
  if (!url) return;
  const zone = $('composerTop');
  window.RefStrip.startPointerDrag(event, {
    onStart: () => document.body.classList.add('is-ref-pulling'),
    onMove: (moveEvent) => zone.classList.toggle('is-drop-target', hitsRect(zone, moveEvent)),
    onEnd: (endEvent, moved) => {
      document.body.classList.remove('is-ref-pulling');
      zone.classList.remove('is-drop-target');
      // 没动过（只是点了一下看大图）/ 落在区域外 ⇒ 什么都不做。
      if (moved && hitsRect(zone, endEvent)) addRefs([url]);
    },
  });
}

/** 指针是否落在 `node` 的矩形里（外扩 8px：不要求像素级对准边缘）。 */
function hitsRect(node, event) {
  const rect = node.getBoundingClientRect();
  const slack = 8;
  return (
    event.clientX >= rect.left - slack &&
    event.clientX <= rect.right + slack &&
    event.clientY >= rect.top - slack &&
    event.clientY <= rect.bottom + slack
  );
}

// ── 提示词富文本：`@` 调出垫图 → 行内芯片 ──────────────────────────────
//
// 交互与格式**整套**照搬 maomao 生图节点的 `PromptInput` + `promptMention`
// （见 `ui/promptChips.js` / `ui/promptMention.js` 的文件头）。这里只做 DOM 与事件 ——
// 「该不该弹」「弹在哪」「怎么序列化」全在那两个纯逻辑文件里，
// **不许在本文件另写一份 `lastIndexOf('@')` 或自己算坐标**（两份必然漂移）。
//
// 与那边逐条对齐的几件事（都是踩出来的，不是装饰）：
//   · 弹层 **portal 到 body + `position: fixed`** ⇒ 不被面板的 `overflow` 裁掉、不被盖住；
//   · 锚点是「**`@` 字符的矩形**」，默认**向上弹**（底边贴 `@` 行上方 4px），上方不够才翻到下方；
//   · `Esc` 关掉后**记住那个 `@`**（`dismissedAtIndex`）—— 同一处不再反复弹；
//   · **输入法组字中不判定** —— 中文输入不会被候选弹层打断；
//   · 打字会按 `@` 后面已输入的字**过滤候选**（`@` + 名字前缀）；
//   · `Backspace` / `Delete` 贴着芯片时删的是**整个芯片**，不是半个 token；
//   · 粘贴只取纯文本，且 `stopPropagation`。

let mentionOpen = false;
let mentionQuery = '';
let mentionIndex = 0;
let mentionPos = null;
/** 本次弹层对应的 `@` 下标 —— `Esc` 关掉后记进 `dismissedAtIndex`。 */
let mentionAtIndex = -1;
let dismissedAtIndex = -1;
/** 打开弹层那一刻的选区：点候选前先恢复它，芯片才会落在 `@` 的位置。 */
let savedRange = null;
let composing = false;

/**
 * `@` 候选 = 已加的垫图（本工具的素材池只有垫图），按 `@` 后面已输入的字过滤。
 *
 * 直接读 `draft.refs`：`{id,label,url}` 已经齐了，再包一层同名字段只是多一份拷贝。
 */
function mentionCandidates() {
  const query = mentionQuery.trim().toLowerCase();
  if (!query) return draft.refs;
  return draft.refs.filter((item) => item.label.toLowerCase().includes(query));
}

/**
 * 合成器状态：占位符显隐 + 「发送」可用性。
 *
 * 两件事**共用一个判据**（序列化后的文本是否为空）：各判一次迟早会有一处漏掉，
 * 出现「占位符还显示着，按钮却能点」或反过来「按钮永远灰着」。
 *
 * ⚠️ `contentEditable` **没有 placeholder** ⇒ 用一个绝对定位的兄弟节点当占位符。
 *    判据是**序列化后的文本**，不是 `innerHTML` —— 只剩一个空 `<br>` 或零宽空格时，
 *    `innerHTML` 非空但内容其实是空的（那时占位符必须继续显示）。
 */
function syncComposerState() {
  const empty = window.PromptChips.serializeDOM($('promptInput')) === '';
  show($('promptPlaceholder'), empty);
  $('btnSend').disabled = empty;
}

/**
 * 编辑区是否**干净**（没垫图、也没文字）。
 *
 * 只有一个用途：**替换前要不要问一句**（载入编辑区 / 取用预设）。
 *
 * ⚠️ 与上面 `syncComposerState` 的"是否为空"**不是同一个判据**：
 *    「空」只看文本（决定占位符与发送键），「干净」还要求垫图为空。
 *    两者都从序列化结果取，不看 `innerHTML`（只剩一个 `<br>` 时 HTML 非空、内容其实是空）。
 */
function isComposerClean() {
  return draft.refs.length === 0 && window.PromptChips.serializeDOM($('promptInput')) === '';
}

/** 取「`@` 字符」的视口矩形（fixed 弹层的锚点）；找不到时退回光标矩形。 */
function mentionAnchorRect() {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  let rect = null;
  if (range.collapsed && range.startContainer.nodeType === Node.TEXT_NODE) {
    const text = range.startContainer.textContent || '';
    const at = text.slice(0, range.startOffset).lastIndexOf('@');
    if (at >= 0) {
      const charRange = document.createRange();
      charRange.setStart(range.startContainer, at);
      charRange.setEnd(range.startContainer, at + 1);
      rect = charRange.getBoundingClientRect();
    }
  }
  if (!rect || (rect.width === 0 && rect.height === 0)) rect = range.getBoundingClientRect();
  return rect ? { top: rect.top, bottom: rect.bottom, left: rect.left } : null;
}

/** 判定该不该弹 + 该弹在哪（两个判定都在 `promptMention.js` 里，这里只做接线）。 */
function detectMention() {
  const input = $('promptInput');
  if (!input || composing) return;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return closeMentions();
  const range = selection.getRangeAt(0);
  const node = range.startContainer;
  // 光标不在文本节点里（落在芯片 / `<br>` / 元素边界）⇒ 没有 `@` 可判
  if (!node || node.nodeType !== Node.TEXT_NODE) return closeMentions();

  const before = (node.textContent || '').slice(0, range.startOffset);
  const found = window.PromptMention.detectMentionQuery(before);
  if (!found.active || draft.refs.length === 0) return closeMentions();
  if (found.atIndex === dismissedAtIndex) return; // Esc 关过的那个 `@` 不再重弹

  dismissedAtIndex = -1;
  const anchor = mentionAnchorRect();
  mentionPos = anchor ? window.PromptMention.computeMentionPlacement(anchor) : null;
  mentionAtIndex = found.atIndex;
  mentionQuery = found.query;
  mentionIndex = 0;
  savedRange = range.cloneRange();
  mentionOpen = true;
  renderMentions();
}

/**
 * 渲染弹层（位置 + 列表）。
 *
 * ⚠️ 弹层 portal 到 `body` 且 `position: fixed` ⇒ 坐标是**视口坐标**，
 *    所以定位规则用 `--mention-*` 自定义属性交给 `style.css`（不写 `style.left/top`，
 *    也不受 `position: absolute` 相对谁的影响）。
 */
function renderMentions() {
  const menu = $('mentionMenu');
  if (!mentionOpen || !mentionPos) {
    show(menu, false);
    return;
  }
  const mention = window.PromptMention;
  menu.style.setProperty('--mention-w', `${mention.MENTION_PANEL_W}px`);
  menu.style.setProperty('--mention-x', `${mentionPos.left}px`);
  menu.style.setProperty('--mention-max-h', `${mentionPos.height}px`);
  menu.style.setProperty('--mention-top', mentionPos.top == null ? 'auto' : `${mentionPos.top}px`);
  menu.style.setProperty(
    '--mention-bottom',
    mentionPos.bottom == null ? 'auto' : `${mentionPos.bottom}px`,
  );
  menu.dataset.placement = mentionPos.placement;

  clear(menu);
  const list = mentionCandidates();
  if (list.length === 0) {
    menu.appendChild(el('div', 'mention-empty', '无匹配垫图'));
    show(menu, true);
    return;
  }
  for (const [index, item] of list.entries()) {
    const row = el('div', `mention-item${index === mentionIndex ? ' is-on' : ''}`);
    const thumb = el('div', 'mention-thumb');
    const img = document.createElement('img');
    img.src = refSrc(item.url);
    img.alt = '';
    thumb.appendChild(img);
    row.appendChild(thumb);
    row.appendChild(el('span', 'mention-label', item.label));
    row.addEventListener('mouseenter', () => {
      mentionIndex = index;
      renderMentions();
    });
    // ⚠️ `mousedown` 而非 `click`：`click` 之前输入框先失焦、选区就没了
    //    （芯片会插到输入框开头，而不是用户打 `@` 的地方）。
    row.addEventListener('mousedown', (event) => {
      event.preventDefault();
      pickMention(item);
    });
    menu.appendChild(row);
  }
  show(menu, true);
}

function closeMentions() {
  mentionOpen = false;
  mentionQuery = '';
  mentionIndex = 0;
  mentionPos = null;
  savedRange = null;
  show($('mentionMenu'), false);
}

/** 选中候选：先恢复打开弹层时的选区、删掉 `@query` 那段，再把芯片插进去。 */
function pickMention(item) {
  const selection = window.getSelection();
  if (selection && savedRange) {
    selection.removeAllRanges();
    selection.addRange(savedRange);
  }
  const range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
  if (range && range.startContainer.nodeType === Node.TEXT_NODE) {
    const cursor = range.startOffset;
    const text = range.startContainer.textContent || '';
    const at = text.slice(0, cursor).lastIndexOf('@');
    if (at >= 0) {
      const del = document.createRange();
      del.setStart(range.startContainer, at);
      del.setEnd(range.startContainer, cursor);
      del.deleteContents();
      del.collapse(true);
      selection.removeAllRanges();
      selection.addRange(del);
    }
  }
  window.PromptChips.insertChipAtCursor($('promptInput'), {
    id: item.id,
    label: item.label,
    thumbUrl: refSrc(item.url),
  });
  closeMentions();
  syncComposerState();
}

/** 把芯片插到**当前光标处**（光标不在编辑器里就插到末尾）。 */
/**
 * 垫图的芯片插入 / 删除 / 清理都在 `ui/promptChips.js`（与工作流 prompt 共用同一份）。
 * 这里只留调用点：芯片格式与光标语义不许有两套实现（ADR-0001）。
 */

/** AI 对话插件的实例与"面板现在开着吗"（拖放要按它分流）。 */
let assistant = null;
let assistantOpen = false;

/**
 * 当前是**独立对话窗口**吗（`docs/plan/22`）。
 *
 * 判据来自 Rust 建窗时注入的 `initialization_script`，不是 URL 查询串 ——
 * 查询串要穿一层 Tauri 的 path 解析，标记写在 window 上不依赖那条路。
 */
const ASSISTANT_WINDOW = window.__ASSISTANT_WINDOW__ === true;

/** 订阅一个 Tauri 事件；失败只记日志（不弹提示：独立窗口里没有提示区）。 */
async function listenEvent(name, handler) {
  try {
    const { listen } = window.__TAURI__.event;
    await listen(name, handler);
  } catch (error) {
    console.error(`[assistant] 监听 ${name} 失败：`, error);
  }
}

/**
 * 独立窗口里的「看大图」最小接线：**只接关闭与切换大小**。
 *
 * 主窗口的那套（`closeViewer` + 6 个工具按钮）在 `DOMContentLoaded` 的后半段，
 * 而独立窗口在开头就 `return` 了 —— 不补这一段，图片打开后 ESC / 空白 / × 全无效。
 * 其余按钮（打开所在位置 / 复制提示词 / 添加到素材库 / 发送到 AI 对话）在独立窗口里
 * 没有意义，由 CSS 隐藏，不接死按钮。
 */
function wireViewerLite() {
  const viewer = $('viewer');
  if (!viewer) return;
  const close = () => {
    viewer.hidden = true;
    $('viewerImg').removeAttribute('src');
  };
  $('viewerClose').addEventListener('click', close);
  viewer.addEventListener('click', (event) => {
    if (event.target === viewer || event.target === $('viewerStage')) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !viewer.hidden) {
      event.stopPropagation();
      close();
    }
  });
  $('viewerFit').addEventListener('click', () => {
    viewer.classList.remove('is-actual');
    $('viewerFit').classList.add('is-on');
    $('viewerActual').classList.remove('is-on');
  });
  $('viewerActual').addEventListener('click', () => {
    viewer.classList.add('is-actual');
    $('viewerActual').classList.add('is-on');
    $('viewerFit').classList.remove('is-on');
  });
  $('viewerImg').addEventListener('load', (event) => {
    const img = event.currentTarget;
    if (img.naturalWidth) {
      $('viewerDims').textContent = `${img.naturalWidth}×${img.naturalHeight}`;
    }
  });
}

/** 建插件实例 —— 两个窗口共用这一段（adapters 只有一份）。 */
function mountAssistant(extra) {
  if (!window.AssistantPlugin) return null;
  return window.AssistantPlugin.create({
    mount: $('assistantRoot'),
    adapters: {
      invoke: (name, payload) => invoke(name, payload),
      imageSrc: (path) => toFileUrl(path),
      openImage: (src) => (isRemoteSrc(src) ? openViewerRemote(src) : openViewer(src)),
      saveImageFile: fileToPath,
      pathsFromClipboard: clipboardImagePaths,
    },
    onClose: () => closeAssistant(),
    ...(extra || {}),
  });
}

/**
 * 独立对话窗口的启动：**只**装插件 + 铺满 + 收事件。
 * 主界面那套（读设置、载模型、看板轮询、垫图拖放）一条都不跑。
 */
async function bootAssistantWindow() {
  document.documentElement.classList.add('is-assistant-window');
  const dock = $('assistantDock');
  if (!dock) return;
  assistantOpen = true;
  show(dock, true);

  assistant = mountAssistant({
    // 关窗就是关窗：不做"收进托盘"之类的隐性状态
    onClose: () => invoke('close_assistant_window'),
    actions: {
      // 拖窗：无边框窗口没有系统标题栏，顶栏空白处按下即拖动
      onDragStart: () => {
        const api = window.__TAURI__ && window.__TAURI__.window;
        if (api && api.getCurrentWindow) api.getCurrentWindow().startDragging();
      },
      // 回主页面：把主窗口还原 + 提到前面（对话是独立窗口，主窗口可能压在后面）
      onOpenMain: () =>
        invoke('open_main_window').catch((error) =>
          console.error('[assistant] 打开主页面失败：', error),
        ),
      // 置顶：默认不置顶；点一下钉住、再点恢复
      onToggleTop: (onTop) =>
        invoke('set_assistant_on_top', { onTop }).catch((error) =>
          console.error('[assistant] 置顶切换失败：', error),
        ),
    },
  });

  // 只有这一台窗口会渲染对话 ⇒ 不需要跨窗通知、也没有"停靠回来"（它就是常驻形态）
  if (assistant) assistant.open();

  // 看大图：主窗口那套关闭逻辑在 boot 的后半段（这里早退了）⇒ 必须自己接。
  // 少了这一段，图片一打开就只剩"关掉整个窗口"。
  wireViewerLite();

  // 主窗口「发送到 AI 对话」塞进来的图（可能在监听器注册之前就到了 ⇒ 先取一次）
  const takePending = async () => {
    try {
      const paths = await invoke('assistant_take_pending');
      if (assistant && Array.isArray(paths) && paths.length) assistant.addAttachment(paths);
    } catch (error) {
      console.error('[assistant] 取待加图片失败：', error);
    }
  };
  await takePending();
  await listenEvent('assistant://attach', takePending);

  // 独立窗口里的拖图 = 直接进附件区（这里没有垫图区可抢）
  try {
    const { getCurrentWebviewWindow } = window.__TAURI__.webviewWindow;
    await getCurrentWebviewWindow().onDragDropEvent((event) => {
      if (event.payload.type === 'drop' && assistant) {
        assistant.addAttachment(event.payload.paths || []);
      }
    });
  } catch (error) {
    console.error('[assistant] 拖放通道不可用：', error);
  }
}

/**
 * 拖进窗口的图归谁 —— **唯一入口**（`docs/plan/27` §3.1）。
 *
 * ⚠️ 为什么拖放不走网页层：窗口没关 `dragDropEnabled`（Tauri 2 默认开），
 *    WebView2 **不向网页派发** drag/drop ⇒ 挂在 DOM 上的 `drop` 监听永不触发（实测）。
 *    拖放只走 Tauri 的 `onDragDropEvent`，这里是它唯一的消费者。
 *    （粘贴是另一条路：`ImageIntake.installPaste` —— 两个不同的事件源，不合并。）
 * ⚠️ 落点判据是**鼠标坐标**，不是「弹窗开着」：弹窗开着但把图拖到编辑区，就该进编辑区。
 * ⚠️ 上限口径：拖放拿到的是**本机路径**（没有 `File.size`）⇒ 这里只卡**数量**，
 *    体积交给后端 `materialize_image` 那道唯一的闸（64MB）。与粘贴的差别只有来源形态，不是两套规则。
 */
async function routeDroppedPaths(paths, position, dpr) {
  if (!paths || !paths.length) return;
  const { files: admitted, rejected } = window.ImageIntake.limitPaths(paths, MAX_PASTE_IMAGES);
  if (rejected.length) notice(`一次最多 ${MAX_PASTE_IMAGES} 张图片，超出的已忽略`);
  if (!admitted.length) return;
  const hit = maskAtPoint(position, dpr);
  if (hit === 'maskWorkflows') {
    await workflowEditorApi.handleExternalSources(
      admitted.map((path) => ({ kind: 'path', value: path })),
      pointerCss(position, dpr),
    );
    return;
  }
  if (hit === 'maskLibrary') {
    // 素材库：逐张落盘，**全部 await** 完再重扫目录 —— 先渲染会扫到还没写完的目录。
    for (const path of admitted) {
      await sendToLibrary({ kind: 'path', value: path });
    }
    await renderLibrary();
    return;
  }
  if (hit === 'maskPresets') {
    await addPresetImages(admitted.map((path) => ({ kind: 'path', value: path })));
    return;
  }
  // 没命中弹窗（含弹窗开着但拖在别处）⇒ 老行为：进垫图。
  addRefs(admitted);
}

/**
 * 鼠标物理坐标落在哪个**可见**弹窗上；没命中返回 `null`。
 *
 * `dpr` 缺省按 `devicePixelRatio` 取：Tauri 给的是物理像素（`PhysicalPosition`），
 * 而 `getBoundingClientRect()` 是 CSS 像素 —— 不换算的话 2x 屏上会偏一倍。
 *
 * ⚠️ `position` 缺失时**不静默**：退回「进编辑区」是旧行为，但要说一声，
 *    否则用户以为拖进弹窗成功了（图其实落在别处）。
 */
function maskAtPoint(position, dpr) {
  if (!position) {
    console.warn('[drag] 上游没给 position，无法判断落点：按旧行为进编辑区');
    return null;
  }
  const point = pointerCss(position, dpr);
  // 顺序 = 叠放顺序：三个弹窗互斥（点遮罩空白即关），不会同时可见。
  for (const id of ['maskPresets', 'maskLibrary', 'maskWorkflows']) {
    const node = $(id);
    if (!node || node.hidden) continue;
    const rect = node.getBoundingClientRect();
    if (point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom) return id;
  }
  return null;
}

/** Tauri 给的是物理像素，DOM 量的是 CSS 像素 —— 换算只此一处。 */
function pointerCss(position, dpr) {
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : window.devicePixelRatio || 1;
  return { x: position.x / scale, y: position.y / scale };
}

/**
 * 富文本提示词的粘贴 —— 唯一实现（编辑区 `#promptInput` 与工作流抽屉 prompt 共用）。
 * 富文本粘贴会把 `<span style=…>` 带进编辑器 ⇒ 一律 preventDefault；
 * 图片交给 `onImages`（两条通道各自决定落到哪），纯文本自己插。
 */
function wirePromptPaste(root, handlers) {
  root.addEventListener('paste', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const files = window.ImageIntake.readPastedFiles(event);
    if (files.length) {
      handlers.onImages(files);
      return;
    }
    const text = event.clipboardData.getData('text/plain');
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(text));
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    if (handlers.onChange) handlers.onChange();
  });
}

/** 拖进窗口 = 进垫图 / 弹窗（不用瞄准某个小方框）。 */
async function wireDropZone() {
  try {
    const { getCurrentWebviewWindow } = window.__TAURI__.webviewWindow;
    await getCurrentWebviewWindow().onDragDropEvent((event) => {
      if (event.payload.type === 'drop') {
        routeDroppedPaths(
          event.payload.paths || [],
          event.payload.position,
          window.devicePixelRatio,
        );
      }
    });
  } catch (error) {
    // ⚠️ 原先这里是空 `catch`（注释写「不影响其它功能」）—— 但它影响的是
    //    **垫图**：拖放通道拿不到时，用户把图拖进窗口**什么都不会发生**，
    //    而界面上的「添加图片」按钮还在 ⇒ 用户会以为拖放是支持的。
    //    必须说清「拖放不可用，请用按钮」。
    notice(`拖放垫图不可用（请用「添加图片」按钮）：${error}`);
  }
}

// ── 工具条下拉（自绘）───────────────────────────────────────────────
/**
 * 工具条上四个控件（模型 / 比例 / 尺寸 / 预设）**全是自绘下拉**。
 *
 * ── 为什么不用原生 `<select>` ────────────────────────────────────────
 * 候选列表由**系统绘制**（WebView2 走 OS 菜单）：字体、行高、圆角、高亮色一处也改
 * 不了。四个控件里三个是原生的、一个是自绘的，摆在一行就是"两个物种"—— 用户会以为
 * 自绘那个坏了。所以原生 `<select>` 退化成**纯数据模型**。
 *
 * ⚠️ 为什么留 `<select>`：值本来就靠 `select.value` 传（`setParams` 写、三个
 *    `change` 监听读）。把数据模型一起换掉，等于"值和视图同时换"，所有读下拉的地方
 *    都要重新审一遍 —— 那是另一件事。这里只换**看得见的那一层**。
 */
/**
 * 配对方式：按钮上用 `data-select="<select 的 id>"` **自己声明**它属于哪个 `<select>`。
 *
 * ⚠️ 不在 JS 里再维护一张 `{ modelSelect: 'btnModel', … }` 的表：那是 HTML 的第二份真相，
 *    加一个控件要改两处，漏一处就是"点了没反应、字也不显示"（而且很难查）。
 */
const SELECT_BTN_SELECTOR = '.select-btn[data-select]';

/** 模型别名 → 展示名（下拉里用的也是这个名字；找不到就原样显示，不吞值）。 */
function modelNameOf(alias) {
  return models.find((item) => item.alias === alias)?.name || alias;
}

/**
 * 按钮文字 = **`draft` 的投影**。
 *
 * ⚠️ 不从 `select.selectedOptions[0]` 回读：那是"读视图画视图"。`<select>` 只承担两件事
 *    —— 存选项表（给菜单画）和派发 `change`（`setParams` 的写回入口）；值的真相是 `draft`。
 *    两个视图互相投影，一旦不同步，按钮上的名字和真正发出去的值就会各说各话。
 */
function syncSelectButton(anchor) {
  const selectId = anchor.dataset.select;
  const text =
    selectId === 'modelSelect'
      ? modelNameOf(draft.model)
      : selectId === 'ratioSelect'
        ? draft.ratio
        : draft.size;
  anchor.textContent = text;
  // 宽度按内容收窄后长模型名会显示省略号 ⇒ 全文挂 title（与展开列表里看到的一致）
  anchor.title = text;
}

/** 全部刷新：`setParams` 之后调一次，免得到处各记一遍。 */
function syncSelectButtons() {
  for (const anchor of document.querySelectorAll(SELECT_BTN_SELECTOR)) syncSelectButton(anchor);
}

/** 按 `<select>` 的选项画菜单（实现唯一：`ui/paramSelect.js`）。 */
function buildSelectMenu(selectId, anchor) {
  return window.ParamSelect.buildMenu($(selectId), (value, select) => {
    closeMenu();
    // 值没变就不派发：否则"点一下当前值"也会触发一次写设置
    if (value !== select.value) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    syncSelectButton(anchor);
    // 焦点还给按钮：菜单已被移除，不还的话焦点掉到 body，键盘用户直接"失联"
    anchor.focus();
  });
}

/** 菜单内键盘：↑↓ 换焦点、Esc 收起（实现唯一：`ui/paramSelect.js`）。 */
function onSelectMenuKeydown(event, anchor) {
  window.ParamSelect.menuKeydown(event, anchor, { menu: openMenu, close: closeMenu });
}

function openSelectMenu(selectId, anchor) {
  const wasOpen = openAnchor === anchor;
  closeMenu();
  if (wasOpen) return; // 再点一次 = 收起
  const select = $(selectId);
  if (!select.options.length) {
    notice('这个下拉还没有可选值');
    return;
  }
  const menu = buildSelectMenu(selectId, anchor);
  menu.addEventListener('keydown', (event) => onSelectMenuKeydown(event, anchor));
  showMenu(menu, anchor, 'left');
  // 焦点落到**当前值**上：打开后直接上下键就能换，不用先 Tab 进去
  const current = menu.querySelector('[aria-selected="true"]') || menu.firstElementChild;
  if (current) current.focus();
}

/**
 * 挂事件：扫 `data-select`，**不依赖任何 JS 侧的清单**（HTML 是配对关系的唯一出处）。
 * ⚠️ 点击必须拦冒泡：`document` 上的 `closeMenu` 会让它「开了立刻关」。
 */
function bindSelectButtons() {
  for (const anchor of document.querySelectorAll(SELECT_BTN_SELECTOR)) {
    const selectId = anchor.dataset.select;
    anchor.addEventListener('click', (event) => {
      event.stopPropagation();
      openSelectMenu(selectId, anchor);
    });
    anchor.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      openSelectMenu(selectId, anchor);
    });
  }
  syncSelectButtons();
}

// ── 参数下拉（比例 / 尺寸）────────────────────────────────────────────

/**
 * 下拉候选里没有这个值就补进去。
 *
 * 来源可能是手改的 `.env`（如 `9:16`），也可能是历史任务带着的旧值 ——
 * 不补的话 `<select>` 会静默跳回第一个，用户看到的是"设置丢了"。
 */
function ensureOption(values, value) {
  if (value && !values.includes(value)) values.push(value);
}

/**
 * 把候选值画进一个 `<select>`，返回**实际生效**的值。
 *
 * 与「模型」下拉同一套规格（原生 `<select>`）：一条工具条上只该有一种参数控件。
 * 值不在候选里（`.env` 手改过）时退回第一个 —— 绝不留一个空下拉，
 * 否则用户看到的是「设置丢了」，而发出去的是空参数（解析器会直接报错）。
 */
function renderParamSelect(id, values, current) {
  // 唯一实现搬去 `ui/paramSelect.js`：编辑区与工作流节点属性共用同一份。
  return window.ParamSelect.fillSelect($(id), values, current);
}

/** 模型表里有没有这个别名（改过名 / 下架的历史任务要据此提示，而不是静默塞进去）。 */
function hasModel(alias) {
  return Boolean(alias) && models.some((item) => item.alias === alias);
}

/**
 * 参数三件套（模型 / 比例 / 尺寸）→ `draft` + 三个下拉 —— **唯一写入口**。
 *
 * ⚠️ 三个下拉是**视图**，`draft` 才是值：`.value = x` 只在这里跟着 `draft` 改，
 *    不许反过来"读下拉当真相"（原先 5 处各写一份 draft，其中两处还靠
 *    `renderParamSelect` 的返回值回写 —— 值到底谁定的说不清）。
 * ⚠️ `persist` 只给**人改下拉**用（下次启动沿用）。启动初始化、载入历史任务都是
 *    "借用"一套参数发一次，不写回默认值 —— 否则看一眼旧任务，下次启动参数就被改了。
 * ⚠️ 候选里没有的比例/尺寸先补进候选再画：直接 `.value = x` 会静默跳回第一项。
 * ⚠️ 模型塞不进候选时**不动**（保持当前值）：`<select>` 会静默变成空，
 *    界面上看着像"模型没带上"，而 `draft` 里却是个发不出去的别名。要不要提示由调用方决定。
 */
function setParams(params, { persist = false } = {}) {
  if (params.model && hasModel(params.model)) {
    draft.model = params.model;
    $('modelSelect').value = params.model;
  }
  if (params.ratio) {
    ensureOption(RATIOS, params.ratio);
    draft.ratio = renderParamSelect('ratioSelect', RATIOS, params.ratio);
  }
  if (params.size) {
    ensureOption(SIZES, params.size);
    draft.size = renderParamSelect('sizeSelect', SIZES, params.size);
  }
  // 自绘按钮上的文字是 `select.value` 的**投影**：值改完统一刷一次，
  // 免得每个调用点各记一遍（`loadModels` / `applyDefaultSettings` / `applyDraft` 都经过这里）。
  syncSelectButtons();
  if (persist) persistDraftDefaults();
}

// ── 弹窗 ─────────────────────────────────────────────────────────────

function openMask(id) { show($(id), true); }
function closeMask(id) { show($(id), false); }

// ── 动作 ─────────────────────────────────────────────────────────────

/**
 * 待发 → JSONL 文本（每行一条，与 prompts.jsonl 同构）。
 *
 * ⚠️ 不做字段挑选也**不许** `filter(Boolean)`：队列条目已经是契约形状（`intake::TaskInput`），
 *    空 url 说明有条坏数据 —— 过滤掉等于把「少一张垫图」静默写进导出文件。
 */
function queueToJsonl() {
  return queue.map((item) => JSON.stringify(item)).join('\n');
}

/**
 * 打开 JSONL 编辑器：改完 → 校验 → 回填待发。
 *
 * ⚠️ 校验失败时**不动待发**（用户可能改到一半），只把错误列出来。
 * 校验走后端 `validate_draft`（与 CLI `--check` 同一份 `parse_prompts`）。
 */
function openJsonlEditor() {
  const overlay = el('div', 'modal');
  const panel = el('div', 'modal-panel jsonl-panel');
  panel.appendChild(el('div', 'modal-title', '编辑待发（JSONL）'));

  const editor = el('div', 'jsonl-editor');
  const gutter = el('pre', 'jsonl-gutter');
  const area = el('textarea', 'jsonl-area');
  area.value = queueToJsonl();
  area.spellcheck = false;
  area.wrap = 'off';
  editor.appendChild(gutter);
  editor.appendChild(area);
  panel.appendChild(editor);

  const errors = el('pre', 'jsonl-errors');
  errors.hidden = true;
  panel.appendChild(errors);

  const syncGutter = () => {
    const count = area.value.split('\n').length;
    gutter.textContent = Array.from({ length: count }, (_, index) => index + 1).join('\n');
    gutter.scrollTop = area.scrollTop;
  };
  area.addEventListener('input', syncGutter);
  area.addEventListener('scroll', () => { gutter.scrollTop = area.scrollTop; });
  syncGutter();

  const actions = el('div', 'modal-actions');
  const cancel = el('button', 'btn btn-sm btn-quiet', '取消');
  const save = el('button', 'btn btn-sm btn-primary', '保存并应用');
  cancel.type = 'button';
  save.type = 'button';
  cancel.addEventListener('click', () => overlay.remove());
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const result = await invoke('validate_draft', { text: area.value });
      if (result.errors && result.errors.length) {
        errors.hidden = false;
        errors.textContent = result.errors.join('\n');
        return;
      }
      clearQueue();
      for (const task of result.tasks) {
        // `validate_draft` 回来的就是 JSONL 形状（`ratio`/`size`）⇒ 只补一次落盘。
        enqueue({
          prompt: task.prompt,
          model: task.model,
          ratio: task.ratio,
          size: task.size,
          refs: await toRefUrls(task.refs || []),
        }, 1);
      }
      renderQueue();
      overlay.remove();
      notice(`已应用 ${queue.length} 条`);
    } catch (error) {
      notice(`校验失败：${error}`);
    } finally {
      save.disabled = false;
    }
  });
  actions.appendChild(cancel);
  actions.appendChild(save);
  panel.appendChild(actions);

  overlay.appendChild(panel);
  document.body.appendChild(overlay);
  area.focus();
  area.setSelectionRange(0, 0);
}

/** 待发 → .jsonl 文件（保存对话框由后端弹，默认落在 inbox/）。 */
async function exportQueue() {
  if (!queue.length) {
    notice('待发是空的，没有可存的');
    return;
  }
  try {
    const path = await invoke('export_draft', { text: queueToJsonl() });
    if (path) notice(`已存到 ${path}`);
  } catch (error) {
    notice(`保存失败：${error}`);
  }
}

async function publish() {
  if (busy || queue.length === 0) return;
  const count = queue.length;
  closeMask('maskPublish');
  busy = true;
  renderQueue();
  try {
    // 队列条目**就是**契约形状（`intake::TaskInput`）⇒ 只做一份快照，不做字段映射。
    // 快照是必须的：`invoke` 之前要 `await` 落盘，这期间队列可能被追加。
    const snapshot = [...queue];
    const payload = queue.map((item) => ({ ...item, refs: [...item.refs] }));
    // 垫图可能还在落盘：等它们，否则这一批会**静默少图**（见 `addRefs`）。
    if (pendingRefSaves.size) await Promise.allSettled([...pendingRefSaves]);
    await invoke('publish_queue', { tasks: payload });
    // 后端已经接单 ⇒ **立刻解锁按钮**。后面的看板刷新是旁路，
    // 万一它慢（探针 / 上千条载荷），也不该让「发送」看起来还没发出去。
    busy = false;
    // 只清本次快照里的那些：发布期间新到的草稿不受影响（也不连后端一起删）。
    clearQueue(new Set(snapshot));
    // ⚠️ 编辑框的垫图**不清**：发送后仍留在那儿，等你决定删不删（需求 2）。
    renderRefs();
    closeMentions();
    // 提交后不再等跑完：调度器常驻，后面还可以继续提交、进同一会话排队。
    notice(`已提交 ${count} 条，正在排队`);
    await refreshBoard();
  } catch (error) {
    showBoardError(`发布失败：${error}`, true);
  } finally {
    busy = false;
    renderQueue();
  }
}

async function stopRun() {
  // 立刻改文案：取消是**协作式**的，最坏要等当前那次 HTTP 请求超时（60 秒）才真的退出。
  // 不写这一句，用户点完看到什么都没变，就会以为按钮是坏的（上一版正是如此）。
  const stop = $('btnStop');
  stop.disabled = true;
  stop.textContent = '正在停止…';
  try {
    await invoke('stop_run');
  } catch (error) {
    showBoardError(`停止失败：${error}`);
  }
  await refreshBoard();
}

/** 整个流程（弹窗 + 命令）上锁：连点会开两个弹窗 / 发两次写请求。 */
let cancelAllBusy = false;

/**
 * 取消所有未完成任务 = **停掉当前批次 + 删除全部未结束记录**（已结束的、图片、报告都不动）。
 *
 * 顺序由后端保证（先停 → 等批次线程退出 → 再删），前端只做两件事：
 * ① 把不可逆的代价说清；② 把返回值如实转述（不自己推断"应该删完了吧"）。
 *
 * ⚠️ 跑批中命令**立刻返回** `stopping`（不等那 60 秒，否则界面像卡死），
 *    最终删除条数由批次收尾时的告警通道回报。
 */
async function cancelAllTasks() {
  if (cancelAllBusy) return;
  cancelAllBusy = true;
  try {
    const ok = await askConfirm(
      '取消所有未完成任务？',
      '会停止当前批次（最坏等当前请求结束，约 60 秒），并删除全部未结束任务的记录（含处理中、排队、待处理）。已结束的任务、图片文件和报告都不会删除；上游若仍在生成，那些图不会再被取回。此操作不能撤销。',
    );
    if (!ok) return;
    const result = await invoke('cancel_all_tasks');
    if (result.stopping) {
      notice('已请求取消所有未完成任务：批次退出后自动清空（最坏约 60 秒）');
    } else if (result.cleared > 0) {
      notice(`已取消并删除 ${result.cleared} 条未结束任务记录（已结束的任务与图片未删除）`);
    } else {
      notice('没有未结束的任务可删');
    }
  } catch (error) {
    notice(`取消所有未完成任务失败：${error}`);
  } finally {
    cancelAllBusy = false;
    await refreshBoard();
  }
}

/**
 * 清空所有已完成任务 = **删除「已结束」组的全部记录**（图片、报告都不动）。
 *
 * 与「取消所有未完成任务」是两件事：这条**不停批次**（已结束的记录本来没人在跟），
 * 但它同样要重写整个 `state.jsonl` ⇒ 跑批中后端会拒（界面上菜单项已置灰）。
 *
 * 条数从 `lastBoardData` 里数 —— 分组判据仍来自 Rust 下发的 `group`，前端不自己判状态。
 */
async function clearFinishedTasks() {
  if (cancelAllBusy) return;
  const count = (lastBoardData?.tasks || []).filter((task) => task.group === 'finished').length;
  if (count === 0) {
    // 后端也会返回 0，但那时候弹确认框只是让人白点一次「确定」。
    notice('没有已完成的任务可清空');
    return;
  }
  cancelAllBusy = true;
  try {
    const ok = await askConfirm(
      '清空所有已完成任务？',
      `会删除 ${count} 条已结束任务的记录。图片文件和报告都不会删除；此操作不能撤销（已结束的记录清掉后，界面不再显示它们）。`,
    );
    if (!ok) return;
    const cleared = await invoke('clear_finished_tasks');
    notice(cleared > 0 ? `已清空 ${cleared} 条已完成任务记录（图片与报告未删除）` : '没有已完成的任务可清空');
  } catch (error) {
    notice(`清空已完成任务失败：${error}`);
  } finally {
    cancelAllBusy = false;
    await refreshBoard();
  }
}

/**
 * 取消**排队中**的任务 = 删除「排队」组的全部记录（图片、报告都不动）。
 *
 * 与另两个清理动作的区别：作用域只有 `queued`（还没提交给上游的那些），
 * **不停批次**、不碰处理中 / 待确认。这些记录还没有 threadId ⇒ 删除没有任何上游副作用。
 *
 * 条数从 `lastBoardData` 里数（与「清空已完成」同一手法）：分组判据仍来自 Rust 下发的
 * `group`，前端不自己判状态；真正删哪些由后端在锁内挑，不拿这份快照去删。
 */
async function cancelQueuedTasks() {
  if (cancelAllBusy) return;
  const count = (lastBoardData?.tasks || []).filter((task) => task.group === 'queued').length;
  if (count === 0) {
    notice('没有排队中的任务可取消');
    return;
  }
  cancelAllBusy = true;
  try {
    const ok = await askConfirm(
      '取消所有排队中的任务？',
      `会删除 ${count} 条排队中任务的记录。它们还没提交给上游，删除后等于没发生过；`
        + '批次不会停，正在处理的和已完成的都不受影响。此操作不能撤销。',
    );
    if (!ok) return;
    const cleared = await invoke('cancel_queued_tasks');
    notice(cleared > 0 ? `已取消 ${cleared} 条排队中的任务` : '没有排队中的任务可取消');
  } catch (error) {
    notice(`取消排队任务失败：${error}`);
  } finally {
    cancelAllBusy = false;
    await refreshBoard();
  }
}

async function openImport() {
  let data;
  try {
    data = await invoke('list_inbox');
  } catch (error) {
    notice(`读 inbox 失败：${error}`);
    return;
  }
  inboxFiles = data.files || [];
  inboxDir = data.dir || '';
  renderImportList();
  openMask('maskImport');
}

/** 目录部分（Windows 反斜杠 / macOS 斜杠都吃）。 */
function dirOf(path) {
  return path.replace(/[\\/][^\\/]*$/, '');
}

/**
 * 画导入列表。
 *
 * 列表里混着两种来源：`inbox/` 扫到的，和用户自己挑的任意路径 ——
 * 后者导入后**不会被移动**（后端只归位 inbox 直属文件），所以行里要说清楚，
 * 否则用户会以为文件被程序吞了。
 */
function renderImportList() {
  const list = $('importList');
  clear(list);
  if (inboxFiles.length === 0) {
    list.appendChild(
      el(
        'div',
        'empty',
        `inbox 里还没有提示词文件（${inboxDir}）。\n点下面的「选择文件…」可以直接挑任意目录下的 .jsonl。`,
      ),
    );
  }
  inboxFiles.forEach((file, index) => {
    const row = el('div', 'import-row');
    const text = el('div', 'import-text');
    text.appendChild(el('div', 'import-name', file.name));
    const facts = file.ok ? `${file.count} 条 · 检查通过` : `${(file.errors || []).length} 处问题`;
    const where = file.inbox ? '' : ` · ${dirOf(file.path)}（导入后不移动）`;
    text.appendChild(el('div', 'import-meta', `${facts}${where}`));
    if (!file.ok) {
      const ul = el('ul', 'import-errors');
      for (const message of (file.errors || []).slice(0, 4)) ul.appendChild(el('li', '', message));
      text.appendChild(ul);
    }
    row.appendChild(text);

    // 份数：值挂在 `file` 上，**不只存在 DOM 里** —— 「选择文件…」会重渲染整个列表，
    // DOM 一重建，输入框就回到 1（份数是用户刚设的，不能悄悄丢）。
    const copies = el('input', 'copies-input');
    copies.type = 'number';
    copies.min = '1';
    copies.max = String(MAX_COPIES);
    copies.step = '1';
    copies.value = String(file.copies ?? 1);
    copies.disabled = !file.ok;
    copies.title = `份数：每条提交 N 次，出 N 张不同的图（占 N 个并发槽位，上限 ${MAX_COPIES}）`;
    row.appendChild(copies);

    const button = el('button', 'btn btn-sm', '导入');
    button.disabled = !file.ok;
    // 按钮文案**带结果条数**：点之前就能看见会入队几条，不用自己乘。
    // 份数非法时只写「导入」—— 不猜他打算填多少，点下去会报错。
    const syncLabel = () => {
      const parsed = parseCopies(file.copies ?? 1);
      button.textContent = file.ok && parsed ? `导入 ${file.count * parsed} 条` : '导入';
    };
    copies.addEventListener('input', () => {
      file.copies = copies.value;
      syncLabel();
    });
    syncLabel();
    button.addEventListener('click', () => importFile(index));
    row.appendChild(button);
    list.appendChild(row);
  });
}

/**
 * 自己挑一个文件：原生对话框 → 校验 → 插进列表（**仍然要点「导入」**）。
 *
 * 为什么不选完直接入队：选错文件是常事，先让他看见「几条 / 有没有错」再决定，
 * 比先塞进待发再删更省事。
 */
async function pickImportFile() {
  let path;
  try {
    path = await invoke('pick_prompt_file');
  } catch (error) {
    notice(`打开文件选择器失败：${error}`);
    return;
  }
  if (!path) return; // 用户取消了

  let file;
  try {
    file = await invoke('inspect_prompt_file', { path });
  } catch (error) {
    notice(`读不了这个文件：${error}`);
    return;
  }
  const at = inboxFiles.findIndex((item) => item.path === file.path);
  if (at >= 0) inboxFiles[at] = file;
  else inboxFiles.unshift(file);
  renderImportList();
}

async function importFile(index) {
  const file = inboxFiles[index];
  if (!file) return;
  // 份数**先校验再调后端**：`import_inbox` 会顺手把 inbox 文件归位，
  // 校验放它后面就会出现「文件搬走了、一条都没入队」。
  const copies = parseCopies(file.copies ?? 1);
  if (copies === null) {
    notice(`份数要填 1–${MAX_COPIES} 的整数，这个文件没有导入`);
    return;
  }
  try {
    // 后端一次做完「读 + 校验 + 归位」（移进 inbox/imported/）——
    // 归位失败会抛错，不会静默留下一份还能被再导入一次的文件（TD-05-12）。
    const tasks = await invoke('import_inbox', { file: file.path });
    for (const task of tasks) {
      // 重复行的 id 由后端 `parse_prompts` 按出现次序生成 `hash` / `hash-2` / `hash-3`…，
      // 所以 N 份 = N 个独立任务（N 张不同的图），不是「同一任务提交 N 次」。
      // ⚠️ 后端给的**就是契约形状**（`intake::TaskInput`）⇒ 只补一次 `data:` 落盘，
      //    不做字段改名 —— 改名只出现在「记录 → 契约」这一个方向（见 `paramsOf`）。
      // 整对象入队的前提：`task_input_json` 只产出那 5 个键（Rust 侧有测试锁）。
      enqueue({ ...task, refs: await toRefUrls(task.refs || []) }, copies);
    }
    renderQueue();
    const total = tasks.length * copies;
    notice(copies > 1 ? `已导入 ${total} 条（${tasks.length} 条 × ${copies} 份）` : `已导入 ${total} 条`);
    // 按 path 删行，**不用点击时的索引**：等待期间列表可能被「选择文件…」插了新行，
    // 索引会错位 ⇒ 删掉别的行、还留下一行点不动的幽灵行。
    const at = inboxFiles.findIndex((item) => item.path === file.path);
    if (at >= 0) inboxFiles.splice(at, 1);
    if (inboxFiles.length === 0) closeMask('maskImport');
    else renderImportList();
  } catch (error) {
    notice(`导入失败：${error}`);
  }
}

/**
 * 读一次设置。失败 ⇒ `null` + 提示（**不编造默认值**：设置页显示假配置比空着更糟）。
 *
 * ⚠️ 兜底参数（模型/比例/尺寸）的**判定**在后端 `PromptDefaults::resolve`，
 * 前端只负责把生效值画出来、把用户改的值送回去 —— 不在这儿再写一遍"什么是合法"。
 */
async function loadSettings() {
  try {
    return await invoke('get_settings');
  } catch (error) {
    notice(`读设置失败：${error}`);
    return null;
  }
}

/**
 * 把后端给的兜底参数应用到**新建任务**的默认选择上。
 *
 * 为什么新建任务也要跟着变：兜底只对"没写参数的提示词"生效，而界面上的
 * 模型/比例/尺寸是**显式**写进队列的 —— 不跟着变的话，用户在设置里选了 4K，
 * 手写一条提示词发出去还是 2K，他会认为设置没生效。
 */
function applyDefaultSettings(settings) {
  // 无论有没有读到设置都要走一趟：三个下拉不能是空白。
  // ⚠️ 尺寸**不在前端校验**：`defaultSize` 从 `.env` 读入时已被 `PromptDefaults` 归一
  //    （非法值兜成默认并告警，`settings.rs` 有测试锁）⇒ 这里再 `includes` 一次，
  //    等于补一个不存在的洞，还是"前端判合法性"的老毛病。
  //    真要不在候选里，`renderParamSelect` 会 `ensureOption` 补一项，不会显示成空。
  // 模型仍走 `hasModel`：别名表是异步拉的（`list_models` 失败时为空表），与尺寸不同。
  setParams({
    model: hasModel(settings?.defaultModel) ? settings.defaultModel : '',
    ratio: settings?.defaultRatio || draft.ratio,
    size: settings?.defaultSize || draft.size,
  });
}

/**
 * 编辑框里改了模型/比例/尺寸 ⇒ **写回设置**，下次启动就是它。
 *
 * 为什么必须有：用户改的是编辑框，不是设置页。不写回的话，下次启动
 * `applyDefaultSettings` 又从 `.env` 读出旧值 —— 用户会以为"改了没用"。
 *
 * 三个下拉连续改（先比例后尺寸）合并成一次写：`save_updates` 是差异写，幂等；
 * 只传这三个键，其余字段"缺 ⇒ 不改"。
 */
let persistDefaultsTimer = null;
function persistDraftDefaults() {
  clearTimeout(persistDefaultsTimer);
  persistDefaultsTimer = setTimeout(async () => {
    try {
      await invoke('save_settings', {
        payload: {
          defaultModel: draft.model,
          defaultRatio: draft.ratio,
          defaultSize: draft.size,
        },
      });
    } catch (error) {
      // 不打断操作，但必须说出来 —— 否则用户以为已经记住了。
      notice(`兜底参数没保存（下次启动会变回去）：${error}`);
    }
  }, 300);
}

/** 设置弹窗里的三个兜底下拉：选项来自后端模型表 + 前端的合法值清单（与合成器同一份）。 */
function renderDefaultSelects(value) {
  const modelBox = $('setDefaultModel');
  clear(modelBox);
  for (const model of models) {
    const option = el('option', '', model.name || model.alias);
    option.value = model.alias;
    modelBox.appendChild(option);
  }
  const model = value.defaultModel || models[0]?.alias || '';
  modelBox.value = model;

  // 比例：与模型/尺寸同款下拉。`.env` 里手改的非常用值（如 7:5）补一项，
  // 否则下拉会"跳回第一个"，看起来像设置丢了。
  // 比例：**先算出唯一的目标值**，再补候选、再画 —— 顺序反过来就会出现
  // "候选补齐了、`.value` 却写的是另一个（不存在的）变量"这种错。
  const ratioBox = $('setDefaultRatio');
  clear(ratioBox);
  const desiredRatio = value.defaultRatio || draft.ratio || RATIO_CHOICES[0];
  const ratioChoices = [...RATIO_CHOICES];
  ensureOption(ratioChoices, desiredRatio);
  for (const ratio of ratioChoices) {
    const option = el('option', '', ratio);
    option.value = ratio;
    ratioBox.appendChild(option);
  }
  ratioBox.value = desiredRatio;

  const sizeBox = $('setDefaultSize');
  clear(sizeBox);
  for (const size of SIZES) {
    const option = el('option', '', size);
    option.value = size;
    sizeBox.appendChild(option);
  }
  sizeBox.value = value.defaultSize || SIZES[0];
}

/**
 * 设置项里的数字：**留空发 `null`**，不替用户补默认。
 *
 * 后端对 `null` 返回「不能为空」；前端悄悄补 7 / 5000 / "output" 会让
 * 「并发填 0 却变成 7」这类静默改写永远无法被用户发现（docs/plan/07 N11）。
 * 非数字发原串，让后端报「必须是整数」——比前端猜一个数诚实。
 */
function numberOrNull(input) {
  const raw = input.value.trim();
  if (raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : raw;
}

/**
 * 只读提示 + 告警。**文本与数字全部来自后端**（含 `maxWallClockMin`）：
 * 前端不做 `timeout + recheck * n` 这种时间算术（06 契约 2.1 同一口径）。
 *
 * 用 `textContent` 而不是 `innerHTML`：告警里可能带 `.env` 原文（用户填的值），
 * 拼进 HTML 就是注入。
 */
function renderSettingsNote(warnings, maxWallClockMin, pendingRestart) {
  const lines = [];
  if (Number.isFinite(maxWallClockMin)) {
    lines.push(
      `新任务单轮上限 ≈ ${maxWallClockMin} 分（单任务超时 + 复查超时 × 超时次数）。` +
        '超时不会重新提交，也不会重复扣费。',
    );
  }
  // 哪些项要重启才生效 —— **后端算的**（`Settings::drift`），前端只显示。
  // 不在这儿写死「重启后生效」：那句话会和代码再漂一次（`docs/plan/29`）。
  if (Array.isArray(pendingRestart) && pendingRestart.length > 0) {
    lines.push(`⟳ 这些项要重启程序才生效：${pendingRestart.join(' / ')}`);
  }
  for (const warning of warnings || []) {
    lines.push(`⚠️ ${warning}`);
  }
  const box = $('settingsNote');
  box.textContent = lines.join('\n');
  box.hidden = lines.length === 0;
}

async function openSettings() {
  try {
    const value = await loadSettings();
    if (value) {
      // 后端给的都是**已换算好的显示单位**（秒 / 分钟 / 次），这里直接填。
      $('setAccessKey').value = value.accessKey || '';
      $('setSecretKey').value = value.secretKey || '';
      $('setConcurrency').value = value.concurrency;
      $('setTaskInterval').value = value.taskIntervalSec;
      $('setOutput').value = value.outputDir || '';
      $('setTaskTimeout').value = value.taskTimeoutMin;
      $('setRecheckTimeout').value = value.recheckTimeoutMin;
      $('setMaxAttempts').value = value.maxAttempts;
      $('setMaxTimeouts').value = value.maxTimeouts;
      $('setMaxBusyRetries').value = value.maxBusyRetries;
      $('setDownloadRetries').value = value.downloadRetries;
      $('setPollInterval').value = value.pollIntervalSec;
      $('setPollMaxInterval').value = value.pollMaxIntervalSec;
      renderDefaultSelects(value);
      // 打开设置页时**不报「待重启」**：批次参数只在进程启动时读一次，
      // 而没人会在软件开着时改 .env —— 这里报了只会是噪音。
      // 「哪些要重启」由**保存后**的返回值给出（见 saveSettings）。
      renderSettingsNote(value.warnings, value.maxWallClockMin, []);
    }
    openMask('maskSettings');
  } catch (error) {
    // ⚠️ **错误出口归函数自己**：这个函数整体是 `async`，抛出去会变成无人处理的
    //    rejection —— 对话框不打开、界面毫无反应、连日志都不一定看得到
    //    （"设置点不开"就是这么查出来的：内部一处 `ratioBox.value = currentRatio`，
    //    `currentRatio` 根本不存在）。
    notice(`打开设置失败：${error.message || error}`);
  }
}

async function saveSettings() {
  const payload = {
    accessKey: $('setAccessKey').value.trim(),
    secretKey: $('setSecretKey').value.trim(),
    concurrency: numberOrNull($('setConcurrency')),
    taskIntervalSec: numberOrNull($('setTaskInterval')),
    outputDir: $('setOutput').value.trim(),
    taskTimeoutMin: numberOrNull($('setTaskTimeout')),
    recheckTimeoutMin: numberOrNull($('setRecheckTimeout')),
    maxAttempts: numberOrNull($('setMaxAttempts')),
    maxTimeouts: numberOrNull($('setMaxTimeouts')),
    maxBusyRetries: numberOrNull($('setMaxBusyRetries')),
    downloadRetries: numberOrNull($('setDownloadRetries')),
    pollIntervalSec: numberOrNull($('setPollInterval')),
    pollMaxIntervalSec: numberOrNull($('setPollMaxInterval')),
    defaultModel: $('setDefaultModel').value,
    defaultRatio: $('setDefaultRatio').value.trim(),
    defaultSize: $('setDefaultSize').value,
  };
  let result;
  try {
    result = await invoke('save_settings', { payload });
  } catch (error) {
    // 校验失败原样透传：**不落盘、界面不变**，用户看得见原因。
    notice(`保存失败：${error}`);
    return;
  }
  // 后端已 `reload_dot_env`：凭据与兜底参数立刻用起来，无需重启。
  applyDefaultSettings(payload);
  // 保存成功但带告警（reload 失败 / 已修复非法值）⇒ **不关面板**，就地说明。
  if (result && Array.isArray(result.warnings) && result.warnings.length > 0) {
    renderSettingsNote(result.warnings, result.maxWallClockMin, result.pendingRestart);
    notice('设置已保存，但有告警需要看一眼');
    return;
  }
  // 有项要重启才生效 ⇒ **不关面板**、就地列出是哪几项；否则用户看到面板消失，
  // 会以为连并发都生效了（`docs/plan/29` §5 的行为变化就发生在这里）。
  if (result && Array.isArray(result.pendingRestart) && result.pendingRestart.length > 0) {
    renderSettingsNote([], result.maxWallClockMin, result.pendingRestart);
    notice('已保存。上面列出的项要重启程序才生效');
    return;
  }
  closeMask('maskSettings');
  notice('设置已保存');
}

// ── 工作流（plan 41）──────────────────────────────────────────────────
/**
 * 两态：列表（卡片 = 打开；复制 / 删除）→ 编辑（画布 + 底栏）。
 * 形状与落盘在 Rust `lovart::workflow`；命令与 Definition 变换在 `ui/workflows.js`；
 * 画布在 `ui/workflowCanvas.js`；控制器在 `ui/workflowEditor.js` —— 本段只做列表与开关。
 */
const WORKFLOW_TEXT = {
  shape: {
    'bad-version': '工作流定义版本不对（只认 version:1）',
    'bad-shape': '工作流定义不完整',
    'bad-id': '节点 id 不合法（不能含 : 或 }）',
    'dup-id': '节点 id 重复',
    'bad-type': '未知节点类型',
    'extra-field': '节点带了不该有的字段',
    'bad-edge': '连线不成立（只能连到图片生成节点、不能自连）',
    'dup-edge': '这两个节点已经连过了',
    'dangling-edge': '连线指向不存在的节点',
    cycle: '连线成环了',
    'no-generate': '至少要有一个图片生成节点',
    emptyName: '请填写工作流名称',
    fallback: '工作流定义不合法',
  },
  badCopies: `运行遍数要填 1–${MAX_COPIES} 的整数，这次没有发。`,
  runStarted: (count, copies) => `工作流本次跑 ${copies} 轮（每轮 ${count} 步、上一轮出完才发下一轮）、最多花 ${count * copies} 次额度；已发出的不能取消。`,
  runSummary: (success, fail, skip, copies) => {
    const head = copies > 1 ? `工作流 ${copies} 轮结束：` : '工作流结束：';
    return fail === 0 && skip === 0
      ? `${head}${success} 步全部成功`
      : `${head}成功 ${success} 步 · 失败 ${fail} 步 · 跳过 ${skip} 步`;
  },
  runFailedDetail: '失败：',
  runSkippedDetail: '跳过：',
  publishFailed: '提交失败',
  noArtifact: '已完成但没有产物',
  needsConfirm: '等待人工确认',
  needsConfirmNote: ' 步在等人工确认：即使之后确认，本次也不会续下游，需要重新运行',
  skippedUpstream: '上游未成功',
  skippedMaterial: '素材缺失',
  skippedEmptyPrompt: '提示词为空',
  skippedUnstarted: '未执行',
  importFailed: '导入图片失败：',
  libraryEmpty: '素材库还是空的：看大图时点「添加到素材库」',
};

let workflowEditorApi = null;
let workflowListToken = 0;

function workflowDeps() {
  return {
    dom: { el, clear, svgIcon },
    imageSrc: toFileUrl,
    defaults: () => ({ model: draft.model, ratio: draft.ratio, size: draft.size }),
    paramOptions: () => ({ models, ratios: RATIOS, sizes: SIZES }),
    runCopies: () => parseCopies($('workflowRunCopies').value),
    libraryImages: () => window.Library.list(),
    notice,
    openViewer: (path) => openViewer(path),
    board: () => lastBoardData,
    text: WORKFLOW_TEXT,
    reason: reasonMessage,
    showMenuAt,
    menuItem,
    openMenu: showMenu,
    closeMenu,
    wirePromptPaste,
    onSaved: () => renderWorkflowList(),
  };
}

async function openWorkflows() {
  closeMenu();
  closeMentions();
  openMask('maskWorkflows');
  show($('workflowListView'), true);
  show($('workflowFormView'), false);
  show($('workflowHeadExtra'), false);
  $('maskWorkflows').focus();
  await renderWorkflowList();
}

async function renderWorkflowList() {
  const token = ++workflowListToken;
  const box = $('workflowList');
  const stored = await window.Workflows.list();
  if (token !== workflowListToken) return;
  clear(box);
  if (!stored.ok) {
    notice(reasonMessage(stored, 'workflows'));
    return;
  }
  if (!stored.workflows.length) {
    box.appendChild(el('div', 'workflow-empty', '还没有工作流：点右上角「＋」新建'));
    return;
  }
  for (const workflow of stored.workflows) {
    const card = el('article', 'workflow-card');
    card.title = '打开这条工作流';
    const top = el('div', 'card-top');
    top.appendChild(el('span', 'card-name', window.Workflows.displayName(workflow)));
    const copy = iconButton('i-copy', '复制', (event) => {
      event.stopPropagation();
      copyWorkflow(workflow);
    });
    const del = iconButton('i-trash', '删除', (event) => {
      event.stopPropagation();
      removeWorkflow(workflow);
    });
    top.appendChild(copy);
    top.appendChild(del);
    card.appendChild(top);
    const nodes = (workflow.definition && workflow.definition.nodes) || [];
    card.appendChild(el('p', 'card-text', `${nodes.length} 个节点`));
    card.addEventListener('click', () => openWorkflowEditor(workflow));
    box.appendChild(card);
  }
}

function openWorkflowEditor(workflow) {
  closeMenu();
  show($('workflowListView'), false);
  show($('workflowFormView'), true);
  show($('workflowHeadExtra'), true);
  workflowEditorApi.open(workflow);
}

async function copyWorkflow(workflow) {
  const definition = structuredClone(workflow.definition || {});
  const result = await window.Workflows.create(
    `${window.Workflows.displayName(workflow)} 副本`,
    definition,
  );
  if (!result.ok) {
    notice(reasonMessage(result, 'workflows'));
    return;
  }
  await renderWorkflowList();
}

async function removeWorkflow(workflow) {
  const ok = await askConfirm('删除工作流？', `「${window.Workflows.displayName(workflow)}」会被删除，不可撤销。`);
  if (!ok) return;
  const result = await window.Workflows.remove(workflow.id);
  if (!result.ok) {
    notice(reasonMessage(result, 'workflows'));
    return;
  }
  await renderWorkflowList();
}

async function closeWorkflows() {
  if (workflowEditorApi && !$('workflowFormView').hidden && workflowEditorApi.isDirty()) {
    const ok = await askConfirm('放弃未保存的修改？', '关闭后这次的改动不会保存。');
    if (!ok) return;
  }
  if (workflowEditorApi) workflowEditorApi.close();
  closeMask('maskWorkflows');
}

// ── 启动 ─────────────────────────────────────────────────────────────

async function loadModels() {
  try {
    models = await invoke('list_models');
  } catch (error) {
    // ⚠️ 原先这里是空 `catch` ⇒ `models = []` ⇒ 用户看到一个**空的下拉**，
    //    分不清是「坏了」还是「没有可用模型」。空列表本身就是异常（模型表是代码里的常量）。
    models = [];
    notice(`读不到模型列表（下拉会是空的）：${error}`);
  }
  const select = $('modelSelect');
  clear(select);
  for (const model of models) {
    // 只显示**本名**。别名（`option.value`）照旧落盘，但它在这里**没有功能作用** ——
    // 摆出来只会把宽度撑到最长那条的两倍（`<select>` 宽度由最宽的选项决定）。
    // 要查别名 ⇒ `--list-models`，方案指定的权威来源，UI 不重复承担这个职责。
    const option = el('option', '', model.name || model.alias);
    option.value = model.alias;
    select.appendChild(option);
  }
  // 这里只保证下拉**不是空的**：先落到第一个可用模型，真正的默认值由
  // `applyDefaultSettings` 从后端设置里应用（同一个值不该在两个函数里各定一次）。
  setParams({ model: models[0]?.alias ?? '' });
}

window.addEventListener('DOMContentLoaded', async () => {
  // 独立对话窗口（`docs/plan/22`）：只跑插件。**必须早退** ——
  // 否则同一进程里会有两套 1Hz 轮询与两套垫图拖放监听。
  if (ASSISTANT_WINDOW) {
    await bootAssistantWindow();
    return;
  }

  // 三个弹窗共用一个标题栏实现（预设 / 素材库 / 工作流），必须在按钮绑定之前。
  mountModalShells();

  // 工作流：控制器挂一次；列表 / 新建 / 关闭 / 遮罩 / 粘贴各一个入口。
  workflowEditorApi = window.WorkflowEditor.mount({ deps: workflowDeps() });
  $('btnWorkflows').addEventListener('click', openWorkflows);
  $('btnWorkflowNew').addEventListener('click', () => openWorkflowEditor(null));
  $('btnWorkflowClose').addEventListener('click', closeWorkflows);
  $('maskWorkflows').addEventListener('click', (event) => {
    if (event.target === $('maskWorkflows')) closeWorkflows();
  });
  window.ImageIntake.installPaste({ zone: $('maskWorkflows'), accept: routePastedFiles });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('maskWorkflows').hidden) return;
    if (!$('workflowFormView').hidden) return; // 编辑态里 Esc = 清选中（编辑器处理）
    closeWorkflows();
  });

  // 设置先读：三个参数的初值都来自它（兜底参数的唯一来源在后端）。
  const settings = await loadSettings();
  await loadModels();
  applyDefaultSettings(settings);
  // 人改下拉 = 借用一次不算，要让下次启动沿用 ⇒ 三个监听是**唯一**的写回点。
  $('modelSelect').addEventListener('change', () => setParams({ model: $('modelSelect').value }, { persist: true }));
  $('ratioSelect').addEventListener('change', () => setParams({ ratio: $('ratioSelect').value }, { persist: true }));
  $('sizeSelect').addEventListener('change', () => setParams({ size: $('sizeSelect').value }, { persist: true }));

  // 提示词是**富文本**（contentEditable）⇒ 事件自己接（整套对齐 maomao 的 PromptInput）。
  //
  // ⚠️ 弹层 **portal 到 `body`**：`position: fixed` 的坐标是视口坐标，
  //    且不会被面板的 `overflow` 裁掉 / 被别的层盖住。搬这一次放在这里（DOM 就绪后），
  //    不写在 index.html 里 —— 那是布局文件，不该记"搬运"这种事。
  document.body.appendChild($('mentionMenu'));

  const promptInput = $('promptInput');
  promptInput.addEventListener('input', () => {
    syncComposerState();
    if (composing) return; // 输入法组字中不判定（中文输入不会被候选弹层打断）
    detectMention();
  });
  promptInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    // 弹层开着：上下键在候选里走，不让光标在正文里跑
    if (mentionOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      const list = mentionCandidates();
      if (list.length > 0) {
        event.preventDefault();
        const max = list.length - 1;
        mentionIndex =
          event.key === 'ArrowDown'
            ? (mentionIndex >= max ? 0 : mentionIndex + 1)
            : (mentionIndex <= 0 ? max : mentionIndex - 1);
        renderMentions();
        return;
      }
    }
    if (mentionOpen && event.key === 'Enter' && !event.shiftKey) {
      const list = mentionCandidates();
      if (list.length > 0) {
        event.preventDefault();
        pickMention(list[Math.min(mentionIndex, list.length - 1)]);
        return;
      }
    }
    if (mentionOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation(); // 不冒泡（Esc 在别处还有"关弹窗"的语义）
      dismissedAtIndex = mentionAtIndex; // 记住：同一个 `@` 不再重弹
      closeMentions();
      return;
    }
    // Shift+Enter = 换行（插 `<br>`；末尾要补一个 filler，否则新行点不进去）
    if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const br = document.createElement('br');
      range.insertNode(br);
      if (!br.nextSibling) {
        const filler = document.createElement('br');
        br.parentNode.insertBefore(filler, null);
        range.setStartBefore(filler);
      } else {
        range.setStartAfter(br);
      }
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      syncComposerState();
      return;
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      if (window.PromptChips.deleteChipNearCursor()) {
        event.preventDefault();
        window.PromptChips.normalizeChipSlots(promptInput);
        syncComposerState();
        return;
      }
    }
    // ⚠️ Enter = 加入待发（本工具的老习惯），与工具条右端的「发送」**同一个入口**
    //    （都走 `addToQueue`）；换行走 Shift+Enter（上面已处理）。
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      addToQueue();
    }
  });
  // 富文本粘贴（图片交给路由、纯文本自己插）—— 唯一实现在 `wirePromptPaste`，
  // 工作流 prompt 用同一份；这里只给回调。
  wirePromptPaste(promptInput, {
    onImages: (files) => routePastedFiles(files),
    onChange: () => {
      syncComposerState();
      detectMention();
    },
  });
  promptInput.addEventListener('compositionstart', () => {
    composing = true;
    closeMentions();
  });
  promptInput.addEventListener('compositionend', () => {
    composing = false;
  });
  promptInput.addEventListener('blur', () => {
    syncComposerState();
    // 延后一拍：候选行的 `mousedown` 要先跑完（它 preventDefault 了默认的失焦）
    setTimeout(closeMentions, 0);
  });
  // 点输入框与弹层之外 ⇒ 收弹层（弹层在 body 上，所以两处都要判）
  document.addEventListener('mousedown', (event) => {
    if (!mentionOpen) return;
    const menu = $('mentionMenu');
    if (promptInput.contains(event.target) || menu.contains(event.target)) return;
    closeMentions();
  });
  // 数量：上限取自 `MAX_COPIES`（HTML 里不写第二份 20）；说明文案同理，
  // 免得改了常量、界面还在说旧数字。
  const copiesInput = $('copiesInput');
  copiesInput.max = String(MAX_COPIES);
  copiesInput.title = `数量：这条提示词入队几次（每份一个独立任务、一张不同的图，占同样多个并发槽位，上限 ${MAX_COPIES}）`;
  $('btnSend').addEventListener('click', addToQueue);

  // 工具条三个下拉：原生 `<select>` 已退化成数据模型，看得见的是自绘按钮。
  bindSelectButtons();

  // 提示词预设：一个按钮开面板（列表态 = 挑一条用；编辑器态 = 新建 / 修改）
  $('btnPresets').addEventListener('click', openPresets);

  // 编辑区右上角 ⋯ —— 把**当前编辑区**的文字和垫图存成一份预设。
  //
  // ⚠️ 方向是「编辑区 → 预设」，不是从预设取内容填进编辑区。
  //    与参数行那个「预设」按钮不是一件事：那个打开的是**管理弹窗**。
  $('btnComposerMore').addEventListener('click', (event) => {
    event.stopPropagation();
    if (openMenu) { closeMenu(); return; }
    const menu = el('div', 'menu');
    menu.appendChild(menuItem('存为预设', () => {
      closeMenu();
      void saveComposerAsPreset();
    }));
    showMenu(menu, $('btnComposerMore'));
  });
  $('btnPresetNew').addEventListener('click', () => openPresetEditor(null));
  $('btnPresetClose').addEventListener('click', () => closeMask('maskPresets'));
  $('btnPresetCancel').addEventListener('click', closePresetEditor);
  $('btnPresetSave').addEventListener('click', savePresetForm);
  // 点遮罩空白处 = 关面板
  $('maskPresets').addEventListener('click', (event) => {
    if (event.target === $('maskPresets')) closeMask('maskPresets');
  });
  // Esc：编辑态先回列表（丢弃未保存内容），列表态才关面板
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('maskPresets').hidden) return;
    if (presetEditor) closePresetEditor();
    else closeMask('maskPresets');
  });
  // 粘贴图片进预设：仅编辑态接图（`addPresetImages` 自己 return，列表态无反应）。拖放不走网页层。
  window.ImageIntake.installPaste({ zone: $('maskPresets'), accept: routePastedFiles });

  syncComposerState();

  // 素材库：一个按钮开弹窗（打开即重扫目录）；「＋」把选中的图**复制**进库。
  // 点遮罩空白 / Esc 关 —— 与预设面板同口径（不常用 ⇒ 用完即关）。
  $('btnLibrary').addEventListener('click', openLibrary);
  $('btnLibraryClose').addEventListener('click', () => closeMask('maskLibrary'));
  $('btnLibraryAdd').addEventListener('click', () => $('libraryPicker').click());
  $('libraryPicker').addEventListener('change', async (event) => {
    // 先清 value 再读：再选同一张图仍会触发 change。
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length) await addLibraryImages(files.map((file) => ({ kind: 'data', value: file })));
  });
  $('maskLibrary').addEventListener('click', (event) => {
    if (event.target === $('maskLibrary')) closeMask('maskLibrary');
  });
  // 粘贴图片进素材库：路由由 `routePastedFiles` 按弹窗状态决定（plan 27）。拖放不走网页层。
  window.ImageIntake.installPaste({ zone: $('maskLibrary'), accept: routePastedFiles });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('maskLibrary').hidden) return;
    closeMask('maskLibrary');
  });

  // 两个 input（编辑区 / 预设面板）各自一个入口，但**读取逻辑只一份**（R4）。
  $('refPicker').addEventListener('change', async (event) => {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    const dataUrls = await window.ImageIntake.readAsDataUrls(files);
    addRefs(dataUrls);
    event.target.value = '';
  });
  $('presetRefPicker').addEventListener('change', async (event) => {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    await addPresetImages(files.map((file) => ({ kind: 'data', value: file })));
    event.target.value = '';
  });

  $('btnImport').addEventListener('click', openImport);
  $('btnEditJsonl').addEventListener('click', openJsonlEditor);
  $('btnExportJsonl').addEventListener('click', exportQueue);
  $('btnImportPick').addEventListener('click', pickImportFile);
  $('btnImportCancel').addEventListener('click', () => closeMask('maskImport'));

  $('btnClear').addEventListener('click', () => {
    $('clearText').textContent = `待发里的 ${queue.length} 条会被删掉，不能撤销。`;
    openMask('maskClear');
  });
  $('btnClearCancel').addEventListener('click', () => closeMask('maskClear'));
  $('btnClearOk').addEventListener('click', () => {
    clearQueue();
    closeMask('maskClear');
  });

  $('btnPublish').addEventListener('click', () => {
    $('publishText').textContent = `提交后这 ${queue.length} 条会出现在左侧「处理中」。`;
    openMask('maskPublish');
  });
  $('btnPublishCancel').addEventListener('click', () => closeMask('maskPublish'));
  $('btnPublishOk').addEventListener('click', publish);

  $('btnStop').addEventListener('click', stopRun);
  $('btnRetry').addEventListener('click', async () => {
    try {
      // 后端会回报「跳过了什么」—— 带垫图的重跑还原不出垫图，必须让用户知道
      const note = await invoke('retry_abnormal');
      if (note) notice(note);
    } catch (error) {
      notice(`重跑失败：${error}`);
    }
    await refreshBoard();
  });

  $('btnResume').addEventListener('click', async () => {
    try {
      // 与「重跑异常」一样回报「跳过了什么」—— 带垫图的残记录接不回来，必须说清。
      const note = await invoke('resume_unfinished');
      if (note) notice(note);
    } catch (error) {
      notice(`接着查失败：${error}`);
    }
    await refreshBoard();
  });

  // 「打开输出文件夹」是跑完批后第一个动作 —— 失败了必须说，不能点完毫无反应。
  $('btnOpenOutput').addEventListener('click', () =>
    invoke('open_output_dir').catch((error) => notice(`打开输出文件夹失败：${error}`)),
  );

  // ⚠️ 两个展开/收起都是**纯前端状态**，不在后端指纹里 —— 走 `refreshBoard()` 的话，
  //    空闲时后端回 `unchanged` 会直接早退，`renderBoard` 一次都不跑 ⇒
  //    箭头不转、列表不出现，看着就是"卡住了"（2026-10-27 实测反馈）。
  $('btnDone').addEventListener('click', () => {
    doneOpen = !doneOpen;
    renderBoardNow();
  });
  $('btnQueued').addEventListener('click', () => {
    queuedOpen = !queuedOpen;
    renderBoardNow();
  });

  // 待发列表滚动 ⇒ 只重画可见窗口（虚拟滚动）。rAF 合并，见 `onQueueScroll`。
  $('queueList').addEventListener('scroll', onQueueScroll, { passive: true });

  bindBoardMenu();
  $('btnAutoConfirm').addEventListener('click', toggleAutoConfirm);
  $('btnSpendMode').addEventListener('click', toggleSpendMode);
  // 设置的两个动作各自**内部**已经负责报错（`openSettings` / `saveSettings`），
  // 绑定处不再包第二层 —— 一个动作只留一个错误出口。
  $('btnSettings').addEventListener('click', openSettings);
  $('btnSettingsCancel').addEventListener('click', () => closeMask('maskSettings'));
  $('btnSettingsSave').addEventListener('click', saveSettings);

  $('btnRetryRead').addEventListener('click', refreshBoard);

  // ── 看大图 ──
  $('viewerImg').addEventListener('load', (event) => {
    const img = event.currentTarget;
    if (img.naturalWidth) $('viewerDims').textContent = `${img.naturalWidth}×${img.naturalHeight}`;
  });
  $('viewerClose').addEventListener('click', closeViewer);
  $('viewerStage').addEventListener('click', (event) => {
    if (event.target === $('viewerStage')) closeViewer();
  });
  $('viewerFit').addEventListener('click', () => {
    $('viewer').classList.remove('is-actual');
    $('viewerFit').classList.add('is-on');
    $('viewerActual').classList.remove('is-on');
  });
  $('viewerActual').addEventListener('click', () => {
    $('viewer').classList.add('is-actual');
    $('viewerActual').classList.add('is-on');
    $('viewerFit').classList.remove('is-on');
  });
  $('viewerReveal').addEventListener('click', () =>
    invoke('reveal_path', { path: viewerFile }).catch((error) => notice(`打开所在位置失败：${error}`)),
  );
  $('viewerCopy').addEventListener('click', () => copyPrompt(viewerPrompt));
  // 添加到素材库：来源由 `sendViewerToLibrary` 从 `viewerFile` / `data:` 取，不另存第三份。
  $('viewerSendToLibrary').addEventListener('click', sendViewerToLibrary);
  // 点图进对话：素材库 / 看板大图 / 垫图都会走到 viewer，这里只认**本机路径**
  // （`http(s)` 的图不是本机文件，模型要的是文件字节，不是网址 ⇒ 说清楚，不静默失败）。
  $('viewerSendToChat').addEventListener('click', async () => {
    if (!viewerFile) {
      notice('这张图不在本机（网址图）—— 先存到素材库再发送');
      return;
    }
    // 主窗口没有插件实例 ⇒ 交给 Rust 开窗 + 入队，窗口取走后再显示 chip
    try {
      await invoke('assistant_attach', { paths: [viewerFile] });
    } catch (error) {
      notice(`打不开对话窗口：${error}`);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('viewer').hidden) closeViewer();
  });

  // ⋯ 菜单的「点别处关闭」—— **全局只挂这一个**（理由见 moreButton 的注释）
  document.addEventListener('click', closeMenu);

  await wireDropZone();

  // ── AI 对话（插件）──────────────────────────────────────────────────
  // 一个入口：`AssistantPlugin.create` 把整个面板装进 `#assistantRoot`。
  // 宿主只提供 4 个 adapter（`imageSrc` / `openImage` / `saveImageFile` / `pathsFromClipboard`），
  // 六条命令的实现全在 `gui.rs` 的 `assistant_*`（这里一行业务都不写）。
  // 主窗口**不创建插件实例**（参考实现同理：主窗口只留入口，对话在 ChatWindow 里）。
  // 之前在这里 mount 一份：隐藏的 DOM 要建、`assistant://changed` 来了还要整表重读重画，
  // 全都白跑 —— 那是"开着对话就发卡"的第二个来源。

  $('btnAssistant').addEventListener('click', openAssistant);
  // 没有"点遮罩关闭"：它没有遮罩（非模态）。关面板 = 顶栏 × 或 Esc。
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('assistantDock').hidden) closeAssistant();
  });
  renderRefs();
  renderQueue();
  await refreshBoard();
  // 轮询：自排 + 不重入（理由见 `scheduleRefresh` / `refreshBoard`）
  scheduleRefresh();
  // 切回窗口立刻刷一次：后台时降过频，别让人盯着旧数据看 5 秒。
  document.addEventListener('visibilitychange', () => {
    scheduleRefresh();
    if (!document.hidden) void refreshBoard();
  });
});
