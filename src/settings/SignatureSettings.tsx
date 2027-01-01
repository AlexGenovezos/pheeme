// Settings › Signatures: for each account, view its Gmail signature, add/edit/remove custom named signatures,
// and choose which signature new messages and replies/forwards start with.
import { Plus, Trash2 } from "lucide-react";
import { lazy, type MouseEvent, Suspense, useEffect, useMemo, useState } from "react";
import { Button } from "../components/ui/Button";
import { Select } from "../components/ui/Select";
import { Skeleton } from "../components/ui/Skeleton";
import { TextInput } from "../components/ui/TextInput";
import { toast, UNDO_LABEL } from "../components/ui/Toast";
import {
  type AccountSignatures,
  type GmailSignature,
  hasContent,
  MAX_SIGNATURES,
  type SavedSignature,
  useSignatures,
} from "../compose/signatures";
import { cleanSignature } from "../compose/signatureClean";
import { cx } from "../lib/utils";
import { openLink } from "../mail/linkify";
import { ReconnectButton } from "../onboarding/Reconnect";
import { useAccountStore } from "../store/accountStore";
import { accountSectionTitle, SettingsRow, SettingsSection } from "./rows";

const SignatureEditor = lazy(() => import("../compose/SignatureEditor"));

const nameOf = (item: SavedSignature) => item.name.trim() || "Untitled signature";

/** An account's default choice as the dropdown's value: `"gmail"`, `"none"`, or `"custom:<id>"`. */
function defaultSelectValue(prefs: AccountSignatures, use: "new" | "reply"): string {
  const picked = use === "new" ? prefs.newMessages : prefs.replies;
  if (picked === "gmail" || picked === "none") return picked;
  const id = use === "new" ? prefs.newMessageId : prefs.replyId;
  const resolved = prefs.items.find((i) => i.id === id)?.id ?? prefs.items[0]?.id;
  return resolved ? `custom:${resolved}` : "none";
}

/** A link clicked in the preview opens in the browser; one that isn't a whole web or mail address goes nowhere. */
function openSignatureLink(e: MouseEvent<HTMLDivElement>) {
  const link = (e.target as Element).closest("a[href]");
  if (!link) return;
  e.preventDefault(); // never a navigation of the app's own window
  try {
    const url = new URL(link.getAttribute("href") ?? "");
    if (["http:", "https:", "mailto:"].includes(url.protocol)) openLink(url.href);
  } catch {
    // Relative: nothing to open.
  }
}

/** A signature as it will look in a message. */
function SignaturePreview({ html }: { html: string }) {
  const clean = useMemo(() => cleanSignature(html), [html]);
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the links inside are what's clicked
    <div
      className="signature-preview"
      data-user-html
      onClick={openSignatureLink}
      dangerouslySetInnerHTML={{ __html: clean }}
    />
  );
}

function GmailRow({ accountId, gmail }: { accountId: string; gmail: GmailSignature | undefined }) {
  const refresh = () => void useSignatures.getState().refreshGmail(accountId);
  const error = gmail?.error;
  if (error?.code === "missing_scope")
    return (
      <SettingsRow
        title="Gmail signature"
        description="Pheeme can't see this account's Gmail settings. Sign in again and allow Pheeme to manage your basic mail settings."
        control={<ReconnectButton accountId={accountId} />}
      />
    );
  const html = gmail?.html;
  let description;
  if (html === undefined && !error) description = <Skeleton width="60%" />;
  else if (hasContent(html)) description = <SignaturePreview html={html} />;
  else if (html !== undefined)
    description = "None set in Gmail. Add one under Gmail › Settings › Signature.";
  else description = `Couldn't load it: ${error?.message}`;
  return (
    <SettingsRow
      className="settings-row--signature"
      title="Gmail signature"
      description={description}
      control={
        <Button size="sm" disabled={gmail?.loading} onClick={refresh}>
          {gmail?.loading ? "Checking…" : error ? "Try again" : "Check again"}
        </Button>
      }
    />
  );
}

