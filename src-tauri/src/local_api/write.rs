//! The write tools. Each is a call the UI makes too: thread changes go through
//! `MailService` (the outbox, so they're applied locally at once and sent to Gmail in order),
//! labels through `LabelService`, filters through `FilterService`, drafts through
//! `ComposeService`, and sends through its outbox queue like the compose panel's Send.

use super::read::resolve_accounts;
use super::requests::{
    ChangeLabels, CreateDraft, CreateFilter, CreateLabel, DeleteFilter, DeleteSenderRule,
    DownloadAttachment, MoveToTab, SaveContact, SaveSenderRules, SendMail, ThreadsArg, Unsubscribe,
    MAX_ATTACHMENTS, MAX_SENDERS, MAX_THREADS,
};
use super::{ApiError, LocalApi, Request};
use crate::accounts::AccountInfo;
use crate::compose::build::text_to_html;
use crate::compose::signatures::signature_block;
use crate::compose::{ComposeDraft, ComposeMode, MAX_ATTACHMENT_BYTES};
use crate::gmail::mime::{parse_addresses, EmailAddress};
use crate::gmail::types::{Filter, FilterAction, FilterCriteria};
use crate::mail::{LabelDto, MailError, SearchChange, ThreadSummaryDto};
use crate::sync::engine::SyncError;
use serde_json::{json, Value};
use std::path::{Component, Path, Prefix};

pub(super) async fn run(api: &LocalApi, request: Request) -> Result<Value, ApiError> {
    let in_inbox =
        |t: &crate::mail::ThreadSummaryDto| t.system_label_ids.iter().any(|l| l == "INBOX");
    match request {
        Request::Archive(t) => {
            let change = SearchChange {
                remove: &["INBOX"],
                narrow: "in:inbox",
                keep: in_inbox,
                ..Default::default()
            };
            modify(api, t, &change).await
        }
        Request::MoveToInbox(t) => {
            only_threads(&t, "move_to_inbox")?;
            // Like Gmail's Not spam; getting INBOX also takes mail out of Trash.
            let change = SearchChange {
                add: &["INBOX"],
                remove: &["SPAM"],
                ..Default::default()
            };
            modify(api, t, &change).await
        }
        Request::MarkRead(t) => {
            let change = SearchChange {
                remove: &["UNREAD"],
                narrow: "is:unread",
                keep: |t| t.unread,
                ..Default::default()
            };
            modify(api, t, &change).await
        }
        Request::MarkUnread(t) => {
            let change = SearchChange {
                add: &["UNREAD"],
                narrow: "is:read",
                keep: |t| !t.unread,
                ..Default::default()
            };
            modify(api, t, &change).await
        }
        Request::Star(t) => {
            let change = SearchChange {
                add: &["STARRED"],
                narrow: "-is:starred",
                keep: |t| !t.starred,
                ..Default::default()
            };
            modify(api, t, &change).await
        }
        Request::Unstar(t) => {
            let change = SearchChange {
                remove: &["STARRED"],
                narrow: "is:starred",
                keep: |t| t.starred,
                ..Default::default()
            };
            modify(api, t, &change).await
        }
        Request::Trash(t) => {
            only_threads(&t, "trash")?;
            trash(api, t).await
        }
        Request::MarkSpam(t) => {
            only_threads(&t, "mark_spam")?;
            mark_spam(api, t).await
        }
        Request::MoveToTab(m) => move_to_tab(api, m).await,
        Request::ChangeLabels(c) => change_labels(api, c).await,
        Request::CreateLabel(l) => create_label(api, l).await,
        Request::CreateFilter(f) => create_filter(api, f).await,
        Request::DeleteFilter(d) => delete_filter(api, d).await,
        Request::SaveSenderRules(s) => save_sender_rules(api, s).await,
        Request::DeleteSenderRule(d) => delete_sender_rule(api, d).await,
        Request::SaveContact(c) => save_contact(api, c).await,
        Request::CreateDraft(d) => create_draft(api, d).await,
        Request::SendMail(m) => send_mail(api, m).await,
        Request::Unsubscribe(u) => unsubscribe(api, u).await,
        Request::DownloadAttachment(a) => download_attachment(api, a).await,
        _ => Err(ApiError::Invalid("That tool only reads.".into())),
    }
}

