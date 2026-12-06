//! `prompts.jsonl` 解析 —— 对应 TS 的 `src/prompts.ts`。
//!
//! **提示词格式契约的唯一实现**（Rust 版必须逐条对齐）。
//!
//! ── 为什么是 JSONL，而不是自研 txt DSL ──────────────────────────────
//! 文件格式的真实职责是「**AI ↔ 工具**」的契约 —— 用户走 GUI（表格编辑），不读这个文件。
//! 既然是契约，就有**两个实现**（TS + Rust）：
//!   - 自研 DSL：要人肉对齐两套语义 ⇒ **必然分叉**；
//!   - JSONL：两边都用标准库解析（`JSON.parse` / `serde_json`）⇒ **结构上不可能分叉**。
//! 且 AI 输出 JSON 的可靠性远高于写自定义语法。
//!
//! ── 契约 ────────────────────────────────────────────────────────────
//! 一行一条 JSON 对象：
//! ```text
//! {"prompt": "一只戴帽子的猫，水彩风格"}
//! {"prompt": "赛博朋克城市夜景", "model": "nano-bn-pro", "ratio": "16:9"}
//! {"prompt": "同一个舞者，改成日出", "refs": ["refs/舞者.png"]}
//! ```
//!
//! | 字段 | 必填 | 类型 | 说明 |
//! |---|---|---|---|
//! | `prompt` | ✅ | string | 非空 |
//! | `model`  | — | string | 模型别名；未知别名 ⇒ **报错** |
//! | `ratio`  | — | string | `w:h` |
//! | `size`   | — | string | `1K` / `2K` / `4K` |
//! | `refs`   | — | string[] | 参考图（路径 / URL / `data:`），**相对 cwd**；非空数组 |
//!
//! 失败一律 **fail-loud**（不静默忽略、不取最后一个、不兜底默认值）：
//!   非法 JSON · 非对象 · 未知字段 · `prompt` 缺失/空 · 类型不符 · 未知模型 · 非法 ratio/size。
//! 空行跳过。行号从 1 起（对应文件真实行号，便于排错）。

use serde_json::{Map, Value};
use sha1::{Digest, Sha1};

use super::models::{
    is_known_image_model, model_spec, prompt_model_name, quality_model, resolve_prefer_models,
    Category,
};

/// 提示词的默认参数（对应 TS `PromptDefaults`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptDefaults {
    pub model: String,
    pub aspect_ratio: String,
    pub image_size: String,
}

impl Default for PromptDefaults {
    /// 与 `run.ts` 的 `DEFAULTS` 一致 —— 黄金用例不该依赖命令行默认值漂移。
    fn default() -> Self {
        Self {
            model: "nano-bn-2".to_string(),
            aspect_ratio: "3:4".to_string(),
            image_size: "2K".to_string(),
        }
    }
}

/// `.env` 键 —— **提示词兜底参数的唯一来源**（GUI 设置页 · CLI · 解析器共用一份）。
///
/// ⚠️ 「内置默认值」只在 [`PromptDefaults::default`] 里写一次；这三把键是**覆盖**它，
/// 不是第二份真值。缺键 ⇒ 用内置值；非法 ⇒ 用内置值 + 一条告警（不猜、不静默）。
pub const DEFAULT_MODEL_KEY: &str = "LOVART_DEFAULT_MODEL";
pub const DEFAULT_RATIO_KEY: &str = "LOVART_DEFAULT_RATIO";
pub const DEFAULT_SIZE_KEY: &str = "LOVART_DEFAULT_SIZE";

