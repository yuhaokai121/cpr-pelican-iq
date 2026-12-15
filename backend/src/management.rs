//! 管理页面的接口；页面只写设置与手动队列，检测本身由维护轮次执行

use crate::{
    activity,
    host::{describe_fault, list_accounts, list_keys, list_models},
    reconcile::is_active,
    score::apply_visual,
    store::{
        self, Entry, HISTORY_NS, HTML_NS, History, HtmlRecord, PROVISION_KEY, Provision,
        QUEUE_KEY, Queue, REPLAY_KEY, ROUND_KEY, RUNS_NS, ReplayGuard, Requested, Round,
        SETTINGS_KEY, SETTINGS_NS, Settings, Status, Visual, now_ms, refresh_grade, run_key,
    },
};
use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::management::{
        ManagementCallback, ManagementPage, ManagementRegistration, ManagementRequest,
        ManagementResource, ManagementResponse, ManagementRoute,
    },
    client::{HostClient, TypedCall, TypedReply},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const JSON: &str = "application/json";
const HTML: &str = "text/html; charset=utf-8";

/// 「在新标签页播放」的一次性回调路径：宿主给响应加 `sandbox allow-scripts` 与禁止联网的 CSP，
/// 插件再把模型的 HTML 放进沙箱内嵌框（见 [`play_page`]）。模型写的脚本可以完整运行，
/// 但拿不到网关的登录态、接口和网络，也不能把标签页跳到别的网站
pub const PLAY_PATH: &str = "play";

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
            post("api/replay-guard"),
            post("api/visual"),
        ],
        resources: [
            "web/index.html",
            "web/app.js",
            "web/app.css",
            "web/preview.js",
            "web/live.js",
        ]
        .into_iter()
        .map(|path| ManagementResource {
            path: path.to_owned(),
            public: false,
        })
        .collect(),
        pages: vec![ManagementPage {
            id: "pelican-iq".to_owned(),
            title: "账号智商检测".to_owned(),
            description: Some("在用账号画鹈鹕骑自行车、空闲账号做糖果题，自动判定降智".to_owned()),
            entry: "web/index.html".to_owned(),
            icon: None,
        }],
        callbacks: vec![ManagementCallback {
            path: PLAY_PATH.to_owned(),
            response_content_types: vec![HTML.to_owned()],
        }],
    }
}

type Reply = Result<TypedReply<ManagementResponse>, PluginFault>;

fn respond(status: u16, body: &impl Serialize) -> Reply {
    let payload =
        serde_json::to_vec(body).map_err(|_| PluginFault::new(ErrorCode::Fault, "响应编码失败"))?;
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
            let key = match query_param(&request.query, "clientKeyId").filter(|key| !key.is_empty()) {
                Some(key) => key,
                None => {
                    let (provision, _) =
                        store::load::<Provision>(&call.host, SETTINGS_NS, PROVISION_KEY).await?;
                    if provision.key_id.is_empty() {
                        return error(400, "缺少 clientKeyId");
                    }
                    provision.key_id
                }
            };
            respond(
                200,
                &json!({ "models": list_models(&call.host, &key).await? }),
            )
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
            match load_run(&call.host, &account_id, finished_at).await? {
                Some(record) => respond(200, &record),
                None => error(404, "这次检测的结果已不在保留范围内"),
            }
        }
        ("POST", "api/settings") => save_settings(call).await,
        ("POST", "api/run") => enqueue(call).await,
        ("POST", "api/replay-guard") => replay_guard(call).await,
        ("POST", "api/visual") => visual(call).await,
        _ => error(404, "接口不存在"),
    }
}

/// 按完成时间读取某次检测的 HTML
async fn load_run(
    host: &HostClient,
    account_id: &str,
    finished_at: i64,
) -> Result<Option<HtmlRecord>, PluginFault> {
    let (record, _) =
        store::load::<Option<HtmlRecord>>(host, RUNS_NS, &run_key(account_id, finished_at)).await?;
    if record.is_some() {
        return Ok(record);
    }
    // 升级前的结果只存在「最近一次」记录里
    Ok(store::load::<Option<HtmlRecord>>(host, HTML_NS, account_id)
        .await?
        .0
        .filter(|record| record.finished_at == finished_at))
}