/// The one account a change is for: `account`, or the only account there is.
pub(super) async fn resolve_account(
    api: &LocalApi,
    account: Option<&str>,
) -> Result<AccountInfo, ApiError> {
    let mut found = resolve_accounts(api, account).await?;
    if found.len() > 1 {
        let emails: Vec<&str> = found.iter().map(|a| a.email.as_str()).collect();
        return Err(ApiError::Invalid(format!(
            "Say which account: {}.",
            emails.join(", ")
        )));
    }
    Ok(found.remove(0))
}

/// The account and which of the requested threads it has cached (the rest are reported as
/// not found; nothing is changed for them).
async fn targets(
    api: &LocalApi,
    account: Option<&str>,
    thread_ids: &[String],
) -> Result<(AccountInfo, Vec<String>, Vec<String>), ApiError> {
    let ids: Vec<String> = thread_ids
        .iter()
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty())
        .collect();
    if ids.is_empty() {
        return Err(ApiError::Invalid("Give at least one thread_id.".into()));
    }
    if ids.len() > MAX_THREADS {
        return Err(ApiError::Invalid(format!(
            "At most {MAX_THREADS} conversations at a time."
        )));
    }
    let account = resolve_account(api, account).await?;
    let found = api.mail.cached_threads(&account.id, &ids).await?;
    let missing: Vec<String> = ids.into_iter().filter(|id| !found.contains(id)).collect();
    if found.is_empty() {
        return Err(ApiError::Invalid(format!(
            "None of those conversations are in {}.",
            account.email
        )));
    }
    Ok((account, found, missing))
}

fn changed(account: &AccountInfo, found: &[String], missing: &[String]) -> Value {
    json!({
        "account": account.email,
        "changed": found,
        "not_found": missing,
    })
}

/// The search a thread tool was given instead of thread_ids, if any (not both).
fn thread_query(args: &ThreadsArg) -> Result<Option<&str>, ApiError> {
    let query = args
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty());
    if query.is_some() && !args.thread_ids.is_empty() {
        return Err(ApiError::Invalid("Give either thread_ids or query.".into()));
    }
    if args.dry_run && query.is_none() {
        return Err(ApiError::Invalid("dry_run goes with query.".into()));
    }
    if query.is_some_and(reaches_spam_trash) {
        return Err(spam_trash_query());
    }
    Ok(query)
}

/// Whether a search reaches Spam or Trash. Gmail's side of a search change leaves them out,
/// so a search into them would change the cached matches and miss the rest. Both readings
/// count: Gmail's (`in:anywhere`...) and the local search's, which also takes operators like
/// `+in:trash`.
fn reaches_spam_trash(query: &str) -> bool {
    crate::search::gmail_query(query).1
        || crate::search::parse(query, crate::sync::engine::now_ms())
            .is_some_and(|l| l.include_spam_trash)
}

fn spam_trash_query() -> ApiError {
    ApiError::Invalid(
        "A query can't reach Spam or Trash: list those conversations and give thread_ids.".into(),
    )
}

/// Trash and Move to inbox change Trash, which a search can't safely sweep: ids only.
fn only_threads(args: &ThreadsArg, tool: &str) -> Result<(), ApiError> {
    if thread_query(args)?.is_some() {
        return Err(ApiError::Invalid(format!(
            "{tool} takes thread_ids, not a query: list the conversations first."
        )));
    }
    Ok(())
}