impl PromptDefaults {
    /// **纯函数**：把「可能缺失 / 可能非法」的三个值解析成生效值 + 告警。
    ///
    /// 这里就是"兜底"的唯一判定点：
    /// - `None` / 空串（= 提示词或 `.env` 没写）⇒ 内置默认，**不告警**（缺省是正常用法）；
    /// - 写了但不合法 ⇒ 内置默认 + 一条告警（**绝不**把非法值原样用上去）。
    ///
    /// 每个字段**独立**兜底：只漏了 `size` 就只补 `size`，不会把它们绑成一坨。
    pub fn resolve(
        model: Option<&str>,
        ratio: Option<&str>,
        size: Option<&str>,
    ) -> (Self, Vec<String>) {
        let base = Self::default();
        let mut warnings: Vec<String> = Vec::new();

        let model = match model.map(str::trim).filter(|value| !value.is_empty()) {
            None => base.model.clone(),
            Some(value) if is_known_image_model(value) => value.to_string(),
            Some(value) => {
                warnings.push(format!(
                    "{DEFAULT_MODEL_KEY} 的值「{value}」不在别名表里，已按 {} 处理",
                    base.model
                ));
                base.model.clone()
            }
        };

        let aspect_ratio = match ratio.map(str::trim).filter(|value| !value.is_empty()) {
            None => base.aspect_ratio.clone(),
            Some(value) if is_valid_ratio(value) => value.to_string(),
            Some(value) => {
                warnings.push(format!(
                    "{DEFAULT_RATIO_KEY} 的值「{value}」无法识别（应为 w:h，如 3:4），已按 {} 处理",
                    base.aspect_ratio
                ));
                base.aspect_ratio.clone()
            }
        };

        let image_size = match size.map(str::trim).filter(|value| !value.is_empty()) {
            None => base.image_size.clone(),
            Some(value) => match normalize_size(value) {
                Some(normalized) => normalized.to_string(),
                None => {
                    warnings.push(format!(
                        "{DEFAULT_SIZE_KEY} 的值「{value}」无法识别（应为 1K / 2K / 4K），已按 {} 处理",
                        base.image_size
                    ));
                    base.image_size.clone()
                }
            },
        };

        (
            Self {
                model,
                aspect_ratio,
                image_size,
            },
            warnings,
        )
    }

    /// 读进程环境（`.env` 由 `load_dot_env` 载入）→ 生效的兜底参数 + 告警。
    ///
    /// ⚠️ **不要**在 `prompt.rs` 里读文件：解析器只认环境，文件由调用方决定何时载入
    /// （GUI 启动载入、CLI 在只读命令之后载入、设置保存后 `reload_dot_env`）。
    pub fn from_env() -> (Self, Vec<String>) {
        let model = std::env::var(DEFAULT_MODEL_KEY).ok();
        let ratio = std::env::var(DEFAULT_RATIO_KEY).ok();
        let size = std::env::var(DEFAULT_SIZE_KEY).ok();
        Self::resolve(model.as_deref(), ratio.as_deref(), size.as_deref())
    }

    /// 校验用户在设置页填的三个值（**保存前**就拒绝非法值，不写进 `.env`）。
    ///
    /// 与 [`Self::resolve`] 的分工：`resolve` 是"读进来时的兜底"，本函数是"写出去时的守门"。
    /// 两者共用同一批校验函数（`is_known_image_model` / `is_valid_ratio` / `normalize_size`），
    /// 所以不可能出现"设置页收下、解析器不认"的组合。
    pub fn validated(model: &str, ratio: &str, size: &str) -> Result<Self, String> {
        let model = model.trim();
        if model.is_empty() {
            return Err("默认模型不能为空".to_string());
        }
        if !is_known_image_model(model) {
            return Err(format!(
                "默认模型「{model}」不在别名表里（可用 `--list-models` 查看可用别名）"
            ));
        }
        let ratio = ratio.trim();
        if !is_valid_ratio(ratio) {
            return Err(format!("默认比例「{ratio}」格式不对，应为 w:h（如 3:4）"));
        }
        let image_size = normalize_size(size.trim())
            .ok_or_else(|| format!("默认尺寸「{size}」必须是 1K / 2K / 4K 之一"))?;
        Ok(Self {
            model: model.to_string(),
            aspect_ratio: ratio.to_string(),
            image_size: image_size.to_string(),
        })
    }
}

