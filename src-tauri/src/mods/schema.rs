use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const MIN_API_VERSION: u32 = 1;
pub const API_VERSION: u32 = 2;
pub const MAX_JSON: usize = 64 * 1024;
pub const MAX_TEXT_V1: usize = 2000;
pub const MAX_TEXT_V2: usize = 16 * 1024;
pub const MAX_ACTION_JSON: usize = 24 * 1024;

const FORBIDDEN_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "cookie",
    "origin",
    "referer",
    "content-type",
    "proxy-authorization",
    "te",
    "upgrade",
];

fn default_secret_header() -> String {
    "Authorization".into()
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
pub enum MailScope {
    #[serde(rename = "read.current")]
    ReadCurrent,
    #[serde(rename = "read.search")]
    ReadSearch,
    #[serde(rename = "draft.create")]
    DraftCreate,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Secret {
    pub id: String,
    pub name: String,
    #[serde(default = "default_secret_header")]
    pub header: String,
    #[serde(default)]
    pub prefix: String,
    pub api_origins: Vec<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: u32,
    pub entry: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub commands: Vec<Command>,
    #[serde(default)]
    pub permissions: Permissions,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Command {
    pub id: String,
    pub title: String,
    pub shortcut: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Permissions {
    #[serde(default)]
    pub network: Vec<String>,
    #[serde(default)]
    pub local_network: Vec<String>,
    #[serde(default)]
    pub connections: Vec<Connection>,
    #[serde(default)]
    pub secrets: Vec<Secret>,
    #[serde(default)]
    pub mail: Vec<MailScope>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Connection {
    pub id: String,
    pub name: String,
    pub authorization_url: String,
    pub token_url: String,
    pub scopes: Vec<String>,
    pub api_origins: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Block {
    Text {
        text: String,
    },
    Button {
        id: String,
        label: String,
        #[serde(default)]
        disabled: bool,
    },
    Toggle {
        id: String,
        label: String,
        value: bool,
    },
    Input {
        id: String,
        label: String,
        value: String,
    },
    Textarea {
        id: String,
        label: String,
        value: String,
        #[serde(default)]
        placeholder: Option<String>,
        #[serde(default)]
        rows: Option<u8>,
        #[serde(default, rename = "submitLabel")]
        submit_label: Option<String>,
    },
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Views {
    pub settings: Vec<Block>,
    pub panel: Vec<Block>,
    pub compact: Vec<Block>,
    #[serde(default)]
    pub compose: Vec<Block>,
}

pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'-' | b'_')
        })
        && value.as_bytes()[0].is_ascii_alphanumeric()
}

pub fn valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && reqwest::header::HeaderName::from_bytes(name.as_bytes()).is_ok()
        && !FORBIDDEN_HEADERS.contains(&name.to_ascii_lowercase().as_str())
}

pub fn valid_header_value(value: &str, max_len: usize) -> bool {
    value.len() <= max_len
        && !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
        && reqwest::header::HeaderValue::from_str(value).is_ok()
}

pub fn ensure(condition: bool, message: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}

pub fn https_url(value: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(value).map_err(|_| "Invalid HTTPS URL")?;
    ensure(
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none(),
        "Expected an HTTPS URL without credentials or a fragment",
    )?;
    Ok(url)
}

/// Ports used by Pheeme's own OAuth callback (43821) and MCP server (43830).
const RESERVED_LOCAL_PORTS: &[u16] = &[43821, 43830];

pub fn local_http_url(value: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(value).map_err(|_| "Invalid local HTTP URL")?;
    let host = url.host_str().unwrap_or("");
    let port = url.port_or_known_default().unwrap_or_default();
    ensure(
        url.scheme() == "http"
            && matches!(host, "127.0.0.1" | "localhost")
            && !RESERVED_LOCAL_PORTS.contains(&port)
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none(),
        "Expected an http://127.0.0.1:<port> or http://localhost:<port> URL",
    )?;
    Ok(url)
}

pub fn local_origin(value: &str) -> Result<String, String> {
    let url = local_http_url(value)?;
    // A parsed URL drops :80, http's default.
    ensure(
        url.port().is_some() || value.trim_end_matches('/').ends_with(":80"),
        "Local network URLs must include an explicit port",
    )?;
    ensure(
        url.path() == "/" && url.query().is_none(),
        "Local network permissions must be exact http://127.0.0.1:<port> or http://localhost:<port> origins",
    )?;
    Ok(url.origin().ascii_serialization())
}

pub fn origin(value: &str) -> Result<String, String> {
    let url = https_url(value)?;
    ensure(
        url.path() == "/" && url.query().is_none(),
        "Network permissions must be exact HTTPS origins",
    )?;
    Ok(url.origin().ascii_serialization())
}

impl Manifest {
    pub fn validate(&self) -> Result<(), String> {
        ensure(valid_id(&self.id), "Mod ID must use lowercase letters, numbers, dots, underscores or hyphens (up to 64 characters)")?;
        ensure(
            !self.name.trim().is_empty()
                && self.name.len() <= 100
                && self.description.len() <= 1000,
            "Invalid mod name or description",
        )?;
        ensure(
            !self.version.is_empty() && self.version.len() <= 40,
            "Invalid mod version",
        )?;
        ensure(
            (MIN_API_VERSION..=API_VERSION).contains(&self.api_version),
            "This mod needs an unsupported API version; Pheeme supports API 1 and 2",
        )?;
        ensure(
            self.api_version >= 2
                || (self.permissions.secrets.is_empty()
                    && self.permissions.mail.is_empty()
                    && self.permissions.local_network.is_empty()),
            "API key, mail, and local network permissions require apiVersion 2",
        )?;
        ensure(
            self.entry.ends_with(".js"),
            "Mod entry must be a bundled JavaScript file",
        )?;
        ensure(
            self.commands.len() <= 32
                && self.permissions.network.len() <= 16
                && self.permissions.local_network.len() <= 4
                && self.permissions.connections.len() <= 8
                && self.permissions.secrets.len() <= 8
                && self.permissions.mail.len() <= 8,
            "Too many contributions or permissions",
        )?;
        let mut ids = BTreeSet::new();
        for command in &self.commands {
            ensure(
                valid_id(&command.id)
                    && ids.insert(&command.id)
                    && !command.title.trim().is_empty()
                    && command.title.len() <= 100,
                "Invalid or duplicate command",
            )?;
            if let Some(shortcut) = &command.shortcut {
                ensure(
                    shortcut.len() <= 50 && !shortcut.trim().is_empty(),
                    "Invalid shortcut",
                )?;
            }
        }
        for host in &self.permissions.network {
            origin(host)?;
        }
        for host in &self.permissions.local_network {
            local_origin(host)?;
        }
        ids.clear();
        for connection in &self.permissions.connections {
            ensure(
                valid_id(&connection.id)
                    && ids.insert(&connection.id)
                    && !connection.name.trim().is_empty()
                    && connection.name.len() <= 100,
                "Invalid or duplicate connection",
            )?;
            ensure(
                https_url(&connection.authorization_url)?.query().is_none(),
                "Authorization endpoints must not contain query parameters",
            )?;
            https_url(&connection.token_url)?;
            ensure(
                !connection.api_origins.is_empty()
                    && connection.api_origins.len() <= 8
                    && connection.scopes.len() <= 32,
                "Invalid connection origins or scopes",
            )?;
            for host in &connection.api_origins {
                origin(host)?;
            }
            for scope in &connection.scopes {
                ensure(
                    !scope.is_empty()
                        && scope.len() <= 200
                        && !scope.chars().any(char::is_whitespace),
                    "Invalid OAuth scope",
                )?;
            }
        }
        ids.clear();
        for secret in &self.permissions.secrets {
            ensure(
                valid_id(&secret.id)
                    && ids.insert(&secret.id)
                    && !secret.name.trim().is_empty()
                    && secret.name.len() <= 100,
                "Invalid or duplicate API key secret",
            )?;
            ensure(
                valid_header_name(&secret.header),
                "Invalid API key header name",
            )?;
            ensure(
                valid_header_value(&secret.prefix, 32),
                "Invalid API key header prefix",
            )?;
            ensure(
                !secret.api_origins.is_empty()
                    && secret.api_origins.len() <= 8
                    && secret.headers.len() <= 8,
                "Invalid API key origins or headers",
            )?;
            for host in &secret.api_origins {
                origin(host)?;
            }
            for (header_name, header_value) in &secret.headers {
                ensure(
                    valid_header_name(header_name)
                        && !header_name.eq_ignore_ascii_case(&secret.header)
                        && valid_header_value(header_value, 256),
                    "Invalid static header for API key secret",
                )?;
            }
        }
        let mut mail_scopes = BTreeSet::new();
        for scope in &self.permissions.mail {
            ensure(mail_scopes.insert(*scope), "Duplicate mail permission")?;
        }
        Ok(())
    }
}

pub fn validate_blocks(blocks: &[Block], compact: bool, api_version: u32) -> Result<(), String> {
    ensure(
        blocks.len() <= if compact { 4 } else { 32 },
        "Too many controls",
    )?;
    let max_text = if api_version >= 2 {
        MAX_TEXT_V2
    } else {
        MAX_TEXT_V1
    };
    let mut ids = BTreeSet::new();
    for block in blocks {
        match block {
            Block::Text { text } => ensure(text.len() <= max_text, "Text is too long")?,
            Block::Button { id, label, .. }
            | Block::Toggle { id, label, .. }
            | Block::Input { id, label, .. } => {
                ensure(
                    valid_id(id)
                        && ids.insert(id)
                        && !label.trim().is_empty()
                        && label.len() <= 100,
                    "Invalid or duplicate control",
                )?;
            }
            Block::Textarea {
                id,
                label,
                value,
                placeholder,
                rows,
                submit_label,
            } => {
                ensure(api_version >= 2, "Textarea controls require apiVersion 2")?;
                ensure(
                    !compact,
                    "Textarea controls are not supported in the sidebar",
                )?;
                ensure(
                    valid_id(id)
                        && ids.insert(id)
                        && !label.trim().is_empty()
                        && label.len() <= 100,
                    "Invalid or duplicate control",
                )?;
                ensure(value.len() <= MAX_TEXT_V2, "Textarea value is too long")?;
                if let Some(placeholder) = placeholder {
                    ensure(placeholder.len() <= 200, "Textarea placeholder is too long")?;
                }
                if let Some(rows) = rows {
                    ensure(
                        (2..=16).contains(rows),
                        "Textarea rows must be between 2 and 16",
                    )?;
                }
                if let Some(submit_label) = submit_label {
                    ensure(
                        !submit_label.trim().is_empty() && submit_label.len() <= 40,
                        "Invalid textarea submit label",
                    )?;
                }
            }
        }
        if let Block::Input { value, .. } = block {
            ensure(value.len() <= MAX_TEXT_V1, "Input is too long")?;
        }
    }
    Ok(())
}
