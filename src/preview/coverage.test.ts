// @vitest-environment node
import { expect, test } from "vitest";
import { createPreviewHandlers } from "./install";

// Typecheck already proves the preview answers every command (`PreviewHandlers` is `CommandHandlers`).
test("a mod connection is connected, then disconnected", () => {
  const handlers = createPreviewHandlers("?mods=1");
  const args = { id: "example.counter", connection: "google", clientId: "1.apps" };
  expect(handlers.mod_connection_status(args)).toBe(false);
  handlers.connect_mod(args);
  expect(handlers.mod_connection_status(args)).toBe(true);
  handlers.disconnect_mod(args);
  expect(handlers.mod_connection_status(args)).toBe(false);
});

test("a mod keychain secret is saved, then cleared", () => {
  const handlers = createPreviewHandlers("?mods=1");
  const args = { id: "example.counter", secret: "openai", value: "sk-test" };
  expect(handlers.mod_secret_status(args)).toBe(false);
  handlers.set_mod_secret(args);
  expect(handlers.mod_secret_status(args)).toBe(true);
  handlers.clear_mod_secret(args);
  expect(handlers.mod_secret_status(args)).toBe(false);
});