/// 一条待出图任务（对应 TS `PromptTask`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptTask {
    /// 由**提示词文本**的 sha1 前 12 位决定（同文本重号加 `-2` / `-3` 后缀）。
    ///
    /// ⚠️ **只哈希文本**，不含 model / ratio / size / refs。改了这些参数**不会**换 id，
    /// 但也不会覆盖旧记录：同一 id 再投一次一律**新建**一条（`-2` / `-3`…），
    /// 旧图仍在（`intake::sync_declared`）。「参数变更检测」那套已经不存在了。
    pub id: String,
    pub prompt: String,
    pub model: String,
    pub aspect_ratio: String,
    pub image_size: String,
    /// 源文件里的行号（1 起），便于排错。
    pub line: u32,
    /// 本行 `refs` 声明的原始参考图输入（本机路径 / URL / `data:`），**相对 cwd**。
    /// 空 ⇒ 该行没有垫图，走文生图。
    pub ref_inputs: Option<Vec<String>>,
    /// 垫图的**本机文件路径**（真相）。发送前才临时上传成 CDN 地址。
    pub ref_files: Option<Vec<String>>,
    /// 工作流运行标识（`docs/plan/41`）。**只由 GUI 工作流执行器写入**；
    /// 手工 / inbox / HTTP 发起的任务为 `None`。唯一消费者是执行器按
    /// `(run_id, step_id)` 找到自己那一步；不参与 id、不进 `task_input_json`。
    pub run_id: Option<String>,
    /// 工作流步骤标识（模板里的 `step_id`）。与 `run_id` 同生同灭。
    pub step_id: Option<String>,
}

/// 解析结果（对应 TS `ParsedPrompts`）。
#[derive(Debug, Clone, Default)]
pub struct ParsedPrompts {
    pub tasks: Vec<PromptTask>,
    pub warnings: Vec<String>,
    /// 致命问题。调用方见到非空必须**终止启动**（不猜、不兜底）。
    pub errors: Vec<String>,
}

/// 解析选项（对应 TS `ParseOptions`）。
#[derive(Debug, Clone, Default)]
pub struct ParseOptions {
    /// 允许未知模型名。默认 `false`：未知模型会被当成**错误**并终止启动。
    ///
    /// 理由：未知别名在出图时会**静默退回默认模型**，几百条一起跑就是整批跑错。
    pub allow_unknown_model: bool,
}

/// 允许的字段。**新增字段必须同时更新 `README.md` 的「prompts.jsonl 格式」一节** ——
/// 那是契约的唯一真源（契约是「AI ↔ 工具」的接口，改了不写下来，AI 就会写错）。
const ALLOWED_KEYS: [&str; 5] = ["prompt", "model", "ratio", "size", "refs"];

/// `w:h`，w / h 各 1–3 位数字（等价 TS 的 `/^\d{1,3}:\d{1,3}$/`）。
///
/// 公开给 `engine::intake`：GUI 投喂走结构化字段，校验必须与解析文件**同一份**。
pub fn is_valid_ratio(value: &str) -> bool {
    let Some((width, height)) = value.split_once(':') else {
        return false;
    };
    let digits = |part: &str| {
        !part.is_empty() && part.len() <= 3 && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    digits(width) && digits(height)
}

/// 归一化尺寸档位（等价 TS 的 `/^(1K|2K|4K)$/i` + 大写归一）。
///
/// ⚠️ **2026-10-01：删掉 `720p`（与 TS 同步）。** 它是**高度**单位，而 `1K/2K/4K`
/// 是**宽度** —— 两种度量混在一起；上游对图片默认就是 `2K`。
/// 删前已核实 `fixtures/` 与 `state.jsonl` **无一处**用到它 ⇒ 不会让既有文件失效。
///
/// 三个档位全部大写，故归一化就是 `to_ascii_uppercase`（不再有小写特例）。
pub fn normalize_size(value: &str) -> Option<&'static str> {
    match value.to_ascii_uppercase().as_str() {
        "1K" => Some("1K"),
        "2K" => Some("2K"),
        "4K" => Some("4K"),
        _ => None,
    }
}

