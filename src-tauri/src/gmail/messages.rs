//! `users.messages`: list, get, modify, trash, delete, send, attachments, and parallel batch get.

use super::client::{
    ApiRequest, GmailClient, Priority, MAX_BULK_REQUESTS, MAX_CONCURRENT_REQUESTS,
};
use super::error::GmailError;
use super::mime::{decode_base64url, encode_base64url, is_body_part, is_multipart};
use super::types::{AttachmentBody, Message, MessageFormat, MessageListResponse, MessagePart};
use futures::stream::{self, StreamExt};
use serde_json::json;

/// Gmail's cap on ids per `messages.batchModify` call.
pub const BATCH_MODIFY_LIMIT: usize = 1000;

/// One page of every message id, spam and trash included.
fn all_messages_page(page_token: Option<&str>, max_results: u32) -> ApiRequest {
    ApiRequest::get(&["messages"])
        .query("maxResults", max_results.to_string())
        .query("includeSpamTrash", "true")
        .query_opt("pageToken", page_token)
}

/// The headers a `format=metadata` copy is parsed for (`mime::parse_message`): the envelope
/// cached for the list, plus what decides whether its one part is an attachment. Without the
/// list Gmail sends every header, `Received` and `DKIM-Signature` included, which are most of
/// the response.
const METADATA_HEADERS: [&str; 11] = [
    "From",
    "To",
    "Cc",
    "Subject",
    "Date",
    "Message-ID",
    "In-Reply-To",
    "References",
    "Content-Type",
    "Content-Disposition",
    "Content-ID",
];

/// The fields of a `format=minimal` copy its callers read: re-reading labels (resync, a
/// rolled-back change) needs nothing else.
const MINIMAL_FIELDS: &str = "id,threadId,labelIds";

/// `messages.get` for `id` in `format`, asking only for what that format's callers read.
fn message_request(id: &str, format: MessageFormat) -> ApiRequest {
    let mut req = ApiRequest::get(&["messages", id]).query("format", format.as_str());
    match format {
        MessageFormat::Metadata => {
            for header in METADATA_HEADERS {
                req = req.query("metadataHeaders", header);
            }
        }
        MessageFormat::Minimal => req = req.query("fields", MINIMAL_FIELDS),
        MessageFormat::Full | MessageFormat::Raw => {}
    }
    req
}

impl GmailClient {
    /// One page of message ids. Pass the previous page's `next_page_token` to continue.
    pub async fn list_messages(
        &self,
        label_ids: &[&str],
        page_token: Option<&str>,
        max_results: u32,
    ) -> Result<MessageListResponse, GmailError> {
        let mut req = ApiRequest::get(&["messages"]).query("maxResults", max_results.to_string());
        for label in label_ids {
            req = req.query("labelIds", *label);
        }
        self.send_json(req.query_opt("pageToken", page_token)).await
    }

    /// One page of every message id in the mailbox, spam and trash included, newest first.
    pub async fn list_all_messages(
        &self,
        page_token: Option<&str>,
        max_results: u32,
    ) -> Result<MessageListResponse, GmailError> {
        self.send_json(all_messages_page(page_token, max_results))
            .await
    }

    /// One page of message ids matching a Gmail search (`q`), e.g. `rfc822msgid:<id@host>`.
    pub async fn search_messages(
        &self,
        q: &str,
        include_spam_trash: bool,
        page_token: Option<&str>,
        max_results: u32,
    ) -> Result<MessageListResponse, GmailError> {
        let req = ApiRequest::get(&["messages"])
            .query("q", q)
            .query("maxResults", max_results.to_string())
            .query_opt("includeSpamTrash", include_spam_trash.then_some("true"))
            .query_opt("pageToken", page_token);
        self.send_json(req).await
    }

    /// Add and remove labels on many messages (`messages.batchModify`, 1000 ids per request).
    /// Idempotent, so safe to replay.
    pub async fn batch_modify_messages(
        &self,
        ids: &[String],
        add_labels: &[String],
        remove_labels: &[String],
    ) -> Result<(), GmailError> {
        for chunk in ids.chunks(BATCH_MODIFY_LIMIT) {
            let body = json!({
                "ids": chunk,
                "addLabelIds": add_labels,
                "removeLabelIds": remove_labels,
            });
            self.send_empty(ApiRequest::post(&["messages", "batchModify"]).json(body))
                .await?;
        }
        Ok(())
    }