async fn modify(
    api: &LocalApi,
    args: ThreadsArg,
    change: &SearchChange<'_>,
) -> Result<Value, ApiError> {
    if let Some(query) = thread_query(&args)? {
        let account = resolve_account(api, args.account.as_deref()).await?;
        let done = api
            .mail
            .modify_search(&account.id, query, change, args.dry_run)
            .await?;
        let gmail = "Gmail also changes matching mail that isn't on this computer";
        let note = match (args.dry_run, done.local) {
            (true, true) => format!("Nothing changed. {} cached conversations would change; {gmail}.", done.cached),
            (true, false) => "Nothing changed. Only Gmail understands this search, so nothing cached was counted.".into(),
            (false, true) => format!("Changed {} cached conversations now; {gmail}, in the background.", done.cached),
            (false, false) => "Only Gmail understands this search: Gmail changes what it finds, and Pheeme shows it after its next sync.".into(),
        };
        return Ok(json!({
            "account": account.email,
            "query": query,
            "dry_run": args.dry_run,
            "cached_conversations": done.cached,
            "gmail_query": done.gmail_query,
            "note": note,
        }));
    }
    let as_strings = |ids: &[&str]| ids.iter().map(|l| l.to_string()).collect::<Vec<_>>();
    let (account, found, missing) = targets(api, args.account.as_deref(), &args.thread_ids).await?;
    api.mail
        .modify_threads(
            &account.id,
            &found,
            &as_strings(change.add),
            &as_strings(change.remove),
        )
        .await?;
    Ok(changed(&account, &found, &missing))
}

/// Gmail's Move to tab: the tab's category is added and every other tab's removed, on the
/// whole conversation. Inbox state is left alone, so archived mail stays archived.
async fn move_to_tab(api: &LocalApi, args: MoveToTab) -> Result<Value, ApiError> {
    let tab = category_id(&args.tab)?;
    let others: Vec<&str> = TABS
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| *id != tab)
        .collect();
    let (_, outside) = TABS.iter().find(|(id, _)| *id == tab).expect("a tab");
    let narrow = format!("-category:{}", args.tab.trim().to_lowercase());
    let change = SearchChange {
        add: &[tab],
        remove: &others,
        narrow: &narrow,
        keep: *outside,
    };
    modify(api, args.threads(), &change).await
}

/// Whether moving a cached conversation to `tab` changes it: it isn't there, or some of its
/// messages are in another tab.
fn outside(t: &ThreadSummaryDto, tab: &str) -> bool {
    let labels = &t.system_label_ids;
    !labels.iter().any(|l| l == tab)
        || labels
            .iter()
            .any(|l| l != tab && TABS.iter().any(|(id, _)| id == l))
}

/// Whether a cached conversation is outside a tab (so moving it there changes it).
type Outside = fn(&ThreadSummaryDto) -> bool;

/// Each tab's category, and which cached conversations a move there changes.
const TABS: [(&str, Outside); 5] = [
    ("CATEGORY_PERSONAL", |t| outside(t, "CATEGORY_PERSONAL")),
    ("CATEGORY_SOCIAL", |t| outside(t, "CATEGORY_SOCIAL")),
    ("CATEGORY_PROMOTIONS", |t| outside(t, "CATEGORY_PROMOTIONS")),
    ("CATEGORY_UPDATES", |t| outside(t, "CATEGORY_UPDATES")),
    ("CATEGORY_FORUMS", |t| outside(t, "CATEGORY_FORUMS")),
];

async fn trash(api: &LocalApi, args: ThreadsArg) -> Result<Value, ApiError> {
    let (account, found, missing) = targets(api, args.account.as_deref(), &args.thread_ids).await?;
    api.mail.trash_threads(&account.id, &found).await?;
    Ok(changed(&account, &found, &missing))
}