/// 提示词 id = `sha1(文本)` 十六进制前 12 位。
///
/// ⚠️ **必须是 sha1**：换成 sha256 会让全部 id 改变 ⇒ 已有 `state.jsonl` 全部失效
/// （断点续跑归零、整批重跑）。这是跨实现契约，不是安全选择。
pub fn prompt_hash(text: &str) -> String {
    let digest = Sha1::digest(text.as_bytes());
    hex::encode(digest)[..12].to_string()
}

/// 同文本第 `occurrence` 次出现时的 id（1 = 首个，2 = `-2` …）。
///
/// 公开给 `engine::intake`：GUI 投喂与文件解析必须产出**同一个** id，
/// 否则同一条提示词在两条路径上会变成两条记录。
pub fn prompt_id(hash: &str, occurrence: u32) -> String {
    if occurrence > 1 {
        format!("{hash}-{occurrence}")
    } else {
        hash.to_string()
    }
}

/// 未知模型告警（**失败可见**）。
///
/// 模型既不在 specs、别名表也未命中时，模型选择会**静默失效** ——
/// 无 `tool_config`、prompt 也无模型硬约束，上游按默认模型出图且不报错。
/// 打点让「选了模型但后端不认识」立刻暴露，而不是默默用错模型。
fn warn_unknown_model(model_id: &str, phase: &str) {
    eprintln!(
        "[lovart] 未知模型「{model_id}」（{phase}）：specs 未登记且 IMAGE/VIDEO 别名表均未命中，\
         本次不下发 tool_config 且 prompt 无模型硬约束，上游将按默认模型生成。\
         请核对 lovart::models 的别名表。"
    );
}

/// 构造最终 prompt（对应 TS `buildLovartPrompt`）。
///
/// - `CHAT` / 未知模型：不拼前缀、不包裹，直接透传原文；
/// - `IMAGE`/`VIDEO`：前缀（图片只给 `resolution` 档位，比例经 `extra_params` 传）
///   + 生成指令句（内嵌 `using the {model} model` 硬约束）+ `<user_prompt>` 包裹的原文。
///
/// ⚠️ **尺寸只传档位标签，不传具体像素**：像素会被上游当硬约束，
/// 长边算大后超出免费额度会触发 `pending_confirmation`（需人工批准才扣积分）。
///
/// ⚠️ **同一件事只说一遍**（2026-10-01）：质量模型原先会同时发中文指令句与英文指令句，
/// 内容完全重复。现在只有英文那一句 —— 理由见 `tests/lovart_prompt.test.ts`。
pub fn build_lovart_prompt(
    model_id: &str,
    user_prompt: &str,
    size: Option<&str>,
    has_refs: bool,
    extra_params: &[String],
) -> String {
    let spec = model_spec(model_id);
    let Some(category) = spec.map(|spec| spec.category) else {
        warn_unknown_model(model_id, "prompt 路");
        return user_prompt.to_string();
    };
    // CHAT：透传原文，不拼前缀不包裹（对齐上游 chat 路径）。
    if category == Category::Chat {
        return user_prompt.to_string();
    }

    // 可读模型名：质量模型走派生表（base 去后缀）；否则查 `PROMPT_MODEL_NAMES`；
    // 都没有则回退 model 原串（对齐上游兜底行为，**不是** specs.readable_name）。
    let quality = quality_model(model_id);
    let model_name = quality
        .map(|(base, _)| base)
        .or_else(|| prompt_model_name(model_id))
        .unwrap_or(model_id);
    let model_clause = if model_name.is_empty() {
        String::new()
    } else {
        format!(" using the {model_name} model")
    };
    let quality_suffix = quality
        .map(|(_, quality)| format!(", quality {quality}"))
        .unwrap_or_default();

    // 尺寸/参数前缀：**只传档位标签 + 比例，不传具体像素**。
    let mut parts: Vec<String> = Vec::new();
    if category == Category::Image {
        if let Some(size) = size {
            if !size.is_empty() {
                parts.push(format!("resolution: {size}"));
            }
        }
    }
    for param in extra_params {
        // ⚠️ 必须先 trim 再判空：`"  "` 是有效字符串，直接 push 会拼出双逗号。
        let trimmed = param.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_string());
        }
    }
    let prefix = parts.join(", ");

    let instr = match category {
        Category::Image => {
            // 注意：不能写 "Use reference and edit"，那会引导上游走 edit_media（改图）。
            let head = if has_refs {
                "Reference image attached. "
            } else {
                ""
            };
            format!("{head}Generate exactly ONE image{model_clause}{quality_suffix}.")
        }
        Category::Video => format!("Generate exactly ONE video{model_clause}."),
        Category::Chat => String::new(),
    };
    let head = match (prefix.is_empty(), instr.is_empty()) {
        (false, false) => format!("{prefix}\n{instr}"),
        (false, true) => prefix,
        (true, false) => instr,
        (true, true) => String::new(),
    };

    // 原文用 `<user_prompt>` 包裹并追加「原样使用」指令：
    // 让上游 Agent 明确知晓这是原文，须严格透传，不做改写或润色。
    let wrapped = format!(
        "<user_prompt>\n{user_prompt}\n</user_prompt>\n以上为用户提示词原文，直接使用，请勿修改"
    );
    if head.is_empty() {
        wrapped
    } else {
        format!("{head}\n{wrapped}")
    }
}