    pub async fn get_message(
        &self,
        id: &str,
        format: MessageFormat,
    ) -> Result<Message, GmailError> {
        let mut msg: Message = self.send_json(message_request(id, format)).await?;
        if let Some(payload) = msg.payload.as_mut() {
            self.fill_external_bodies(id, payload, Priority::Sync)
                .await?;
        }
        Ok(msg)
    }

    /// The message exactly as Gmail stores it (RFC 2822 bytes, `format=raw`), for the user's
    /// own requests (Forward as attachment, Show original); callers run it in `user_action`.
    pub async fn get_raw(&self, id: &str) -> Result<Vec<u8>, GmailError> {
        let req = ApiRequest::get(&["messages", id]).query("format", MessageFormat::Raw.as_str());
        let msg: Message = self.send_json(req).await?;
        let raw = msg
            .raw
            .ok_or_else(|| GmailError::Decode(format!("message {id} has no raw body")))?;
        decode_base64url(&raw)
    }

    /// Gmail moves large text/plain and text/html bodies out of the payload behind an
    /// `attachmentId`. Fetch them so the parser sees the body like any other.
    pub(crate) fn fill_external_bodies<'a>(
        &'a self,
        message_id: &'a str,
        part: &'a mut MessagePart,
        priority: Priority,
    ) -> futures::future::BoxFuture<'a, Result<(), GmailError>> {
        Box::pin(async move {
            if is_multipart(part) {
                for child in &mut part.parts {
                    self.fill_external_bodies(message_id, child, priority)
                        .await?;
                }
            }
            if let (true, None, Some(attachment_id)) = (
                is_body_part(part),
                &part.body.data,
                &part.body.attachment_id,
            ) {
                // Fetching a body is never the reader's download: it must leave those slots free.
                let priority = match priority {
                    Priority::Interactive => Priority::Sync,
                    p => p,
                };
                let bytes = self
                    .fetch_attachment(message_id, attachment_id, priority)
                    .await?;
                part.body.data = Some(encode_base64url(&bytes));
            }
            Ok(())
        })
    }

    /// Fetch many messages concurrently (at most [`MAX_CONCURRENT_REQUESTS`] in flight, shared
    /// with every other call on this client). Each request has the normal retry handling, and one
    /// failure does not affect the others.
    ///
    /// Results arrive in completion order, not input order; match on the returned id.
    ///
    /// Inside [`super::background`] it fetches as bulk work instead (see
    /// [`Self::background_get_messages`]).
    pub async fn batch_get_messages(
        &self,
        ids: &[String],
        format: MessageFormat,
    ) -> Vec<(String, Result<Message, GmailError>)> {
        if super::client::in_background() {
            return self.background_get_messages(ids, format).await;
        }
        stream::iter(ids.iter().cloned())
            .map(|id| async move {
                let result = self.get_message(&id, format).await;
                (id, result)
            })
            .buffer_unordered(MAX_CONCURRENT_REQUESTS)
            .collect()
            .await
    }

    /// [`Self::batch_get_messages`] as background work (see [`Priority::Background`]). Once
    /// Gmail rate-limits one request, the ids not yet sent come back rate-limited too without
    /// being sent: the caller pauses, and spending more quota now only takes it from sync.
    async fn background_get_messages(
        &self,
        ids: &[String],
        format: MessageFormat,
    ) -> Vec<(String, Result<Message, GmailError>)> {
        // The first refusal's `retry_after`, once there is one.
        let refused = std::sync::Mutex::new(None);
        let refusal = || *refused.lock().unwrap_or_else(|e| e.into_inner());
        stream::iter(ids.iter().cloned())
            .map(|id| async {
                if let Some(retry_after) = refusal() {
                    return (id, Err(GmailError::RateLimit { retry_after }));
                }
                let result = self.get_message(&id, format).await;
                if let Err(GmailError::RateLimit { retry_after }) = &result {
                    refused
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get_or_insert(*retry_after);
                }
                (id, result)
            })
            // No more than it has slots for, so a refusal stops the rest before they're sent.
            .buffer_unordered(MAX_BULK_REQUESTS)
            .collect()
            .await
    }

    pub async fn modify_message(
        &self,
        id: &str,
        add_labels: &[&str],
        remove_labels: &[&str],
    ) -> Result<Message, GmailError> {
        let body = json!({ "addLabelIds": add_labels, "removeLabelIds": remove_labels });
        self.send_json(ApiRequest::post(&["messages", id, "modify"]).json(body))
            .await
    }

    pub async fn trash_message(&self, id: &str) -> Result<Message, GmailError> {
        self.send_json(ApiRequest::post(&["messages", id, "trash"]))
            .await
    }

    /// Permanently delete (bypasses Trash). Needs the full `mail.google.com` scope.
    pub async fn delete_message(&self, id: &str) -> Result<(), GmailError> {
        self.send_empty(ApiRequest::new(reqwest::Method::DELETE, &["messages", id]))
            .await
    }

    /// Send an RFC 2822 message. A reply passes its `thread_id` so Gmail files it in the
    /// conversation (its `In-Reply-To`/`References` and subject must match too).
    pub async fn send_message(
        &self,
        rfc822: &[u8],
        thread_id: Option<&str>,
    ) -> Result<Message, GmailError> {
        let metadata = match thread_id {
            Some(t) => json!({ "threadId": t }),
            None => json!({}),
        };
        self.send_json(
            ApiRequest::post(&["messages", "send"])
                .upload_message(metadata, rfc822)
                .non_idempotent(),
        )
        .await
    }

    /// Download an attachment's bytes (Gmail returns them base64url-encoded).
    pub async fn get_attachment(
        &self,
        message_id: &str,
        attachment_id: &str,
    ) -> Result<Vec<u8>, GmailError> {
        self.fetch_attachment(message_id, attachment_id, Priority::Interactive)
            .await
    }

    async fn fetch_attachment(
        &self,
        message_id: &str,
        attachment_id: &str,
        priority: Priority,
    ) -> Result<Vec<u8>, GmailError> {
        let req = ApiRequest::get(&["messages", message_id, "attachments", attachment_id])
            .with_priority(priority);
        let body: AttachmentBody = self.send_json(req).await?;
        decode_base64url(&body.data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gmail::client::test_support::client_for;
    use serde_json::Value;
    use wiremock::matchers::{
        body_json, body_string_contains, header_regex, method, path, query_param,
    };
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn fixture(s: &str) -> Value {
        serde_json::from_str(s).unwrap()
    }

    /// The query pairs of the one request `server` received.
    async fn only_query(server: &MockServer) -> Vec<(String, String)> {
        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 1);
        requests[0].url.query_pairs().into_owned().collect()
    }

    #[tokio::test]
    async fn metadata_asks_only_for_the_headers_the_parser_reads() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "id": "m1", "threadId": "t1", "labelIds": ["INBOX"],
                "payload": {"mimeType": "text/plain", "headers": [
                    {"name": "From", "value": "Ann <ann@example.com>"},
                    {"name": "Subject", "value": "Hi"}]}
            })))
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let parsed = client
            .get_message("m1", MessageFormat::Metadata)
            .await
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(parsed.subject.as_deref(), Some("Hi"));

        let query = only_query(&server).await;
        assert!(query.contains(&("format".into(), "metadata".into())));
        let headers: Vec<&str> = query
            .iter()
            .filter(|(k, _)| k == "metadataHeaders")
            .map(|(_, v)| v.as_str())
            .collect();
        assert_eq!(headers, METADATA_HEADERS);
        assert!(!query.iter().any(|(k, _)| k == "fields"));
    }

    #[tokio::test]
    async fn minimal_asks_only_for_ids_and_labels() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "id": "m1", "threadId": "t1", "labelIds": ["INBOX", "UNREAD"]
            })))
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let msg = client
            .get_message("m1", MessageFormat::Minimal)
            .await
            .unwrap();
        assert_eq!(msg.label_ids, ["INBOX", "UNREAD"]);

        let query = only_query(&server).await;
        assert!(query.contains(&("format".into(), "minimal".into())));
        assert!(query.contains(&("fields".into(), "id,threadId,labelIds".into())));
        assert!(!query.iter().any(|(k, _)| k == "metadataHeaders"));
    }

    #[tokio::test]
    async fn gzip_responses_are_asked_for_and_decoded() {
        // `{"id":"m1","threadId":"t1","labelIds":["INBOX"]}`, gzipped.
        const GZIPPED: [u8; 63] = [
            31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 171, 86, 202, 76, 81, 178, 82, 202, 53, 84, 210, 81,
            42, 201, 40, 74, 77, 76, 241, 4, 241, 75, 64, 252, 156, 196, 164, 212, 28, 207, 148,
            98, 37, 171, 104, 37, 79, 63, 39, 255, 8, 165, 216, 90, 0, 64, 189, 89, 44, 48, 0, 0,
            0,
        ];
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .and(header_regex("accept-encoding", "gzip"))
            .and(header_regex("user-agent", r"\(gzip\)$"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-encoding", "gzip")
                    .insert_header("content-type", "application/json")
                    .set_body_bytes(GZIPPED.to_vec()),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let msg = client
            .get_message("m1", MessageFormat::Minimal)
            .await
            .unwrap();
        assert_eq!(
            (msg.id.as_str(), msg.label_ids.as_slice()),
            ("m1", &["INBOX".to_owned()][..])
        );
    }

    #[tokio::test]
    async fn full_asks_for_everything() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"id": "m1", "threadId": "t1"})),
            )
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        client.get_message("m1", MessageFormat::Full).await.unwrap();
        assert_eq!(
            only_query(&server).await,
            [("format".to_owned(), "full".to_owned())]
        );
    }

    #[tokio::test]
    async fn get_message_fetches_externally_stored_bodies() {
        // Gmail moves large bodies behind an attachmentId; they must parse as the body.
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "id": "m1", "threadId": "t1", "labelIds": ["INBOX"],
                "payload": {"mimeType": "multipart/alternative", "filename": "", "headers": [],
                    "body": {"size": 0},
                    "parts": [{"partId": "0", "mimeType": "text/html", "filename": "",
                        "headers": [{"name": "Content-Type", "value": "text/html; charset=UTF-8"}],
                        "body": {"attachmentId": "big", "size": 900000}}]}
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/messages/m1/attachments/big"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "size": 17, "data": encode_base64url(b"<p>big body</p>")
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let parsed = client
            .get_message("m1", MessageFormat::Full)
            .await
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(parsed.body_html.as_deref(), Some("<p>big body</p>"));
        assert!(!parsed.has_attachment);
    }

    #[tokio::test]
    async fn external_body_download_agrees_with_the_parser() {
        // `attachments` is not the `attachment` disposition, so the parser treats the part
        // as the body; the download must make the same call or the body stays empty.
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "id": "m1", "threadId": "t1", "labelIds": ["INBOX"],
                "payload": {"mimeType": "text/plain", "filename": "",
                    "headers": [{"name": "Content-Disposition", "value": "attachments"}],
                    "body": {"attachmentId": "big", "size": 900000}}
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/messages/m1/attachments/big"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "size": 8, "data": encode_base64url(b"big body")
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let parsed = client
            .get_message("m1", MessageFormat::Full)
            .await
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(parsed.body_text.as_deref(), Some("big body"));
    }

    #[tokio::test]
    async fn send_is_not_retried_after_ambiguous_5xx() {
        // Gmail may have delivered the message before failing; never re-send automatically.
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/upload/messages/send"))
            .respond_with(ResponseTemplate::new(503))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let err = client.send_message(b"raw", None).await.unwrap_err();
        assert!(matches!(err, GmailError::Api { status: 503, .. }));
    }

    #[tokio::test]
    async fn send_is_retried_after_429() {
        // 429 means Gmail did not act, so retrying cannot duplicate the send.
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/upload/messages/send"))
            .respond_with(ResponseTemplate::new(429))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/upload/messages/send"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"id": "m1", "threadId": "t1"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        assert_eq!(client.send_message(b"raw", None).await.unwrap().id, "m1");
    }

    #[tokio::test]
    async fn list_messages_sends_labels_and_paging() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages"))
            .and(query_param("labelIds", "INBOX"))
            .and(query_param("labelIds", "UNREAD"))
            .and(query_param("maxResults", "50"))
            .and(query_param("pageToken", "tok"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(fixture(include_str!("fixtures/messages_list.json"))),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        let page = client
            .list_messages(&["INBOX", "UNREAD"], Some("tok"), 50)
            .await
            .unwrap();
        assert_eq!(page.messages.len(), 2);
        assert_eq!(
            page.next_page_token.as_deref(),
            Some("12345678901234567890")
        );
    }

    #[tokio::test]
    async fn get_message_full_parses_end_to_end() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/18c2f0a1b2c3d4e5"))
            .and(query_param("format", "full"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(fixture(include_str!(
                    "fixtures/message_full_multipart.json"
                ))),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        let msg = client
            .get_message("18c2f0a1b2c3d4e5", MessageFormat::Full)
            .await
            .unwrap();
        let parsed = msg.parse().unwrap();
        assert_eq!(parsed.attachments.len(), 2);
    }

    #[tokio::test]
    async fn modify_trash_delete_and_send_hit_the_right_endpoints() {
        let server = MockServer::start().await;
        let minimal = fixture(r#"{"id":"m1","threadId":"t1","labelIds":["TRASH"]}"#);
        Mock::given(method("POST"))
            .and(path("/messages/m1/modify"))
            .and(body_json(
                json!({"addLabelIds": ["STARRED"], "removeLabelIds": ["UNREAD"]}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(minimal.clone()))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/messages/m1/trash"))
            .respond_with(ResponseTemplate::new(200).set_body_json(minimal.clone()))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/messages/m1"))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/upload/messages/send"))
            .and(query_param("uploadType", "multipart"))
            .and(header_regex(
                "content-type",
                "^multipart/related; boundary=pheeme-",
            ))
            .and(body_string_contains("{\"threadId\":\"t1\"}"))
            .and(body_string_contains(
                "Content-Type: message/rfc822\r\n\r\nSubject: Hi\r\n\r\nBody\r\n--pheeme-",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(minimal))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        client
            .modify_message("m1", &["STARRED"], &["UNREAD"])
            .await
            .unwrap();
        client.trash_message("m1").await.unwrap();
        client.delete_message("m1").await.unwrap();
        assert_eq!(
            client
                .send_message(b"Subject: Hi\r\n\r\nBody", Some("t1"))
                .await
                .unwrap()
                .id,
            "m1"
        );
    }

    #[tokio::test]
    async fn get_attachment_decodes_base64url() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1/attachments/a1"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"size": 3, "data": "-_8"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        assert_eq!(
            client.get_attachment("m1", "a1").await.unwrap(),
            b"\xfb\xff"
        );
    }

    #[tokio::test]
    async fn get_raw_asks_for_the_raw_format_and_decodes_it() {
        let server = MockServer::start().await;
        let source = b"Subject: Caf\xc3\xa9\r\n\r\nbody";
        Mock::given(method("GET"))
            .and(path("/messages/m1"))
            .and(query_param("format", "raw"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "m1", "threadId": "t1", "raw": encode_base64url(source)
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        assert_eq!(client.get_raw("m1").await.unwrap(), source);
    }

    #[tokio::test]
    async fn downloading_an_attachment_does_not_wait_for_slow_backfill_requests() {
        use std::sync::Arc;
        use std::time::Duration;
        use tokio::sync::Semaphore;

        let server = MockServer::start().await;
        let started = Arc::new(Semaphore::new(0));
        let arrivals = started.clone();
        Mock::given(method("GET"))
            .and(wiremock::matchers::path_regex(r"^/messages/m[0-9]+$"))
            .respond_with(move |_: &wiremock::Request| {
                arrivals.add_permits(1);
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({"id": "m1", "threadId": "t1"}))
                    .set_delay(Duration::from_secs(10))
            })
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/messages/m1/attachments/a1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "data": encode_base64url(b"downloaded file"), "size": 15
            })))
            .expect(1)
            .mount(&server)
            .await;
        let client = client_for(&server).0.with_quota(100_000);
        let backfill = client.clone();
        let task = tokio::spawn(async move {
            let ids = (0..MAX_CONCURRENT_REQUESTS)
                .map(|i| format!("m{i}"))
                .collect::<Vec<_>>();
            backfill.batch_get_messages(&ids, MessageFormat::Full).await
        });
        tokio::time::timeout(
            Duration::from_secs(3),
            started.acquire_many(crate::gmail::client::MAX_BACKGROUND_REQUESTS as u32),
        )
        .await
        .expect("backfill requests reached Gmail")
        .unwrap()
        .forget();

        let result =
            tokio::time::timeout(Duration::from_secs(1), client.get_attachment("m1", "a1")).await;
        task.abort();
        assert_eq!(
            result
                .expect("download waited behind the backfill")
                .unwrap(),
            b"downloaded file"
        );
    }

    #[tokio::test]
    async fn batch_returns_per_id_results_when_one_fails() {
        let server = MockServer::start().await;
        for id in ["ok1", "ok2"] {
            Mock::given(method("GET"))
                .and(path(format!("/messages/{id}")))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(json!({"id": id, "threadId": "t", "labelIds": []})),
                )
                .expect(1)
                .mount(&server)
                .await;
        }
        Mock::given(method("GET"))
            .and(path("/messages/gone"))
            .respond_with(
                ResponseTemplate::new(404)
                    .set_body_json(fixture(include_str!("fixtures/error_not_found.json"))),
            )
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        let ids: Vec<String> = ["ok1", "gone", "ok2"].map(String::from).to_vec();
        let mut results = client
            .batch_get_messages(&ids, MessageFormat::Metadata)
            .await;
        results.sort_by(|a, b| a.0.cmp(&b.0));

        assert_eq!(results.len(), 3);
        assert_eq!(results[0].0, "gone");
        assert!(results[0].1.as_ref().unwrap_err().is_not_found());
        assert_eq!(results[1].1.as_ref().unwrap().id, "ok1");
        assert_eq!(results[2].1.as_ref().unwrap().id, "ok2");
    }

    #[tokio::test]
    async fn batch_completes_with_more_ids_than_permits() {
        use std::time::Duration;
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(40))
                    .set_body_json(json!({"id": "x", "threadId": "t"})),
            )
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        let ids: Vec<String> = (0..25).map(|n| format!("m{n}")).collect();
        let results = client
            .batch_get_messages(&ids, MessageFormat::Minimal)
            .await;
        assert_eq!(results.len(), 25);
        assert!(results.iter().all(|(_, r)| r.is_ok()));
    }

    #[tokio::test]
    async fn batch_modify_posts_ids_and_labels() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/messages/batchModify"))
            .and(body_json(serde_json::json!({
                "ids": ["m1", "m2"],
                "addLabelIds": ["STARRED"],
                "removeLabelIds": ["INBOX"],
            })))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        client
            .batch_modify_messages(
                &["m1".into(), "m2".into()],
                &["STARRED".into()],
                &["INBOX".into()],
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn batch_modify_chunks_over_1000() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/messages/batchModify"))
            .respond_with(ResponseTemplate::new(204))
            .expect(2)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let ids: Vec<String> = (0..1001).map(|n| format!("m{n}")).collect();
        client
            .batch_modify_messages(&ids, &[], &["UNREAD".into()])
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn list_all_messages_includes_spam_and_trash() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages"))
            .and(query_param("includeSpamTrash", "true"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let page = client.list_all_messages(None, 500).await.unwrap();
        assert!(page.messages.is_empty());
    }

    #[tokio::test]
    async fn search_messages_passes_q() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages"))
            .and(query_param("q", "rfc822msgid:<a@b>"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "messages": [{"id": "m1", "threadId": "t1"}],
                "resultSizeEstimate": 1
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);
        let page = client
            .search_messages("rfc822msgid:<a@b>", false, None, 10)
            .await
            .unwrap();
        assert_eq!(page.messages[0].id, "m1");
    }

    fn rate_limited() -> ResponseTemplate {
        ResponseTemplate::new(403).set_body_json(json!({"error": {"code": 403,
            "message": "Quota exceeded",
            "errors": [{"message": "Quota exceeded", "domain": "usageLimits",
                        "reason": "rateLimitExceeded"}]}}))
    }

    #[tokio::test]
    async fn backfill_fetch_stops_at_the_first_rate_limit() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(wiremock::matchers::path_regex(r"^/messages/m[0-9]+$"))
            .respond_with(rate_limited())
            .mount(&server)
            .await;
        let client = client_for(&server).0.with_quota(100_000);

        let ids: Vec<String> = (0..40).map(|i| format!("m{i}")).collect();
        let results =
            crate::gmail::background(client.batch_get_messages(&ids, MessageFormat::Metadata))
                .await;

        assert_eq!(results.len(), ids.len());
        assert!(results
            .iter()
            .all(|(_, r)| matches!(r, Err(GmailError::RateLimit { .. }))));
        // No retries, and nothing new is sent once Gmail has refused: at most the requests
        // already in flight reach it.
        let sent = server.received_requests().await.unwrap().len();
        assert!(
            sent <= MAX_BULK_REQUESTS,
            "sent {sent} requests after a refusal"
        );
    }

    #[tokio::test]
    async fn an_attachment_fetched_in_background_is_background_work() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages/m1/attachments/a1"))
            .respond_with(rate_limited())
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        // The reader's download would retry; background work gives up at once and pauses.
        let err = crate::gmail::background(client.get_attachment("m1", "a1"))
            .await
            .unwrap_err();
        assert!(matches!(err, GmailError::RateLimit { .. }), "{err:?}");
    }

    #[tokio::test]
    async fn backfill_list_does_not_retry_a_rate_limit() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/messages"))
            .respond_with(rate_limited())
            .expect(1)
            .mount(&server)
            .await;
        let (client, _) = client_for(&server);

        let err = crate::gmail::background(client.list_all_messages(None, 500))
            .await
            .unwrap_err();
        assert!(matches!(err, GmailError::RateLimit { .. }), "{err:?}");
    }

    #[tokio::test]
    async fn sync_requests_do_not_wait_for_slow_backfill_requests() {
        use std::sync::Arc;
        use std::time::Duration;
        use tokio::sync::Semaphore;

        let server = MockServer::start().await;
        let started = Arc::new(Semaphore::new(0));
        let arrivals = started.clone();
        Mock::given(method("GET"))
            .and(wiremock::matchers::path_regex(r"^/messages/old[0-9]+$"))
            .respond_with(move |_: &wiremock::Request| {
                arrivals.add_permits(1);
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id": "old", "threadId": "t1"}))
                    .set_delay(Duration::from_secs(10))
            })
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/messages/new"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"id": "new", "threadId": "t2"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let client = client_for(&server).0.with_quota(100_000);
        let backfill = client.clone();
        let task = tokio::spawn(async move {
            let ids = (0..2 * MAX_CONCURRENT_REQUESTS)
                .map(|i| format!("old{i}"))
                .collect::<Vec<_>>();
            crate::gmail::background(backfill.batch_get_messages(&ids, MessageFormat::Full)).await
        });
        tokio::time::timeout(
            Duration::from_secs(3),
            started.acquire_many(MAX_BULK_REQUESTS as u32),
        )
        .await
        .expect("backfill requests reached Gmail")
        .unwrap()
        .forget();

        let result = tokio::time::timeout(
            Duration::from_secs(1),
            client.get_message("new", MessageFormat::Full),
        )
        .await;
        task.abort();
        assert_eq!(
            result.expect("sync waited behind the backfill").unwrap().id,
            "new"
        );
    }
}
