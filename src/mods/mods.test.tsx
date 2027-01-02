import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { mockIPC } from "@tauri-apps/api/mocks";
import { createModHandlers } from "../preview/mods";
import { registry } from "../keyboard/registry";
import { useCommands } from "../keyboard/useCommands";
import { useModCommands } from "./lifecycle";
import { ModCommands } from "./ModCommands";
import { ModSettings, ModsSettings, Permissions } from "./ModsSettings";
import { ModControls } from "./ModControls";
import { ModPanel, ModSidebar } from "./ModSurfaces";
import { useModStore } from "./store";
import { byName } from "../preview/handlers";

beforeEach(() => {
  registry.clear();
  useModStore.setState({ mods: [], safeMode: false, loaded: false, error: null, panel: null });
});

function installFixtures(seeded = false, safeMode = false) {
  const handlers = createModHandlers(new URLSearchParams(seeded ? "mods=1" : ""));
  const invoke = vi.fn((command: string, args?: unknown) => {
    const handler = byName(handlers)[command];
    if (command === "list_mods") return { ...handlers.list_mods(), safeMode };
    if (handler) return handler(args);
    throw new Error(`Unexpected command: ${command}`);
  });
  mockIPC(invoke);
  return invoke;
}

test("installation requires explicit permission review and disabling removes controls", async () => {
  const invoke = installFixtures();
  await useModStore.getState().load();
  render(
    <>
      <ModsSettings />
      <ModSidebar />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Install from folder" }));
  expect(await screen.findByRole("button", { name: "Install and enable" })).toBeVisible();
  expect(useModStore.getState().mods).toHaveLength(0);
  expect(screen.getByText("This mod needs no network or account access.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Install and enable" }));
  expect(await screen.findByRole("switch", { name: "Enable Counter" })).toBeChecked();
  const sidebar = within(screen.getByRole("region", { name: "Mods" }));
  fireEvent.click(sidebar.getByRole("button", { name: "+1" }));
  expect(await sidebar.findByText("My counter: 1")).toBeVisible();
  fireEvent.click(screen.getByRole("switch", { name: "Enable Counter" }));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Mods" })).not.toBeInTheDocument(),
  );
  expect(invoke).toHaveBeenCalledWith("set_mod_enabled", { id: "example.counter", enabled: false });
});

test("commands are owned by a mod, preserve built-in shortcuts, and unregister on disable", async () => {
  installFixtures(true);
  await useModStore.getState().load();
  const builtIn = vi.fn();
  registry.register({ id: "conversation.archive", title: "Archive", shortcut: "e", run: builtIn });
  act(() =>
    useModStore.setState((s) => ({
      mods: s.mods.map((m) => ({
        ...m,
        manifest: {
          ...m.manifest,
          commands: [{ id: "increment", title: "Increment counter", shortcut: "e" }],
        },
      })),
    })),
  );
  function Commands() {
    useModCommands();
    return null;
  }
  render(<Commands />);
  expect(registry.get("mod:example.counter:increment")?.shortcut).toBeUndefined();
  act(() => registry.get("mod:example.counter:increment")?.run());
  await waitFor(() =>
    expect(useModStore.getState().mods[0].views.panel[0]).toEqual({
      type: "text",
      text: "My counter: 1",
    }),
  );
  act(() => useModStore.setState((s) => ({ mods: s.mods.map((m) => ({ ...m, running: false })) })));
  expect(registry.get("mod:example.counter:increment")).toBeUndefined();
  expect(registry.get("conversation.archive")?.run).toBe(builtIn);
});

