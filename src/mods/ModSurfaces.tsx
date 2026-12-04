import type { Editor as TipTap } from "@tiptap/react";
import { Puzzle, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { toast } from "../components/ui/Toast";
import type { ComposeWindow } from "../compose/composeStore";
import { useSettingsStore } from "../settings/settingsStore";
import { modAction } from "./api";
import {
  composeBodyText,
  fitActionText,
  insertIntoComposeEditor,
  issueInsertToken,
  registerComposeTarget,
  revokeInsertToken,
} from "./composeBridge";
import { reportModError } from "./lifecycle";
import { ModControls } from "./ModControls";
import { useModStore } from "./store";

export function ModSidebar() {
  const mods = useModStore((s) => s.mods);
  const running = mods.filter((m) => m.running);
  if (!running.length) return null;
  return (
    <section className="mod-sidebar" aria-label="Mods">
      {running.map((mod) => (
        <div key={mod.manifest.id} className="mod-sidebar-entry">
          <Button
            size="sm"
            variant="ghost"
            icon={<Puzzle />}
            onClick={() => useModStore.getState().openPanel(mod.manifest.id)}
          >
            {mod.manifest.name}
          </Button>
          <ModControls id={mod.manifest.id} blocks={mod.views.compact} />
        </div>
      ))}
    </section>
  );
}

// This is a separate app panel so opening a mod keeps the mail view intact.
export function ModPanel() {
  const id = useModStore((s) => s.panel);
  const mod = useModStore((s) => s.mods.find((m) => m.manifest.id === id && m.running));
  if (!mod) return null;
  return (
    <PanelBody
      key={mod.manifest.id}
      id={mod.manifest.id}
      name={mod.manifest.name}
      blocks={mod.views.panel}
    />
  );
}

function PanelBody({
  id,
  name,
  blocks,
}: {
  id: string;
  name: string;
  blocks: Parameters<typeof ModControls>[0]["blocks"];
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="mod-panel"
      role="region"
      aria-label={`${name} panel`}
      data-owns-keys
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          // Handled: Settings, open behind, must not close too.
          event.preventDefault();
          event.stopPropagation();
          useModStore.getState().openPanel(null);
        }
      }}
    >
      <div className="mod-panel-header">
        <h2>{name}</h2>
        <IconButton
          label="Close mod panel"
          icon={<X />}
          onClick={() => useModStore.getState().openPanel(null)}
        />
      </div>
      <div className="mod-panel-content">
        <ModControls id={id} blocks={blocks} />
        <Button
          size="sm"
          variant="ghost"
          onClick={() => useSettingsStore.getState().openSettings(`mod:${id}`)}
        >
          Settings
        </Button>
      </div>
    </div>
  );
}

/** Inline mod actions rendered in the Compose / Reply footer toolbar. */
export function ModComposeActions({
  win,
  editor,
  disabled,
}: {
  win: ComposeWindow;
  editor: TipTap | null;
  disabled: boolean;
}) {
  const mods = useModStore((s) => s.mods);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!editor) return;
    return registerComposeTarget(win.id, (payload, before) => {
      if (insertIntoComposeEditor(editor, payload, before)) return true;
      toast({
        title: "The mod's version wasn't applied, to keep your edits and signature as they are.",
        tone: "danger",
      });
      return false;
    });
  }, [win.id, editor]);

  const actions = mods
    .filter((m) => m.running && (m.views.compose?.length ?? 0) > 0)
    .flatMap((mod) =>
      (mod.views.compose ?? []).flatMap((block) =>
        block.type === "button" ? [{ mod, block }] : [],
      ),
    );
  if (!actions.length) return null;

  async function run(modId: string, actionId: string) {
    if (!editor) return;
    const body = composeBodyText(editor);
    const value = (currentText: string, insertToken: string) => ({
      kind: win.kind,
      subject: win.draft.subject,
      currentText,
      truncated: currentText !== body,
      accountId: win.accountId,
      threadId: win.draft.threadId ?? null,
      insertToken,
    });
    // Sized with a stand-in for the token, a UUID of the same length.
    const currentText = fitActionText(body, (text) => value(text, "0".repeat(36)));
    // A cut draft can't be replaced: the mod never saw its end.
    const token = issueInsertToken(modId, win.id, currentText === body ? editor.state.doc : null);
    setBusy(`${modId}:${actionId}`);
    try {
      await modAction(modId, actionId, value(currentText, token));
    } catch (error) {
      revokeInsertToken(token);
      reportModError(error);
    } finally {
      await useModStore.getState().load();
      setBusy(null);
    }
  }

  return (
    <span className="mod-compose-actions">
      {actions.map(({ mod, block }) => (
        <Button
          key={`${mod.manifest.id}:${block.id}`}
          size="sm"
          variant="ghost"
          icon={<Sparkles />}
          disabled={disabled || block.disabled || busy !== null}
          title={mod.manifest.name}
          onClick={() => void run(mod.manifest.id, block.id)}
        >
          {block.label}
        </Button>
      ))}
    </span>
  );
}
