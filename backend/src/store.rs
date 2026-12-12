//! 插件私有状态：设置、手动检测队列、各账号检测摘要与生成的 HTML
//!
//! 摘要集中在一条记录里，页面轮询一次即可拿到全部卡片；HTML 体积大，按账号单独存放、按需读取。
//! 摘要只由维护轮次写入，页面只写设置与队列，避免两边争用同一条记录

use crate::host::{state_delete, state_get, state_put};
use gateway_plugin_sdk::{ErrorCode, PluginFault, client::HostClient};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::BTreeMap;

pub const SETTINGS_NS: &str = "settings";
pub const SETTINGS_KEY: &str = "settings";
pub const QUEUE_KEY: &str = "queue";
pub const SUMMARY_NS: &str = "summary";
pub const SUMMARY_KEY: &str = "all";
pub const HTML_NS: &str = "html";
/// 每个账号的检测历史索引，键为账号 ID
pub const HISTORY_NS: &str = "history";
/// 每次成功检测生成的 HTML，键为 `账号 ID:完成时间`
pub const RUNS_NS: &str = "runs";

pub const DEFAULT_HISTORY_LIMIT: u32 = 30;
pub const MAX_HISTORY_LIMIT: u32 = 200;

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
    /// 每个账号保留的历史检测次数
    pub history_limit: u32,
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
            history_limit: DEFAULT_HISTORY_LIMIT,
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
        if self.history_limit == 0 || self.history_limit > MAX_HISTORY_LIMIT {
            return Err(format!("保留历史需在 1 到 {MAX_HISTORY_LIMIT} 次之间"));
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

/// 一次检测的结果摘要；成功时 HTML 另存于 `runs` 命名空间
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunMeta {
    pub finished_at: i64,
    pub started_at: i64,
    pub duration_ms: i64,
    pub success: bool,
    /// 0～3 星
    pub score: Option<u8>,
    pub checks: Option<Checks>,
    pub model: Option<String>,
    pub output_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub finish_reason: Option<String>,
    pub html_bytes: Option<u64>,
    /// HTML 仍保存着，可按完成时间读取
    pub has_html: bool,
    pub error: Option<String>,
}

/// 单个账号的检测历史，按完成时间从旧到新排列
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct History {
    pub runs: Vec<RunMeta>,
}

pub fn run_key(account_id: &str, finished_at: i64) -> String {
    format!("{account_id}:{finished_at}")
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

/// 超过单条上限时截断，页面仍能看到开头部分
fn clip(html: &str) -> &str {
    let mut end = html.len().min(MAX_HTML_BYTES);
    while !html.is_char_boundary(end) {
        end -= 1;
    }
    &html[..end]
}

/// 保存账号最近一次生成的 HTML，供卡片缩略图使用
pub async fn save_html(
    host: &HostClient,
    account_id: &str,
    html: &str,
    finished_at: i64,
) -> Result<(), PluginFault> {
    let record = HtmlRecord {
        html: clip(html).to_owned(),
        finished_at,
    };
    let (_, version) = load::<serde_json::Value>(host, HTML_NS, account_id).await?;
    save(host, HTML_NS, account_id, &record, version)
        .await
        .map(|_| ())
}

/// 删除一条记录；不存在或已被并发修改时视为完成
pub async fn delete(host: &HostClient, namespace: &str, key: &str) -> Result<(), PluginFault> {
    let Some(record) = state_get(host, namespace, key).await?.record else {
        return Ok(());
    };
    match state_delete(host, namespace, key, record.version).await {
        Ok(_) => Ok(()),
        Err(fault) if fault.code == ErrorCode::Conflict => Ok(()),
        Err(fault) => Err(fault),
    }
}

/// 追加一次检测到账号历史；成功时另存 HTML。
/// 超出保留次数时删除最旧的记录；存储空间已满时先腾出该账号最旧的 HTML 再重试
pub async fn record_run(
    host: &HostClient,
    account_id: &str,
    mut meta: RunMeta,
    html: Option<&str>,
    limit: u32,
) -> Result<(), PluginFault> {
    let mut html_fault = None;
    if let Some(html) = html {
        match save_run_html(host, account_id, html, meta.finished_at).await {
            Ok(()) => meta.has_html = true,
            Err(fault) => html_fault = Some(fault),
        }
    }

    let limit = usize::try_from(limit.clamp(1, MAX_HISTORY_LIMIT)).unwrap_or(1);
    let mut evicted = Vec::new();
    update::<History, _>(host, HISTORY_NS, account_id, |history| {
        evicted.clear();
        history.runs.retain(|run| run.finished_at != meta.finished_at);
        history.runs.push(meta.clone());
        history.runs.sort_by_key(|run| run.finished_at);
        let excess = history.runs.len().saturating_sub(limit);
        evicted.extend(
            history
                .runs
                .drain(..excess)
                .filter(|run| run.has_html)
                .map(|run| run.finished_at),
        );
    })
    .await?;
    for finished_at in evicted {
        let _ = delete(host, RUNS_NS, &run_key(account_id, finished_at)).await;
    }
    html_fault.map_or(Ok(()), Err)
}

async fn save_run_html(
    host: &HostClient,
    account_id: &str,
    html: &str,
    finished_at: i64,
) -> Result<(), PluginFault> {
    let key = run_key(account_id, finished_at);
    let record = HtmlRecord {
        html: clip(html).to_owned(),
        finished_at,
    };
    let mut attempts = 0;
    loop {
        match save(host, RUNS_NS, &key, &record, None).await {
            Ok(_) => return Ok(()),
            Err(fault) if fault.code == ErrorCode::Capacity && attempts < 5 => {
                attempts += 1;
                if !evict_oldest_html(host, account_id).await? {
                    return Err(fault);
                }
            }
            Err(fault) => return Err(fault),
        }
    }
}

/// 删除账号最旧的一份历史 HTML，摘要保留；没有可删的返回 false
async fn evict_oldest_html(host: &HostClient, account_id: &str) -> Result<bool, PluginFault> {
    let mut target = None;
    update::<History, _>(host, HISTORY_NS, account_id, |history| {
        target = history.runs.iter_mut().find(|run| run.has_html).map(|run| {
            run.has_html = false;
            run.finished_at
        });
    })
    .await?;
    match target {
        Some(finished_at) => {
            delete(host, RUNS_NS, &run_key(account_id, finished_at)).await?;
            Ok(true)
        }
        None => Ok(false),
    }
}
