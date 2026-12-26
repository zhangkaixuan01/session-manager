use super::{
    protocol::{Assembler, Frame},
    response, Bot,
};
use crate::model::Result;
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tauri::ipc::Channel;
use tokio::time::{interval, timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message};

pub(super) async fn run(bot: Arc<Bot>, events: Channel<Value>) {
    let mut backoff = 3;
    loop {
        let why = connected(&bot, &events, &mut backoff)
            .await
            .err()
            .unwrap_or_else(|| "飞书已断开".into());
        if events
            .send(json!({"kind":"retry","text":format!("{why}，{backoff} 秒后重连")}))
            .is_err()
        {
            return;
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(60);
    }
}

async fn connected(bot: &Bot, events: &Channel<Value>, backoff: &mut u64) -> Result<()> {
    let config = response(
        bot.http
            .post("https://open.feishu.cn/callback/ws/endpoint")
            .header("locale", "zh")
            .json(&json!({"AppID":bot.id,"AppSecret":bot.secret})),
    )
    .await?;
    let data = &config["data"];
    let url = reqwest::Url::parse(data["URL"].as_str().ok_or("未获取到长连接地址")?)
        .map_err(|_| "长连接地址无效")?;
    if url.scheme() != "wss" {
        return Err("飞书长连接需要 TLS".into());
    }
    let service = url
        .query_pairs()
        .find(|(k, _)| k == "service_id")
        .and_then(|(_, v)| v.parse::<i32>().ok())
        .ok_or("缺少服务标识")?;
    let period = Duration::from_secs(
        data["ClientConfig"]["PingInterval"]
            .as_u64()
            .unwrap_or(60)
            .clamp(5, 300),
    );
    let (mut ws, _) = timeout(Duration::from_secs(15), connect_async(url.as_str()))
        .await
        .map_err(|_| "飞书长连接超时")?
        .map_err(|_| "无法建立飞书长连接")?;
    *backoff = 3;
    let code = {
        let mut gate = bot.gate.lock().map_err(|_| "配对状态异常")?;
        if gate.owner.is_none() && gate.issued.elapsed().as_secs() >= 600 {
            *gate = super::Gate::new()
        }
        gate.code.clone()
    };
    events
        .send(json!({"kind":"online","text":code}))
        .map_err(|_| "窗口已关闭")?;
    let mut heartbeat = interval(period);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut pending_ping = false;
    let mut parts = Assembler::default();
    loop {
        let mut delivery = None;
        let outgoing = tokio::select! {
            _=heartbeat.tick()=>{
                if pending_ping{return Err("飞书心跳超时".into())}
                pending_ping=true;
                Frame::ping(service)
            }
            packet=ws.next()=>{
                let packet=packet.ok_or("飞书已断开")?.map_err(|_|"飞书连接中断")?;
                pending_ping=false;
                let Message::Binary(raw)=packet else{
                    if packet.is_close(){return Ok(())}
                    continue
                };
                let Ok(frame)=Frame::decode(raw) else{continue};
                let Some(event)=parts.event(&frame) else{continue};
                delivery=bot.gate.lock().map_err(|_|"配对状态异常")?
                    .accept(&bot.id,&event,chrono::Utc::now().timestamp_millis());
                frame.ack(event["header"]["event_type"]=="card.action.trigger", delivery.is_some())
            }
        };
        // ACK first: delayed card updates are only valid after the callback response.
        let written = timeout(
            Duration::from_secs(2),
            ws.send(Message::Binary(outgoing.encode_to_vec().into())),
        )
        .await;
        if let Some(incoming) = delivery {
            events.send(incoming).map_err(|_| "窗口已关闭")?;
        }
        written
            .map_err(|_| "飞书连接写入超时")?
            .map_err(|_| "飞书连接写入失败")?;
    }
}
