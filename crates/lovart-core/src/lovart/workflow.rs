//! 工作流模板 —— **存储形状真源**（`docs/plan/41`）。
//!
//! ── 边界 ──────────────────────────────────────────────────────────────
//! 本模块只管「形状 + 落盘 + 原子写」。**语义校验**（节点/边/输出是否成立）
//! 不在这里：形状与字段唯一校验点是前端 `ui/workflows.js::validateDefinition`；
//! 后端不写用户话术（`preset.rs` 同一判据）。
//!
//! Workflow = { id, name, definition }
//!   - `definition` 是 `serde_json::Value`：形状真源在前端（`docs/plan/41` §3.1），
//!     后端只存不解读 —— 与 `Preset.text` 不解析同一立场（ADR-0003）。
//!   - 图片默认素材**不在这里**：节点上的 `file` 只是文件名，图与清单同目录
//!     （`Workbench::workflows_dir()`），命名/落盘走 `engine::refs::materialize_image`。
//!
//! 文件：`data/workflows/manifest.json`。写：**整表原子写**，唯一实现 [`crate::fsio::write_atomic`]。

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 一条工作流模板。`definition` 原样存，不在这里拆字段。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Workflow {
    pub id: String,
    pub name: String,
    pub definition: Value,
}

/// 失败原因（判别位不折成值，ADR-0003）。前端只翻译这一个词表。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkflowError {
    /// 清单文件坏了（JSON 解析失败 / 形状不对）⇒ 报错，不覆盖原文件。
    Storage(String),
    /// 没有这条 id（改 / 删时列表已变）。
    Missing,
    /// 没有名字 / 定义为空。
    Empty,
}
impl WorkflowError {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::Storage(_) => "storage",
            Self::Missing => "missing",
            Self::Empty => "empty",
        }
    }
    pub fn detail(&self) -> String {
        match self {
            Self::Storage(message) => format!("storage: {message}"),
            Self::Missing => "missing".to_string(),
            Self::Empty => "empty".to_string(),
        }
    }
}

/// 生成新 id：毫秒时间戳；与现有 id 撞了就加后缀重来（与 `preset::new_id` 同法）。
pub fn new_id(taken: &[Workflow]) -> String {
    let base = format!("w{}", chrono::Utc::now().timestamp_millis());
    if !taken.iter().any(|item| item.id == base) {
        return base;
    }
    let mut n = 1u64;
    loop {
        let candidate = format!("{base}-{n}");
        if !taken.iter().any(|item| item.id == candidate) {
            return candidate;
        }
        n += 1;
    }
}

/// 形状版本只认 `1`（`docs/plan/41` §8.2）：**读写两侧都校验**。
///
/// 只在读侧校验会留下一个坑：写进 `version:2` 成功，下次打开反而读不出来。
fn validate(items: &[Workflow], where_: &str) -> Result<(), WorkflowError> {
    for item in items {
        let version = item.definition.get("version").and_then(|value| value.as_u64());
        if version != Some(1) {
            return Err(WorkflowError::Storage(format!(
                "{where_} 里「{}」的 definition.version 不是 1",
                item.id
            )));
        }
    }
    Ok(())
}

/// 读清单：文件不存在 = **空清单**（正常，还没存过）；解析失败 = `Storage`。
pub fn load(dir: &Path) -> Result<Vec<Workflow>, WorkflowError> {
    let path = dir.join("manifest.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(WorkflowError::Storage(format!("读不了 {}：{error}", path.display()))),
    };
    let items: Vec<Workflow> = serde_json::from_str(&text)
        .map_err(|error| WorkflowError::Storage(format!("{} 格式不对：{error}", path.display())))?;
    // 形状版本只认 `1`（`docs/plan/41` §8.2）：不认识的版本不猜、不就地改写。
    validate(&items, &path.display().to_string())?;
    Ok(items)
}

/// 写清单（整表覆盖）：走 [`crate::fsio::write_atomic`]。
pub fn save(dir: &Path, items: &[Workflow]) -> Result<(), WorkflowError> {
    // 写侧也校验：否则能写进 `version:2`，下次打开却读不出来。
    validate(items, "保存的工作流")?;
    std::fs::create_dir_all(dir)
        .map_err(|error| WorkflowError::Storage(format!("建不了 {}：{error}", dir.display())))?;
    let body = serde_json::to_string_pretty(items)
        .map_err(|error| WorkflowError::Storage(format!("序列化工作流失败：{error}")))?;
    crate::fsio::write_atomic(&dir.join("manifest.json"), body.as_bytes())
        .map_err(|error| WorkflowError::Storage(format!("原子替换清单失败：{error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lovart-workflow-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn flow(id: &str, name: &str) -> Workflow {
        Workflow {
            id: id.to_string(),
            name: name.to_string(),
            definition: serde_json::json!({
                "version": 1,
                "nodes": [],
                "edges": [],
                "outputNodeIds": []
            }),
        }
    }

    #[test]
    fn 不存在等于空清单() {
        let dir = temp_dir("empty");
        assert_eq!(load(&dir).unwrap(), Vec::<Workflow>::new());
    }

    #[test]
    fn 原子写覆盖两次_第二版胜出() {
        let dir = temp_dir("atomic");
        save(&dir, &[flow("w1", "第一版")]).unwrap();
        save(&dir, &[flow("w1", "第二版")]).unwrap();
        let list = load(&dir).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "第二版");
        assert!(!dir.join("manifest.json.tmp").exists(), "tmp 应被 rename 走");
    }

    #[test]
    fn 坏清单报_storage_不覆盖原文件() {
        let dir = temp_dir("broken");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("manifest.json");
        std::fs::write(&path, "{坏 JSON").unwrap();
        assert!(matches!(load(&dir), Err(WorkflowError::Storage(_))));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{坏 JSON");
    }

    #[test]
    fn 同毫秒连建_id_不撞() {
        let a = flow("占位", "A");
        let first = new_id(&[]);
        let taken = vec![Workflow { id: first.clone(), ..a.clone() }];
        let second = new_id(&taken);
        assert_ne!(first, second, "同毫秒连建两条必须不同 id");
        assert!(second.starts_with(&first), "撞车应加后缀：{first} → {second}");
    }

    #[test]
    fn 写入版本不是_1_也拒绝() {
        let dir = temp_dir("save-version");
        let mut item = flow("w1", "新版");
        item.definition = serde_json::json!({ "version": 2 });
        assert!(matches!(save(&dir, &[item]), Err(WorkflowError::Storage(_))));
    }

    #[test]
    fn 版本不是_1_报_storage() {
        let dir = temp_dir("version");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("manifest.json"),
            r#"[{"id":"w1","name":"旧版","definition":{"version":2}}]"#,
        )
        .unwrap();
        assert!(matches!(load(&dir), Err(WorkflowError::Storage(_))));
    }

    #[test]
    fn definition_原样存取不解读() {
        let dir = temp_dir("definition");
        let mut item = flow("w1", "任意形状");
        item.definition = serde_json::json!({ "version": 1, "nodes": [{ "id": "s1", "pos": {"x": 1, "y": 2} }] });
        save(&dir, &[item.clone()]).unwrap();
        assert_eq!(load(&dir).unwrap()[0].definition, item.definition);
    }
}