/// Gmail's Report spam, which it doesn't offer for what's already in Spam, Trash or Drafts.
async fn mark_spam(api: &LocalApi, args: ThreadsArg) -> Result<Value, ApiError> {
    let (account, found, missing) = targets(api, args.account.as_deref(), &args.thread_ids).await?;
    let keys: Vec<(String, String)> = found
        .into_iter()
        .map(|id| (account.id.clone(), id))
        .collect();
    let labels = crate::db::threads::system_label_ids_for(&api.db, &keys).await?;
    let (skipped, reported): (Vec<_>, Vec<_>) = keys.into_iter().partition(|key| {
        labels.get(key).is_some_and(|l| {
            l.iter()
                .any(|l| matches!(l.as_str(), "SPAM" | "TRASH" | "DRAFT"))
        })
    });
    let ids = |keys: Vec<(String, String)>| keys.into_iter().map(|(_, id)| id).collect::<Vec<_>>();
    let (skipped, reported) = (ids(skipped), ids(reported));
    if !reported.is_empty() {
        api.mail
            .modify_threads(&account.id, &reported, &["SPAM".into()], &["INBOX".into()])
            .await?;
    }
    let mut out = changed(&account, &reported, &missing);
    if !skipped.is_empty() {
        out["skipped"] = json!(skipped);
    }
    Ok(out)
}

/// The user label `wanted` names (its name, any case, or its id).
fn user_label<'a>(labels: &'a [LabelDto], wanted: &str) -> Result<&'a LabelDto, ApiError> {
    let wanted = wanted.trim();
    labels
        .iter()
        .find(|l| l.label_type == "user" && (l.id == wanted || l.name.eq_ignore_ascii_case(wanted)))
        .ok_or_else(|| {
            ApiError::Invalid(format!(
                "There's no user label called {wanted}. list_labels shows them; create_label makes one. \
                 Use archive, move_to_inbox, star, mark_read and trash for Gmail's own labels."
            ))
        })
}

async fn change_labels(api: &LocalApi, args: ChangeLabels) -> Result<Value, ApiError> {
    if args.add.is_empty() && args.remove.is_empty() {
        return Err(ApiError::Invalid("Give labels to add or remove.".into()));
    }
    let query = args
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty());
    if query.is_some() != args.thread_ids.is_empty() {
        return Err(ApiError::Invalid("Give either thread_ids or query.".into()));
    }
    if query.is_some_and(reaches_spam_trash) {
        return Err(spam_trash_query());
    }
    let (account, found, missing) = match query {
        Some(_) => (
            resolve_account(api, args.account.as_deref()).await?,
            Vec::new(),
            Vec::new(),
        ),
        None => targets(api, args.account.as_deref(), &args.thread_ids).await?,
    };
    let labels = api.mail.list_labels(&account.id).await?;
    let ids = |names: &[String]| -> Result<Vec<String>, ApiError> {
        names
            .iter()
            .map(|n| user_label(&labels, n).map(|l| l.id.clone()))
            .collect()
    };
    let (add, remove) = (ids(&args.add)?, ids(&args.remove)?);
    if let Some(query) = query {
        // Gmail reads the search as the local search would (`is:unread`, dates, …).
        api.mail
            .modify_matching(
                &account.id,
                &crate::search::gmail_query(query).0,
                &add,
                &remove,
            )
            .await?;
        return Ok(json!({
            "account": account.email,
            "query": query,
            "queued": true,
            "note": "Gmail changes every message the search finds; Pheeme shows it after its next sync.",
        }));
    }
    api.mail
        .modify_threads(&account.id, &found, &add, &remove)
        .await?;
    Ok(changed(&account, &found, &missing))
}

async fn create_label(api: &LocalApi, args: CreateLabel) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    let label = api
        .labels
        .create_label(&account.id, &args.name, None)
        .await?;
    Ok(json!({ "account": account.email, "name": label.name, "id": label.id }))
}

pub(super) fn category_id(name: &str) -> Result<&'static str, ApiError> {
    Ok(match name.trim().to_lowercase().as_str() {
        "primary" => "CATEGORY_PERSONAL",
        "social" => "CATEGORY_SOCIAL",
        "promotions" => "CATEGORY_PROMOTIONS",
        "updates" => "CATEGORY_UPDATES",
        "forums" => "CATEGORY_FORUMS",
        other => {
            return Err(ApiError::Invalid(format!(
                "{other} isn't an inbox tab. Use primary, social, promotions, updates or forums."
            )))
        }
    })
}

