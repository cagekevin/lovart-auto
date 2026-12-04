//! 域内常量 —— 对应 TS `lovart/lovart_config.ts` 的非模型部分。
//!
//! 模型规格与别名表在 [`super::models`]（那张表要逐行比对，单独放）。

use std::time::Duration;

/// 所有端点共用的路径前缀。
pub const PATH_PREFIX: &str = "/v1/openapi";

/// 默认 base URL。
pub const DEFAULT_BASE_URL: &str = "https://lgw.lovart.ai";

// 自动确认策略**不在这里**：它是运行时开关（`engine::scheduler::AutoConfirm`），
// 由 `.env` 的 `LOVART_AUTO_CONFIRM` 决定。编译期常量曾让它无法配置，
// 也让"关掉"无法在跑批中生效 —— 见 docs/plan/01 的决策记录。

/// 轮询起始间隔（ms）。
pub const POLL_INTERVAL_MS: u64 = 10_000;

/// 轮询间隔退避上限（ms）：10s → 20s → 40s → 60s 封顶。
///
/// 长任务若固定 3 秒轮询会打爆请求量触发限流。
pub const POLL_MAX_INTERVAL_MS: u64 = 60_000;

/// done 后复核等待（ms），防子任务误判 done。
pub const DONE_RECHECK_MS: u64 = 5_000;

/// 任务总超时（ms）：90 分钟。
///
/// ⚠️ **超时 ≠ 失败**：调度层会释放 worker、把任务记为 `timeout` 留待复查，
/// **绝不重新提交**。排队任务通常 30 分钟以上、最长不超过 1.5 小时，
/// 所以取上限本身，不留缓冲（留了也只是让 worker 干等）。
///
/// ⚠️ 这只是 `ClientDeps::new` 的**内置默认**（纯构造，不读环境）。
/// 真正生效的值在 `engine::settings`（`LOVART_TASK_TIMEOUT_MS`），
/// 经 `SchedulerOptions.tuning` 传入调度器 —— 别在这里改它来调超时。
pub const TASK_TIMEOUT_MS: u64 = 90 * 60 * 1000;

/// 单次 HTTP 请求超时（ms）：60 秒。与任务总超时分离，避免一次查询挂住整个任务。
pub const REQUEST_TIMEOUT_MS: u64 = 60_000;

/// AI 对话轮询总预算：3 分钟（`docs/plan/36`）。出图仍走 `TASK_TIMEOUT_MS`。
pub const CHAT_POLL_TIMEOUT: Duration = Duration::from_secs(3 * 60);

/// project 类型（上游枚举）。
pub const PROJECT_TYPE: i64 = 3;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 对话轮询预算是3分钟且不等于单请求超时() {
        assert_eq!(CHAT_POLL_TIMEOUT, Duration::from_secs(3 * 60));
        assert_ne!(CHAT_POLL_TIMEOUT, Duration::from_millis(REQUEST_TIMEOUT_MS));
    }
}
