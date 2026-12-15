//! 插件私有状态：设置、手动队列、活跃度、自建资源、卡片摘要（分片）、检测历史与模型输出
//!
//! 卡片摘要按账号 ID 分到 8 个分片（`summary/s0`～`s7`），单条记录上限 256 KiB，合计约可容纳 1500 个账号；
//! 页面轮询一次读 8 条即可拿到全部卡片。模型输出体积大，按「账号 ID:完成时间」单独存放、按需读取。

use crate::host::{state_delete, state_get, state_put};
use gateway_plugin_sdk::{ErrorCode, PluginFault, client::HostClient};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::BTreeMap;
use tokio::sync::Mutex;

pub const SETTINGS_NS: &str = "settings";
pub const SETTINGS_KEY: &str = "settings";
pub const QUEUE_KEY: &str = "queue";
pub const ACTIVITY_KEY: &str = "activity";
pub const PROVISION_KEY: &str = "provision";
pub const ROUND_KEY: &str = "round";
pub const REPLAY_KEY: &str = "replay";
pub const SUMMARY_NS: &str = "summary";
/// 每个账号的检测历史索引，键为账号 ID
pub const HISTORY_NS: &str = "history";
/// 每次检测的模型输出（鹈鹕题是 HTML，糖果题是解答原文），键为 `账号 ID:完成时间`
pub const RUNS_NS: &str = "runs";
/// 0.1.x 版本「最近一次」输出，只读兼容
pub const HTML_NS: &str = "html";

pub const SHARDS: usize = 8;
pub const DEFAULT_HISTORY_LIMIT: u32 = 30;
pub const MAX_HISTORY_LIMIT: u32 = 200;
/// 每个账号保留输出原文的最近次数；更早的只保留摘要
pub const KEEP_OUTPUTS: usize = 6;
/// 单条输出上限略小于清单里的 128 KiB，给 JSON 转义留余量
pub const MAX_HTML_BYTES: usize = 100 * 1024;
pub const CANDY_RECENT: usize = 8;

pub const DEFAULT_PROMPT: &str = "创建一个 HTML 页面，内容是用 SVG 绘制一个鹈鹕骑自行车的 2D 动画。";

pub const DEFAULT_CANDY_PROMPT: &str = "在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。\
现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？\
（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）\n\n\
|        | 苹果味 | 桃子味 | 西瓜味 |\n\
|--------|--------|--------|--------|\n\
| 圆形   | 7      | 9      | 8      |\n\
| 五角星形 | 7      | 6      | 4      |\n\n\
请写出推理过程，最后单独一行只写「最终答案：N」（N 为阿拉伯数字）。";

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

// ---------------------------------------------------------------- 设置

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// 定时检测总开关；关闭时只执行手动触发的检测
    pub enabled: bool,
    /// 执行 Key；留空使用插件自动创建的专用 Key（只绑定插件自建的「智商检测」分组）
    pub client_key_id: String,
    pub model: String,
    /// 鹈鹕题推理强度，空字符串表示模型默认
    pub reasoning_effort: String,
    /// 糖果题推理强度，空字符串表示模型默认
    pub candy_reasoning_effort: String,
    /// 同时检测几个账号
    pub concurrency: u32,
    /// 鹈鹕题单次最长等待秒数
    pub timeout_seconds: u32,
    /// 糖果题单次最长等待秒数
    pub candy_timeout_seconds: u32,
    /// 每个账号保留的历史检测次数（摘要）
    pub history_limit: u32,
    pub prompt: String,
    pub candy_prompt: String,
    /// 糖果题正确答案
    pub candy_answer: String,
    /// 多少分钟内有客户请求算「在用」
    pub active_window_minutes: u32,
    /// 在用账号多久画一次鹈鹕（分钟，0 = 不测）
    pub active_pelican_minutes: u32,
    /// 空闲账号多久做一次糖果题（分钟，0 = 不测）
    pub idle_candy_minutes: u32,
    /// 空闲账号多久画一次鹈鹕（分钟，0 = 不测）
    pub idle_pelican_minutes: u32,
    /// 临时故障（上游过载、超时、5xx）后多久重试（分钟）
    pub retry_minutes: u32,
    /// 页面同时实时播放的动画数（0 = 只看静态图）
    pub live_previews: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            // 新装默认不跑定时检测：单个账号手动测通后再打开（每次检测都消耗账号额度）
            enabled: false,
            client_key_id: String::new(),
            model: String::new(),
            reasoning_effort: String::new(),
            candy_reasoning_effort: String::new(),
            concurrency: 2,
            timeout_seconds: 420,
            candy_timeout_seconds: 300,
            history_limit: DEFAULT_HISTORY_LIMIT,
            prompt: DEFAULT_PROMPT.to_owned(),
            candy_prompt: DEFAULT_CANDY_PROMPT.to_owned(),
            candy_answer: "21".to_owned(),
            active_window_minutes: 10,
            active_pelican_minutes: 5,
            idle_candy_minutes: 60,
            idle_pelican_minutes: 0,
            retry_minutes: 3,
            live_previews: 12,
        }
    }
}