async fn create_filter(api: &LocalApi, args: CreateFilter) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    let text = |v: &Option<String>| {
        v.as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
    };
    let mut criteria = FilterCriteria {
        from: text(&args.from),
        ..Default::default()
    };
    for (key, value) in [
        ("to", text(&args.to)),
        ("subject", text(&args.subject)),
        ("query", text(&args.query)),
        ("negatedQuery", text(&args.negated_query)),
    ] {
        if let Some(v) = value {
            criteria.other.insert(key.into(), v.into());
        }
    }
    if args.has_attachment == Some(true) {
        criteria.other.insert("hasAttachment".into(), true.into());
    }
    if criteria.from.is_none() && criteria.other.is_empty() {
        return Err(ApiError::Invalid(
            "Give at least one criterion: from, to, subject, query, negated_query or has_attachment."
                .into(),
        ));
    }

    let mut action = FilterAction::default();
    if let Some(name) = text(&args.add_label) {
        let labels = api.mail.list_labels(&account.id).await?;
        action
            .add_label_ids
            .push(user_label(&labels, &name)?.id.clone());
    }
    if let Some(category) = text(&args.category) {
        action.add_label_ids.push(category_id(&category)?.into());
    }
    let mut add = |on: bool, id: &str| {
        if on {
            action.add_label_ids.push(id.into());
        }
    };
    add(args.star, "STARRED");
    add(args.trash, "TRASH");
    add(args.important == Some(true), "IMPORTANT");
    let mut remove = |on: bool, id: &str| {
        if on {
            action.remove_label_ids.push(id.into());
        }
    };
    remove(args.skip_inbox, "INBOX");
    remove(args.mark_read, "UNREAD");
    remove(args.never_spam, "SPAM");
    remove(args.important == Some(false), "IMPORTANT");
    if action.add_label_ids.is_empty() && action.remove_label_ids.is_empty() {
        return Err(ApiError::Invalid(
            "Give at least one action: add_label, category, skip_inbox, mark_read, star, trash, never_spam or important."
                .into(),
        ));
    }
    let created = api
        .filters
        .create(
            &account.id,
            &Filter {
                id: None,
                criteria,
                action,
            },
        )
        .await?;
    Ok(json!({
        "account": account.email,
        "filter": serde_json::to_value(created).map_err(|e| ApiError::Invalid(e.to_string()))?,
        "note": "Gmail applies it to mail that arrives from now on, not to mail already there.",
    }))
}

async fn delete_filter(api: &LocalApi, args: DeleteFilter) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    let id = args.filter_id.trim();
    api.filters.delete(&account.id, id).await?;
    Ok(json!({ "account": account.email, "deleted": id }))
}

async fn save_sender_rules(api: &LocalApi, args: SaveSenderRules) -> Result<Value, ApiError> {
    if args.senders.is_empty() || args.senders.len() > MAX_SENDERS {
        return Err(ApiError::Invalid(format!(
            "Give 1 to {MAX_SENDERS} sender addresses."
        )));
    }
    if let Some(bad) = args
        .senders
        .iter()
        .find(|s| !crate::sender_rules::is_address(s.trim()))
    {
        return Err(ApiError::Invalid(format!(
            "\"{bad}\" isn't a plain address (name@example.com). No rules were saved."
        )));
    }
    let cat = category_id(&args.category)?;
    let account = resolve_account(api, args.account.as_deref()).await?;
    let saved = api
        .sender_rules
        .save_rules(&account.id, &args.senders, cat)
        .await?;
    Ok(json!({
        "account": account.email,
        "category": args.category,
        "saved": serde_json::to_value(saved).map_err(|e| ApiError::Invalid(e.to_string()))?,
    }))
}

