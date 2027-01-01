import type { Task } from "../lib/tauri";

/** An open task with no day, in account "a"'s list "l". */
export const task = (id: string, extra: Partial<Task> = {}): Task => ({
  accountId: "a",
  listId: "l",
  id,
  parent: null,
  title: id,
  notes: null,
  due: null,
  completed: false,
  completedAt: null,
  hidden: false,
  updatedAt: 0,
  webViewLink: null,
  ...extra,
});
