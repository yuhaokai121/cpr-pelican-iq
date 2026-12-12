//! 通过宿主模型回调在指定账号上执行一次生成
//!
//! 指定 `account_id` 后 Core 在每次 attempt 都只用该账号，不会换号，
//! 账号凭据刷新、代理、计费和用量记录仍沿用宿主原生链路

use gateway_plugin_sdk::{
    ErrorCode, PluginFault,
    call::{
        host::{
            MODEL_EXECUTE_STREAM, MODEL_STREAM_CLOSE, MODEL_STREAM_READ, ModelEventBatch,
            ModelExecuteRequest, ModelOperation, ModelStreamCloseRequest, ModelStreamReadRequest,
            ModelStreamReadResult, ModelStreamResult,
        },
        model::{CanonicalEvent, FinishReason, WirePayload},
    },
    client::{HostClient, SessionError},
};
use serde_json::json;

use crate::host::{PROVIDER_ID, metadata};

const STREAM_READ_BYTES: u32 = 512 * 1024;
/// 回复文本上限，防止异常输出撑爆内存
const MAX_REPLY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub struct Generation {
    pub text: String,
    pub model: Option<String>,
    pub output_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub finish_reason: Option<String>,
}

pub struct Target<'a> {
    pub client_key_id: &'a str,
    pub model: &'a str,
    pub reasoning_effort: &'a str,
    pub account_id: &'a str,
    pub prompt: &'a str,
}

pub async fn generate(host: &HostClient, target: &Target<'_>) -> Result<Generation, PluginFault> {
    let mut body = json!({
        "model": target.model,
        "instructions": "You are a careful front-end engineer. Reply with one complete, self-contained HTML document.",
        "input": [{
            "role": "user",
            "content": [{ "type": "input_text", "text": target.prompt }],
        }],
        "stream": true,
        "store": false,
    });
    if !target.reasoning_effort.is_empty() {
        body["reasoning"] = json!({ "effort": target.reasoning_effort });
    }
    let request = ModelExecuteRequest {
        client_key_id: Some(target.client_key_id.to_owned()),
        model: target.model.to_owned(),
        protocol: "openai".to_owned(),
        operation: ModelOperation::Generate,
        provider: Some(PROVIDER_ID.to_owned()),
        account_id: Some(target.account_id.to_owned()),
        previous_response_id: None,
    };
    let params = serde_json::to_value(&request)
        .map_err(|_| PluginFault::new(ErrorCode::Fault, "模型请求编码失败"))?;
    let payload = serde_json::to_vec(&body)
        .map_err(|_| PluginFault::new(ErrorCode::Fault, "模型请求编码失败"))?;
    let reply = host
        .call(MODEL_EXECUTE_STREAM, params, payload)
        .await
        .map_err(SessionError::into_plugin_fault)?;
    let started: ModelStreamResult = serde_json::from_value(reply.result)
        .map_err(|_| PluginFault::new(ErrorCode::Fault, "模型流句柄无效"))?;

    let mut reader = StreamReader {
        host,
        stream: started.stream,
        open: true,
    };
    let result = reader.collect().await;
    reader.close().await;
    result
}

struct StreamReader<'a> {
    host: &'a HostClient,
    stream: String,
    open: bool,
}

