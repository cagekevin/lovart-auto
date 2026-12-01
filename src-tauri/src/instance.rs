//! 把**已经开着的那个窗口**叫到前面（plan 34）。
//!
//! ── 为什么要有这个 ────────────────────────────────────────────────────
//! 用户双击图标时，想要的是「打开 lovart」。如果它已经开着，
//! 满足这个意图的正确做法是**把那个窗口激活到最前**，然后自己安静退出 ——
//! 而不是弹一个「启动失败」的错误框。
//! 后者把「已经开着了」这件正常事说成了错误，用户会以为软件坏了。
//!
//! VS Code / 微信 / QQ / Chrome / 各种 Electron 应用全是这个行为。
//!
//! ── 边界 ──────────────────────────────────────────────────────────────
//! 激活**失败**时不许静默：用户会以为双击没反应（比弹框更糟）。
//! 调用方拿到 `false` 就降级成提示框。
//!
//! macOS 不走这里：双击 .app 时 LaunchServices 自己就会激活已开实例。

use std::path::Path;

/// 持锁进程写下的「窗口在哪」。
///
/// 字段刻意只有两个：多了就是第二个真相源，而这东西的全部用途只是"找到那个窗口"。
#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct InstanceInfo {
    /// 持锁进程的 pid。仅用于日志排查，**不参与任何判断**。
    pub pid: u32,
    /// 主窗口句柄（Windows）。跨平台字段统一叫 `handle`，macOS 侧不写这个文件。
    pub handle: u64,
}

/// 写「窗口在哪」。只有**持锁者**写，所以不存在并发写。
///
/// 失败不算错误：写不进去只会让下次双击降级成提示框，不该影响本次启动。
pub fn remember(path: &Path, handle: u64) {
    let info = InstanceInfo {
        pid: std::process::id(),
        handle,
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(&info) {
        let _ = lovart_core::fsio::write_atomic(path, text.as_bytes());
    }
}

/// 读「窗口在哪」。读不到返回 `None`（调用方降级）。
pub fn recall(path: &Path) -> Option<InstanceInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 把那个窗口叫到前面。成功返回 `true`。
///
/// 做两件事：`SW_RESTORE`（最小化时先还原）+ `SetForegroundWindow`（提到最前）。
/// 只 `SetForegroundWindow` 不够 —— 最小化的窗口提不上来。
#[cfg(windows)]
pub fn activate(handle: u64) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        IsWindow, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    let hwnd = HWND(handle as *mut core::ffi::c_void);
    // 句柄可能已失效（那个实例刚好退出了）：先确认它还是个窗口。
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        let _ = ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd).as_bool()
    }
}

/// 非 Windows：不做任何事，让调用方降级成提示框。
#[cfg(not(windows))]
pub fn activate(_handle: u64) -> bool {
    false
}
