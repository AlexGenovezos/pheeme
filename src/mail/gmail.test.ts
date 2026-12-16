import { mockIPC } from "@tauri-apps/api/mocks";
import { beforeEach, expect, test } from "vitest";
import { useAccountStore } from "../store/accountStore";
import { __resetUiStoreForTests, useUiStore } from "../store/uiStore";
import {
  folderOfMessages,
  folderOfRow,
  gmailThreadUrl,
  openInGmail,
  openOpenConversationInGmail,
} from "./gmail";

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

test("opens Trash or Spam only when every message is there", () => {
  expect(
    folderOfMessages([
      ["TRASH", "INBOX"],
      ["TRASH", "SENT"],
    ]),
  ).toBe("trash");
  expect(folderOfMessages([["SPAM", "UNREAD"]])).toBe("spam");
  expect(folderOfMessages([["INBOX"], ["TRASH"]])).toBe("all");
  expect(folderOfMessages([])).toBe("all");
  // A row: a trashed message contributes only TRASH, the others all their labels.
  expect(folderOfRow({ systemLabelIds: ["TRASH"], labelIds: [] })).toBe("trash");
  expect(folderOfRow({ systemLabelIds: ["SPAM"], labelIds: [] })).toBe("spam");
  expect(folderOfRow({ systemLabelIds: ["CATEGORY_UPDATES", "TRASH"], labelIds: [] })).toBe("all");
  expect(folderOfRow({ systemLabelIds: ["TRASH"], labelIds: ["Label_1"] })).toBe("all");
});

test("opens the conversation in the browser, or says to open one first", async () => {
  const opened: unknown[] = [];
  mockIPC(
    (cmd, args) => {
      if (cmd === "open_external") opened.push(args);
    },
    { shouldMockEvents: true },
  );
  await openInGmail("acc-1", "t-99", { systemLabelIds: ["INBOX", "TRASH"], labelIds: [] });
  expect(opened).toEqual([
    { url: "https://mail.google.com/mail/?authuser=me%2Bwork%40example.com#all/t-99" },
  ]);

  expect(useUiStore.getState().openThread).toBeNull();
  await openOpenConversationInGmail();
  expect(opened).toHaveLength(1);
});