fn html_reply(status: u16, body: String) -> Reply {
    Ok(TypedReply::new(ManagementResponse {
        status,
        content_type: HTML.to_owned(),
        headers: Vec::new(),
    })
    .with_payload(body.into_bytes()))
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// 回调出错时给新标签页的说明页；只有固定文字和转义后的原因，没有脚本
fn notice_page(message: &str) -> String {
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>账号智商检测</title>\
         <style>body{{font:15px/1.6 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#eef3f9;color:#1f2733}}\
         main{{background:#fff;border:1px solid #e3e8ef;border-radius:12px;padding:24px 28px;max-width:520px}}</style>\
         </head><body><main><h1 style=\"font-size:18px;margin:0 0 8px\">无法播放这次检测</h1><p style=\"margin:0\">{}</p></main></body></html>",
        escape_html(message)
    )
}

/// 新标签页的外层页面：模型的 HTML 放进 `sandbox="allow-scripts"` 的内嵌框里运行。
/// 宿主的 CSP 拦不住顶层页面跳转，模型脚本直接作为顶层页面运行时可以把标签页跳到外部网站；
/// 放进内嵌框后，没有 allow-top-navigation 和 allow-popups，脚本跳不动外层页面、也开不了新窗口，
/// 内嵌框自己的跳转又被宿主 CSP 的 `frame-src 'none'` 拦下。srcdoc 继承外层的 CSP，禁止联网照样生效
fn play_page(model_html: &str) -> String {
    format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>鹈鹕骑车回放 · 账号智商检测</title>\
         <style>html,body{{height:100%;margin:0}}body{{display:flex;flex-direction:column;background:#fff}}\
         header{{flex:none;padding:6px 14px;font:13px/1.5 system-ui,sans-serif;background:#1a1e25;color:#c9d1dc}}\
         iframe{{flex:1;width:100%;border:0;background:#fff}}</style>\
         </head><body><header>账号智商检测 · 下面是模型生成的页面，已禁止联网、跳转和弹出窗口</header>\
         <iframe sandbox=\"allow-scripts\" title=\"模型生成的页面\" srcdoc=\"{}\"></iframe></body></html>",
        escape_html(model_html)
    )
}

/// 一次性回调：返回某次检测生成的完整 HTML，供管理员在新标签页里看脚本驱动的完整动画。
/// 宿主在调用前已校验并消费票据；这里只按查询参数读取结果，不写任何状态
pub async fn callback(call: TypedCall<ManagementRequest>) -> Reply {
    let request = &call.request;
    if request.method != "GET" || request.path != PLAY_PATH {
        return html_reply(404, notice_page("回调地址不存在"));
    }
    let Some(account_id) = query_param(&request.query, "accountId").filter(|id| !id.is_empty())
    else {
        return html_reply(
            400,
            notice_page("链接缺少账号参数，请回到插件页面重新点「播放」"),
        );
    };
    let Some(finished_at) =
        query_param(&request.query, "finishedAt").and_then(|value| value.parse::<i64>().ok())
    else {
        return html_reply(
            400,
            notice_page("链接缺少检测时间，请回到插件页面重新点「播放」"),
        );
    };
    match load_run(&call.host, &account_id, finished_at).await {
        Ok(Some(record)) => html_reply(200, play_page(&record.html)),
        Ok(None) => html_reply(404, notice_page("这次检测的结果已不在保留范围内")),
        Err(fault) => html_reply(502, notice_page(&describe_fault(&fault))),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountView {
    #[serde(flatten)]
    entry: Entry,
    enabled: bool,
    credential_state: String,
    /// 最近一次客户请求（不含检测请求）
    last_activity_at: Option<i64>,
    active: bool,
}

async fn overview(call: &TypedCall<ManagementRequest>) -> Reply {
    let host = &call.host;
    let (settings, _) = store::load_settings(host).await?;
    let (provision, _) = store::load::<Provision>(host, SETTINGS_NS, PROVISION_KEY).await?;
    let (round, _) = store::load::<Round>(host, SETTINGS_NS, ROUND_KEY).await?;
    let entries = store::load_entries(host).await?;
    let (queue, _) = store::load::<Queue>(host, SETTINGS_NS, QUEUE_KEY).await?;
    let accounts = list_accounts(host).await?;
    // Key 目录读取失败不影响卡片展示
    let keys = list_keys(host).await.unwrap_or_default();
    let activity = activity::snapshot();
    let now = now_ms();

    let views: Vec<AccountView> = accounts
        .into_iter()
        .map(|account| {
            let mut entry = entries.get(&account.account_id).cloned().unwrap_or_default();
            // 维护轮次尚未同步的新账号，先用宿主资料填充
            entry.account_id.clone_from(&account.account_id);
            entry.name.clone_from(&account.name);
            entry.email.clone_from(&account.email);
            entry.plan_type.clone_from(&account.plan_type);
            entry.authentication_kind.clone_from(&account.authentication_kind);
            if account.enabled && entry.status != Status::Running {
                if let Some(requested) = queue.items.get(&account.account_id).copied().or(queue.all) {
                    entry.forced = Some(requested);
                    entry.status = Status::Queued;
                }
            }
            AccountView {
                last_activity_at: activity.get(&account.account_id).copied(),
                active: is_active(&settings, &activity, &account.account_id, now),
                entry,
                enabled: account.enabled,
                credential_state: account.credential_state,
            }
        })
        .collect();

    respond(
        200,
        &json!({
            "now": now,
            "settings": settings,
            "keys": keys,
            "provision": provision,
            "accounts": views,
            "lastRoundAt": round.last_round_at,
            "nativeOk": round.native_ok,
            "roundNote": round.note,
        }),
    )
}

/// 账号的检测历史，从新到旧
async fn history(call: &TypedCall<ManagementRequest>, account_id: &str) -> Reply {
    let (mut history, _) = store::load::<History>(&call.host, HISTORY_NS, account_id).await?;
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
    /// auto / pelican / candy
    #[serde(default)]
    kind: Requested,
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
        if request.all {
            queue.all = Some(request.kind);
        }
        for id in &request.account_ids {
            queue.items.insert(id.clone(), request.kind);
        }
    })
    .await?;
    respond(200, &json!({ "queued": true }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplayGuardRequest {
    session: String,
    #[serde(default)]
    key: Option<String>,
}

/// 页面回放脚本前后的登记，见 [`ReplayGuard`]
async fn replay_guard(call: &TypedCall<ManagementRequest>) -> Reply {
    let request: ReplayGuardRequest = match serde_json::from_slice(&call.payload) {
        Ok(request) => request,
        Err(_) => return error(400, "请求格式无效"),
    };
    if request.session.is_empty()
        || request.session.len() > 64
        || request.key.as_ref().is_some_and(|key| {
            // 按 JSON 转义后的长度算，存储记录才有确定的上限
            key.is_empty()
                || serde_json::to_string(key)
                    .map_or(true, |json| json.len() > ReplayGuard::MAX_KEY_JSON_BYTES)
        })
    {
        return error(400, "请求格式无效");
    }
    let now = now_ms();
    let guard = store::update::<ReplayGuard, _>(&call.host, SETTINGS_NS, REPLAY_KEY, |guard| {
        guard.begin(&request.session, request.key.as_deref(), now);
    })
    .await?;
    let blocked: Vec<&str> = guard
        .strikes
        .iter()
        .filter(|(key, _)| guard.blocked(key))
        .map(|(key, _)| key.as_str())
        .collect();
    let suspect: Vec<&str> = guard
        .strikes
        .iter()
        .filter(|(key, _)| !guard.blocked(key))
        .map(|(key, _)| key.as_str())
        .chain(guard.others(&request.session))
        .collect();
    respond(200, &json!({ "blocked": blocked, "suspect": suspect }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VisualRequest {
    account_id: String,
    finished_at: i64,
    #[serde(default)]
    wheels_found: u8,
    #[serde(default)]
    wheels_detached: bool,
    #[serde(default)]
    static_scene: bool,
    #[serde(default)]
    drift: Option<f64>,
    #[serde(default)]
    offscreen: Option<f64>,
    #[serde(default)]
    note: Option<String>,
}

/// 页面实际播放动画后测得的车轮情况写回：更新那次检测的星级；如果是该账号最近一次鹈鹕题，同时更新卡片
async fn visual(call: &TypedCall<ManagementRequest>) -> Reply {
    let request: VisualRequest = match serde_json::from_slice(&call.payload) {
        Ok(request) => request,
        Err(_) => return error(400, "请求格式无效"),
    };
    if request.account_id.is_empty() || request.account_id.len() > 256 {
        return error(400, "请求格式无效");
    }
    let clamp = |value: Option<f64>| {
        value
            .filter(|value| value.is_finite())
            .map(|value| value.clamp(0.0, 100.0))
    };
    let visual = Visual {
        checked_at: now_ms(),
        wheels_found: request.wheels_found.min(2),
        wheels_detached: request.wheels_detached,
        static_scene: request.static_scene,
        drift: clamp(request.drift),
        offscreen: clamp(request.offscreen),
        note: request.note.map(|note| note.chars().take(120).collect()),
    };
    let updated = store::record_visual(&call.host, &request.account_id, request.finished_at, &visual, |run| {
        apply_visual(run.static_score.or(run.score).unwrap_or(0), Some(&visual))
    })
    .await?;
    let Some(updated) = updated else {
        return error(404, "这次检测已不在历史里");
    };
    let finished_at = request.finished_at;
    store::update_entry(&call.host, &request.account_id, |entry| {
        if let Some(pelican) = entry
            .pelican
            .as_mut()
            .filter(|pelican| pelican.finished_at == finished_at)
        {
            pelican.visual = Some(visual.clone());
            pelican.score = apply_visual(pelican.static_score, Some(&visual));
            refresh_grade(entry);
        }
    })
    .await?;
    respond(200, &json!({ "score": updated.score, "visual": visual }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_replay_resources_in_manifest() {
        let registration = registration();
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../plugin.json")).expect("plugin.json");
        for resource in &registration.resources {
            assert!(
                manifest["resources"][&resource.path].is_string(),
                "{} 未写入 plugin.json",
                resource.path
            );
        }
        assert!(
            registration
                .routes
                .iter()
                .any(|route| route.path == "api/replay-guard")
        );
    }

    #[test]
    fn registers_play_callback_as_html() {
        let registration = registration();
        assert_eq!(registration.callbacks.len(), 1);
        assert_eq!(registration.callbacks[0].path, PLAY_PATH);
        assert_eq!(
            registration.callbacks[0].response_content_types,
            vec![HTML.to_owned()]
        );
    }

    #[test]
    fn notice_page_escapes_reason() {
        let page = notice_page("<script>alert(1)</script> & \"x\"");
        assert!(!page.contains("<script>"));
        assert!(page.contains("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;"));
    }

    #[test]
    fn play_page_sandboxes_model_html() {
        let model = "<!doctype html><script>top.location='https://evil.example/?a=1&b=2'</script>\
                     <p title=\"x\">it's</p>";
        let page = play_page(model);
        // 模型的标记只能出现在 srcdoc 属性里，且属性值不会被提前闭合
        assert!(!page.contains("<script"));
        assert!(!page.contains("evil.example/?a=1&b"));
        assert!(page.contains(
            "srcdoc=\"&lt;!doctype html&gt;&lt;script&gt;top.location=&#39;https://evil.example/?a=1&amp;b=2&#39;&lt;/script&gt;\
             &lt;p title=&quot;x&quot;&gt;it&#39;s&lt;/p&gt;\""
        ));
        assert_eq!(page.matches("<iframe ").count(), 1);
        assert!(page.contains("<iframe sandbox=\"allow-scripts\" "));
    }

    #[test]
    fn reads_play_parameters_next_to_state() {
        let query = "state=abc.def&accountId=acct%5F01%2Bx&finishedAt=1765500000000";
        assert_eq!(
            query_param(query, "accountId").as_deref(),
            Some("acct_01+x")
        );
        assert_eq!(
            query_param(query, "finishedAt").and_then(|value| value.parse::<i64>().ok()),
            Some(1_765_500_000_000)
        );
    }
}