const EFFORTS: [&str; 7] = ["", "none", "minimal", "low", "medium", "high", "xhigh"];

impl Settings {
    /// 把页面提交的值约束到可运行的范围内
    pub fn normalized(mut self) -> Result<Self, String> {
        self.client_key_id = self.client_key_id.trim().to_owned();
        self.model = self.model.trim().to_owned();
        self.reasoning_effort = self.reasoning_effort.trim().to_owned();
        self.candy_reasoning_effort = self.candy_reasoning_effort.trim().to_owned();
        self.candy_answer = self.candy_answer.trim().to_owned();
        if !EFFORTS.contains(&self.reasoning_effort.as_str())
            || !EFFORTS.contains(&self.candy_reasoning_effort.as_str())
        {
            return Err("推理强度无效".to_owned());
        }
        if self.concurrency == 0 || self.concurrency > 8 {
            return Err("并发数需在 1 到 8 之间".to_owned());
        }
        if !(60..=1200).contains(&self.timeout_seconds) || !(30..=900).contains(&self.candy_timeout_seconds) {
            return Err("超时：鹈鹕题 60～1200 秒，糖果题 30～900 秒".to_owned());
        }
        if self.history_limit == 0 || self.history_limit > MAX_HISTORY_LIMIT {
            return Err(format!("保留历史需在 1 到 {MAX_HISTORY_LIMIT} 次之间"));
        }
        if self.prompt.trim().is_empty() || self.prompt.len() > 8 * 1024 {
            return Err("鹈鹕题目不能为空且不超过 8 KiB".to_owned());
        }
        if self.candy_prompt.trim().is_empty() || self.candy_prompt.len() > 8 * 1024 {
            return Err("糖果题目不能为空且不超过 8 KiB".to_owned());
        }
        if self.candy_answer.is_empty() || self.candy_answer.len() > 32 {
            return Err("糖果题答案不能为空".to_owned());
        }
        let week = 7 * 24 * 60;
        if self.active_window_minutes == 0 || self.active_window_minutes > 24 * 60 {
            return Err("「在用」判定窗口需在 1 分钟到 1 天之间".to_owned());
        }
        for (value, name) in [
            (self.active_pelican_minutes, "在用账号鹈鹕题间隔"),
            (self.idle_candy_minutes, "空闲账号糖果题间隔"),
            (self.idle_pelican_minutes, "空闲账号鹈鹕题间隔"),
        ] {
            if value > week {
                return Err(format!("{name}不能超过 7 天"));
            }
        }
        if self.retry_minutes == 0 || self.retry_minutes > 24 * 60 {
            return Err("失败重试间隔需在 1 分钟到 1 天之间".to_owned());
        }
        if self.live_previews > 60 {
            return Err("同时播放的动画最多 60 个".to_owned());
        }
        if self.model.len() > 256 || self.client_key_id.len() > 256 {
            return Err("Key 或模型名称过长".to_owned());
        }
        Ok(self)
    }

    pub fn timeout(&self, kind: Kind) -> std::time::Duration {
        std::time::Duration::from_secs(u64::from(match kind {
            Kind::Pelican => self.timeout_seconds,
            Kind::Candy => self.candy_timeout_seconds,
        }))
    }
}

// ---------------------------------------------------------------- 队列、活跃度、自建资源、轮次

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    #[default]
    Pelican,
    Candy,
}

/// 手动检测请求的题型；`auto` 按账号是否在用选择
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Requested {
    #[default]
    Auto,
    Pelican,
    Candy,
}

/// 页面请求的手动检测；维护轮次读取后合并进摘要并清空
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Queue {
    pub all: Option<Requested>,
    pub items: BTreeMap<String, Requested>,
}

impl Queue {
    pub fn is_empty(&self) -> bool {
        self.all.is_none() && self.items.is_empty()
    }
}

/// 每个账号最近一次「客户」请求完成时间（不含本插件的检测请求）
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Activity {
    pub accounts: BTreeMap<String, i64>,
}

/// 插件自动创建的分组与 Key
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Provision {
    pub group_id: String,
    pub key_id: String,
    pub key_name: String,
    pub synced_at: i64,
    pub error: Option<String>,
}

/// 最近一轮维护的情况，供页面展示
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Round {
    pub last_round_at: Option<i64>,
    pub native_ok: bool,
    pub note: Option<String>,
}

// ---------------------------------------------------------------- 卡片摘要

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Idle,
    Queued,
    Running,
    Success,
    Failed,
}