async fn delete_sender_rule(api: &LocalApi, args: DeleteSenderRule) -> Result<Value, ApiError> {
    let id = args.rule_id.trim();
    if id.is_empty() {
        return Err(ApiError::Invalid("Give a rule_id.".into()));
    }
    let account = resolve_account(api, args.account.as_deref()).await?;
    api.sender_rules.delete_rule(&account.id, id).await?;
    Ok(json!({ "account": account.email, "deleted": id }))
}

async fn save_contact(api: &LocalApi, args: SaveContact) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    let address = args.address.trim();
    if address.is_empty() {
        return Err(ApiError::Invalid("Give an email address.".into()));
    }
    api.contacts
        .save_person(&account.id, address, args.name.as_deref())
        .await
        .map_err(|e| match &e {
            MailError::Sync(SyncError::Gmail(g)) if g.is_api_disabled() => ApiError::Invalid(
                "Turn on the People API in your Google Cloud project, then try again.".into(),
            ),
            _ => e.into(),
        })?;
    Ok(json!({
        "account": account.email,
        "address": address,
        "saved": true,
    }))
}

/// Addresses from a list of `a@x.com` / `Name <a@x.com>` strings.
fn addresses(field: &str, values: &[String]) -> Result<Vec<EmailAddress>, ApiError> {
    let mut out = Vec::new();
    for value in values {
        let parsed = parse_addresses(field, value);
        if parsed.is_empty() || parsed.iter().any(|a| !a.address.contains('@')) {
            return Err(ApiError::Invalid(format!(
                "{value} isn't an email address ({field})."
            )));
        }
        out.extend(parsed);
    }
    Ok(out)
}

/// The message `create_draft` and `send_mail` write: new or a reply, signed as the user signs
/// mail they write in Pheeme. The reply template's staged images are discarded by
/// [`discard_staged`] once the message is saved or queued.
struct Written {
    draft: ComposeDraft,
    signed: bool,
}

async fn write_message(
    api: &LocalApi,
    account: &AccountInfo,
    args: CreateDraft,
) -> Result<Written, ApiError> {
    let (to, cc, bcc) = (
        addresses("To", &args.to)?,
        addresses("Cc", &args.cc)?,
        addresses("Bcc", &args.bcc)?,
    );
    let files = file_paths(&args.attachments)?;
    let body_html = text_to_html(&args.body);
    let reply = args
        .reply_to_message_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    let mut draft = match reply {
        Some(message_id) => {
            let mode = if args.reply_all {
                ComposeMode::ReplyAll
            } else {
                ComposeMode::Reply
            };
            let mut draft = api.compose.template(&account.id, message_id, mode).await?;
            draft.to.extend(to);
            draft.cc.extend(cc);
            draft.bcc.extend(bcc);
            draft.body_html = body_html;
            draft
        }
        None => ComposeDraft {
            to,
            cc,
            bcc,
            subject: args.subject.unwrap_or_default(),
            body_html,
            ..Default::default()
        },
    };
    // Signed as the user signs mail they write in Pheeme (Settings › Signatures). A Gmail
    // signature that can't be read now (offline, Gmail settings not allowed) is left out.
    let from = draft.from.as_ref().map(|f| f.address.clone());
    let signature = match api
        .compose
        .signature_for(&account.id, reply.is_some(), from.as_deref())
        .await
    {
        Ok(signature) => signature,
        Err(e) => {
            tracing::warn!(error = %e, "couldn't read the signature for an assistant's message");
            None
        }
    };
    if let Err(e) = attach_files(api, &mut draft, &files).await {
        discard_staged(api, &draft).await;
        return Err(e.into());
    }
    if let Some(html) = &signature {
        draft.body_html.push_str(&signature_block(html));
    }
    Ok(Written {
        draft,
        signed: signature.is_some(),
    })
}

/// A full path, and on Windows one on a drive: opening a network path (`\\host\share`) would sign
/// in to whichever host the client named.
fn is_local_path(path: &Path) -> bool {
    path.is_absolute()
        && match path.components().next() {
            Some(Component::Prefix(prefix)) => matches!(prefix.kind(), Prefix::Disk(_)),
            _ => true,
        }
}

