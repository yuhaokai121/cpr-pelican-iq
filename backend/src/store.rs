//! 插件私有状态：设置、手动检测队列、各账号检测摘要与生成的 HTML
//!
//! 摘要集中在一条记录里，页面轮询一次即可拿到全部卡片；HTML 体积大，按账号单独存放、按需读取。
//! 摘要只由维护轮次写入，页面只写设置与队列，避免两边争用同一条记录

use crate::host::{state_get, state_put};
use gateway_plugin_sdk::{ErrorCode, PluginFault, client::HostClient};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::BTreeMap;

pub const SETTINGS_NS: &str = "settings";
pub const SETTINGS_KEY: &str = "settings";
pub const QUEUE_KEY: &str = "queue";
pub const SUMMARY_NS: &str = "summary";
pub const SUMMARY_KEY: &str = "all";
pub const HTML_NS: &str = "html";

/// 单条 HTML 记录上限略小于清单里的 128 KiB，给 JSON 转义留余量
pub const MAX_HTML_BYTES: usize = 100 * 1024;

pub const DEFAULT_PROMPT: &str = "创建一个 HTML 页面，内容是用 SVG 绘制一个鹈鹕骑自行车的 2D 动画。";

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    pub interval_minutes: u32,
    pub client_key_id: String,
    pub model: String,
    /// 空字符串表示沿用模型默认推理强度
    pub reasoning_effort: String,
    pub concurrency: u32,
    pub prompt: String,
    /// 单个检测的最长等待秒数
    pub timeout_seconds: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_minutes: 60,
            client_key_id: String::new(),
            model: "gpt-5.4".to_owned(),
            reasoning_effort: String::new(),
            concurrency: 2,
            prompt: DEFAULT_PROMPT.to_owned(),
            timeout_seconds: 300,
        }
    }
}

impl Settings {
    /// 把页面提交的值约束到可运行的范围内
    pub fn normalized(mut self) -> Result<Self, String> {
        self.client_key_id = self.client_key_id.trim().to_owned();
        self.model = self.model.trim().to_owned();
        self.reasoning_effort = self.reasoning_effort.trim().to_owned();
        if !matches!(
            self.reasoning_effort.as_str(),
            "" | "minimal" | "low" | "medium" | "high" | "xhigh"
        ) {
            return Err("推理强度无效".to_owned());
        }
        if self.interval_minutes == 0 || self.interval_minutes > 7 * 24 * 60 {
            return Err("检测间隔需在 1 分钟到 7 天之间".to_owned());
        }
        if self.concurrency == 0 || self.concurrency > 8 {
            return Err("并发数需在 1 到 8 之间".to_owned());
        }
        if self.timeout_seconds < 30 || self.timeout_seconds > 600 {
            return Err("单次超时需在 30 到 600 秒之间".to_owned());
        }
        if self.prompt.trim().is_empty() || self.prompt.len() > 8 * 1024 {
            return Err("题目不能为空且不超过 8 KiB".to_owned());
        }
        if self.enabled && (self.client_key_id.is_empty() || self.model.is_empty()) {
            return Err("启用定时检测前需选择 Key 和模型".to_owned());
        }
        if self.model.len() > 256 || self.client_key_id.len() > 256 {
            return Err("Key 或模型名称过长".to_owned());
        }
        Ok(self)
    }
}

/// 页面请求的手动检测；维护轮次读取后合并进摘要并清空
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Queue {
    pub all: bool,
    pub account_ids: Vec<String>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Idle,
    Queued,
    Running,
    Success,
    Failed,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Checks {
    pub svg: bool,
    pub animation: bool,
    pub wheels: bool,
    pub pelican: bool,
    pub complete: bool,
    pub substantial: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    pub account_id: String,
    pub name: String,
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub authentication_kind: String,
    pub status: Status,
    /// 已被手动加入队列，下一轮优先检测
    pub forced: bool,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub runs: u64,
    pub successes: u64,
    pub last_success_at: Option<i64>,
    /// 0～3 星
    pub score: Option<u8>,
    pub checks: Option<Checks>,
    pub model: Option<String>,
    pub output_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub finish_reason: Option<String>,
    pub html_bytes: Option<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
    pub entries: BTreeMap<String, Entry>,
    pub last_round_at: Option<i64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlRecord {
    pub html: String,
    pub finished_at: i64,
}

/// 读取 JSON 记录；不存在或格式不符时返回默认值，同时带回版本供 CAS 写入
pub async fn load<T: DeserializeOwned + Default>(
    host: &HostClient,
    namespace: &str,
    key: &str,
) -> Result<(T, Option<u64>), PluginFault> {
    let result = state_get(host, namespace, key).await?;
    Ok(match result.record {
        Some(record) => (
            serde_json::from_value(record.value).unwrap_or_default(),
            Some(record.version),
        ),
        None => (T::default(), None),
    })
}

pub async fn save<T: Serialize>(
    host: &HostClient,
    namespace: &str,
    key: &str,
    value: &T,
    expected_version: Option<u64>,
) -> Result<u64, PluginFault> {
    let value = serde_json::to_value(value)
        .map_err(|_| PluginFault::new(ErrorCode::Fault, "状态编码失败"))?;
    Ok(state_put(host, namespace, key, value, expected_version)
        .await?
        .version)
}

/// 读-改-写，遇到并发冲突时重读重试；只用于小记录
pub async fn update<T, F>(
    host: &HostClient,
    namespace: &str,
    key: &str,
    mut change: F,
) -> Result<T, PluginFault>
where
    T: Serialize + DeserializeOwned + Default,
    F: FnMut(&mut T),
{
    let mut attempts = 0;
    loop {
        let (mut value, version) = load::<T>(host, namespace, key).await?;
        change(&mut value);
        match save(host, namespace, key, &value, version).await {
            Ok(_) => return Ok(value),
            Err(fault) if fault.code == ErrorCode::Conflict && attempts < 4 => attempts += 1,
            Err(fault) => return Err(fault),
        }
    }
}

/// 保存一次检测生成的 HTML；超过单条上限时截断，页面仍能看到开头部分
pub async fn save_html(
    host: &HostClient,
    account_id: &str,
    html: &str,
    finished_at: i64,
) -> Result<(), PluginFault> {
    let mut end = html.len().min(MAX_HTML_BYTES);
    while !html.is_char_boundary(end) {
        end -= 1;
    }
    let record = HtmlRecord {
        html: html[..end].to_owned(),
        finished_at,
    };
    let (_, version) = load::<serde_json::Value>(host, HTML_NS, account_id).await?;
    save(host, HTML_NS, account_id, &record, version)
        .await
        .map(|_| ())
}
