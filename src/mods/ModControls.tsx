import { useState } from "react";
import { Button } from "../components/ui/Button";
import { Switch } from "../components/ui/Switch";
import { toastError } from "../components/ui/Toast";
import { useModStore } from "./store";
import { type ModBlock, modAction } from "./api";
import "./mods.css";

export function ModControls({ id, blocks }: { id: string; blocks: ModBlock[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  async function run(action: string, value: unknown = null): Promise<boolean> {
    setBusy(action);
    try {
      await modAction(id, action, value);
      return true;
    } catch (error) {
      toastError(error);
      return false;
    } finally {
      await useModStore.getState().load();
      setBusy(null);
    }
  }
  return (
    <div className="mod-controls" data-owns-keys>
      {blocks.map((block, index) => {
        if (block.type === "text")
          return (
            <p key={`text:${index}`} className="mod-text selectable">
              {block.text}
            </p>
          );
        if (block.type === "button")
          return (
            <Button
              key={block.id}
              size="sm"
              disabled={block.disabled || busy !== null}
              onClick={() => void run(block.id)}
            >
              {block.label}
            </Button>
          );
        if (block.type === "toggle")
          return (
            <label key={block.id} className="mod-field">
              <span>{block.label}</span>
              <Switch
                label={block.label}
                checked={block.value}
                disabled={busy !== null}
                onChange={(value) => void run(block.id, value)}
              />
            </label>
          );
        if (block.type === "textarea")
          return (
            <ModTextarea
              key={block.id}
              block={block}
              disabled={busy !== null}
              onSave={(value) => run(block.id, value)}
            />
          );
        return (
          <ModInput
            key={block.id}
            block={block}
            disabled={busy !== null}
            onSave={(value) => void run(block.id, value)}
          />
        );
      })}
    </div>
  );
}

// Rust limits text in UTF-8 bytes; maxLength counts UTF-16 units.
const bytes = (text: string) => new TextEncoder().encode(text).length;

function ModInput({
  block,
  disabled,
  onSave,
}: {
  block: Extract<ModBlock, { type: "input" }>;
  disabled: boolean;
  onSave(value: string): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const current = draft ?? block.value;
  const fits = bytes(current) <= 2000;
  return (
    <form
      className="mod-field"
      onSubmit={(event) => {
        event.preventDefault();
        if (!fits) return;
        onSave(current);
        setDraft(null);
      }}
    >
      <label className="mod-input-label">
        {block.label}
        <input
          className="mod-input"
          value={current}
          maxLength={2000}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <Button size="sm" type="submit" disabled={disabled || draft === null || !fits}>
        Save
      </Button>
    </form>
  );
}

function ModTextarea({
  block,
  disabled,
  onSave,
}: {
  block: Extract<ModBlock, { type: "textarea" }>;
  disabled: boolean;
  onSave(value: string): Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  // The mod put new text here: an edit of the old text no longer applies to it.
  const [shown, setShown] = useState(block.value);
  if (shown !== block.value) {
    setShown(block.value);
    setDraft(null);
  }
  const current = draft ?? block.value;
  // Rust's limits: the text, and the action as JSON.
  const fits = bytes(current) <= 16384 && bytes(JSON.stringify(current)) <= 24 * 1024;
  const canSubmit =
    fits && !disabled && (draft !== null || (Boolean(block.submitLabel) && current.length > 0));
  function submit() {
    if (!canSubmit) return;
    // Kept until the mod takes it, so a refused (too long) submission isn't lost.
    void onSave(current).then((saved) => {
      if (saved) setDraft(null);
    });
  }
  return (
    <form
      className="mod-textarea-field"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="mod-input-label">
        {block.label}
        <textarea
          className="mod-textarea"
          value={current}
          rows={block.rows ?? 4}
          maxLength={16384}
          placeholder={block.placeholder ?? undefined}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              submit();
            }
          }}
        />
      </label>
      <div className="mod-actions">
        <Button size="sm" type="submit" disabled={!canSubmit}>
          {block.submitLabel ?? "Save"}
        </Button>
      </div>
    </form>
  );
}
