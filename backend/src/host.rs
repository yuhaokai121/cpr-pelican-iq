//! 宿主回调的薄封装：只做编解码，不附加重试或业务判断

use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::host::{
        AUTH_LIST, AuthListRequest, AuthListResult, AuthRuntimeAccount, KeyListRequest, LOG,
        LogLevel, LogRequest, MODELS_LIST, ModelListRequest, ModelListResult, STATE_DELETE,
        STATE_GET, STATE_PUT, StateDeleteRequest, StateDeleteResult, StateGetRequest,
        StateGetResult, StatePutRequest, StatePutResult,
    },
    client::{HostClient, SessionError},
};
use serde::{Serialize, de::DeserializeOwned};

/// 检测对象：宿主里的 OpenAI（Codex）账号
pub const PROVIDER_ID: &str = "openai";

fn invalid_callback() -> PluginFault {
    PluginFault::new(ErrorCode::Fault, "宿主回调返回了无效响应")
}

/// 元数据放在控制参数、无二进制载荷的回调
pub async fn metadata<I: Serialize, O: DeserializeOwned>(
    host: &HostClient,
    method: &str,
    input: &I,
) -> Result<O, PluginFault> {
    let params = serde_json::to_value(input).map_err(|_| invalid_callback())?;
    let reply = host
        .call(method, params, Vec::new())
        .await
        .map_err(SessionError::into_plugin_fault)?;
    serde_json::from_value(reply.result).map_err(|_| invalid_callback())
}

/// 控制参数为 `{}`、输入输出都在二进制 JSON 载荷中的回调
async fn payload<I: Serialize, O: DeserializeOwned>(
    host: &HostClient,
    method: &str,
    input: &I,
) -> Result<O, PluginFault> {
    let body = serde_json::to_vec(input).map_err(|_| invalid_callback())?;
    let reply = host
        .call(method, serde_json::json!({}), body)
        .await
        .map_err(SessionError::into_plugin_fault)?;
    serde_json::from_slice(&reply.payload).map_err(|_| invalid_callback())
}

pub async fn state_get(
    host: &HostClient,
    namespace: &str,
    key: &str,
) -> Result<StateGetResult, PluginFault> {
    metadata(
        host,
        STATE_GET,
        &StateGetRequest {
            namespace: namespace.to_owned(),
            key: key.to_owned(),
        },
    )
    .await
}

pub async fn state_put(
    host: &HostClient,
    namespace: &str,
    key: &str,
    value: serde_json::Value,
    expected_version: Option<u64>,
) -> Result<StatePutResult, PluginFault> {
    metadata(
        host,
        STATE_PUT,
        &StatePutRequest {
            namespace: namespace.to_owned(),
            key: key.to_owned(),
            value,
            expected_version,
        },
    )
    .await
}

pub async fn state_delete(
    host: &HostClient,
    namespace: &str,
    key: &str,
    expected_version: u64,
) -> Result<StateDeleteResult, PluginFault> {
    metadata(
        host,
        STATE_DELETE,
        &StateDeleteRequest {
            namespace: namespace.to_owned(),
            key: key.to_owned(),
            expected_version,
        },
    )
    .await
}

/// 完整遍历 OpenAI 账号分页，结果包含停用账号，由调用方筛选
pub async fn list_accounts(host: &HostClient) -> Result<Vec<AuthRuntimeAccount>, PluginFault> {
    let mut accounts = Vec::new();
    let mut cursor = None;
    loop {
        let page: AuthListResult = payload(
            host,
            AUTH_LIST,
            &AuthListRequest {
                provider_id: Some(PROVIDER_ID.to_owned()),
                cursor,
                limit: 100,
            },
        )
        .await?;
        accounts.extend(page.accounts);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => return Ok(accounts),
        }
    }
}

#[derive(Serialize)]
pub struct KeyOption {
    pub id: String,
    pub name: String,
    pub enabled: bool,
}

pub async fn list_keys(host: &HostClient) -> Result<Vec<KeyOption>, PluginFault> {
    let mut keys = Vec::new();
    let mut cursor = None;
    loop {
        let page = host
            .list_keys(KeyListRequest { cursor, limit: 100 })
            .await?;
        keys.extend(page.keys.into_iter().map(|key| KeyOption {
            id: key.id,
            name: key.name,
            enabled: key.enabled,
        }));
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => return Ok(keys),
        }
    }
}

pub async fn list_models(
    host: &HostClient,
    client_key_id: &str,
) -> Result<Vec<String>, PluginFault> {
    let result: ModelListResult = metadata(
        host,
        MODELS_LIST,
        &ModelListRequest {
            client_key_id: client_key_id.to_owned(),
            protocol: "codex".to_owned(),
            client_version: concat!("pelican-iq/", env!("CARGO_PKG_VERSION")).to_owned(),
        },
    )
    .await?;
    Ok(result.models)
}

/// 日志只写固定事件名和非敏感字段；超出宿主日志预算时直接丢弃
pub async fn log(host: &HostClient, event: &str, level: LogLevel, fields: serde_json::Value) {
    let fields = match fields {
        serde_json::Value::Object(map) => map.into_iter().collect(),
        _ => Default::default(),
    };
    let _ = host
        .call(
            LOG,
            serde_json::to_value(LogRequest {
                event: event.to_owned(),
                level,
                fields,
            })
            .unwrap_or_default(),
            Vec::new(),
        )
        .await;
}

/// 面向页面展示的简短错误描述，不包含 details 中的原始边界信息
pub fn describe_fault(fault: &PluginFault) -> String {
    let code = serde_json::to_value(fault.code)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "error".to_owned());
    let mut text = match fault.http_status {
        Some(status) => format!("{code} (HTTP {status}): {}", fault.message),
        None => format!("{code}: {}", fault.message),
    };
    if text.len() > 600 {
        let mut end = 600;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push('…');
    }
    text
}
