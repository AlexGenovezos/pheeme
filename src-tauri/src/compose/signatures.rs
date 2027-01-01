//! Each account's signature choices (Settings › Signatures): Gmail's signature, the
//! account's own, or none, for new messages and for replies and forwards. Kept in
//! `app_settings` so anything that writes mail for the user, the compose panel and AI
//! assistants' drafts alike, signs it the same way.

use super::{same_address, template, ComposeService};
use crate::compose::build::html_to_text;
use crate::db::settings;
use crate::mail::MailError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SignatureChoice {
    #[default]
    Gmail,
    Custom,
    None,
}

/// A named custom signature saved for an account.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedSignature {
    pub id: String,
    pub name: String,
    pub html: String,
}

/// What Settings › Signatures saved for an account (the frontend's `AccountSignatures`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SignatureSettings {
    pub new_messages: SignatureChoice,
    pub replies: SignatureChoice,
    /// Legacy single custom signature (editor HTML), kept for backwards compatibility.
    pub custom: String,
    /// Named custom signatures saved for this account.
    #[serde(default)]
    pub items: Vec<SavedSignature>,
    /// Which saved signature id is used when `new_messages == Custom`.
    #[serde(default)]
    pub new_message_id: Option<String>,
    /// Which saved signature id is used when `replies == Custom`.
    #[serde(default)]
    pub reply_id: Option<String>,
}

/// Longest single custom signature kept.
const MAX_CUSTOM: usize = 64 * 1024;
/// Longest combined custom signature HTML per account.
const MAX_TOTAL_CUSTOM: usize = 256 * 1024;
/// Most named custom signatures per account.
const MAX_ITEMS: usize = 50;

impl SignatureSettings {
    /// Custom signature HTML for `reply` (or new messages): looks up the chosen id in `items`,
    /// falling back to the first item or the legacy `custom` field.
    fn custom_html(&self, reply: bool) -> &str {
        let wanted = if reply {
            self.reply_id.as_deref()
        } else {
            self.new_message_id.as_deref()
        };
        if let Some(id) = wanted {
            if let Some(item) = self.items.iter().find(|s| s.id == id) {
                return &item.html;
            }
        }
        if let Some(first) = self.items.first() {
            return &first.html;
        }
        &self.custom
    }
}

/// Whether `html` shows anything: text, or an image (a logo-only signature).
fn has_content(html: &str) -> bool {
    !html_to_text(html).trim().is_empty() || html.to_ascii_lowercase().contains("<img")
}

/// The block a signature takes in a message body, as the compose editor writes it.
pub fn signature_block(html: &str) -> String {
    format!("<div class=\"gmail_signature\" data-smartmail=\"gmail_signature\">{html}</div>")
}

impl ComposeService {
    /// The account's saved choices, or `None` if Settings never saved any.
    pub async fn signature_settings(
        &self,
        account_id: &str,
    ) -> Result<Option<SignatureSettings>, MailError> {
        Ok(settings::signatures(&self.db, account_id)
            .await?
            .and_then(|json| serde_json::from_str(&json).ok()))
    }

    pub async fn set_signature_settings(
        &self,
        account_id: &str,
        choices: &SignatureSettings,
    ) -> Result<(), MailError> {
        if choices.items.len() > MAX_ITEMS {
            return Err(MailError::Invalid("Too many saved signatures.".into()));
        }
        if choices.custom.len() > MAX_CUSTOM
            || choices.items.iter().any(|s| s.html.len() > MAX_CUSTOM)
        {
            return Err(MailError::Invalid("That signature is too long.".into()));
        }
        let total: usize = choices
            .items
            .iter()
            .map(|s| s.html.len())
            .fold(choices.custom.len(), usize::saturating_add);
        if total > MAX_TOTAL_CUSTOM {
            return Err(MailError::Invalid(
                "Signatures are too long overall.".into(),
            ));
        }
        let json = serde_json::to_string(choices).map_err(|e| MailError::Invalid(e.to_string()))?;
        Ok(settings::set_signatures(&self.db, account_id, &json).await?)
    }

    /// The signature (sanitized HTML) to start a message from `from` (else Gmail's default
    /// address) with, or `None` for none: `reply` picks the replies-and-forwards choice. With
    /// Gmail's chosen, an alias takes its own Gmail signature, as in the compose panel.
    pub async fn signature_for(
        &self,
        account_id: &str,
        reply: bool,
        from: Option<&str>,
    ) -> Result<Option<String>, MailError> {
        let choices = self
            .signature_settings(account_id)
            .await?
            .unwrap_or_default();
        let picked = if reply {
            choices.replies
        } else {
            choices.new_messages
        };
        let html = match picked {
            SignatureChoice::None => None,
            SignatureChoice::Custom => Some(template::clean_html(choices.custom_html(reply))),
            SignatureChoice::Gmail => {
                let me = self.sender(account_id).await?;
                let list = self.fetch_send_as(account_id).await?;
                // Without a From, the message goes out from Gmail's default address.
                let sending = match from {
                    Some(f) => list.iter().find(|s| same_address(&s.send_as_email, f)),
                    None => list.iter().find(|s| s.is_default),
                };
                let own = || {
                    list.iter()
                        .find(|s| same_address(&s.send_as_email, &me.address))
                        .or_else(|| list.iter().find(|s| s.is_primary))
                };
                sending
                    .or_else(own)
                    .and_then(|s| s.signature.as_deref())
                    .map(template::clean_html)
            }
        };
        Ok(html.filter(|h| has_content(h)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_read_the_frontends_shape_and_default_to_gmail() {
        let s: SignatureSettings = serde_json::from_str(
            r#"{"newMessages":"custom","replies":"none","custom":"<b>A</b>"}"#,
        )
        .unwrap();
        assert_eq!(s.new_messages, SignatureChoice::Custom);
        assert_eq!(s.replies, SignatureChoice::None);
        let empty: SignatureSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, SignatureSettings::default());
        assert_eq!(empty.new_messages, SignatureChoice::Gmail);
        assert_eq!(
            serde_json::to_value(&s).unwrap()["newMessages"],
            serde_json::json!("custom")
        );
    }

    #[test]
    fn named_items_resolve_per_use_and_fall_back_to_legacy_custom() {
        let s: SignatureSettings = serde_json::from_str(
            r#"{
                "newMessages": "custom",
                "replies": "custom",
                "items": [
                    {"id": "work", "name": "Work", "html": "<p>Work</p>"},
                    {"id": "short", "name": "Short", "html": "<p>Short</p>"}
                ],
                "newMessageId": "work",
                "replyId": "short"
            }"#,
        )
        .unwrap();
        assert_eq!(s.custom_html(false), "<p>Work</p>");
        assert_eq!(s.custom_html(true), "<p>Short</p>");

        let legacy: SignatureSettings = serde_json::from_str(
            r#"{"newMessages":"custom","replies":"custom","custom":"<b>Legacy</b>"}"#,
        )
        .unwrap();
        assert_eq!(legacy.custom_html(false), "<b>Legacy</b>");
        assert_eq!(legacy.custom_html(true), "<b>Legacy</b>");
    }

    #[test]
    fn blank_signatures_have_no_content_but_a_logo_does() {
        assert!(!has_content("<div><br></div>"));
        assert!(!has_content("<p>&nbsp;</p>"));
        assert!(has_content("<p>Sam</p>"));
        assert!(has_content("<img src=\"https://x/logo.png\">"));
    }
}