impl StreamReader<'_> {
    async fn collect(&mut self) -> Result<Generation, PluginFault> {
        let mut generation = Generation::default();
        // canonical 文本与原生 wire 增量来自同一份输出，只在 canonical 缺失时用 wire 兜底
        let mut wire_text = String::new();
        loop {
            let reply = self
                .host
                .call(
                    MODEL_STREAM_READ,
                    serde_json::to_value(ModelStreamReadRequest {
                        stream: self.stream.clone(),
                        maximum_bytes: STREAM_READ_BYTES,
                    })
                    .unwrap_or_default(),
                    Vec::new(),
                )
                .await
                .map_err(SessionError::into_plugin_fault)?;
            let read: ModelStreamReadResult = serde_json::from_value(reply.result)
                .map_err(|_| PluginFault::new(ErrorCode::Fault, "模型流读取结果无效"))?;
            if !reply.payload.is_empty() {
                let batch = ModelEventBatch::decode(&reply.payload)
                    .map_err(|_| PluginFault::new(ErrorCode::Fault, "模型事件批次无效"))?;
                for event in batch.events {
                    for fact in event.facts {
                        apply_fact(&mut generation, fact);
                    }
                    if let Some(wire) = event.wire {
                        if let WirePayload::Json { data, .. } = wire.payload {
                            collect_wire(&mut generation, &mut wire_text, &data);
                        }
                    }
                }
                if generation.text.len() > MAX_REPLY_BYTES || wire_text.len() > MAX_REPLY_BYTES {
                    return Err(PluginFault::new(ErrorCode::Capacity, "模型输出超过 2 MiB"));
                }
            }
            if read.end {
                self.open = false;
                break;
            }
        }
        if generation.text.trim().is_empty() {
            generation.text = wire_text;
        }
        Ok(generation)
    }

    /// 超时或出错时主动关闭流，让宿主尽快取消上游请求
    async fn close(&mut self) {
        if self.open {
            self.open = false;
            let _: Result<serde_json::Value, _> = metadata(
                self.host,
                MODEL_STREAM_CLOSE,
                &ModelStreamCloseRequest {
                    stream: self.stream.clone(),
                },
            )
            .await;
        }
    }
}

fn apply_fact(generation: &mut Generation, fact: CanonicalEvent) {
    match fact {
        CanonicalEvent::TextDelta { text, .. } => generation.text.push_str(&text),
        CanonicalEvent::Usage { usage } => {
            if usage.output_tokens.is_some() {
                generation.output_tokens = usage.output_tokens;
            }
            if usage.reasoning_tokens.is_some() {
                generation.reasoning_tokens = usage.reasoning_tokens;
            }
        }
        CanonicalEvent::Started { model, .. } => {
            if generation.model.is_none() {
                generation.model = model;
            }
        }
        CanonicalEvent::Completed { model, reason, .. } => {
            if model.is_some() {
                generation.model = model;
            }
            generation.finish_reason = Some(finish_reason_name(reason).to_owned());
        }
        _ => {}
    }
}

/// Responses 原生 SSE：只在 canonical 文本缺失时使用 output_text 增量，并补齐用量
fn collect_wire(generation: &mut Generation, wire_text: &mut String, data: &serde_json::Value) {
    match data.get("type").and_then(serde_json::Value::as_str) {
        Some("response.output_text.delta") => {
            if let Some(delta) = data.get("delta").and_then(serde_json::Value::as_str) {
                wire_text.push_str(delta);
            }
        }
        Some("response.completed" | "response.incomplete") => {
            let response = &data["response"];
            if generation.model.is_none() {
                generation.model = response["model"].as_str().map(str::to_owned);
            }
            let usage = &response["usage"];
            if generation.output_tokens.is_none() {
                generation.output_tokens = usage["output_tokens"].as_u64();
            }
            if generation.reasoning_tokens.is_none() {
                generation.reasoning_tokens =
                    usage["output_tokens_details"]["reasoning_tokens"].as_u64();
            }
            if generation.finish_reason.is_none() {
                generation.finish_reason = Some(
                    response["incomplete_details"]["reason"]
                        .as_str()
                        .unwrap_or(if data["type"] == "response.completed" {
                            "stop"
                        } else {
                            "incomplete"
                        })
                        .to_owned(),
                );
            }
        }
        _ => {}
    }
}

pub fn finish_reason_name(reason: FinishReason) -> &'static str {
    match reason {
        FinishReason::Stop => "stop",
        FinishReason::Length => "length",
        FinishReason::ToolCall => "tool_call",
        FinishReason::ContentFilter => "content_filter",
        FinishReason::Other => "other",
    }
}
