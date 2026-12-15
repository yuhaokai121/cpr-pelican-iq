//! 观察请求完成事件，记录每个账号最近一次「客户」请求的时间，用来区分在用账号和空闲账号。
//!
//! 只在内存里更新（观察调用只有 2 秒预算，不写状态）；维护轮次把有变化的部分存进 `settings/activity`，
//! 插件重启后从那里接着用。本插件自己的检测请求（专用 Key）不算客户请求。

use crate::store::{self, ACTIVITY_KEY, Activity, SETTINGS_NS};
use gateway_plugin_sdk::{
    PluginFault,
    call::observation::{Event, RequestOutcome},
    client::{Empty, HostClient, TypedCall, TypedReply},
};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, MutexGuard, OnceLock};

#[derive(Default)]
struct State {
    accounts: BTreeMap<String, i64>,
    ignored_keys: BTreeSet<String>,
    dirty: bool,
    loaded: bool,
}

fn state() -> MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE
        .get_or_init(|| Mutex::new(State::default()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub async fn observe(call: TypedCall<Event>) -> Result<TypedReply<Empty>, PluginFault> {
    if let Event::RequestCompleted(event) = &call.request {
        if let Some(account_id) = event.account_id.as_deref() {
            // 没进入上游的拒绝不算使用
            if event.terminal.outcome != RequestOutcome::Rejected {
                let at = i64::try_from(event.completed_at_ms).unwrap_or(i64::MAX);
                let mut state = state();
                let ours = event
                    .client_key_id
                    .as_ref()
                    .is_some_and(|key| state.ignored_keys.contains(key));
                if !ours {
                    let slot = state.accounts.entry(account_id.to_owned()).or_insert(0);
                    if at > *slot {
                        *slot = at;
                        state.dirty = true;
                    }
                }
            }
        }
    }
    Ok(TypedReply::new(Empty {}))
}

/// 检测用的 Key 不算客户请求
pub fn ignore_keys(keys: impl IntoIterator<Item = String>) {
    let mut state = state();
    state.ignored_keys = keys.into_iter().filter(|key| !key.is_empty()).collect();
}

pub fn snapshot() -> BTreeMap<String, i64> {
    state().accounts.clone()
}

/// 插件启动后第一次维护时读回上次保存的记录（取较新的值）
pub async fn load_once(host: &HostClient) {
    if state().loaded {
        return;
    }
    if let Ok((saved, _)) = store::load::<Activity>(host, SETTINGS_NS, ACTIVITY_KEY).await {
        let mut state = state();
        for (account, at) in saved.accounts {
            let slot = state.accounts.entry(account).or_insert(0);
            if at > *slot {
                *slot = at;
            }
        }
        state.loaded = true;
    }
}

/// 有变化时保存；只保留现存账号、最近 30 天的记录
pub async fn persist(host: &HostClient, existing: &BTreeSet<String>, now: i64) {
    let accounts = {
        let mut state = state();
        if !state.dirty {
            return;
        }
        state
            .accounts
            .retain(|account, at| existing.contains(account) && now - *at < 30 * 24 * 3600 * 1000);
        state.dirty = false;
        state.accounts.clone()
    };
    let result = store::update::<Activity, _>(host, SETTINGS_NS, ACTIVITY_KEY, |saved| {
        saved.accounts.clone_from(&accounts);
    })
    .await;
    if result.is_err() {
        state().dirty = true;
    }
}