/// The files to attach. Full paths only: a relative one would resolve against wherever Pheeme
/// was started.
fn file_paths(attachments: &[String]) -> Result<Vec<&Path>, ApiError> {
    if attachments.len() > MAX_ATTACHMENTS {
        return Err(ApiError::Invalid(format!(
            "At most {MAX_ATTACHMENTS} attachments a message."
        )));
    }
    attachments
        .iter()
        .map(|raw| {
            let path = Path::new(raw.trim());
            is_local_path(path).then_some(path).ok_or_else(|| {
                ApiError::Invalid(format!("Give the full path of the attachment \"{raw}\"."))
            })
        })
        .collect()
}

/// Stage `files` on `draft`, one at a time so the size limit stops before the next is read.
async fn attach_files(
    api: &LocalApi,
    draft: &mut ComposeDraft,
    files: &[&Path],
) -> Result<(), MailError> {
    for file in files {
        draft.attachments.push(api.compose.stage_file(file).await?);
        if draft.attachments.iter().map(|a| a.size).sum::<u64>() > MAX_ATTACHMENT_BYTES {
            return Err(MailError::Invalid(
                "Attachments can add up to 25 MB at most.".into(),
            ));
        }
    }
    Ok(())
}

/// Staged files (a reply's quoted images, a reopened draft's files) that the saved or queued
/// message now carries.
async fn discard_staged(api: &LocalApi, draft: &ComposeDraft) {
    let staged: Vec<String> = draft.attachments.iter().map(|a| a.id.clone()).collect();
    api.compose.discard_attachments(&staged).await;
}

async fn create_draft(api: &LocalApi, args: CreateDraft) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    let written = write_message(api, &account, args).await?;
    let saved = api.compose.save_draft(&account.id, &written.draft).await;
    discard_staged(api, &written.draft).await;
    let saved = saved?;
    Ok(json!({
        "account": account.email,
        "draft_id": saved.draft_id,
        "message_id": saved.message_id,
        "thread_id": saved.thread_id,
        "signed": written.signed,
        "note": "Saved in Drafts. The user reviews and sends it from Pheeme.",
    }))
}

async fn send_mail(api: &LocalApi, args: SendMail) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    // Held until the send is queued, so two calls can't both send one saved draft.
    let _draft_send = match args.draft() {
        Some(_) => Some(api.draft_sends.lock().await),
        None => None,
    };
    let (draft, signed) = match args.draft().map(str::to_owned) {
        Some(draft_id) => {
            let other = !args.to.is_empty()
                || !args.cc.is_empty()
                || !args.bcc.is_empty()
                || args.subject.is_some()
                || args.body.is_some()
                || args.reply_to_message_id.is_some()
                || args.reply_all
                || !args.attachments.is_empty();
            if other {
                return Err(ApiError::Invalid(
                    "With draft_id, send_mail sends that draft as it is: give only draft_id (and account). To change it, write a new message instead.".into(),
                ));
            }
            if crate::sync::outbox::sends_draft(&api.db, &account.id, &draft_id)
                .await
                .map_err(MailError::from)?
            {
                return Err(ApiError::Invalid(format!(
                    "Draft {draft_id} already has a send in Pheeme's outbox. Don't send it again; Pheeme shows the user how it went."
                )));
            }
            let draft = api
                .compose
                .open_draft_id(&account.id, &draft_id)
                .await
                .map_err(|e| match e {
                    MailError::NotFound => ApiError::Invalid(format!(
                        "No draft {draft_id} in {}. It may have been sent or deleted.",
                        account.email
                    )),
                    e => e.into(),
                })?;
            (draft, None)
        }
        None => {
            if args.body.is_none() {
                return Err(ApiError::Invalid(
                    "send_mail needs a body, or a draft_id from create_draft.".into(),
                ));
            }
            let written = write_message(api, &account, args.message()).await?;
            (written.draft, Some(written.signed))
        }
    };
    // Leaves at once: the client asked for it, and there's no panel to undo it from.
    let queued = api.compose.send(&account.id, &draft, 0).await;
    discard_staged(api, &draft).await;
    let queued = queued?;
    tracing::info!(op = %queued.op_id, from_draft = signed.is_none(), "assistant send queued");
    let recipients: Vec<String> = draft
        .to
        .iter()
        .chain(&draft.cc)
        .chain(&draft.bcc)
        .map(|a| a.address.clone())
        .collect();
    let mut out = json!({
        "account": account.email,
        "sending": true,
        "subject": draft.subject,
        "recipients": recipients,
        "thread_id": draft.thread_id,
        "note": "Sending now. It shows in Sent once Gmail accepts it; if Gmail refuses it, Pheeme tells the user and offers it back as a draft.",
    });
    if let Some(signed) = signed {
        out["signed"] = json!(signed);
    }
    Ok(out)
}

