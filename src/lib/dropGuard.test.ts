import { expect, test } from "vitest";
import { guardDrops } from "./dropGuard";

guardDrops();

function drag(type: string, types: string[], target: Element) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, dropEffect: "copy" } });
  target.dispatchEvent(event);
  return event as Event & { dataTransfer: { dropEffect: string } };
}

test("a file dropped where nothing takes it is turned away, not opened", () => {
  const div = document.body.appendChild(document.createElement("div"));
  const over = drag("dragover", ["Files"], div);
  expect(over.defaultPrevented).toBe(true);
  expect(over.dataTransfer.dropEffect).toBe("none");
  expect(drag("drop", ["Files"], div).defaultPrevented).toBe(true);
  // A link too: the window would go to it.
  expect(drag("drop", ["text/uri-list"], div).defaultPrevented).toBe(true);
});

test("text and links still go into text fields; files don't", () => {
  const input = document.body.appendChild(document.createElement("input"));
  expect(drag("drop", ["text/plain"], input).defaultPrevented).toBe(false);
  expect(drag("drop", ["text/uri-list"], input).defaultPrevented).toBe(false);
  expect(drag("drop", ["Files"], input).defaultPrevented).toBe(true);
});

test("a drop something else handled is left alone", () => {
  const div = document.body.appendChild(document.createElement("div"));
  div.addEventListener("dragover", (e) => {
    e.preventDefault();
    (e as DragEvent).dataTransfer!.dropEffect = "copy";
  });
  expect(drag("dragover", ["Files"], div).dataTransfer.dropEffect).toBe("copy");
});

test("while something is dragged in, frames let it through to the window", () => {
  const div = document.body.appendChild(document.createElement("div"));
  const root = document.documentElement;
  drag("dragenter", ["Files"], div);
  drag("dragenter", ["Files"], document.body);
  drag("dragleave", ["Files"], div);
  expect(root).toHaveAttribute("data-dragging");
  drag("dragleave", ["Files"], document.body);
  expect(root).not.toHaveAttribute("data-dragging");
  drag("dragenter", ["Files"], div);
  // Even when what took the drop stopped it there.
  div.addEventListener("drop", (e) => e.stopPropagation(), { once: true });
  drag("drop", ["Files"], div);
  expect(root).not.toHaveAttribute("data-dragging");
});

test("a drop inside the window ends its drag, even when no dragend follows", () => {
  const div = document.body.appendChild(document.createElement("div"));
  drag("dragstart", ["text/html"], div);
  drag("drop", ["text/html"], div);
  drag("dragenter", ["Files"], div);
  expect(document.documentElement).toHaveAttribute("data-dragging");
  drag("drop", ["Files"], div);
});

test("a drag whose end never reached the page is over at the next pointer move", () => {
  const div = document.body.appendChild(document.createElement("div"));
  drag("dragenter", ["Files"], div);
  expect(document.documentElement).toHaveAttribute("data-dragging");
  div.dispatchEvent(new Event("pointermove", { bubbles: true }));
  expect(document.documentElement).not.toHaveAttribute("data-dragging");
});
