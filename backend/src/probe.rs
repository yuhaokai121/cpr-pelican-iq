//! 单个账号的一次检测（鹈鹕题或糖果题）；失败只记录到该账号的卡片，不中断本轮其他账号

use crate::{
    host::{describe_fault, log},
    model::{Generation, Target, generate},
    score::{evaluate, extract_html, judge_candy},
    store::{
        self, CANDY_RECENT, CandyMark, CandyResult, Entry, ErrorKind, Kind, PelicanResult, RunMeta,
        Settings, Status, Tracker, candy_needs_confirm, now_ms, refresh_grade,
    },
};
use gateway_plugin_sdk::{ErrorCode, PluginFault, call::host::LogLevel, client::HostClient};
use serde_json::json;

pub const PELICAN_INSTRUCTIONS: &str =
    "You are a careful front-end engineer. Reply with one complete, self-contained HTML document.";
pub const CANDY_INSTRUCTIONS: &str =
    "你是严谨的数学解题助手。仔细审题，写出推理过程，最后一行按题目要求写出最终答案。";

/// 同一种临时故障最多连续重试几次，之后回到正常间隔
const MAX_RETRIES: u8 = 2;
/// 糖果题答错后多久复测一次
const CONFIRM_DELAY_MS: i64 = 60_000;

pub async fn run(
    host: &HostClient,
    tracker: &Tracker,
    settings: &Settings,
    client_key_id: &str,
    account_id: &str,
    kind: Kind,
) {
    let started_at = now_ms();
    let marked = tracker
        .update_entry(account_id, |entry| {
            entry.status = Status::Running;
            entry.running_kind = Some(kind);
            entry.forced = None;
            entry.started_at = Some(started_at);
            match kind {
                Kind::Pelican => entry.pelican_started_at = Some(started_at),
                Kind::Candy => entry.candy_started_at = Some(started_at),
            }
            entry.retry_at = None;
        })
        .await;
    if marked.is_err() {
        return;
    }

    let (instructions, prompt, effort) = match kind {
        Kind::Pelican => (PELICAN_INSTRUCTIONS, settings.prompt.as_str(), settings.reasoning_effort.as_str()),
        Kind::Candy => (CANDY_INSTRUCTIONS, settings.candy_prompt.as_str(), settings.candy_reasoning_effort.as_str()),
    };
    let target = Target {
        client_key_id,
        model: &settings.model,
        reasoning_effort: effort,
        account_id,
        instructions,
        prompt,
    };
    let timeout = settings.timeout(kind);
    let outcome = match tokio::time::timeout(timeout, generate(host, &target)).await {
        Ok(Ok(generation)) if generation.text.trim().is_empty() => Err(PluginFault::new(
            ErrorCode::Upstream,
            "模型没有返回任何内容",
        )),
        Ok(result) => result,
        Err(_) => Err(PluginFault::new(
            ErrorCode::Timeout,
            format!("{} 秒内没有生成完", timeout.as_secs()),
        )),
    };
    let finished_at = now_ms();
    let duration_ms = finished_at - started_at;
    match (outcome, kind) {
        (Ok(generation), Kind::Pelican) => {
            pelican_done(host, tracker, settings, account_id, generation, started_at, finished_at).await;
        }
        (Ok(generation), Kind::Candy) => {
            candy_done(host, tracker, settings, account_id, generation, started_at, finished_at).await;
        }
        (Err(fault), _) => {
            let (error_kind, message) = classify(&fault);
            let meta = RunMeta {
                finished_at,
                started_at,
                duration_ms,
                kind,
                error: Some(message.clone()),
                error_kind: Some(error_kind),
                ..RunMeta::default()
            };
            let _ = store::record_run(host, account_id, meta, None, settings.history_limit).await;
            log(
                host,
                "pelican_iq.probe_failed",
                LogLevel::Warn,
                json!({ "kind": kind, "code": fault.code, "http_status": fault.http_status, "class": error_kind }),
            )
            .await;
            let retry_ms = i64::from(settings.retry_minutes) * 60_000;
            let _ = tracker
                .update_entry(account_id, |entry| {
                    entry.status = Status::Failed;
                    entry.running_kind = None;
                    entry.finished_at = Some(finished_at);
                    entry.duration_ms = Some(duration_ms);
                    entry.last_kind = Some(kind);
                    entry.runs += 1;
                    entry.error = Some(message.clone());
                    entry.error_kind = Some(error_kind);
                    match error_kind {
                        ErrorKind::Transient | ErrorKind::Timeout if entry.retries < MAX_RETRIES => {
                            entry.retries += 1;
                            entry.retry_at = Some(finished_at + retry_ms);
                            entry.retry_kind = Some(kind);
                        }
                        _ => {
                            entry.retries = 0;
                            entry.retry_at = None;
                            entry.retry_kind = None;
                        }
                    }
                })
                .await;
        }
    }
}