/// 失败分类：只有 `other` 算作异常；`unavailable` 表示账号本身暂不可用（额度用完、限额暂停、限流等）
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    #[default]
    Other,
    Transient,
    Timeout,
    Unavailable,
    Auth,
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Checks {
    pub svg: bool,
    pub animation: bool,
    pub wheels: bool,
    pub pelican: bool,
    pub complete: bool,
    pub substantial: bool,
    /// 车轮转动方式正常（没有按画布原点旋转、没有单独平移飞走）
    pub motion: bool,
}

/// 页面里实际播放动画后测得的结果
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Visual {
    pub checked_at: i64,
    /// 找到的车轮数（0～2）
    pub wheels_found: u8,
    pub wheels_detached: bool,
    /// 画面完全不动
    pub static_scene: bool,
    /// 两个车轮中心距离的最大相对变化
    pub drift: Option<f64>,
    /// 车轮跑出画面的采样比例
    pub offscreen: Option<f64>,
    pub note: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PelicanResult {
    pub finished_at: i64,
    pub duration_ms: i64,
    /// 0～3 星（已叠加页面复核）
    pub score: u8,
    /// 只按源码判定的星级
    pub static_score: u8,
    pub checks: Checks,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visual: Option<Visual>,
    pub scripted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_bytes: Option<u64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CandyResult {
    pub finished_at: i64,
    pub duration_ms: i64,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct CandyMark {
    pub at: i64,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

/// 网关原生的账号状态与额度窗口（来自后台账号列表），用于跳过不可用账号并在卡片上展示
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Native {
    /// normal / quota_paused / quota_exhausted / rate_limited / disabled / error
    pub status: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub windows: Vec<NativeWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<String>,
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct NativeWindow {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u8>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    pub account_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    pub authentication_kind: String,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_kind: Option<Kind>,
    /// 已被手动加入队列，下一轮优先检测
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forced: Option<Requested>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_kind: Option<Kind>,
    pub runs: u64,
    pub successes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pelican_started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candy_started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pelican: Option<PelicanResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candy: Option<CandyResult>,
    /// 最近几次糖果题，旧 → 新
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub candy_recent: Vec<CandyMark>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ErrorKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_kind: Option<Kind>,
    pub retries: u8,
    /// 定时检测跳过这个账号的原因（额度用完、限额暂停等）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    /// 综合判定 0～3 星（None = 还没有结果）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grade: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grade_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native: Option<Native>,
}

/// 糖果题最近两次都没答对才算降智；只错一次算疑似，并安排复测
pub fn candy_grade(entry: &Entry) -> Option<u8> {
    let last = entry.candy_recent.last()?;
    if last.passed {
        return Some(3);
    }
    let failed_twice = entry.candy_recent.len() >= 2
        && !entry.candy_recent[entry.candy_recent.len() - 2].passed;
    Some(if failed_twice { 0 } else { 1 })
}

pub fn candy_needs_confirm(entry: &Entry) -> bool {
    candy_grade(entry) == Some(1)
}

/// 综合两种题的最近结果：取较差的一个；只有一种时用它
pub fn refresh_grade(entry: &mut Entry) {
    let pelican = entry.pelican.as_ref().map(|result| result.score);
    let candy = candy_grade(entry);
    let (grade, reason) = match (pelican, candy) {
        (None, None) => (None, None),
        (Some(p), None) => (Some(p), Some("鹈鹕题".to_owned())),
        (None, Some(c)) => (Some(c), Some("糖果题".to_owned())),
        (Some(p), Some(c)) => {
            let pelican_newer = entry.pelican.as_ref().map_or(0, |r| r.finished_at)
                >= entry.candy.as_ref().map_or(0, |r| r.finished_at);
            if p < c || (p == c && pelican_newer) {
                (Some(p), Some("鹈鹕题".to_owned()))
            } else {
                (Some(c), Some("糖果题".to_owned()))
            }
        }
    };
    entry.grade = grade;
    entry.grade_reason = reason;
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Shard {
    pub entries: BTreeMap<String, Entry>,
}

pub fn shard_of(account_id: &str) -> usize {
    // FNV-1a：稳定、与平台无关
    let mut hash: u32 = 0x811c_9dc5;
    for byte in account_id.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    (hash as usize) % SHARDS
}

pub fn shard_key(index: usize) -> String {
    format!("s{index}")
}

/// 读设置。0.1.x 只有一个 `intervalMinutes`：升级后沿用它，在用账号的鹈鹕题和空闲账号的糖果题都按这个间隔，
/// 检测量和升级前相当；在页面保存一次后换成新字段
pub async fn load_settings(host: &HostClient) -> Result<(Settings, Option<u64>), PluginFault> {
    let (value, version) = load::<serde_json::Value>(host, SETTINGS_NS, SETTINGS_KEY).await?;
    Ok((settings_from(value), version))
}

pub fn settings_from(value: serde_json::Value) -> Settings {
    let legacy = value
        .get("intervalMinutes")
        .and_then(serde_json::Value::as_u64)
        .filter(|_| value.get("activePelicanMinutes").is_none())
        .and_then(|minutes| u32::try_from(minutes).ok())
        .filter(|minutes| (1..=7 * 24 * 60).contains(minutes));
    let mut settings: Settings = if value.is_object() {
        serde_json::from_value(value).unwrap_or_default()
    } else {
        Settings::default()
    };
    if let Some(minutes) = legacy {
        settings.active_pelican_minutes = minutes;
        settings.idle_candy_minutes = minutes;
    }
    settings
}

/// 模型留空时自动选上。直接改原始记录，只动 `model`，其他字段（包括 0.1.x 的旧字段）原样保留
pub async fn set_default_model(host: &HostClient, model: &str) -> Result<Settings, PluginFault> {
    let value = update::<serde_json::Value, _>(host, SETTINGS_NS, SETTINGS_KEY, |value| {
        if !value.is_object() {
            *value = serde_json::json!({});
        }
        let empty = value
            .get("model")
            .and_then(serde_json::Value::as_str)
            .is_none_or(str::is_empty);
        if empty {
            value["model"] = serde_json::Value::String(model.to_owned());
        }
    })
    .await?;
    Ok(settings_from(value))
}

/// 0.1.x 把全部卡片摘要存在 `summary/all` 一条记录里
pub const LEGACY_SUMMARY_KEY: &str = "all";

/// 从 0.1.x 升级后第一次维护时，把 `summary/all` 里的旧摘要搬进分片（分片里已有的账号不覆盖），搬完删掉旧记录。
/// 中途失败下一轮再来，已经搬过的账号会跳过。返回这次处理的账号数
pub async fn migrate_legacy_summary(host: &HostClient) -> Result<usize, PluginFault> {
    let Some(record) = state_get(host, SUMMARY_NS, LEGACY_SUMMARY_KEY).await?.record else {
        return Ok(0);
    };
    let old = record
        .value
        .get("entries")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut moved = 0;
    for index in 0..SHARDS {
        let mine: Vec<(&String, &serde_json::Value)> =
            old.iter().filter(|(id, _)| shard_of(id) == index).collect();
        if mine.is_empty() {
            continue;
        }
        update::<Shard, _>(host, SUMMARY_NS, &shard_key(index), |shard| {
            for (id, value) in &mine {
                shard
                    .entries
                    .entry((*id).clone())
                    .or_insert_with(|| legacy_entry(id, value));
            }
        })
        .await?;
        moved += mine.len();
    }
    match state_delete(host, SUMMARY_NS, LEGACY_SUMMARY_KEY, record.version).await {
        Ok(_) => Ok(moved),
        Err(fault) if fault.code == ErrorCode::Conflict => Ok(moved),
        Err(fault) => Err(fault),
    }
}

/// 0.1.x 摘要里的一个账号 → 0.2 的卡片：保留账号资料、计数和最近一次鹈鹕题的结果
fn legacy_entry(account_id: &str, old: &serde_json::Value) -> Entry {
    use serde_json::Value;
    let text = |key: &str| {
        old.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let int = |key: &str| old.get(key).and_then(Value::as_i64);
    let uint = |key: &str| old.get(key).and_then(Value::as_u64);
    let mut entry = Entry {
        account_id: account_id.to_owned(),
        name: text("name").unwrap_or_default(),
        email: text("email"),
        plan_type: text("planType"),
        authentication_kind: text("authenticationKind").unwrap_or_default(),
        status: old
            .get("status")
            .cloned()
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default(),
        forced: (old.get("forced").and_then(Value::as_bool) == Some(true)).then_some(Requested::Auto),
        started_at: int("startedAt"),
        finished_at: int("finishedAt"),
        duration_ms: int("durationMs"),
        runs: uint("runs").unwrap_or(0),
        successes: uint("successes").unwrap_or(0),
        pelican_started_at: int("startedAt"),
        error: text("error"),
        ..Entry::default()
    };
    if entry.runs > 0 {
        entry.last_kind = Some(Kind::Pelican);
    }
    if let (Some(score), Some(finished_at)) = (uint("score"), int("lastSuccessAt")) {
        let score = u8::try_from(score.min(3)).unwrap_or(0);
        entry.pelican = Some(PelicanResult {
            finished_at,
            duration_ms: if int("finishedAt") == Some(finished_at) {
                int("durationMs").unwrap_or(0)
            } else {
                0
            },
            score,
            static_score: score,
            checks: old
                .get("checks")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok())
                .unwrap_or_default(),
            model: text("model"),
            output_tokens: uint("outputTokens"),
            reasoning_tokens: uint("reasoningTokens"),
            finish_reason: text("finishReason"),
            html_bytes: uint("htmlBytes"),
            ..PelicanResult::default()
        });
    }
    refresh_grade(&mut entry);
    entry
}

/// 读出全部分片并合并
pub async fn load_entries(host: &HostClient) -> Result<BTreeMap<String, Entry>, PluginFault> {
    let mut all = BTreeMap::new();
    for index in 0..SHARDS {
        let (shard, _) = load::<Shard>(host, SUMMARY_NS, &shard_key(index)).await?;
        all.extend(shard.entries);
    }
    Ok(all)
}

/// 页面接口对单个账号摘要的读-改-写（维护轮次持有的副本会在下次写入冲突时自动重读）
pub async fn update_entry(
    host: &HostClient,
    account_id: &str,
    mut change: impl FnMut(&mut Entry),
) -> Result<bool, PluginFault> {
    let key = shard_key(shard_of(account_id));
    let mut found = false;
    update::<Shard, _>(host, SUMMARY_NS, &key, |shard| {
        found = false;
        if let Some(entry) = shard.entries.get_mut(account_id) {
            change(entry);
            found = true;
        }
    })
    .await?;
    Ok(found)
}

/// 本轮维护持有的摘要副本；同一分片的写入串行化，冲突时以最新记录为基础重放修改
pub struct Tracker {
    host: HostClient,
    shards: Vec<Mutex<(Shard, Option<u64>)>>,
}

impl Tracker {
    pub async fn load(host: HostClient) -> Result<Self, PluginFault> {
        let mut shards = Vec::with_capacity(SHARDS);
        for index in 0..SHARDS {
            let (shard, version) = load::<Shard>(&host, SUMMARY_NS, &shard_key(index)).await?;
            shards.push(Mutex::new((shard, version)));
        }
        Ok(Self { host, shards })
    }

    /// 修改一条账号摘要并立即落盘；账号不存在时不写
    pub async fn update_entry<F>(&self, account_id: &str, mut change: F) -> Result<(), PluginFault>
    where
        F: FnMut(&mut Entry),
    {
        let index = shard_of(account_id);
        let key = shard_key(index);
        let mut guard = self.shards[index].lock().await;
        let mut attempts = 0;
        loop {
            let (shard, version) = &mut *guard;
            let Some(entry) = shard.entries.get_mut(account_id) else {
                return Ok(());
            };
            change(entry);
            match save(&self.host, SUMMARY_NS, &key, shard, *version).await {
                Ok(next) => {
                    *version = Some(next);
                    return Ok(());
                }
                Err(fault) if fault.code == ErrorCode::Conflict && attempts < 4 => {
                    attempts += 1;
                    *guard = load(&self.host, SUMMARY_NS, &key).await?;
                }
                Err(fault) => return Err(fault),
            }
        }
    }

    pub async fn snapshot(&self) -> BTreeMap<String, Entry> {
        let mut all = BTreeMap::new();
        for shard in &self.shards {
            all.extend(shard.lock().await.0.entries.clone());
        }
        all
    }

    /// 对全部分片做同一处修改（同步账号列表等），只写有变化的分片
    pub async fn sync(
        &self,
        mut change: impl FnMut(usize, &mut BTreeMap<String, Entry>),
    ) -> Result<(), PluginFault> {
        for (index, slot) in self.shards.iter().enumerate() {
            let key = shard_key(index);
            let mut guard = slot.lock().await;
            let mut attempts = 0;
            loop {
                let (shard, version) = &mut *guard;
                let before = serde_json::to_vec(&shard.entries).unwrap_or_default();
                change(index, &mut shard.entries);
                if version.is_some() && serde_json::to_vec(&shard.entries).unwrap_or_default() == before {
                    break;
                }
                match save(&self.host, SUMMARY_NS, &key, shard, *version).await {
                    Ok(next) => {
                        *version = Some(next);
                        break;
                    }
                    Err(fault) if fault.code == ErrorCode::Conflict && attempts < 4 => {
                        attempts += 1;
                        *guard = load(&self.host, SUMMARY_NS, &key).await?;
                    }
                    Err(fault) => return Err(fault),
                }
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- 历史与输出

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlRecord {
    pub html: String,
    pub finished_at: i64,
}

/// 一次检测的结果摘要；输出原文另存于 `runs` 命名空间
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunMeta {
    pub finished_at: i64,
    pub started_at: i64,
    pub duration_ms: i64,
    pub kind: Kind,
    pub success: bool,
    /// 鹈鹕题 0～3 星（已叠加页面复核）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<u8>,
    /// 鹈鹕题只按源码判定的星级
    #[serde(skip_serializing_if = "Option::is_none")]
    pub static_score: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checks: Option<Checks>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visual: Option<Visual>,
    /// 糖果题是否答对
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_bytes: Option<u64>,
    /// 输出原文仍保存着，可按完成时间读取
    pub has_html: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ErrorKind>,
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
            Err(fault) if fault.code == ErrorCode::Conflict && attempts < 5 => attempts += 1,
            Err(fault) => return Err(fault),
        }
    }
}

/// 超过单条上限时截断，页面仍能看到开头部分
pub fn clip(html: &str) -> &str {
    let mut end = html.len().min(MAX_HTML_BYTES);
    while !html.is_char_boundary(end) {
        end -= 1;
    }
    &html[..end]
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

/// 追加一次检测到账号历史，成功时另存输出原文。
/// 摘要超出保留次数时删除最旧的；输出原文只保留最近 [`KEEP_OUTPUTS`] 次，存储空间满时先腾出该账号最旧的
pub async fn record_run(
    host: &HostClient,
    account_id: &str,
    mut meta: RunMeta,
    output: Option<&str>,
    limit: u32,
) -> Result<(), PluginFault> {
    let mut output_fault = None;
    if let Some(output) = output {
        match save_output(host, account_id, output, meta.finished_at).await {
            Ok(()) => meta.has_html = true,
            Err(fault) => output_fault = Some(fault),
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
        // 只留最近几次的原文
        let mut kept = 0;
        for run in history.runs.iter_mut().rev() {
            if run.has_html {
                kept += 1;
                if kept > KEEP_OUTPUTS {
                    run.has_html = false;
                    evicted.push(run.finished_at);
                }
            }
        }
    })
    .await?;
    for finished_at in evicted {
        let _ = delete(host, RUNS_NS, &run_key(account_id, finished_at)).await;
    }
    output_fault.map_or(Ok(()), Err)
}

/// 页面动画复核的结果写回历史；返回更新后的那条
pub async fn record_visual(
    host: &HostClient,
    account_id: &str,
    finished_at: i64,
    visual: &Visual,
    score: impl Fn(&RunMeta) -> u8,
) -> Result<Option<RunMeta>, PluginFault> {
    let mut updated = None;
    update::<History, _>(host, HISTORY_NS, account_id, |history| {
        updated = None;
        if let Some(run) = history
            .runs
            .iter_mut()
            .find(|run| run.finished_at == finished_at && run.kind == Kind::Pelican && run.success)
        {
            run.visual = Some(visual.clone());
            run.score = Some(score(run));
            updated = Some(run.clone());
        }
    })
    .await?;
    Ok(updated)
}

async fn save_output(
    host: &HostClient,
    account_id: &str,
    output: &str,
    finished_at: i64,
) -> Result<(), PluginFault> {
    let key = run_key(account_id, finished_at);
    let record = HtmlRecord {
        html: clip(output).to_owned(),
        finished_at,
    };
    let mut attempts = 0;
    loop {
        match save(host, RUNS_NS, &key, &record, None).await {
            Ok(_) => return Ok(()),
            Err(fault) if fault.code == ErrorCode::Capacity && attempts < 5 => {
                attempts += 1;
                if !evict_oldest_output(host, account_id).await? {
                    return Err(fault);
                }
            }
            Err(fault) => return Err(fault),
        }
    }
}

/// 删除账号最旧的一份输出原文，摘要保留；没有可删的返回 false
async fn evict_oldest_output(host: &HostClient, account_id: &str) -> Result<bool, PluginFault> {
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

// ---------------------------------------------------------------- 页面回放保险丝

/// 页面在内嵌框里实时播放模型生成的动画前先在这里登记，播放稳定后撤销。
/// 登记超过 20 秒仍未撤销的记录（页面卡死、崩溃，或恰好被关掉）记一次，同一条记满两次就不再自动播放；
/// 之后某次顺利走完会清零。页面关闭本身也会记一次，所以要连续两次没走完才停，偶尔关页面不会误伤。
/// 记过一次的登记不删，只标记：后台标签页被浏览器节流时一条可能要跑很久，它之后撤销登记时把这次误记清掉
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayGuard {
    /// 页面会话 → 正在播放的记录
    pub pending: BTreeMap<String, PendingReplay>,
    /// 记录键（`账号 ID:完成时间`）→ 没走完的次数
    pub strikes: BTreeMap<String, Strike>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PendingReplay {
    pub key: String,
    pub since: i64,
    /// 已经按超时记过一次
    pub struck: bool,
}

#[derive(Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Strike {
    pub count: u8,
    /// 最近一次记录的时间，计数表过长时先丢最早的
    pub at: i64,
}

impl ReplayGuard {
    pub const STALE_MS: i64 = 20_000;
    pub const BLOCK_AFTER: u8 = 2;
    /// 记过一次的登记保留一天，原会话一直没回来就丢掉
    const EXPIRE_MS: i64 = 24 * 60 * 60 * 1000;
    const MAX_SESSIONS: usize = 8;
    /// 设置命名空间单条上限：记录键按 JSON 转义后不超过 200 字节，计数表限制条数
    const MAX_STRIKES: usize = 150;
    pub const MAX_KEY_JSON_BYTES: usize = 200;

    pub fn blocked(&self, key: &str) -> bool {
        self.strikes
            .get(key)
            .is_some_and(|strike| strike.count >= Self::BLOCK_AFTER)
    }

    /// `session` 为页面本次打开时生成的随机串；`key` 为即将播放的记录，`None` 表示这一批结束。
    /// 已停用的记录不会登记，页面据此跳过
    pub fn begin(&mut self, session: &str, key: Option<&str>, now: i64) {
        // 同一会话开始下一条或结束：上一条顺利走完，这条记录之前的计数（包括别的会话因它超时记下的）都清掉
        if let Some(done) = self.pending.remove(session) {
            self.strikes.remove(&done.key);
            self.pending
                .retain(|_, pending| !(pending.struck && pending.key == done.key));
        }
        let mut struck_now = Vec::new();
        self.pending.retain(|_, pending| {
            !(pending.struck && now.saturating_sub(pending.since) > Self::EXPIRE_MS)
        });
        for pending in self.pending.values_mut() {
            if !pending.struck && now.saturating_sub(pending.since) > Self::STALE_MS {
                pending.struck = true;
                struck_now.push(pending.key.clone());
            }
        }
        for key in struck_now.iter().cloned() {
            self.strike(key, now);
        }
        if let Some(key) = key.filter(|key| !self.blocked(key)) {
            self.pending.insert(
                session.to_owned(),
                PendingReplay {
                    key: key.to_owned(),
                    since: now,
                    struck: false,
                },
            );
        }
        // 会话过多时先丢已记过的，再丢最早登记的（多半已经不在了，按没走完处理）
        while self.pending.len() > Self::MAX_SESSIONS {
            let Some(oldest) = self
                .pending
                .iter()
                .min_by_key(|(_, pending)| (!pending.struck, pending.since))
                .map(|(session, _)| session.clone())
            else {
                break;
            };
            if let Some(pending) = self.pending.remove(&oldest) {
                if !pending.struck {
                    struck_now.push(pending.key.clone());
                    self.strike(pending.key, now);
                }
            }
        }
        // 计数表过长时先丢最早的、只记了一次的；这次刚记的不丢
        while self.strikes.len() > Self::MAX_STRIKES {
            let victim = self
                .strikes
                .iter()
                .filter(|(key, _)| !struck_now.contains(key))
                .min_by_key(|(_, strike)| (strike.count >= Self::BLOCK_AFTER, strike.at))
                .map(|(key, _)| key.clone());
            match victim {
                Some(key) => {
                    self.strikes.remove(&key);
                }
                None => {
                    self.strikes.pop_first();
                }
            }
        }
    }

    fn strike(&mut self, key: String, now: i64) {
        let strike = self.strikes.entry(key).or_default();
        strike.count = strike.count.saturating_add(1);
        strike.at = now;
    }

    /// 其他会话正在播放的记录：那个页面可能正卡在这里，本次放到最后
    pub fn others(&self, session: &str) -> Vec<&str> {
        self.pending
            .iter()
            .filter(|(other, _)| other.as_str() != session)
            .map(|(_, pending)| pending.key.as_str())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count(guard: &ReplayGuard, key: &str) -> Option<u8> {
        guard.strikes.get(key).map(|strike| strike.count)
    }

    #[test]
    fn replay_guard_blocks_after_two_unfinished_replays() {
        let mut guard = ReplayGuard::default();
        guard.begin("s1", None, 0);
        guard.begin("s1", Some("a:1"), 1_000);
        guard.begin("s2", None, 5_000);
        assert_eq!(guard.others("s2"), vec!["a:1"]);
        assert!(guard.strikes.is_empty());
        guard.begin("s2", Some("b:1"), 30_000);
        assert_eq!(count(&guard, "a:1"), Some(1));
        guard.begin("s2", Some("a:1"), 31_000);
        assert!(guard.strikes.get("b:1").is_none());
        guard.begin("s3", None, 60_000);
        assert!(guard.blocked("a:1"));
        guard.begin("s3", Some("a:1"), 61_000);
        assert!(!guard.pending.contains_key("s3"));
    }

    #[test]
    fn replay_guard_stays_small() {
        let mut guard = ReplayGuard::default();
        for step in 0..400 {
            guard.begin(&format!("s{step}"), Some(&format!("k:{step}")), step * 30_000);
        }
        assert!(guard.pending.len() <= 8);
        assert!(guard.strikes.len() <= 150);
        let bytes = serde_json::to_vec(&guard).expect("json").len();
        assert!(bytes < 64 * 1024, "{bytes}");
    }

    #[test]
    fn shards_are_stable_and_spread() {
        assert_eq!(shard_of("acct_01a26ad9565e71dcab17831efc6b9b66"), shard_of("acct_01a26ad9565e71dcab17831efc6b9b66"));
        let mut used = std::collections::BTreeSet::new();
        for index in 0..200 {
            used.insert(shard_of(&format!("acct_{index:032x}")));
        }
        assert_eq!(used.len(), SHARDS);
    }

    #[test]
    fn candy_grade_needs_two_failures() {
        let mut entry = Entry::default();
        assert_eq!(candy_grade(&entry), None);
        entry.candy_recent.push(CandyMark { at: 1, passed: true, answer: Some("21".into()) });
        assert_eq!(candy_grade(&entry), Some(3));
        entry.candy_recent.push(CandyMark { at: 2, passed: false, answer: Some("29".into()) });
        assert_eq!(candy_grade(&entry), Some(1));
        assert!(candy_needs_confirm(&entry));
        entry.candy_recent.push(CandyMark { at: 3, passed: false, answer: Some("29".into()) });
        assert_eq!(candy_grade(&entry), Some(0));
        assert!(!candy_needs_confirm(&entry));
    }

    #[test]
    fn grade_takes_the_worse_test() {
        let mut entry = Entry::default();
        entry.pelican = Some(PelicanResult { finished_at: 10, score: 3, ..PelicanResult::default() });
        entry.candy_recent.push(CandyMark { at: 5, passed: false, answer: None });
        entry.candy_recent.push(CandyMark { at: 6, passed: false, answer: None });
        entry.candy = Some(CandyResult { finished_at: 6, ..CandyResult::default() });
        refresh_grade(&mut entry);
        assert_eq!(entry.grade, Some(0));
        assert_eq!(entry.grade_reason.as_deref(), Some("糖果题"));
    }

    #[test]
    fn default_settings_are_valid() {
        assert!(Settings::default().normalized().is_ok());
    }

    #[test]
    fn reads_legacy_settings() {
        // 0.1.x 保存的设置：只有一个间隔，没有新字段
        let legacy = serde_json::json!({
            "enabled": true, "intervalMinutes": 120, "clientKeyId": "key_1", "model": "gpt-5.4",
            "reasoningEffort": "", "concurrency": 2, "prompt": "画鹈鹕", "timeoutSeconds": 300, "historyLimit": 30
        });
        let settings = settings_from(legacy);
        assert!(settings.enabled);
        assert_eq!(settings.client_key_id, "key_1");
        assert_eq!((settings.active_pelican_minutes, settings.idle_candy_minutes), (120, 120));
        assert_eq!(settings.timeout_seconds, 300);
        assert_eq!(settings.candy_answer, "21");
        // 新格式不受旧字段影响
        let current = serde_json::json!({ "intervalMinutes": 120, "activePelicanMinutes": 7, "idleCandyMinutes": 0 });
        let settings = settings_from(current);
        assert_eq!((settings.active_pelican_minutes, settings.idle_candy_minutes), (7, 0));
        // 没有记录：默认值，定时检测默认关闭
        assert!(!settings_from(serde_json::Value::Null).enabled);
    }

    #[test]
    fn migrates_legacy_summary_entries() {
        let old = serde_json::json!({
            "accountId": "acct_1", "name": "主号", "email": "a@example.com", "planType": "plus",
            "authenticationKind": "codex_oauth", "status": "success", "forced": false,
            "startedAt": 1000, "finishedAt": 5000, "durationMs": 4000, "runs": 3, "successes": 2,
            "lastSuccessAt": 5000, "score": 3,
            "checks": {"svg": true, "animation": true, "wheels": true, "pelican": true, "complete": true, "substantial": true},
            "model": "gpt-5.4", "outputTokens": 12000, "reasoningTokens": 300, "finishReason": "stop", "htmlBytes": 9000
        });
        let entry = legacy_entry("acct_1", &old);
        assert_eq!(entry.status, Status::Success);
        assert_eq!((entry.runs, entry.successes), (3, 2));
        assert_eq!(entry.pelican_started_at, Some(1000));
        assert_eq!(entry.last_kind, Some(Kind::Pelican));
        let pelican = entry.pelican.as_ref().expect("pelican");
        assert_eq!((pelican.finished_at, pelican.duration_ms, pelican.score), (5000, 4000, 3));
        assert!(pelican.checks.svg && !pelican.checks.motion);
        assert_eq!(pelican.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(entry.grade, Some(3));
        assert_eq!(entry.forced, None);
        let queued = legacy_entry("acct_2", &serde_json::json!({"status": "queued", "forced": true}));
        assert_eq!(queued.forced, Some(Requested::Auto));
        assert!(queued.pelican.is_none() && queued.grade.is_none());
    }
}