/// 按模型规格构造结构化路 `tool_config`（prompt_only 模型返回 `None`）。
pub fn build_lovart_tool_config(model_id: &str) -> Option<Value> {
    let spec = model_spec(model_id);
    // CHAT 不下发 —— 上游 `prefer_tool_categories` 的**值域只有 IMAGE / VIDEO**。
    if spec.is_some_and(|spec| spec.category == Category::Chat) {
        return None;
    }
    if let Some(spec) = spec {
        return resolve_prefer_models(model_id, spec.category)
            .map(|tool| tool_config_value(spec.category, tool));
    }
    // 未登记（别名变体、大小写/下划线差异）：两个 category 各试一遍，命中即下发。
    if let Some(tool) = resolve_prefer_models(model_id, Category::Image) {
        return Some(tool_config_value(Category::Image, tool));
    }
    if let Some(tool) = resolve_prefer_models(model_id, Category::Video) {
        return Some(tool_config_value(Category::Video, tool));
    }
    warn_unknown_model(model_id, "结构化路 tool_config");
    None
}

fn tool_config_value(category: Category, tool: &str) -> Value {
    let mut inner = Map::new();
    inner.insert(
        category.as_str().to_string(),
        Value::Array(vec![Value::String(tool.to_string())]),
    );
    let mut outer = Map::new();
    outer.insert(
        "prefer_tool_categories".to_string(),
        Value::Object(inner),
    );
    Value::Object(outer)
}