function AccountSignaturesSection({
  accountId,
  email,
  title,
}: {
  accountId: string;
  email: string;
  title: string;
}) {
  const prefs = useSignatures((s) => s.forAccount(accountId));
  const gmail = useSignatures((s) => s.gmail[accountId]);
  const [selectedId, setSelectedId] = useState<string | null>(() => prefs.items[0]?.id ?? null);

  const selected = prefs.items.find((i) => i.id === selectedId) ?? prefs.items[0] ?? null;

  const full = prefs.items.length >= MAX_SIGNATURES;

  const update = (change: Partial<AccountSignatures>) =>
    useSignatures.getState().update(accountId, change);

  const onAdd = () => {
    const added = useSignatures
      .getState()
      .addSignature(accountId, `Signature ${prefs.items.length + 1}`, "");
    setSelectedId(added.id);
  };

  const onRemove = (removed: SavedSignature) => {
    const before = prefs;
    const idx = before.items.indexOf(removed);
    useSignatures.getState().removeSignature(accountId, removed.id);
    const after = useSignatures.getState().forAccount(accountId);
    const remaining = before.items.filter((i) => i !== removed);
    setSelectedId(remaining[Math.max(0, idx - 1)]?.id ?? null);
    toast({
      title: `Removed “${nameOf(removed)}”`,
      action: {
        label: UNDO_LABEL,
        run: () => {
          const now = useSignatures.getState().forAccount(accountId);
          update({
            items: [...now.items.slice(0, idx), removed, ...now.items.slice(idx)],
            // Whatever used it uses it again, unless another was chosen since.
            ...(before.newMessages === "custom" &&
              before.newMessageId === removed.id &&
              now.newMessages === after.newMessages &&
              now.newMessageId === after.newMessageId && {
                newMessages: "custom",
                newMessageId: removed.id,
              }),
            ...(before.replies === "custom" &&
              before.replyId === removed.id &&
              now.replies === after.replies &&
              now.replyId === after.replyId && { replies: "custom", replyId: removed.id }),
          });
          setSelectedId(removed.id);
        },
      },
    });
  };

  const onDefaultChange = (use: "new" | "reply", value: string) => {
    if (value === "gmail" || value === "none") {
      update(use === "new" ? { newMessages: value } : { replies: value });
    } else if (value.startsWith("custom:")) {
      const id = value.slice("custom:".length);
      update(
        use === "new"
          ? { newMessages: "custom", newMessageId: id }
          : { replies: "custom", replyId: id },
      );
    }
  };

  useEffect(() => {
    void useSignatures.getState().refreshGmail(accountId);
  }, [accountId]);

  const options = [
    { value: "gmail", label: "Gmail's" },
    ...prefs.items.map((item) => ({ value: `custom:${item.id}`, label: nameOf(item) })),
    { value: "none", label: "None" },
  ];

  return (
    <SettingsSection title={title}>
      <GmailRow accountId={accountId} gmail={gmail} />
      <div className="settings-row settings-row--stacked">
        <div className="signature-manager__header">
          <div className="settings-row__text">
            <div className="settings-row__title">Custom signatures</div>
            <div className="settings-row__description">
              {full
                ? `${MAX_SIGNATURES} is the most an account can have. Remove one to add another.`
                : "Add signatures you can set as defaults below or switch between while composing."}
            </div>
          </div>
          <Button size="sm" icon={<Plus aria-hidden="true" />} disabled={full} onClick={onAdd}>
            Add signature
          </Button>
        </div>

        <div className="signature-list" role="group" aria-label={`Saved signatures for ${email}`}>
          {prefs.items.length === 0 && (
            <p className="signature-list__empty">None yet. Add one to name it and write it here.</p>
          )}
          {prefs.items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cx("signature-pill", selected === item && "signature-pill--active")}
              aria-pressed={selected === item}
              onClick={() => setSelectedId(item.id)}
            >
              {nameOf(item)}
            </button>
          ))}
        </div>
        {/* Always here, so adding the first signature (or removing the last) moves nothing. */}
        <div className="signature-card" inert={!selected}>
          <div className="signature-card__bar">
            <TextInput
              aria-label={`Signature name for ${email}`}
              placeholder="Signature name"
              disabled={!selected}
              value={selected?.name ?? ""}
              onChange={(e) =>
                selected &&
                useSignatures
                  .getState()
                  .updateSignature(accountId, selected.id, { name: e.target.value })
              }
            />
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 aria-hidden="true" />}
              disabled={!selected}
              onClick={() => selected && onRemove(selected)}
            >
              Remove
            </Button>
          </div>
          <Suspense fallback={<div className="signature-editor" aria-hidden="true" />}>
            <SignatureEditor
              key={selected?.id ?? ""}
              html={selected?.html ?? ""}
              label={`Signature content for ${selected?.name.trim() || email}`}
              onChange={(html) =>
                selected &&
                useSignatures.getState().updateSignature(accountId, selected.id, { html })
              }
            />
          </Suspense>
        </div>
      </div>
      <SettingsRow
        title="New messages"
        control={
          <Select
            className="settings-select"
            aria-label={`Signature for new messages from ${email}`}
            value={defaultSelectValue(prefs, "new")}
            options={options}
            onChange={(value) => onDefaultChange("new", value)}
          />
        }
      />
      <SettingsRow
        title="Replies and forwards"
        description="Goes above the quoted message."
        control={
          <Select
            className="settings-select"
            aria-label={`Signature for replies and forwards from ${email}`}
            value={defaultSelectValue(prefs, "reply")}
            options={options}
            onChange={(value) => onDefaultChange("reply", value)}
          />
        }
      />
    </SettingsSection>
  );
}

export function SignatureSettings() {
  const accounts = useAccountStore((s) => s.accounts);
  if (accounts.length === 0)
    return (
      <SettingsSection title="Signatures">
        <SettingsRow title="Connect an account to manage its signatures" />
      </SettingsSection>
    );
  return (
    <>
      {accounts.map((a) => (
        <AccountSignaturesSection
          key={a.id}
          accountId={a.id}
          email={a.email}
          title={accountSectionTitle("Signature", a.email, accounts.length)}
        />
      ))}
    </>
  );
}
