//! 维护轮次即定时器：宿主每轮结束后约 30 秒再次调用。每轮：
//! 1. 准备专用分组与 Key（首次自动创建；之后把新账号补进分组）；
//! 2. 读后台账号列表（原生状态、5 小时 / 周额度、限额），同步卡片；额度用完、限额暂停、限流的账号不测；
//! 3. 按活跃度挑出到期的检测：有客户在用的账号定期画鹈鹕，空闲账号做糖果题；手动请求、复测和临时故障重试优先。
//!    每完成一个就重新挑一次，所以页面刚提交的手动检测也能在本轮里排上。
//!
//! 同一实例的维护调用串行执行，所以轮次开始时仍是 running 的记录一定是上次被中断的

use crate::{
    activity,
    host::{admin_accounts, list_accounts, list_models, log},
    probe,
    store::{
        self, ErrorKind, Kind, Native, NativeWindow, PROVISION_KEY, Provision, QUEUE_KEY, Queue,
        ROUND_KEY, Requested, Round, SETTINGS_NS, Settings, Status, Tracker,
        now_ms, shard_of,
    },
};
use futures_util::future::join_all;
use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::{
        data::AccountFactsQuery,
        host::{AuthRuntimeAccount, LogLevel},
        resources::{GroupEnsureRequest, GroupMembersChange, KeyEnsureRequest},
    },
    client::{Empty, HostClient, TypedCall, TypedReply},
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::time::Duration;
use tokio::sync::Mutex;

/// 剩余预算不足以完成一次检测时不再领取新账号，留给下一轮
const START_MARGIN: Duration = Duration::from_secs(30);
const GROUP_RESOURCE: &str = "probe-accounts";
const KEY_RESOURCE: &str = "probe-key";
/// 一轮里重新挑选的次数上限，防止异常情况下空转
const MAX_REFRESHES: u32 = 500;
/// 模型列表为空时依次尝试的默认模型
const PREFERRED_MODELS: [&str; 6] = ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex", "gpt-5.2", "gpt-5.1", "gpt-5"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Job {
    pub account_id: String,
    pub kind: Kind,
}

pub async fn reconcile(call: TypedCall<Empty>) -> Result<TypedReply<Empty>, PluginFault> {
    let host = call.host;
    let now = now_ms();
    let accounts = match list_accounts(&host).await {
        Ok(accounts) => accounts,
        Err(fault) => {
            log(&host, "pelican_iq.list_accounts_failed", LogLevel::Warn, json!({ "code": fault.code })).await;
            return Err(fault);
        }
    };
    activity::load_once(&host).await;
    let provision = provision(&host, now).await;
    activity::ignore_keys([provision.key_id.clone()]);

    let native = match admin_accounts(&host).await {
        Ok(items) => Some(parse_native(&items)),
        Err(fault) => {
            log(&host, "pelican_iq.native_accounts_failed", LogLevel::Warn, json!({ "code": fault.code, "message": fault.message })).await;
            None
        }
    };
    match store::migrate_legacy_summary(&host).await {
        Ok(0) => {}
        Ok(moved) => {
            log(&host, "pelican_iq.summary_migrated", LogLevel::Info, json!({ "accounts": moved })).await;
        }
        Err(fault) => {
            log(&host, "pelican_iq.summary_migration_failed", LogLevel::Warn, json!({ "code": fault.code })).await;
        }
    }
    let tracker = Tracker::load(host.clone()).await?;
    let queue = take_queue(&host).await?;
    sync_entries(&tracker, &accounts, native.as_ref(), &queue, now).await?;
    let _ = store::update::<Round, _>(&host, SETTINGS_NS, ROUND_KEY, |round| {
        round.last_round_at = Some(now);
        round.native_ok = native.is_some();
        round.note = provision.error.clone();
    })
    .await;
    let existing: BTreeSet<String> = accounts.iter().map(|account| account.account_id.clone()).collect();
    activity::persist(&host, &existing, now).await;

    let (mut settings, _) = store::load_settings(&host).await?;
    let key_id = effective_key(&settings, &provision);
    if key_id.is_empty() {
        return Ok(TypedReply::new(Empty {}));
    }
    if settings.model.is_empty() {
        match pick_model(&host, &key_id).await {
            Some(model) => settings = store::set_default_model(&host, &model).await?,
            None => return Ok(TypedReply::new(Empty {})),
        }
    }

    let plan = Mutex::new(PlanState {
        pending: VecDeque::new(),
        running: BTreeSet::new(),
        refreshes: 0,
        settings: settings.clone(),
    });
    let workers = (0..settings.concurrency.clamp(1, 8)).map(|_| async {
        loop {
            let Some((job, settings)) = next_job(&host, &tracker, &accounts, &plan).await else {
                return;
            };
            probe::run(&host, &tracker, &settings, &key_id, &job.account_id, job.kind).await;
            plan.lock().await.running.remove(&job.account_id);
        }
    });
    join_all(workers).await;
    activity::persist(&host, &existing, now_ms()).await;
    Ok(TypedReply::new(Empty {}))
}

