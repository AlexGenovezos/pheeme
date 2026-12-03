use super::schema::{ensure, https_url, local_http_url, local_origin, origin, Manifest, MAX_JSON};
use reqwest::{
    header::{HeaderName, HeaderValue},
    Client, Url,
};
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

pub const DEFAULT_TIMEOUT_MS: u64 = 20_000;
pub const V2_DEFAULT_TIMEOUT_MS: u64 = 60_000;
pub const MAX_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub url: String,
    #[serde(default = "get")]
    pub method: String,
    pub body: Option<String>,
    pub content_type: Option<String>,
    pub connection: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

fn get() -> String {
    "GET".into()
}

#[derive(Serialize)]
pub struct Response {
    pub status: u16,
    pub body: String,
}

pub fn timeout_for(manifest: &Manifest, request: &Request) -> Duration {
    let default_ms = if manifest.api_version >= 2 {
        V2_DEFAULT_TIMEOUT_MS
    } else {
        DEFAULT_TIMEOUT_MS
    };
    Duration::from_millis(request.timeout_ms.unwrap_or(default_ms))
}

pub fn allowed(manifest: &Manifest, request: &Request) -> Result<Url, String> {
    ensure(
        request.url.len() <= 2000 && request.body.as_ref().is_none_or(|b| b.len() <= MAX_JSON),
        "Request is too large",
    )?;
    ensure(
        !(request.connection.is_some() && request.secret.is_some()),
        "Use either a connection or a secret, not both",
    )?;
    if let Some(ms) = request.timeout_ms {
        ensure(
            manifest.api_version >= 2,
            "Custom request timeouts require apiVersion 2",
        )?;
        ensure(
            (1_000..=MAX_TIMEOUT_MS).contains(&ms),
            "Request timeout must be between 1000ms and 120000ms",
        )?;
    }
    ensure(
        matches!(
            request.method.as_str(),
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
        ),
        "Unsupported HTTP method",
    )?;
    ensure(
        request.content_type.as_ref().is_none_or(|t| {
            matches!(
                t.as_str(),
                "application/json" | "application/x-www-form-urlencoded" | "text/plain"
            )
        }),
        "Unsupported content type",
    )?;
    if request.url.starts_with("http://") {
        ensure(
            manifest.api_version >= 2,
            "Local network requests require apiVersion 2",
        )?;
        ensure(
            request.connection.is_none() && request.secret.is_none(),
            "Credentials cannot be sent to local HTTP services",
        )?;
        let url = local_http_url(&request.url)?;
        let host = url.origin().ascii_serialization();
        ensure(
            manifest
                .permissions
                .local_network
                .iter()
                .any(|o| local_origin(o).is_ok_and(|o| o == host)),
            "This mod does not have access to that local network origin",
        )?;
        return Ok(url);
    }
    let url = https_url(&request.url)?;
    let origins = if let Some(id) = &request.connection {
        &manifest
            .permissions
            .connections
            .iter()
            .find(|c| &c.id == id)
            .ok_or("Connection is not declared by this mod")?
            .api_origins
    } else if let Some(id) = &request.secret {
        ensure(
            manifest.api_version >= 2,
            "API key secrets require apiVersion 2",
        )?;
        &manifest
            .permissions
            .secrets
            .iter()
            .find(|s| &s.id == id)
            .ok_or("API key secret is not declared by this mod")?
            .api_origins
    } else {
        &manifest.permissions.network
    };
    let host = url.origin().ascii_serialization();
    ensure(
        origins.iter().any(|o| origin(o).is_ok_and(|o| o == host)),
        "This mod does not have access to that network origin",
    )?;
    Ok(url)
}

pub use crate::http::public_ip;

pub async fn client(url: &Url) -> Result<Client, String> {
    client_with_timeout(url, Duration::from_millis(DEFAULT_TIMEOUT_MS)).await
}

pub async fn client_with_timeout(url: &Url, timeout: Duration) -> Result<Client, String> {
    let host = url.host_str().ok_or("Missing network host")?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let port = url.port_or_known_default().ok_or("Missing network port")?;
    let addresses: Vec<SocketAddr> = match host.parse::<IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => tokio::time::timeout(
            Duration::from_secs(10),
            tokio::net::lookup_host((host, port)),
        )
        .await
        .map_err(|_| "Network lookup timed out")?
        .map_err(|_| "Network lookup failed")?
        .take(32)
        .collect(),
    };
    let is_local_http = url.scheme() == "http";
    if is_local_http {
        ensure(
            !addresses.is_empty() && addresses.iter().all(|a| a.ip().is_loopback()),
            "Local network requests must resolve to a loopback address",
        )?;
    } else {
        ensure(
            !addresses.is_empty() && addresses.iter().all(|a| public_ip(a.ip())),
            "Mods cannot access local, private or special-use network addresses",
        )?;
    }
    let mut builder = crate::http::client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .resolve_to_addrs(host, &addresses);
    if !is_local_http {
        builder = builder.https_only(true);
    }
    builder
        .build()
        .map_err(|_| "Could not create mod network client".into())
}

pub async fn read(mut response: reqwest::Response) -> Result<Response, String> {
    let status = response.status().as_u16();
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read network response")?
    {
        ensure(
            body.len() + chunk.len() <= 1024 * 1024,
            "Network response exceeds 1 MiB",
        )?;
        body.extend_from_slice(&chunk);
    }
    Ok(Response {
        status,
        body: String::from_utf8(body).map_err(|_| "Expected a UTF-8 network response")?,
    })
}

pub async fn request(
    url: Url,
    request: Request,
    token: Option<String>,
    headers: Vec<(String, String)>,
    timeout: Duration,
) -> Result<Response, String> {
    let client = client_with_timeout(&url, timeout).await?;
    let method = reqwest::Method::from_bytes(request.method.as_bytes())
        .map_err(|_| "Invalid HTTP method")?;
    let mut outgoing = client.request(method, url);
    if let Some(body) = request.body {
        outgoing = outgoing.body(body);
    }
    if let Some(content_type) = request.content_type {
        outgoing = outgoing.header(reqwest::header::CONTENT_TYPE, content_type);
    }
    if let Some(token) = token {
        outgoing = outgoing.bearer_auth(token);
    }
    for (name, value) in headers {
        let header_name =
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| "Invalid request header name")?;
        let header_value =
            HeaderValue::from_str(&value).map_err(|_| "Invalid request header value")?;
        outgoing = outgoing.header(header_name, header_value);
    }
    // Redirects are returned as responses. Credentials never follow them.
    read(
        outgoing
            .send()
            .await
            .map_err(|_| "Mod network request failed")?,
    )
    .await
}
