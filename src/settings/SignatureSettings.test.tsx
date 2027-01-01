import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { undoLatest } from "../components/ui/Toast";
import { __resetSignaturesForTests, useSignatures } from "../compose/signatures";
import { useAccountStore } from "../store/accountStore";
import { SignatureSettings } from "./SignatureSettings";

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  localStorage.clear();
  __resetSignaturesForTests();
  useAccountStore.setState({
    accounts: [
      { id: "a1", email: "one@example.com" } as never,
      { id: "a2", email: "two@example.com" } as never,
      { id: "a3", email: "old@example.com" } as never,
    ],
  });
  mockIPC((cmd, args) => {
    if (cmd !== "gmail_signature") return undefined;
    const { accountId } = args as { accountId: string };
    if (accountId === "a3") throw { code: "missing_scope", message: "Insufficient Permission" };
    return accountId === "a1" ? '<b>One</b><img src="https://x/logo.png" onerror="bad()">' : null;
  });
});
afterEach(() => clearMocks());

test("shows each account's Gmail signature, and asks old accounts to sign in again", async () => {
  render(<SignatureSettings />);
  await flush();
  const one = screen.getByRole("region", { name: "Signature · one@example.com" });
  expect(one.querySelector(".signature-preview b")?.textContent).toBe("One");
  expect(one.querySelector(".signature-preview img")?.hasAttribute("onerror")).toBe(false);
  expect(screen.getByRole("region", { name: "Signature · two@example.com" })).toHaveTextContent(
    "None set in Gmail",
  );
  const old = screen.getByRole("region", { name: "Signature · old@example.com" });
  expect(old).toHaveTextContent("can't see this account's Gmail settings");
  expect(within(old).getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
});

test("a Gmail signature with nothing to see in it reads as none", async () => {
  mockIPC((cmd) => (cmd === "gmail_signature" ? "<div><br></div>" : undefined));
  render(<SignatureSettings />);
  await flush();
  const one = screen.getByRole("region", { name: "Signature · one@example.com" });
  expect(one).toHaveTextContent("None set in Gmail");
  expect(one).not.toHaveTextContent("Couldn't load it");
});

test("can add, rename, edit, select as default, and remove custom signatures", async () => {
  render(<SignatureSettings />);
  await flush();
  const one = screen.getByRole("region", { name: "Signature · one@example.com" });

  // Add a custom signature and rename it.
  fireEvent.click(within(one).getByRole("button", { name: "Add signature" }));
  const nameInput = within(one).getByRole("textbox", {
    name: "Signature name for one@example.com",
  });
  fireEvent.change(nameInput, { target: { value: "Work" } });
  const saved = useSignatures.getState().forAccount("a1").items;
  expect(saved).toHaveLength(1);
  expect(saved[0].name).toBe("Work");

  // Editor loads lazily for the selected signature.
  expect(
    await within(one).findByRole("textbox", { name: "Signature content for Work" }),
  ).toBeInTheDocument();

  // Give it HTML content and choose it for replies and None for new messages.
  act(() => {
    useSignatures.getState().updateSignature("a1", saved[0].id, { html: "<p>Best, Me</p>" });
  });
  const replies = within(one).getByRole("combobox", {
    name: "Signature for replies and forwards from one@example.com",
  });
  fireEvent.click(replies);
  fireEvent.click(screen.getByRole("option", { name: "Work" }));
  expect(useSignatures.getState().signatureFor("a1", "reply")).toBe("<p>Best, Me</p>");
  expect(useSignatures.getState().signatureFor("a1", "new")).toContain("One");

  // Remove the signature: defaults that pointed to it fall back to None.
  fireEvent.click(within(one).getByRole("button", { name: "Remove" }));
  expect(useSignatures.getState().forAccount("a1").items).toHaveLength(0);
  expect(useSignatures.getState().forAccount("a1").replies).toBe("none");
  expect(useSignatures.getState().signatureFor("a1", "reply")).toBeNull();

  // Undo brings it back, and replies use it again.
  act(() => void undoLatest());
  expect(useSignatures.getState().signatureFor("a1", "reply")).toBe("<p>Best, Me</p>");
  expect(nameInput).toHaveValue("Work");

  // A default chosen after removing stays when the removal is undone.
  fireEvent.click(within(one).getByRole("button", { name: "Remove" }));
  act(() => useSignatures.getState().update("a1", { replies: "gmail" }));
  act(() => void undoLatest());
  expect(useSignatures.getState().forAccount("a1")).toMatchObject({
    newMessages: "gmail",
    replies: "gmail",
    items: [{ name: "Work" }],
  });
});