/// 解析 `prompts.jsonl`（对应 TS `parsePrompts`）。
pub fn parse_prompts(
    text: &str,
    defaults: &PromptDefaults,
    options: &ParseOptions,
) -> ParsedPrompts {
    let mut tasks: Vec<PromptTask> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    // 同哈希出现次数 → id 后缀（`-2` / `-3` …）
    let mut seen: std::collections::BTreeMap<String, u32> = std::collections::BTreeMap::new();

    for (index, line) in text.split('\n').enumerate() {
        let line_no = index + 1;
        let raw = line.trim();
        if raw.is_empty() {
            continue;
        }

        let parsed: Value = match serde_json::from_str(raw) {
            Ok(value) => value,
            Err(error) => {
                errors.push(format!("第 {line_no} 行：不是合法 JSON —— {error}"));
                continue;
            }
        };
        let Value::Object(object) = &parsed else {
            errors.push(format!("第 {line_no} 行：必须是 JSON 对象（一行一条）"));
            continue;
        };

        // ⚠️ 未知字段只**报错**，不 `continue` —— 这一行仍会产出任务。
        //    与 TS 同行为；不影响安全：调用方见到任何 errors 都会终止启动。
        //    （字段遍历顺序：TS 是插入序，Rust 的 `serde_json::Map` 是字典序 ——
        //     只影响 errors 的排列，不影响集合。errors 不参与状态对账。）
        for key in object.keys() {
            if !ALLOWED_KEYS.contains(&key.as_str()) {
                errors.push(format!(
                    "第 {line_no} 行：未知字段「{key}」；可用：prompt / model / ratio / size / refs"
                ));
            }
        }

        let Some(raw_prompt) = object.get("prompt").and_then(Value::as_str) else {
            errors.push(format!("第 {line_no} 行：prompt 必填，且必须是非空字符串"));
            continue;
        };
        if raw_prompt.trim().is_empty() {
            errors.push(format!("第 {line_no} 行：prompt 必填，且必须是非空字符串"));
            continue;
        }
        let prompt_text = raw_prompt.trim().to_string();

        let mut model = defaults.model.clone();
        if let Some(value) = object.get("model") {
            match value.as_str() {
                None => errors.push(format!("第 {line_no} 行：model 必须是非空字符串")),
                Some(text) if text.trim().is_empty() => {
                    errors.push(format!("第 {line_no} 行：model 必须是非空字符串"))
                }
                Some(text) => {
                    let value = text.trim().to_string();
                    if !is_known_image_model(&value) {
                        let message = format!(
                            "第 {line_no} 行：模型「{value}」不在别名表里，出图时会静默退回默认模型（{}）",
                            defaults.model
                        );
                        if options.allow_unknown_model {
                            warnings.push(message);
                        } else {
                            errors.push(message);
                        }
                    }
                    model = value;
                }
            }
        }

        let mut aspect_ratio = defaults.aspect_ratio.clone();
        if let Some(value) = object.get("ratio") {
            match value.as_str() {
                Some(text) if is_valid_ratio(text.trim()) => {
                    aspect_ratio = text.trim().to_string();
                }
                _ => errors.push(format!(
                    "第 {line_no} 行：ratio 必须是 \"w:h\" 形式，收到 {value}"
                )),
            }
        }

        let mut image_size = defaults.image_size.clone();
        if let Some(value) = object.get("size") {
            let normalized = value.as_str().and_then(|text| normalize_size(text.trim()));
            match normalized {
                Some(size) => image_size = size.to_string(),
                None => errors.push(format!(
                    "第 {line_no} 行：size 必须是 \"1K\" / \"2K\" / \"4K\" 之一，收到 {value}"
                )),
            }
        }

        let mut ref_inputs: Option<Vec<String>> = None;
        if let Some(value) = object.get("refs") {
            match value.as_array() {
                None => errors.push(format!("第 {line_no} 行：refs 必须是非空字符串数组")),
                Some(items) if items.is_empty() => {
                    errors.push(format!("第 {line_no} 行：refs 必须是非空字符串数组"))
                }
                Some(items) => {
                    let mut collected: Vec<String> = Vec::with_capacity(items.len());
                    let mut invalid = false;
                    for item in items {
                        match item.as_str() {
                            Some(text) if !text.trim().is_empty() => {
                                collected.push(text.trim().to_string())
                            }
                            _ => invalid = true,
                        }
                    }
                    if invalid {
                        errors.push(format!("第 {line_no} 行：refs 的元素必须是非空字符串"));
                    } else {
                        ref_inputs = Some(collected);
                    }
                }
            }
        }

        // id 用提示词内容哈希，改文件顺序或增删行不会打乱已有进度。
        // ⚠️ 只哈希文本，不含 model/ratio/size/refs —— 但改了这些也不会「沿用旧产物」：
        //    同一 id 再投一次一律新建（`-2` / `-3`…），旧图仍在。
        let hash = prompt_hash(&prompt_text);
        let occurrence = seen.entry(hash.clone()).or_insert(0);
        *occurrence += 1;
        let id = prompt_id(&hash, *occurrence);

        tasks.push(PromptTask {
            id,
            prompt: prompt_text,
            model,
            aspect_ratio,
            image_size,
            line: line_no as u32,
            ref_inputs,
            // 参考图（本机路径）由启动阶段解析，解析器不碰网络。
            ref_files: None,
            // 文件解析出来的任务不属于任何工作流运行。
            run_id: None,
            step_id: None,
        });
    }

    ParsedPrompts {
        tasks,
        warnings,
        errors,
    }
}
