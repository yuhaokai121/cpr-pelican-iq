//! 管理页面的接口；页面只写设置与手动队列，检测本身由维护轮次执行

use crate::{
    host::{describe_fault, list_accounts, list_keys, list_models},
    store::{
        self, Entry, HISTORY_NS, HTML_NS, History, HtmlRecord, QUEUE_KEY, Queue, RUNS_NS,
        RunMeta, SETTINGS_KEY, SETTINGS_NS, SUMMARY_KEY, SUMMARY_NS, Settings, Status, Summary,
        now_ms, run_key,
    },
};
use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::management::{
        ManagementPage, ManagementRegistration, ManagementRequest, ManagementResource,
        ManagementResponse, ManagementRoute,
    },
    client::{TypedCall, TypedReply},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const JSON: &str = "application/json";

pub fn registration() -> ManagementRegistration {
    let get = |path: &str| ManagementRoute {
        method: "GET".to_owned(),
        path: path.to_owned(),
        request_content_types: Vec::new(),
        response_content_types: vec![JSON.to_owned()],
    };
    let post = |path: &str| ManagementRoute {
        method: "POST".to_owned(),
        path: path.to_owned(),
        request_content_types: vec![JSON.to_owned()],
        response_content_types: vec![JSON.to_owned()],
    };
    ManagementRegistration {
        routes: vec![
            get("api/overview"),
            get("api/models"),
            get("api/html"),
            get("api/history"),
            get("api/run-html"),
            post("api/settings"),
            post("api/run"),
        ],
        resources: ["web/index.html", "web/app.js", "web/app.css"]
            .into_iter()
            .map(|path| ManagementResource {
                path: path.to_owned(),
                public: false,
            })
            .collect(),
        pages: vec![ManagementPage {
            id: "pelican-iq".to_owned(),
            title: "账号智商检测".to_owned(),
            description: Some("定时让每个账号画一只骑自行车的鹈鹕".to_owned()),
            entry: "web/index.html".to_owned(),
            icon: None,
        }],
        callbacks: Vec::new(),
    }
}

type Reply = Result<TypedReply<ManagementResponse>, PluginFault>;

fn respond(status: u16, body: &impl Serialize) -> Reply {
    let payload = serde_json::to_vec(body)
        .map_err(|_| PluginFault::new(ErrorCode::Fault, "响应编码失败"))?;
    Ok(TypedReply::new(ManagementResponse {
        status,
        content_type: JSON.to_owned(),
        headers: Vec::new(),
    })
    .with_payload(payload))
}

fn error(status: u16, message: impl Into<String>) -> Reply {
    respond(status, &json!({ "error": message.into() }))
}

fn query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (key == name).then(|| percent_decode(value))
    })
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => out.push(b' '),
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            byte => out.push(byte),
        }
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub async fn handle(call: TypedCall<ManagementRequest>) -> Reply {
    let result = route(&call).await;
    match result {
        Ok(reply) => Ok(reply),
        Err(fault) => error(502, describe_fault(&fault)),
    }
}

async fn route(call: &TypedCall<ManagementRequest>) -> Reply {
    let request = &call.request;
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "api/overview") => overview(call).await,
        ("GET", "api/models") => {
            let Some(key) = query_param(&request.query, "clientKeyId").filter(|key| !key.is_empty())
            else {
                return error(400, "缺少 clientKeyId");
            };
            respond(200, &json!({ "models": list_models(&call.host, &key).await? }))
        }
        ("GET", "api/html") => {
            let Some(account_id) = query_param(&request.query, "accountId") else {
                return error(400, "缺少 accountId");
            };
            let (record, _) =
                store::load::<Option<HtmlRecord>>(&call.host, HTML_NS, &account_id).await?;
            match record {
                Some(record) => respond(200, &record),
                None => error(404, "该账号还没有生成结果"),
            }
        }
        ("GET", "api/history") => {
            let Some(account_id) = query_param(&request.query, "accountId") else {
                return error(400, "缺少 accountId");
            };
            history(call, &account_id).await
        }
        ("GET", "api/run-html") => {
            let Some(account_id) = query_param(&request.query, "accountId") else {
                return error(400, "缺少 accountId");
            };
            let Some(finished_at) = query_param(&request.query, "finishedAt")
                .and_then(|value| value.parse::<i64>().ok())
            else {
                return error(400, "缺少 finishedAt");
            };
            let (record, _) = store::load::<Option<HtmlRecord>>(
                &call.host,
                RUNS_NS,
                &run_key(&account_id, finished_at),
            )
            .await?;
            let record = match record {
                Some(record) => Some(record),
                // 升级前的结果只存在「最近一次」记录里
                None => store::load::<Option<HtmlRecord>>(&call.host, HTML_NS, &account_id)
                    .await?
                    .0
                    .filter(|record| record.finished_at == finished_at),
            };
            match record {
                Some(record) => respond(200, &record),
                None => error(404, "这次检测的结果已不在保留范围内"),
            }
        }
        ("POST", "api/settings") => save_settings(call).await,
        ("POST", "api/run") => enqueue(call).await,
        _ => error(404, "接口不存在"),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountView {
    #[serde(flatten)]
    entry: Entry,
    enabled: bool,
    credential_state: String,
}

