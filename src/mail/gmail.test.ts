import { mockIPC } from "@tauri-apps/api/mocks";
import { beforeEach, expect, test } from "vitest";
import { useAccountStore } from "../store/accountStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import { gmailFolder, gmailThreadUrl, openInGmail, openOpenConversationInGmail } from "./gmail";

beforeEach(() => {
  __resetUiStoreForTests();
  useAccountStore.setState({
    accounts: [
      {
        id: "acc-1",
        email: "me+work@example.com",
        displayName: "Me",
        clientId: "client-1",
        synced: true,
        color: 1,
      },
    ],
    loaded: true,
    error: null,
  });
});

test("builds the Gmail URL, signed in as the account when its email is known", () => {
  expect(gmailThreadUrl("me+work@example.com", "t-1")).toBe(
    "https://mail.google.com/mail/?authuser=me%2Bwork%40example.com#all/t-1",
  );
  expect(gmailThreadUrl("me@example.com", "t-2", "spam")).toBe(
    "https://mail.google.com/mail/?authuser=me%40example.com#spam/t-2",
  );
  expect(gmailThreadUrl(undefined, "t-4")).toBe("https://mail.google.com/mail/#all/t-4");
});

test("opens Trash or Spam only when the whole conversation is there", () => {
  expect(gmailFolder([["INBOX", "UNREAD"]])).toBe("all");
  expect(gmailFolder([["TRASH"]])).toBe("trash");
  expect(gmailFolder([["SPAM", "UNREAD"]])).toBe("spam");
  expect(gmailFolder([])).toBe("all");
  // One deleted reply: the thread carries TRASH beside INBOX, and Gmail's Trash view would
  // show only that reply.
  expect(gmailFolder([["INBOX", "TRASH"]])).toBe("all");
  expect(gmailFolder([["CATEGORY_UPDATES"], ["TRASH"]])).toBe("all");
  expect(gmailFolder([["TRASH"], ["TRASH", "STARRED"]])).toBe("trash");
});

test("opens the conversation in the browser, or says to open one first", async () => {
  const opened: unknown[] = [];
  mockIPC(
    (cmd, args) => {
      if (cmd === "open_external") opened.push(args);
    },
    { shouldMockEvents: true },
  );
  await openInGmail("acc-1", "t-99", [["INBOX"], ["TRASH"]]);
  expect(opened).toEqual([
    { url: "https://mail.google.com/mail/?authuser=me%2Bwork%40example.com#all/t-99" },
  ]);

  expect(useUiStore.getState().openThread).toBeNull();
  await openOpenConversationInGmail();
  expect(opened).toHaveLength(1);
});