async fn pelican_done(
    host: &HostClient,
    tracker: &Tracker,
    settings: &Settings,
    account_id: &str,
    generation: Generation,
    started_at: i64,
    finished_at: i64,
) {
    let duration_ms = finished_at - started_at;
    let html = extract_html(&generation.text);
    let evaluation = evaluate(&html, generation.finish_reason.as_deref());
    let html_bytes = u64::try_from(html.len()).unwrap_or(u64::MAX);
    let meta = RunMeta {
        finished_at,
        started_at,
        duration_ms,
        kind: Kind::Pelican,
        success: true,
        score: Some(evaluation.score),
        static_score: Some(evaluation.score),
        checks: Some(evaluation.checks.clone()),
        issues: evaluation.issues.clone(),
        model: generation.model.clone(),
        output_tokens: generation.output_tokens,
        reasoning_tokens: generation.reasoning_tokens,
        finish_reason: generation.finish_reason.clone(),
        html_bytes: Some(html_bytes),
        ..RunMeta::default()
    };
    let recorded = store::record_run(host, account_id, meta, Some(&html), settings.history_limit).await;
    let result = PelicanResult {
        finished_at,
        duration_ms,
        score: evaluation.score,
        static_score: evaluation.score,
        checks: evaluation.checks,
        issues: evaluation.issues,
        visual: None,
        scripted: evaluation.scripted,
        model: generation.model,
        output_tokens: generation.output_tokens,
        reasoning_tokens: generation.reasoning_tokens,
        finish_reason: generation.finish_reason,
        html_bytes: Some(html_bytes),
    };
    let _ = tracker
        .update_entry(account_id, |entry| {
            succeeded(entry, Kind::Pelican, finished_at, duration_ms);
            entry.pelican = Some(result.clone());
            entry.error = recorded
                .as_ref()
                .err()
                .map(|fault| format!("历史保存失败：{}", describe_fault(fault)));
            refresh_grade(entry);
        })
        .await;
}

async fn candy_done(
    host: &HostClient,
    tracker: &Tracker,
    settings: &Settings,
    account_id: &str,
    generation: Generation,
    started_at: i64,
    finished_at: i64,
) {
    let duration_ms = finished_at - started_at;
    let (passed, answer) = judge_candy(&generation.text, &settings.candy_answer);
    let meta = RunMeta {
        finished_at,
        started_at,
        duration_ms,
        kind: Kind::Candy,
        success: true,
        passed: Some(passed),
        answer: answer.clone(),
        model: generation.model.clone(),
        output_tokens: generation.output_tokens,
        reasoning_tokens: generation.reasoning_tokens,
        finish_reason: generation.finish_reason.clone(),
        html_bytes: Some(u64::try_from(generation.text.len()).unwrap_or(u64::MAX)),
        ..RunMeta::default()
    };
    let recorded =
        store::record_run(host, account_id, meta, Some(&generation.text), settings.history_limit).await;
    let result = CandyResult {
        finished_at,
        duration_ms,
        passed,
        answer: answer.clone(),
        model: generation.model,
        output_tokens: generation.output_tokens,
        reasoning_tokens: generation.reasoning_tokens,
        finish_reason: generation.finish_reason,
    };
    let _ = tracker
        .update_entry(account_id, |entry| {
            succeeded(entry, Kind::Candy, finished_at, duration_ms);
            entry.candy = Some(result.clone());
            entry.candy_recent.push(CandyMark {
                at: finished_at,
                passed,
                answer: answer.clone(),
            });
            let excess = entry.candy_recent.len().saturating_sub(CANDY_RECENT);
            entry.candy_recent.drain(..excess);
            // 只错一次：一分钟后复测确认
            if candy_needs_confirm(entry) {
                entry.retry_at = Some(finished_at + CONFIRM_DELAY_MS);
                entry.retry_kind = Some(Kind::Candy);
            }
            entry.error = recorded
                .as_ref()
                .err()
                .map(|fault| format!("历史保存失败：{}", describe_fault(fault)));
            refresh_grade(entry);
        })
        .await;
}

