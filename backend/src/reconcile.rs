//! 维护轮次即定时器：宿主每轮结束后约 30 秒再次调用，本处理器挑出到期账号检测
//!
//! 同一实例的维护调用串行执行，所以轮次开始时仍是 running 的记录一定是上次被中断的

use crate::{
    host::{list_accounts, log},
    probe::{self, Tracker},
    store::{
        self, Entry, QUEUE_KEY, Queue, SETTINGS_KEY, SETTINGS_NS, SUMMARY_KEY, SUMMARY_NS,
        Settings, Status, Summary, now_ms,
    },
};
use futures_util::future::join_all;
use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::host::LogLevel,
    client::{Empty, HostClient, TypedCall, TypedReply},
};
use serde_json::json;
use std::{collections::VecDeque, time::Duration};
use tokio::sync::Mutex;

/// 剩余预算不足以完成一次检测时不再领取新账号，留给下一轮
const START_MARGIN: Duration = Duration::from_secs(30);

pub async fn reconcile(call: TypedCall<Empty>) -> Result<TypedReply<Empty>, PluginFault> {
    let host = call.host;
    let (settings, _) = store::load::<Settings>(&host, SETTINGS_NS, SETTINGS_KEY).await?;
    let (summary, version) = store::load::<Summary>(&host, SUMMARY_NS, SUMMARY_KEY).await?;
    let tracker = Tracker::new(host.clone(), summary, version);

    let accounts = match list_accounts(&host).await {
        Ok(accounts) => accounts,
        Err(fault) => {
            log(
                &host,
                "pelican_iq.list_accounts_failed",
                LogLevel::Warn,
                json!({ "code": fault.code }),
            )
            .await;
            return Err(fault);
        }
    };
    let queue = take_queue(&host).await?;
    let now = now_ms();
    let interval_ms = i64::from(settings.interval_minutes) * 60_000;

    // 同步账号资料、清理已删除账号、修复中断记录、合并手动队列
    tracker
        .replace(|summary| {
            summary
                .entries
                .retain(|id, _| accounts.iter().any(|account| &account.account_id == id));
            for account in &accounts {
                let entry = summary
                    .entries
                    .entry(account.account_id.clone())
                    .or_insert_with(|| Entry {
                        account_id: account.account_id.clone(),
                        ..Entry::default()
                    });
                entry.name.clone_from(&account.name);
                entry.email.clone_from(&account.email);
                entry.plan_type.clone_from(&account.plan_type);
                entry
                    .authentication_kind
                    .clone_from(&account.authentication_kind);
                if entry.status == Status::Running {
                    entry.status = Status::Failed;
                    entry.error = Some("检测被中断（插件重启或超出维护预算）".to_owned());
                }
                if account.enabled && (queue.all || queue.account_ids.contains(&account.account_id))
                {
                    entry.forced = true;
                }
                if entry.forced && entry.status != Status::Running {
                    entry.status = Status::Queued;
                }
            }
            summary.last_round_at = Some(now);
        })
        .await?;

    let can_run = !settings.client_key_id.is_empty() && !settings.model.is_empty();
    if !can_run {
        return Ok(TypedReply::new(Empty {}));
    }

    // 手动请求优先，其次是最久没检测的账号；未启用定时检测时只跑手动请求
    let summary = tracker.snapshot().await;
    let mut due: Vec<&Entry> = accounts
        .iter()
        .filter(|account| account.enabled)
        .filter_map(|account| summary.entries.get(&account.account_id))
        .filter(|entry| {
            entry.forced
                || (settings.enabled
                    && entry
                        .started_at
                        .is_none_or(|started| now - started >= interval_ms))
        })
        .collect();
    due.sort_by_key(|entry| (!entry.forced, entry.started_at.unwrap_or(0)));
    let pending: Mutex<VecDeque<String>> = Mutex::new(
        due.into_iter()
            .map(|entry| entry.account_id.clone())
            .collect(),
    );
    if pending.lock().await.is_empty() {
        return Ok(TypedReply::new(Empty {}));
    }

    let per_probe = Duration::from_secs(u64::from(settings.timeout_seconds)) + START_MARGIN;
    let workers = (0..settings.concurrency).map(|_| async {
        loop {
            // 预算按父调用计算；不够完成一次检测就把剩余账号留给下一轮
            if host
                .remaining_budget()
                .is_some_and(|remaining| remaining < per_probe)
            {
                return;
            }
            let Some(account_id) = pending.lock().await.pop_front() else {
                return;
            };
            probe::run(&host, &tracker, &settings, &account_id).await;
        }
    });
    join_all(workers).await;
    Ok(TypedReply::new(Empty {}))
}

/// 读出页面提交的手动检测请求并清空；清空冲突说明页面刚追加了请求，重读后再取
async fn take_queue(host: &HostClient) -> Result<Queue, PluginFault> {
    for _ in 0..4 {
        let (queue, version) = store::load::<Queue>(host, SETTINGS_NS, QUEUE_KEY).await?;
        if !queue.all && queue.account_ids.is_empty() {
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
