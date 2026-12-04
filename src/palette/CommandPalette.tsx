import { lazy, Suspense, useEffect } from "react";
import { whenIdle } from "../lib/idle";
import { registry as defaultRegistry, type CommandRegistry } from "../keyboard/registry";
import { usePaletteStore } from "./paletteStore";

// The dialog carries the time converter (and so chrono-node); it loads the first time the palette opens.
const loadDialog = () => import("./PaletteDialog");
const PaletteDialog = lazy(() => loadDialog().then((m) => ({ default: m.PaletteDialog })));

/** Cmd/Ctrl+K palette over every registered command. Mount once. */
export function CommandPalette({ registry = defaultRegistry }: { registry?: CommandRegistry }) {
  const open = usePaletteStore((s) => s.open);
  const setOpen = usePaletteStore((s) => s.setOpen);
  // Fetched once the window is quiet, so the first Cmd+K finds it.
  useEffect(() => whenIdle(() => void loadDialog(), 5000, 100), []);
  // From the moment it is asked for, not once its code has arrived: keys typed meanwhile run no mail command.
  useEffect(() => (open ? registry.suspend("palette.toggle") : undefined), [open, registry]);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <PaletteDialog reg={registry} onClose={() => setOpen(false)} />
    </Suspense>
  );
}
