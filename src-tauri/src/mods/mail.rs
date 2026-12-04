use crate::local_api::{Caller, LocalApi};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentThread {
    pub account_id: String,
    pub thread_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetCurrentThreadArgs {
    #[serde(default)]
    pub max_chars_per_message: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetThreadArgs {
    pub thread_id: String,
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub max_chars_per_message: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchMailArgs {
    pub query: String,
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateDraftArgs {
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    #[serde(default)]
    pub bcc: Vec<String>,
    #[serde(default)]
    pub subject: Option<String>,
    pub body: String,
    #[serde(default)]
    pub reply_to_message_id: Option<String>,
    #[serde(default)]
    pub reply_all: bool,
}

/// Mail for mods, through the local API. `caller` is the mod as Activity names it.
#[async_trait]
pub trait MailBridge: Send + Sync {
    async fn get_thread(
        &self,
        caller: &Caller,
        account: Option<&str>,
        thread_id: &str,
        max_chars_per_message: Option<usize>,
    ) -> Result<Value, String>;

    async fn search_mail(&self, caller: &Caller, args: SearchMailArgs) -> Result<Value, String>;

    async fn create_draft(&self, caller: &Caller, args: CreateDraftArgs) -> Result<Value, String>;
}

fn snake_to_camel(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper = false;
    for ch in key.chars() {
        if ch == '_' {
            upper = true;
        } else if upper {
            out.push(ch.to_ascii_uppercase());
            upper = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn camel_keys(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(snake_to_camel(&k), camel_keys(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(camel_keys).collect()),
        other => other,
    }
}

#[async_trait]
impl MailBridge for LocalApi {
    async fn get_thread(
        &self,
        caller: &Caller,
        account: Option<&str>,
        thread_id: &str,
        max_chars_per_message: Option<usize>,
    ) -> Result<Value, String> {
        let clamped = max_chars_per_message.map(|m| m.clamp(200, 12_000));
        let args = json!({
            "thread_id": thread_id,
            "account": account,
            "max_chars_per_message": clamped,
        });
        let value = self
            .run_for_mod(caller, "get_thread", args)
            .await
            .map_err(|e| e.to_string())?;
        Ok(camel_keys(value))
    }

    async fn search_mail(&self, caller: &Caller, args: SearchMailArgs) -> Result<Value, String> {
        let limit = args.limit.map(|n| n.clamp(1, 25)).unwrap_or(15);
        let args = json!({ "query": args.query, "account": args.account, "limit": limit });
        let value = self
            .run_for_mod(caller, "search_mail", args)
            .await
            .map_err(|e| e.to_string())?;
        Ok(camel_keys(value))
    }

    async fn create_draft(&self, caller: &Caller, args: CreateDraftArgs) -> Result<Value, String> {
        let args = json!({
            "account": args.account,
            "to": args.to,
            "cc": args.cc,
            "bcc": args.bcc,
            "subject": args.subject,
            "body": args.body,
            "reply_to_message_id": args.reply_to_message_id,
            "reply_all": args.reply_all,
        });
        let value = self
            .run_for_mod(caller, "create_draft", args)
            .await
            .map_err(|e| e.to_string())?;
        Ok(camel_keys(value))
    }
}
