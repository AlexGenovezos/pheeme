import { mockIPC } from "@tauri-apps/api/mocks";
import { beforeEach, describe, expect, test } from "vitest";
import { useAccountStore } from "../store/accountStore";
import { gmailThreadUrl, openInGmail } from "./gmail";

describe("openInGmail", () => {
  beforeEach(() => {
    useAccountStore.setState({ accounts: [], loaded: false, error: null });
  });

  test("builds Gmail URLs for Inbox/All, Spam, Trash and missing account email", () => {
    expect(gmailThreadUrl("me+work@example.com", "t-1", ["INBOX"])).toBe(
      "https://mail.google.com/mail/?authuser=me%2Bwork%40example.com#all/t-1",
    );
    expect(gmailThreadUrl("me@example.com", "t-2", ["SPAM"])).toBe(
      "https://mail.google.com/mail/?authuser=me%40example.com#spam/t-2",
    );
    expect(gmailThreadUrl("me@example.com", "t-3", ["TRASH"])).toBe(
      "https://mail.google.com/mail/?authuser=me%40example.com#trash/t-3",
    );
    expect(gmailThreadUrl(undefined, "t-4")).toBe("https://mail.google.com/mail/#all/t-4");
  });

  test("opens the conversation in the external browser for its account", async () => {
    const opened: unknown[] = [];
    mockIPC(
      (cmd, args) => {
        if (cmd === "open_external") opened.push(args);
      },
      { shouldMockEvents: true },
    );
    useAccountStore.setState({
      accounts: [
        {
          id: "acc-1",
          email: "me@example.com",
          displayName: "Me",
          clientId: "client-1",
          synced: true,
          color: 1,
        },
      ],
      loaded: true,
      error: null,
    });
    await openInGmail("acc-1", "t-99", ["INBOX"]);
    expect(opened).toEqual([
      { url: "https://mail.google.com/mail/?authuser=me%40example.com#all/t-99" },
    ]);
  });
});