fn effective_key(settings: &Settings, provision: &Provision) -> String {
    if settings.client_key_id.is_empty() {
        provision.key_id.clone()
    } else {
        settings.client_key_id.clone()
    }
}

async fn pick_model(host: &HostClient, key_id: &str) -> Option<String> {
    let models = list_models(host, key_id).await.ok()?;
    PREFERRED_MODELS
        .iter()
        .find(|preferred| models.iter().any(|model| model == *preferred))
        .map(|model| (*model).to_owned())
        .or_else(|| models.into_iter().next())
}

// ---------------------------------------------------------------- 自建分组与 Key

/// 首次创建「智商检测」分组和只绑定这个分组的专用 Key；之后把新增的 OpenAI 账号补进分组。
/// 分组只影响绑定它的 Key（服务档位、生图等分组策略按请求 Key 的绑定分组合并），不影响客户的请求
async fn provision(host: &HostClient, now: i64) -> Provision {
    let (mut record, _) = store::load::<Provision>(host, SETTINGS_NS, PROVISION_KEY)
        .await
        .unwrap_or_default();
    let before = serde_json::to_vec(&record).unwrap_or_default();
    let result: Result<(), PluginFault> = async {
        let group = host
            .ensure_group(GroupEnsureRequest {
                resource_key: GROUP_RESOURCE.to_owned(),
                name: "智商检测（插件）".to_owned(),
                color: "#7C3AEDFF".to_owned(),
                description: Some("账号智商检测插件自动维护：包含全部 OpenAI 账号，只给检测专用 Key 使用".to_owned()),
            })
            .await?;
        record.group_id.clone_from(&group.id);
        let mut missing = Vec::new();
        let mut cursor = None;
        loop {
            let page = host
                .account_facts(AccountFactsQuery {
                    provider_id: Some("openai".to_owned()),
                    cursor,
                    limit: 200,
                })
                .await?;
            missing.extend(
                page.accounts
                    .into_iter()
                    .filter(|account| !account.group_ids.contains(&group.id))
                    .map(|account| account.account_id),
            );
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        for chunk in missing.chunks(200) {
            host.change_group_members(GroupMembersChange {
                resource_key: GROUP_RESOURCE.to_owned(),
                add: chunk.to_vec(),
                remove: Vec::new(),
            })
            .await?;
        }
        let key = host
            .ensure_key(KeyEnsureRequest {
                resource_key: KEY_RESOURCE.to_owned(),
                name: "智商检测专用（插件）".to_owned(),
                group_resource_keys: vec![GROUP_RESOURCE.to_owned()],
                max_concurrency: 0,
                requests_per_minute: 0,
                daily_limit_usd: "0".to_owned(),
                weekly_limit_usd: "0".to_owned(),
            })
            .await?;
        record.key_id = key.id;
        record.key_name = key.name;
        Ok(())
    }
    .await;
    match result {
        Ok(()) => {
            record.error = None;
            if record.synced_at == 0 || now - record.synced_at > 3_600_000 {
                record.synced_at = now;
            }
        }
        Err(fault) => {
            record.error = Some(format!("自动创建检测分组 / Key 失败：{}", crate::host::describe_fault(&fault)));
            log(host, "pelican_iq.provision_failed", LogLevel::Warn, json!({ "code": fault.code })).await;
        }
    }
    if serde_json::to_vec(&record).unwrap_or_default() != before {
        let _ = store::update::<Provision, _>(host, SETTINGS_NS, PROVISION_KEY, |saved| {
            *saved = record.clone();
        })
        .await;
    }
    record
}

// ---------------------------------------------------------------- 原生账号状态

fn parse_native(items: &[serde_json::Value]) -> BTreeMap<String, Native> {
    let mut map = BTreeMap::new();
    for item in items {
        let Some(id) = item.get("id").and_then(serde_json::Value::as_str) else { continue };
        let settings = item.get("quotaSettings");
        let windows = item
            .pointer("/quota/windows")
            .and_then(serde_json::Value::as_array)
            .map(|windows| {
                windows
                    .iter()
                    .filter(|window| window.get("accountWide").and_then(serde_json::Value::as_bool).unwrap_or(false))
                    .map(|window| {
                        let key = window.get("key").and_then(serde_json::Value::as_str).unwrap_or("");
                        NativeWindow {
                            label: window
                                .get("labelDisplay")
                                .or_else(|| window.get("windowLabelDisplay"))
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or(key)
                                .to_owned(),
                            used: window.get("usedPercent").and_then(serde_json::Value::as_f64),
                            reset_at: window.get("resetAt").and_then(serde_json::Value::as_str).map(str::to_owned),
                            limit: settings
                                .and_then(|settings| settings.pointer(&format!("/{}/limitPercent", key.replace('~', "~0").replace('/', "~1"))))
                                .and_then(serde_json::Value::as_u64)
                                .and_then(|limit| u8::try_from(limit).ok()),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        map.insert(
            id.to_owned(),
            Native {
                status: item.get("status").and_then(serde_json::Value::as_str).unwrap_or("").to_owned(),
                windows,
                plan: item
                    .get("planType")
                    .and_then(serde_json::Value::as_str)
                    .filter(|plan| !plan.is_empty())
                    .map(str::to_owned),
                groups: item
                    .get("groups")
                    .and_then(serde_json::Value::as_array)
                    .map(|groups| {
                        groups
                            .iter()
                            .filter_map(|group| group.get("name").and_then(serde_json::Value::as_str))
                            .filter(|name| !name.starts_with("智商检测"))
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default(),
            },
        );
    }
    map
}

/// 原生状态说明账号这会儿用不了时，定时检测跳过它
pub fn unavailable_reason(native: Option<&Native>) -> Option<&'static str> {
    match native?.status.as_str() {
        "quota_exhausted" => Some("额度已用完，恢复后再测"),
        "quota_paused" => Some("已达设定的限额，暂停中"),
        "rate_limited" => Some("上游限流中，恢复后再测"),
        "error" => Some("账号异常（凭据失效等）"),
        "disabled" => Some("账号已停用"),
        _ => None,
    }
}

async fn sync_entries(
    tracker: &Tracker,
    accounts: &[AuthRuntimeAccount],
    native: Option<&BTreeMap<String, Native>>,
    queue: &Queue,
    now: i64,
) -> Result<(), PluginFault> {
    tracker
        .sync(|index, entries| {
            entries.retain(|id, _| accounts.iter().any(|account| &account.account_id == id));
            for account in accounts.iter().filter(|account| shard_of(&account.account_id) == index) {
                let entry = entries.entry(account.account_id.clone()).or_insert_with(|| store::Entry {
                    account_id: account.account_id.clone(),
                    ..store::Entry::default()
                });
                entry.name.clone_from(&account.name);
                entry.email.clone_from(&account.email);
                entry.plan_type.clone_from(&account.plan_type);
                entry.authentication_kind.clone_from(&account.authentication_kind);
                if let Some(native) = native {
                    let info = native.get(&account.account_id).cloned();
                    if entry.native != info {
                        entry.native = info;
                    }
                }
                let reason = if account.enabled {
                    unavailable_reason(entry.native.as_ref()).map(str::to_owned)
                } else {
                    Some("账号已停用".to_owned())
                };
                if entry.skip_reason != reason {
                    entry.skip_reason = reason;
                }
                if entry.status == Status::Running {
                    entry.status = Status::Failed;
                    entry.running_kind = None;
                    entry.error = Some("检测被中断（插件重启或超出维护预算），稍后自动重试".to_owned());
                    entry.error_kind = Some(ErrorKind::Transient);
                    entry.retry_at = Some(now + 60_000);
                    entry.retry_kind = entry.last_kind.or(Some(Kind::Candy));
                }
                if account.enabled {
                    if let Some(requested) = queue.items.get(&account.account_id).copied().or(queue.all) {
                        entry.forced = Some(requested);
                    }
                }
                if entry.forced.is_some() && entry.status != Status::Running {
                    entry.status = Status::Queued;
                }
            }
        })
        .await
}

/// 读出页面提交的手动检测请求并清空；清空冲突说明页面刚追加了请求，重读后再取
async fn take_queue(host: &HostClient) -> Result<Queue, PluginFault> {
    for _ in 0..4 {
        let (queue, version) = store::load::<Queue>(host, SETTINGS_NS, QUEUE_KEY).await?;
        if queue.is_empty() {
            return Ok(queue);
        }
        match store::save(host, SETTINGS_NS, QUEUE_KEY, &Queue::default(), version).await {
            Ok(_) => return Ok(queue),
            Err(fault) if fault.code == ErrorCode::Conflict => {}
            Err(fault) => return Err(fault),
        }
    }
    Ok(Queue::default())
}

// ---------------------------------------------------------------- 挑选检测

struct PlanState {
    pending: VecDeque<Job>,
    running: BTreeSet<String>,
    refreshes: u32,
    settings: Settings,
}

async fn next_job(
    host: &HostClient,
    tracker: &Tracker,
    accounts: &[AuthRuntimeAccount],
    plan: &Mutex<PlanState>,
) -> Option<(Job, Settings)> {
    let mut state = plan.lock().await;
    loop {
        while let Some(job) = state.pending.pop_front() {
            if state.running.contains(&job.account_id) {
                continue;
            }
            let needed = state.settings.timeout(job.kind) + START_MARGIN;
            if host.remaining_budget().is_some_and(|remaining| remaining < needed) {
                state.pending.clear();
                return None;
            }
            state.running.insert(job.account_id.clone());
            return Some((job, state.settings.clone()));
        }
        if state.refreshes >= MAX_REFRESHES {
            return None;
        }
        state.refreshes += 1;
        // 设置和手动队列可能在本轮中途被页面修改
        if let Ok((settings, _)) = store::load_settings(host).await {
            if !settings.model.is_empty() {
                state.settings = settings;
            }
        }
        if let Ok(queue) = take_queue(host).await {
            if !queue.is_empty() {
                for account in accounts.iter().filter(|account| account.enabled) {
                    if let Some(requested) = queue.items.get(&account.account_id).copied().or(queue.all) {
                        let _ = tracker
                            .update_entry(&account.account_id, |entry| {
                                entry.forced = Some(requested);
                                if entry.status != Status::Running {
                                    entry.status = Status::Queued;
                                }
                            })
                            .await;
                    }
                }
            }
        }
        let entries = tracker.snapshot().await;
        let due = plan_jobs(
            now_ms(),
            &state.settings,
            accounts,
            &entries,
            &activity::snapshot(),
            &state.running,
        );
        if due.is_empty() {
            return None;
        }
        state.pending = due.into();
    }
}

pub fn is_active(settings: &Settings, activity: &BTreeMap<String, i64>, account_id: &str, now: i64) -> bool {
    activity
        .get(account_id)
        .is_some_and(|at| now - *at <= i64::from(settings.active_window_minutes) * 60_000)
}

fn resolve(requested: Requested, active: bool) -> Kind {
    match requested {
        Requested::Pelican => Kind::Pelican,
        Requested::Candy => Kind::Candy,
        Requested::Auto if active => Kind::Pelican,
        Requested::Auto => Kind::Candy,
    }
}

/// 到期的检测，按优先级排好：手动 > 复测 / 重试 > 在用账号的鹈鹕题 > 空闲账号的糖果题 > 空闲账号的鹈鹕题；同级里拖得最久的先测
pub fn plan_jobs(
    now: i64,
    settings: &Settings,
    accounts: &[AuthRuntimeAccount],
    entries: &BTreeMap<String, store::Entry>,
    activity: &BTreeMap<String, i64>,
    running: &BTreeSet<String>,
) -> Vec<Job> {
    let minutes = |value: u32| i64::from(value) * 60_000;
    let overdue = |started: Option<i64>, interval: i64| started.map_or(i64::MAX / 4, |started| now - started - interval);
    let mut due: Vec<(u8, i64, Job)> = Vec::new();
    for account in accounts.iter().filter(|account| account.enabled) {
        let id = &account.account_id;
        if running.contains(id) {
            continue;
        }
        let Some(entry) = entries.get(id) else { continue };
        if entry.status == Status::Running {
            continue;
        }
        let active = is_active(settings, activity, id, now);
        if let Some(requested) = entry.forced {
            due.push((0, i64::MAX / 4, Job { account_id: id.clone(), kind: resolve(requested, active) }));
            continue;
        }
        if !settings.enabled || entry.skip_reason.is_some() {
            continue;
        }
        if let Some(retry_at) = entry.retry_at {
            if retry_at <= now {
                let kind = entry.retry_kind.unwrap_or(if active { Kind::Pelican } else { Kind::Candy });
                due.push((1, now - retry_at, Job { account_id: id.clone(), kind }));
            }
            continue;
        }
        if active {
            let interval = minutes(settings.active_pelican_minutes);
            if settings.active_pelican_minutes > 0 && overdue(entry.pelican_started_at, interval) >= 0 {
                due.push((2, overdue(entry.pelican_started_at, interval), Job { account_id: id.clone(), kind: Kind::Pelican }));
            }
            continue;
        }
        let candy = minutes(settings.idle_candy_minutes);
        if settings.idle_candy_minutes > 0 && overdue(entry.candy_started_at, candy) >= 0 {
            due.push((3, overdue(entry.candy_started_at, candy), Job { account_id: id.clone(), kind: Kind::Candy }));
            continue;
        }
        let pelican = minutes(settings.idle_pelican_minutes);
        if settings.idle_pelican_minutes > 0 && overdue(entry.pelican_started_at, pelican) >= 0 {
            due.push((4, overdue(entry.pelican_started_at, pelican), Job { account_id: id.clone(), kind: Kind::Pelican }));
        }
    }
    due.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
    due.into_iter().map(|(_, _, job)| job).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Entry;

    fn account(id: &str) -> AuthRuntimeAccount {
        AuthRuntimeAccount {
            account_id: id.to_owned(),
            provider_id: "openai".to_owned(),
            credential_revision: 1,
            name: id.to_owned(),
            email: None,
            upstream_user_id: None,
            upstream_account_id: None,
            plan_type: Some("plus".to_owned()),
            authentication_kind: "oauth".to_owned(),
            enabled: true,
            credential_state: "ok".to_owned(),
            has_refresh_token: true,
            access_token_expires_at_ms: None,
            next_refresh_at_ms: None,
        }
    }

    fn entry(id: &str) -> Entry {
        Entry { account_id: id.to_owned(), ..Entry::default() }
    }

    #[test]
    fn active_accounts_draw_and_idle_accounts_answer() {
        let now = 10_000_000_000;
        // 新装默认关闭定时检测；这几个用例测的是打开以后的排程
        let settings = Settings { enabled: true, ..Settings::default() };
        let accounts = vec![account("busy"), account("idle"), account("fresh-idle"), account("paused")];
        let mut entries = BTreeMap::new();
        let mut busy = entry("busy");
        busy.pelican_started_at = Some(now - 6 * 60_000);
        entries.insert("busy".to_owned(), busy);
        let mut idle = entry("idle");
        idle.candy_started_at = Some(now - 61 * 60_000);
        entries.insert("idle".to_owned(), idle);
        entries.insert("fresh-idle".to_owned(), entry("fresh-idle"));
        let mut paused = entry("paused");
        paused.skip_reason = Some("已达设定的限额，暂停中".to_owned());
        entries.insert("paused".to_owned(), paused);
        let activity = BTreeMap::from([("busy".to_owned(), now - 60_000)]);
        let jobs = plan_jobs(now, &settings, &accounts, &entries, &activity, &BTreeSet::new());
        assert_eq!(
            jobs,
            vec![
                Job { account_id: "busy".to_owned(), kind: Kind::Pelican },
                Job { account_id: "fresh-idle".to_owned(), kind: Kind::Candy },
                Job { account_id: "idle".to_owned(), kind: Kind::Candy },
            ]
        );
    }

    #[test]
    fn not_due_yet_and_manual_requests() {
        let now = 10_000_000_000;
        // 新装默认关闭定时检测；这几个用例测的是打开以后的排程
        let settings = Settings { enabled: true, ..Settings::default() };
        let accounts = vec![account("a"), account("b")];
        let mut entries = BTreeMap::new();
        let mut a = entry("a");
        a.candy_started_at = Some(now - 5 * 60_000);
        entries.insert("a".to_owned(), a);
        let mut b = entry("b");
        b.candy_started_at = Some(now - 5 * 60_000);
        b.forced = Some(Requested::Pelican);
        entries.insert("b".to_owned(), b);
        let jobs = plan_jobs(now, &settings, &accounts, &entries, &BTreeMap::new(), &BTreeSet::new());
        assert_eq!(jobs, vec![Job { account_id: "b".to_owned(), kind: Kind::Pelican }]);
        let mut off = settings.clone();
        off.enabled = false;
        let jobs = plan_jobs(now, &off, &accounts, &entries, &BTreeMap::new(), &BTreeSet::new());
        assert_eq!(jobs.len(), 1, "关闭定时检测时手动请求照常执行");
    }

    #[test]
    fn retries_wait_for_their_time() {
        let now = 10_000_000_000;
        // 新装默认关闭定时检测；这几个用例测的是打开以后的排程
        let settings = Settings { enabled: true, ..Settings::default() };
        let accounts = vec![account("a")];
        let mut a = entry("a");
        a.retry_at = Some(now + 60_000);
        a.retry_kind = Some(Kind::Candy);
        let mut entries = BTreeMap::from([("a".to_owned(), a.clone())]);
        assert!(plan_jobs(now, &settings, &accounts, &entries, &BTreeMap::new(), &BTreeSet::new()).is_empty());
        a.retry_at = Some(now - 1);
        entries.insert("a".to_owned(), a);
        assert_eq!(
            plan_jobs(now, &settings, &accounts, &entries, &BTreeMap::new(), &BTreeSet::new()),
            vec![Job { account_id: "a".to_owned(), kind: Kind::Candy }]
        );
    }

    #[test]
    fn parses_native_accounts() {
        let items = vec![json!({
            "id": "acct_1",
            "status": "quota_paused",
            "planType": "plus",
            "quotaSettings": {"codex:18000s": {"limitPercent": 98, "warmup": null}},
            "groups": [{"name": "主池"}, {"name": "智商检测（插件）"}],
            "quota": {"windows": [
                {"key": "codex:18000s", "accountWide": true, "labelDisplay": "5小时额度", "usedPercent": 98.5, "resetAt": "2026-12-14T10:00:00Z"},
                {"key": "codex:604800s", "accountWide": true, "labelDisplay": "周额度", "usedPercent": 40.0, "resetAt": null},
                {"key": "model:x", "accountWide": false, "labelDisplay": "专属", "usedPercent": 1.0}
            ]}
        })];
        let native = parse_native(&items);
        let info = &native["acct_1"];
        assert_eq!(info.status, "quota_paused");
        assert_eq!(info.windows.len(), 2);
        assert_eq!(info.windows[0].limit, Some(98));
        assert_eq!(info.groups, vec!["主池".to_owned()]);
        assert_eq!(unavailable_reason(Some(info)), Some("已达设定的限额，暂停中"));
    }
}
