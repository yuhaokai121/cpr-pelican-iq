//! 单个账号的一次检测，以及多个并发检测共享的摘要写入

use crate::{
    host::{describe_fault, log},
    model::{Target, generate},
    score::{evaluate, extract_html},
    store::{self, Entry, RunMeta, SUMMARY_KEY, SUMMARY_NS, Settings, Status, Summary, now_ms},
};
use gateway_plugin_sdk::{ErrorCode, PluginFault, call::host::LogLevel, client::HostClient};
use serde_json::json;
use std::time::Duration;
use tokio::sync::Mutex;

/// 本轮维护持有的摘要副本；所有写入串行化，避免并发检测互相覆盖
pub struct Tracker {
    host: HostClient,
    summary: Mutex<(Summary, Option<u64>)>,
}

impl Tracker {
    pub fn new(host: HostClient, summary: Summary, version: Option<u64>) -> Self {
        Self {
            host,
            summary: Mutex::new((summary, version)),
        }
    }

    /// 修改一条账号摘要并立即落盘；冲突时以最新记录为基础重放修改
    pub async fn update_entry<F>(&self, account_id: &str, mut change: F) -> Result<(), PluginFault>
    where
        F: FnMut(&mut Entry),
    {
        let mut guard = self.summary.lock().await;
        let mut attempts = 0;
        loop {
            let (summary, version) = &mut *guard;
            if let Some(entry) = summary.entries.get_mut(account_id) {
                change(entry);
            }
            match store::save(&self.host, SUMMARY_NS, SUMMARY_KEY, summary, *version).await {
                Ok(next) => {
                    *version = Some(next);
                    return Ok(());
                }
                Err(fault) if fault.code == ErrorCode::Conflict && attempts < 3 => {
                    attempts += 1;
                    *guard = store::load(&self.host, SUMMARY_NS, SUMMARY_KEY).await?;
                }
                Err(fault) => return Err(fault),
            }
        }
    }

    pub async fn snapshot(&self) -> Summary {
        self.summary.lock().await.0.clone()
    }

    pub async fn replace(&self, change: impl FnOnce(&mut Summary)) -> Result<(), PluginFault> {
        let mut guard = self.summary.lock().await;
        let (summary, version) = &mut *guard;
        change(summary);
        *version = Some(store::save(&self.host, SUMMARY_NS, SUMMARY_KEY, summary, *version).await?);
        Ok(())
    }
}

/// 检测一个账号；失败只记录到该账号的摘要，不中断本轮其他账号
pub async fn run(host: &HostClient, tracker: &Tracker, settings: &Settings, account_id: &str) {
    let started_at = now_ms();
    let marked = tracker
        .update_entry(account_id, |entry| {
            entry.status = Status::Running;
            entry.forced = false;
            entry.started_at = Some(started_at);
            entry.error = None;
        })
        .await;
    if marked.is_err() {
        return;
    }

    let target = Target {
        client_key_id: &settings.client_key_id,
        model: &settings.model,
        reasoning_effort: &settings.reasoning_effort,
        account_id,
        prompt: &settings.prompt,
    };
    let timeout = Duration::from_secs(u64::from(settings.timeout_seconds));
    let outcome = match tokio::time::timeout(timeout, generate(host, &target)).await {
        Ok(result) => result,
        Err(_) => Err(PluginFault::new(
            ErrorCode::Timeout,
            format!("{} 秒内未完成生成", settings.timeout_seconds),
        )),
    };
    let finished_at = now_ms();
    let duration_ms = finished_at - started_at;

    match outcome {
        Ok(generation) => {
            let html = extract_html(&generation.text);
            let (checks, score) = evaluate(&html);
            let stored = store::save_html(host, account_id, &html, finished_at).await;
            let html_bytes = u64::try_from(html.len()).unwrap_or(u64::MAX);
            let meta = RunMeta {
                finished_at,
                started_at,
                duration_ms,
                success: true,
                score: Some(score),
                checks: Some(checks.clone()),
                model: generation.model.clone(),
                output_tokens: generation.output_tokens,
                reasoning_tokens: generation.reasoning_tokens,
                finish_reason: generation.finish_reason.clone(),
                html_bytes: Some(html_bytes),
                has_html: false,
                error: None,
            };
            let recorded =
                store::record_run(host, account_id, meta, Some(&html), settings.history_limit)
                    .await;
            let _ = tracker
                .update_entry(account_id, |entry| {
                    entry.status = Status::Success;
                    entry.finished_at = Some(finished_at);
                    entry.duration_ms = Some(duration_ms);
                    entry.runs += 1;
                    entry.successes += 1;
                    entry.last_success_at = Some(finished_at);
                    entry.score = Some(score);
                    entry.checks = Some(checks.clone());
                    entry.model.clone_from(&generation.model);
                    entry.output_tokens = generation.output_tokens;
                    entry.reasoning_tokens = generation.reasoning_tokens;
                    entry.finish_reason.clone_from(&generation.finish_reason);
                    entry.html_bytes = Some(html_bytes);
                    entry.error = match (&stored, &recorded) {
                        (Err(fault), _) => {
                            Some(format!("HTML 保存失败：{}", describe_fault(fault)))
                        }
                        (_, Err(fault)) => Some(format!("历史保存失败：{}", describe_fault(fault))),
                        _ => None,
                    };
                })
                .await;
        }
        Err(fault) => {
            let message = describe_fault(&fault);
            let meta = RunMeta {
                finished_at,
                started_at,
                duration_ms,
                error: Some(message.clone()),
                ..RunMeta::default()
            };
            let _ = store::record_run(host, account_id, meta, None, settings.history_limit).await;
            log(
                host,
                "pelican_iq.probe_failed",
                LogLevel::Warn,
                json!({ "code": fault.code, "http_status": fault.http_status }),
            )
            .await;
            let _ = tracker
                .update_entry(account_id, |entry| {
                    entry.status = Status::Failed;
                    entry.finished_at = Some(finished_at);
                    entry.duration_ms = Some(duration_ms);
                    entry.runs += 1;
                    entry.error = Some(message.clone());
                })
                .await;
        }
    }
}