async fn overview(call: &TypedCall<ManagementRequest>) -> Reply {
    let host = &call.host;
    let (settings, _) = store::load::<Settings>(host, SETTINGS_NS, SETTINGS_KEY).await?;
    let (summary, _) = store::load::<Summary>(host, SUMMARY_NS, SUMMARY_KEY).await?;
    let (queue, _) = store::load::<Queue>(host, SETTINGS_NS, QUEUE_KEY).await?;
    let accounts = list_accounts(host).await?;
    // Key 目录读取失败不影响卡片展示
    let keys = list_keys(host).await.unwrap_or_default();

    let views: Vec<AccountView> = accounts
        .into_iter()
        .map(|account| {
            let mut entry = summary
                .entries
                .get(&account.account_id)
                .cloned()
                .unwrap_or_default();
            // 维护轮次尚未同步的新账号，先用宿主资料填充
            entry.account_id.clone_from(&account.account_id);
            entry.name.clone_from(&account.name);
            entry.email.clone_from(&account.email);
            entry.plan_type.clone_from(&account.plan_type);
            entry.authentication_kind.clone_from(&account.authentication_kind);
            if account.enabled
                && entry.status != Status::Running
                && (queue.all || queue.account_ids.contains(&account.account_id))
            {
                entry.status = Status::Queued;
            }
            AccountView {
                entry,
                enabled: account.enabled,
                credential_state: account.credential_state,
            }
        })
        .collect();

    respond(
        200,
        &json!({
            "now": now_ms(),
            "settings": settings,
            "keys": keys,
            "accounts": views,
            "lastRoundAt": summary.last_round_at,
        }),
    )
}

/// 账号的检测历史，从新到旧；升级前只有「最近一次」结果时，用它和摘要补出一条
async fn history(call: &TypedCall<ManagementRequest>, account_id: &str) -> Reply {
    let host = &call.host;
    let (mut history, _) = store::load::<History>(host, HISTORY_NS, account_id).await?;
    if history.runs.is_empty() {
        let (latest, _) = store::load::<Option<HtmlRecord>>(host, HTML_NS, account_id).await?;
        if let Some(latest) = latest {
            let (summary, _) = store::load::<Summary>(host, SUMMARY_NS, SUMMARY_KEY).await?;
            let entry = summary
                .entries
                .get(account_id)
                .filter(|entry| entry.last_success_at == Some(latest.finished_at));
            history.runs.push(RunMeta {
                finished_at: latest.finished_at,
                success: true,
                has_html: true,
                score: entry.and_then(|entry| entry.score),
                checks: entry.and_then(|entry| entry.checks.clone()),
                model: entry.and_then(|entry| entry.model.clone()),
                output_tokens: entry.and_then(|entry| entry.output_tokens),
                reasoning_tokens: entry.and_then(|entry| entry.reasoning_tokens),
                duration_ms: entry.and_then(|entry| entry.duration_ms).unwrap_or(0),
                ..RunMeta::default()
            });
        }
    }
    history.runs.reverse();
    respond(200, &json!({ "runs": history.runs }))
}

async fn save_settings(call: &TypedCall<ManagementRequest>) -> Reply {
    let settings: Settings = match serde_json::from_slice(&call.payload) {
        Ok(settings) => settings,
        Err(_) => return error(400, "设置格式无效"),
    };
    let settings = match settings.normalized() {
        Ok(settings) => settings,
        Err(message) => return error(400, message),
    };
    let (_, version) =
        store::load::<serde_json::Value>(&call.host, SETTINGS_NS, SETTINGS_KEY).await?;
    store::save(&call.host, SETTINGS_NS, SETTINGS_KEY, &settings, version).await?;
    respond(200, &json!({ "settings": settings }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    #[serde(default)]
    all: bool,
    #[serde(default)]
    account_ids: Vec<String>,
}

async fn enqueue(call: &TypedCall<ManagementRequest>) -> Reply {
    let request: RunRequest = match serde_json::from_slice(&call.payload) {
        Ok(request) => request,
        Err(_) => return error(400, "请求格式无效"),
    };
    if !request.all && request.account_ids.is_empty() {
        return error(400, "请选择要检测的账号");
    }
    if request.account_ids.len() > 2000 {
        return error(400, "账号数量过多");
    }
    store::update::<Queue, _>(&call.host, SETTINGS_NS, QUEUE_KEY, |queue| {
        queue.all |= request.all;
        for id in &request.account_ids {
            if !queue.account_ids.contains(id) {
                queue.account_ids.push(id.clone());
            }
        }
    })
    .await?;
    respond(200, &json!({ "queued": true }))
}
