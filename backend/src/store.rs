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

pub const DEFAULT_PROMPT: &str =
    "创建一个 HTML 页面，内容是用 SVG 绘制一个鹈鹕骑自行车的 2D 动画。";

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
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

/// 页面回放模型脚本时的保险丝，存在设置命名空间里
pub const REPLAY_KEY: &str = "replay";

/// 回放在页面主线程上运行。模型脚本如果用解释器拦不住的方式卡死或撑爆页面，每次打开页面都会重演。
/// 所以页面开始回放一条记录前先在这里登记，下一条开始或这一批结束时撤销。
/// 登记超过 20 秒仍未撤销的记录（页面卡死、崩溃，或恰好被关掉）记一次，同一条记满两次就不再自动回放；
/// 之后某次顺利走完会清零。页面关闭本身也会记一次，所以要连续两次没走完才停，偶尔关页面不会误伤。
/// 记过一次的登记不删，只标记：后台标签页被浏览器节流时一条可能要跑很久，它之后撤销登记时把这次误记清掉
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayGuard {
    /// 页面会话 → 正在回放的记录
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
    /// 设置命名空间单条上限 64 KiB：记录键按 JSON 转义后不超过 200 字节，计数表限制条数
    const MAX_STRIKES: usize = 150;
    pub const MAX_KEY_JSON_BYTES: usize = 200;

    pub fn blocked(&self, key: &str) -> bool {
        self.strikes
            .get(key)
            .is_some_and(|strike| strike.count >= Self::BLOCK_AFTER)
    }

    /// `session` 为页面本次打开时生成的随机串；`key` 为即将回放的记录，`None` 表示这一批回放结束。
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

    /// 其他会话正在回放的记录：那个页面可能正卡在这里，本次放到最后
    pub fn others(&self, session: &str) -> Vec<&str> {
        self.pending
            .iter()
            .filter(|(other, _)| other.as_str() != session)
            .map(|(_, pending)| pending.key.as_str())
            .collect()
    }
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
        history
            .runs
            .retain(|run| run.finished_at != meta.finished_at);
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
        // 页面卡死后重开：上次的登记还新，先不算，但会排到最后
        guard.begin("s2", None, 5_000);
        assert_eq!(guard.others("s2"), vec!["a:1"]);
        assert!(guard.strikes.is_empty());
        guard.begin("s2", Some("b:1"), 30_000);
        assert_eq!(count(&guard, "a:1"), Some(1));
        guard.begin("s2", Some("a:1"), 31_000);
        assert!(guard.strikes.get("b:1").is_none());
        // 又卡在 a:1
        guard.begin("s3", None, 60_000);
        assert!(guard.blocked("a:1"));
        // 已停用的记录不再登记
        guard.begin("s3", Some("a:1"), 61_000);
        assert!(!guard.pending.contains_key("s3"));
    }

    #[test]
    fn replay_guard_clears_after_a_finished_replay() {
        let mut guard = ReplayGuard::default();
        guard.begin("s1", Some("a:1"), 0);
        // 页面在回放途中被关掉
        guard.begin("s2", Some("c:1"), 25_000);
        assert_eq!(count(&guard, "a:1"), Some(1));
        guard.begin("s2", Some("a:1"), 26_000);
        guard.begin("s2", None, 27_000);
        assert!(guard.strikes.is_empty());
        assert!(guard.pending.is_empty());
    }

    #[test]
    fn replay_guard_forgives_slow_background_pages() {
        // 后台标签页被节流，一条要跑 40 秒；期间另一个页面登记，把它记了一次
        let mut guard = ReplayGuard::default();
        for round in 0..3 {
            let base = round * 100_000;
            guard.begin("slow", Some("a:1"), base);
            guard.begin("other", Some("b:1"), base + 25_000);
            assert_eq!(count(&guard, "a:1"), Some(1));
            guard.begin("other", None, base + 26_000);
            // 慢页面终于走完
            guard.begin("slow", None, base + 40_000);
            assert!(guard.strikes.is_empty(), "第 {round} 轮");
            assert!(!guard.blocked("a:1"));
        }
        assert!(guard.pending.is_empty());
    }

    #[test]
    fn replay_guard_expires_abandoned_marks() {
        let mut guard = ReplayGuard::default();
        guard.begin("gone", Some("a:1"), 0);
        guard.begin("s2", None, 30_000);
        assert!(guard.pending.contains_key("gone"));
        guard.begin("s2", None, 30_000 + 25 * 60 * 60 * 1000);
        assert!(guard.pending.is_empty());
        // 计数保留，下次再卡住就停用
        assert_eq!(count(&guard, "a:1"), Some(1));
    }

    #[test]
    fn replay_guard_tolerates_two_live_pages() {
        let mut guard = ReplayGuard::default();
        for step in 0..20 {
            let now = step * 1_000;
            guard.begin("s1", Some(&format!("a:{step}")), now);
            guard.begin("s2", Some(&format!("b:{step}")), now + 500);
        }
        assert!(guard.strikes.is_empty());
        assert_eq!(guard.pending.len(), 2);
    }

    #[test]
    fn replay_guard_stays_small() {
        let mut guard = ReplayGuard::default();
        for step in 0..400 {
            guard.begin(
                &format!("s{step}"),
                Some(&format!("k:{step}")),
                step * 30_000,
            );
        }
        assert!(guard.pending.len() <= 8);
        assert!(guard.strikes.len() <= 150);
    }

    #[test]
    fn replay_guard_trim_keeps_the_newest_strike() {
        let mut guard = ReplayGuard::default();
        for index in 0..150 {
            guard.strikes.insert(
                format!("old:{index}"),
                Strike {
                    count: 1,
                    at: index,
                },
            );
        }
        // 键排在最前、刚记下的这一次不能被裁掉
        guard.begin("s1", Some("a:1"), 1_000);
        guard.begin("s2", None, 30_000);
        assert_eq!(count(&guard, "a:1"), Some(1));
        assert!(guard.strikes.get("old:0").is_none());
        guard.begin("s3", Some("a:1"), 31_000);
        guard.begin("s4", None, 60_000);
        assert!(guard.blocked("a:1"));
        assert!(guard.strikes.len() <= 150);
    }

    #[test]
    fn replay_guard_fits_the_state_limit() {
        let mut guard = ReplayGuard::default();
        let key = "\\".repeat(ReplayGuard::MAX_KEY_JSON_BYTES / 2 - 1);
        for step in 0..400 {
            let key = format!("{}{step:05}", &key[..key.len() - 6]);
            guard.begin(&format!("{step:064}"), Some(&key), step * 30_000);
        }
        let bytes = serde_json::to_vec(&guard).expect("json").len();
        assert!(bytes < 64 * 1024, "{bytes}");
    }
}
