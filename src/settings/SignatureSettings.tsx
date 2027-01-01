// Settings › Signatures: for each account, view its Gmail signature, add/edit/remove custom named signatures,
// and choose which signature new messages and replies/forwards start with.
import { Plus, Trash2 } from "lucide-react";
import { lazy, type MouseEvent, Suspense, useEffect, useMemo, useState } from "react";
import { Button } from "../components/ui/Button";
import { Skeleton } from "../components/ui/Skeleton";
import {
  type AccountSignatures,
  type GmailSignature,
  hasContent,
  useSignatures,
} from "../compose/signatures";
import { cleanSignature } from "../compose/signatureClean";
import { cx } from "../lib/utils";
import { openLink } from "../mail/linkify";
import { ReconnectButton } from "../onboarding/Reconnect";
import { useAccountStore } from "../store/accountStore";
import { accountSectionTitle, SettingsRow, SettingsSection } from "./rows";

const SignatureEditor = lazy(() => import("../compose/SignatureEditor"));

/** Encode an account's default choice for `<select>`: `"gmail"`, `"none"`, or `"custom:<id>"`. */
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
  else if (html === null)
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

  const update = (change: Partial<AccountSignatures>) =>
    useSignatures.getState().update(accountId, change);

  const onAdd = () => {
    const added = useSignatures
      .getState()
      .addSignature(accountId, `Signature ${prefs.items.length + 1}`, "");
    setSelectedId(added.id);
  };

  const onRemove = (id: string) => {
    const idx = prefs.items.findIndex((i) => i.id === id);
    useSignatures.getState().removeSignature(accountId, id);
    const remaining = prefs.items.filter((i) => i.id !== id);
    setSelectedId(remaining[Math.max(0, idx - 1)]?.id ?? null);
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

  const selectOptions = (
    <>
      <option value="gmail">Gmail's</option>
      {prefs.items.map((item) => (
        <option key={item.id} value={`custom:${item.id}`}>
          {item.name.trim() || "Untitled signature"}
        </option>
      ))}
      <option value="none">None</option>
    </>
  );

  return (
    <SettingsSection title={title}>
      <GmailRow accountId={accountId} gmail={gmail} />
      <div className="settings-row settings-row--stacked">
        <div className="signature-manager__header">
          <div className="settings-row__text">
            <div className="settings-row__title">Custom signatures</div>
            <div className="settings-row__description">
              Add signatures you can set as defaults below or switch between while composing.
            </div>
          </div>
          <Button size="sm" icon={<Plus aria-hidden="true" />} onClick={onAdd}>
            Add signature
          </Button>
        </div>

        {prefs.items.length === 0 ? (
          <p className="signature-manager__empty">No custom signatures yet.</p>
        ) : (
          <div className="signature-manager__body">
            <div
              className="signature-list"
              role="group"
              aria-label={`Saved signatures for ${email}`}
            >
              {prefs.items.map((item) => {
                const active = selected?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={cx("signature-pill", active && "signature-pill--active")}
                    aria-pressed={active}
                    onClick={() => setSelectedId(item.id)}
                  >
                    {item.name.trim() || "Untitled signature"}
                  </button>
                );
              })}
            </div>
            {selected && (
              <div className="signature-card">
                <div className="signature-card__bar">
                  <input
                    type="text"
                    className="signature-name-input"
                    aria-label={`Signature name for ${email}`}
                    placeholder="Signature name"
                    value={selected.name}
                    onChange={(e) =>
                      useSignatures
                        .getState()
                        .updateSignature(accountId, selected.id, { name: e.target.value })
                    }
                  />
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<Trash2 aria-hidden="true" />}
                    onClick={() => onRemove(selected.id)}
                  >
                    Remove
                  </Button>
                </div>
                <Suspense fallback={<div className="signature-editor" aria-hidden="true" />}>
                  <SignatureEditor
                    key={selected.id}
                    html={selected.html}
                    label={`Signature content for ${selected.name.trim() || email}`}
                    onChange={(html) =>
                      useSignatures.getState().updateSignature(accountId, selected.id, { html })
                    }
                  />
                </Suspense>
              </div>
            )}
          </div>
        )}
      </div>
      <SettingsRow
        title="New messages"
        control={
          <select
            className="settings-select"
            aria-label={`Signature for new messages from ${email}`}
            value={defaultSelectValue(prefs, "new")}
            onChange={(e) => onDefaultChange("new", e.target.value)}
          >
            {selectOptions}
          </select>
        }
      />
      <SettingsRow
        title="Replies and forwards"
        description="Goes above the quoted message."
        control={
          <select
            className="settings-select"
            aria-label={`Signature for replies and forwards from ${email}`}
            value={defaultSelectValue(prefs, "reply")}
            onChange={(e) => onDefaultChange("reply", e.target.value)}
          >
            {selectOptions}
          </select>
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