test("a mod panel opens, renders contributed controls, and closes with Escape", async () => {
  installFixtures(true);
  await useModStore.getState().load();
  render(
    <>
      <ModSidebar />
      <ModPanel />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Counter" }));
  const panel = await screen.findByRole("region", { name: "Counter panel" });
  expect(panel).toHaveFocus();
  fireEvent.click(within(panel).getByRole("button", { name: "Add one" }));
  expect(await within(panel).findByText("My counter: 1")).toBeVisible();
  // Handled here, so Settings, open behind, leaves it alone (fireEvent says false).
  expect(fireEvent.keyDown(panel, { key: "Escape" })).toBe(false);
  expect(screen.queryByRole("region", { name: "Counter panel" })).not.toBeInTheDocument();
});

test("removal asks whether to keep preferences", async () => {
  const invoke = installFixtures(true);
  await useModStore.getState().load();
  render(<ModsSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Keep preferences for a later reinstall" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() => expect(useModStore.getState().mods).toHaveLength(0));
  expect(invoke).toHaveBeenCalledWith("remove_mod", {
    id: "example.counter",
    keepPreferences: false,
  });
});

test("safe mode lets an enabled mod be persistently disabled", async () => {
  const invoke = installFixtures(true, true);
  await useModStore.getState().load();
  useModStore.setState((s) => ({
    safeMode: true,
    mods: s.mods.map((m) => ({ ...m, running: false })),
  }));
  render(<ModsSettings />);
  const toggle = screen.getByRole("switch", { name: "Enable Counter" });
  expect(toggle).toBeChecked();
  expect(toggle).toBeEnabled();
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("set_mod_enabled", {
      id: "example.counter",
      enabled: false,
    }),
  );
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(toggle).toBeDisabled();
});

test("saved mod defaults are reconciled after built-in effects register", async () => {
  installFixtures(true);
  await useModStore.getState().load();
  useModStore.setState((s) => ({
    mods: s.mods.map((m) => ({
      ...m,
      manifest: {
        ...m.manifest,
        commands: [{ id: "increment", title: "Increment counter", shortcut: "e x" }],
      },
    })),
  }));
  const archive = vi.fn();
  function Commands() {
    useCommands([{ id: "conversation.archive", title: "Archive", shortcut: "e", run: archive }]);
    useModCommands();
    return null;
  }
  render(<Commands />);
  await waitFor(() =>
    expect(registry.get("mod:example.counter:increment")?.shortcut).toBeUndefined(),
  );
  await act(() => registry.handleKeyDown(new KeyboardEvent("keydown", { key: "e" })));
  expect(archive).toHaveBeenCalledOnce();
});

test("API 2 displays scoped mail and keychain API key permissions and saves secrets", async () => {
  const manifest = {
    id: "example.counter",
    name: "AI Helper",
    version: "1.0.0",
    apiVersion: 2,
    entry: "main.js",
    description: "Draft and summarize mail",
    commands: [],
    permissions: {
      network: [],
      localNetwork: [],
      connections: [],
      mail: ["read.current", "draft.create"] as ("read.current" | "draft.create")[],
      secrets: [
        {
          id: "openai",
          name: "OpenAI",
          header: "Authorization",
          prefix: "Bearer ",
          apiOrigins: ["https://api.openai.com"],
          headers: {},
        },
      ],
    },
  };
  const handlers = createModHandlers(new URLSearchParams("mods=1"));
  let heldStatus: Promise<boolean> | null = null;
  const invoke = vi.fn((command: string, args?: unknown) => {
    if (command === "list_mods") {
      const snapshot = handlers.list_mods();
      return { ...snapshot, mods: snapshot.mods.map((m) => ({ ...m, manifest })) };
    }
    if (command === "mod_secret_status" && heldStatus) return heldStatus;
    const handler = byName(handlers)[command];
    if (handler) return handler(args);
    throw new Error(`Unexpected command: ${command}`);
  });
  mockIPC(invoke);
  await useModStore.getState().load();

  const { unmount } = render(
    <>
      <Permissions manifest={manifest} />
      <ModSettings id="example.counter" />
    </>,
  );

  expect(
    screen.getAllByText("Read the open email conversation and the message you're writing")[0],
  ).toBeVisible();
  expect(
    screen.getAllByText(
      "Create email drafts in any of your accounts and write into your replies (cannot send mail)",
    )[0],
  ).toBeVisible();
  expect(screen.getAllByText(/API key for OpenAI/)[0]).toBeVisible();
  expect(await screen.findByText("Not configured")).toBeVisible();

  const keyInput = screen.getByLabelText("API key");
  fireEvent.change(keyInput, { target: { value: "sk-test-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));

  expect(await screen.findByText("Saved in system keychain")).toBeVisible();
  expect(invoke).toHaveBeenCalledWith("set_mod_secret", {
    id: "example.counter",
    secret: "openai",
    value: "sk-test-secret",
  });
  const replaceInput = screen.getByLabelText("Replace API key") as HTMLInputElement;
  expect(replaceInput.value).toBe("****************");
  fireEvent.focus(replaceInput);
  expect(replaceInput.value).toBe("");
  fireEvent.blur(replaceInput);
  expect(replaceInput.value).toBe("****************");

  // Plain text to select: Pheeme opens no address a mod chose.
  expect(screen.getAllByText("https://api.openai.com")[0]).toHaveClass("selectable");
  expect(screen.queryByRole("link")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
  expect(await screen.findByText("Not configured")).toBeVisible();
  expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
  expect(invoke).toHaveBeenCalledWith("clear_mod_secret", {
    id: "example.counter",
    secret: "openai",
  });

  // Focused before the status arrives: the mask must not become text to type after.
  unmount();
  let answer!: (saved: boolean) => void;
  heldStatus = new Promise((resolve) => (answer = resolve));
  render(<ModSettings id="example.counter" />);
  const early = screen.getByLabelText("API key") as HTMLInputElement;
  fireEvent.focus(early);
  await act(async () => answer(true));
  expect(screen.getByText("Saved in system keychain")).toBeVisible();
  expect(early.value).toBe("");
  fireEvent.blur(early);
  expect(early.value).toBe("****************");
});

test("an input too long for the mod, counted in UTF-8 bytes, can't be saved and keeps its text", async () => {
  const invoke = installFixtures(true);
  await useModStore.getState().load();
  render(
    <ModControls
      id="example.counter"
      blocks={[{ type: "input", id: "title", label: "Title", value: "" }]}
    />,
  );
  const input = screen.getByLabelText("Title");
  fireEvent.change(input, { target: { value: "é".repeat(1001) } });
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  fireEvent.submit(input);
  expect(input).toHaveValue("é".repeat(1001));
  expect(invoke).not.toHaveBeenCalledWith("mod_action", expect.anything());

  fireEvent.change(input, { target: { value: "é".repeat(1000) } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mod_action", {
      id: "example.counter",
      action: "title",
      value: "é".repeat(1000),
    }),
  );
});

test("a saved login that can't be read can still be disconnected", async () => {
  const handlers = createModHandlers(new URLSearchParams("mods=1"));
  const connection = {
    id: "acme",
    name: "Acme",
    authorizationUrl: "https://acme.example/authorize",
    tokenUrl: "https://acme.example/token",
    apiOrigins: ["https://api.acme.example"],
    scopes: [],
  };
  const disconnect = vi.fn();
  mockIPC((command, args) => {
    if (command === "mod_connection_status")
      throw { code: "mod_error", message: "The saved login is damaged" };
    if (command === "disconnect_mod") return disconnect(args);
    if (command === "list_mods") {
      const snapshot = handlers.list_mods();
      for (const m of snapshot.mods) m.manifest.permissions.connections = [connection];
      return snapshot;
    }
    const handler = byName(handlers)[command];
    if (handler) return handler(args);
  });
  await useModStore.getState().load();
  render(<ModSettings id="example.counter" />);
  expect(await screen.findByText("The saved login is damaged")).toBeVisible();
  expect(screen.queryByText("Checking connection…")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  expect(await screen.findByText("Not connected")).toBeVisible();
  expect(disconnect).toHaveBeenCalledWith({ id: "example.counter", connection: "acme" });
  expect(screen.queryByText("The saved login is damaged")).not.toBeInTheDocument();
});

test("textarea control submits on Cmd+Enter", async () => {
  const invoke = installFixtures(true);
  await useModStore.getState().load();
  render(
    <ModControls
      id="example.counter"
      blocks={[
        {
          type: "textarea",
          id: "prompt",
          label: "Prompt",
          value: "",
          placeholder: "Write a reply...",
          rows: 5,
          submitLabel: "Draft",
        },
      ]}
    />,
  );
  const textarea = screen.getByLabelText("Prompt");
  expect(textarea).toHaveAttribute("rows", "5");
  expect(textarea).toHaveAttribute("placeholder", "Write a reply...");
  fireEvent.change(textarea, { target: { value: "Sounds good, see you Tuesday." } });
  fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("mod_action", {
      id: "example.counter",
      action: "prompt",
      value: "Sounds good, see you Tuesday.",
    }),
  );
});

test("with no mod running nothing watches the command list; its commands are placed once one does", async () => {
  installFixtures(true);
  await useModStore.getState().load();
  const subscribe = vi.spyOn(registry, "subscribe");
  act(() => useModStore.setState((s) => ({ mods: s.mods.map((m) => ({ ...m, running: false })) })));
  const { container } = render(<ModCommands />);
  expect(container).toBeEmptyDOMElement();
  // Commands coming and going elsewhere don't reach it.
  act(() => void registry.register({ id: "elsewhere", title: "Elsewhere", run: () => {} }));
  expect(subscribe).not.toHaveBeenCalled();
  expect(registry.list().some((c) => c.id.startsWith("mod:"))).toBe(false);

  act(() =>
    useModStore.setState((s) => ({
      mods: s.mods.map((m) => ({
        ...m,
        running: true,
        manifest: {
          ...m.manifest,
          commands: [{ id: "increment", title: "Increment counter", shortcut: null }],
        },
      })),
    })),
  );
  expect(registry.get("mod:example.counter:increment")).toBeDefined();
  expect(subscribe).toHaveBeenCalled();

  act(() => useModStore.setState((s) => ({ mods: s.mods.map((m) => ({ ...m, running: false })) })));
  expect(registry.get("mod:example.counter:increment")).toBeUndefined();
  subscribe.mockRestore();
});
