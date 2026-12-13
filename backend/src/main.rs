//! 账号智商检测插件：定时逐号出题，比较各账号的 SVG 动画输出质量

mod host;
mod management;
mod model;
mod probe;
mod reconcile;
mod score;
mod store;

use gateway_plugin_sdk::client::{PluginBuilder, PluginSession, SessionConfig, methods};
use gateway_plugin_sdk::{CallBudgets, Stage};

/// 维护轮次需要串行跑多次模型生成，默认 120 秒不够，声明 15 分钟
const MAINTENANCE_BUDGET_MS: u64 = 15 * 60 * 1000;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut session = PluginSession::accept(
        tokio::io::stdin(),
        tokio::io::stdout(),
        SessionConfig::default(),
    )
    .await?;
    session.set_call_budgets(CallBudgets::from([(
        Stage::Maintenance,
        MAINTENANCE_BUDGET_MS,
    )]))?;
    let plugin = PluginBuilder::from_json(include_bytes!("../../plugin.json"))?
        .management(management::registration(), management::handle)?
        .on(methods::MANAGEMENT_CALLBACK, management::callback)?
        .on(methods::RECONCILE, reconcile::reconcile)?
        .build()?;
    session.run(plugin).await?;
    Ok(())
}