fn succeeded(entry: &mut Entry, kind: Kind, finished_at: i64, duration_ms: i64) {
    entry.status = Status::Success;
    entry.running_kind = None;
    entry.finished_at = Some(finished_at);
    entry.duration_ms = Some(duration_ms);
    entry.last_kind = Some(kind);
    entry.runs += 1;
    entry.successes += 1;
    entry.error_kind = None;
    entry.retries = 0;
    entry.retry_at = None;
    entry.retry_kind = None;
}

/// 失败分类：账号本身不可用（额度、限额、限流）不算异常，临时故障稍后重试
pub fn classify(fault: &PluginFault) -> (ErrorKind, String) {
    let text = describe_fault(fault);
    let lower = fault.message.to_ascii_lowercase();
    let status = fault.http_status.unwrap_or(0);
    let has = |needles: &[&str]| needles.iter().any(|needle| lower.contains(needle) || fault.message.contains(needle));
    let kind = if has(&["no eligible gateway account", "quota", "usage limit", "usage_limit", "额度", "限额", "rate limit", "rate_limit", "限流", "account_policy_filtered"])
        || status == 429
    {
        ErrorKind::Unavailable
    } else if status == 401 || status == 403 || has(&["credential", "unauthorized", "凭据", "token_expired", "invalid_grant", "banned", "deactivated"]) {
        ErrorKind::Auth
    } else if fault.code == ErrorCode::Timeout || has(&["timed out", "timeout", "超时"]) {
        ErrorKind::Timeout
    } else if fault.code == ErrorCode::Cancelled
        || status >= 500
        || has(&["overloaded", "try again", "temporarily", "unavailable", "connection", "reset", "eof", "没有返回任何内容", "中断"])
    {
        ErrorKind::Transient
    } else {
        ErrorKind::Other
    };
    let message = match kind {
        ErrorKind::Unavailable => format!("账号暂不可用（额度用完、达到限额或限流）：{text}"),
        ErrorKind::Auth => format!("账号凭据异常：{text}"),
        ErrorKind::Timeout => format!("超时：{text}"),
        ErrorKind::Transient => format!("上游临时故障：{text}"),
        ErrorKind::Other => text,
    };
    (kind, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fault(code: ErrorCode, status: Option<u16>, message: &str) -> PluginFault {
        let mut fault = PluginFault::new(code, message);
        fault.http_status = status;
        fault
    }

    #[test]
    fn classifies_common_failures() {
        assert_eq!(
            classify(&fault(ErrorCode::Capacity, None, "No eligible gateway account has quota for this request.")).0,
            ErrorKind::Unavailable
        );
        assert_eq!(
            classify(&fault(ErrorCode::Upstream, Some(503), "Our servers are currently overloaded. Please try again later.")).0,
            ErrorKind::Transient
        );
        assert_eq!(classify(&fault(ErrorCode::Timeout, None, "300 秒内没有生成完")).0, ErrorKind::Timeout);
        assert_eq!(classify(&fault(ErrorCode::Upstream, Some(401), "unauthorized")).0, ErrorKind::Auth);
        assert_eq!(classify(&fault(ErrorCode::Rejected, Some(400), "bad model")).0, ErrorKind::Other);
    }
}