/// Saves only to Downloads, like the app's own Download: a client that names the folder could be
/// talked into putting a file somewhere it runs by itself.
async fn download_attachment(api: &LocalApi, args: DownloadAttachment) -> Result<Value, ApiError> {
    let (message_id, attachment_id) = (args.message_id.trim(), args.attachment_id.trim());
    let dir = api
        .downloads_dir
        .get()
        .ok_or_else(|| ApiError::Invalid("Couldn't find the user's Downloads folder.".into()))?;
    for account in resolve_accounts(api, args.account.as_deref()).await? {
        match api
            .mail
            .save_attachment_info(&account.id, message_id, attachment_id, dir)
            .await
        {
            Ok(saved) => {
                return Ok(json!({
                    "account": account.email,
                    "message_id": message_id,
                    "attachment_id": attachment_id,
                    "filename": saved.filename,
                    "mime_type": saved.mime_type,
                    "size": saved.size,
                    "path": saved.path.to_string_lossy(),
                }))
            }
            Err(MailError::NotFound) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Err(MailError::NotFound.into())
}

async fn unsubscribe(api: &LocalApi, args: Unsubscribe) -> Result<Value, ApiError> {
    let account = resolve_account(api, args.account.as_deref()).await?;
    let done = crate::senders::unsubscribe(
        &api.mail,
        &account.id,
        &account.email,
        args.thread_id.trim(),
        args.message_id.as_deref(),
    )
    .await
    .map_err(|e| match e {
        MailError::Invalid(m) if m.starts_with("The sender's unsubscribe link") => {
            MailError::Invalid(format!("{m} Give the user the link.")).into()
        }
        MailError::Invalid(m) if m.starts_with("Everything in that conversation") => {
            ApiError::Invalid(m)
        }
        e => e.into(),
    })?;
    if done.unsubscribed {
        return Ok(json!({
            "sender": done.sender,
            "unsubscribed": true,
            "method": "one_click",
            "note": "The sender confirmed the request. Some lists take a few days to stop.",
        }));
    }
    let note = match done.method {
        "link" => "This sender has no one-click unsubscribe. Give the user the link to open.",
        "email" => "This sender unsubscribes by email. Give the user the address, or write the email with create_draft (or send_mail, if the user asked you to send it).",
        _ => "This message has no unsubscribe header. Suggest a filter instead.",
    };
    Ok(json!({
        "sender": done.sender,
        "unsubscribed": false,
        "web": done.web,
        "mailto": done.mailto,
        "note": note,
    }))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn attachments_come_from_a_drive_not_the_network() {
        assert!(is_local_path(Path::new(r"C:\files\a.pdf")));
        for path in [
            r"\\host\share\a.pdf",
            "//host/share/a.pdf",
            r"\\?\UNC\host\share\a.pdf",
            r"\\.\pipe\a",
            r"\files\a.pdf",
        ] {
            assert!(!is_local_path(Path::new(path)), "{path}");
        }
    }
}
