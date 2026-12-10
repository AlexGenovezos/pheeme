import { expect, test } from "vitest";
import tauriConf from "../../src-tauri/tauri.conf.json";
import tauriLinuxConf from "../../src-tauri/tauri.linux.conf.json";
import tauriMacConf from "../../src-tauri/tauri.macos.conf.json";
import { carriesAttachment, dataUrlFile, droppedSources } from "./drop";

const data = (items: Record<string, string>, files: File[] = []) =>
  ({
    types: [...(files.length ? ["Files"] : []), ...Object.keys(items)],
    files,
    getData: (t: string) => items[t] ?? "",
  }) as unknown as DataTransfer;

test("files win; a browser's image comes as its address, then the images in the dragged HTML", () => {
  const file = new File(["x"], "a.png", { type: "image/png" });
  expect(droppedSources(data({ "text/uri-list": "https://x.test/a" }, [file]))).toEqual({
    files: [file],
    urls: [],
  });
  expect(
    droppedSources(
      data({
        "text/uri-list": "# comment\r\nhttps://x.test/page\r\n",
        "text/html": '<a href="https://x.test/page"><img src="https://x.test/cat.jpg"></a>',
      }),
    ),
  ).toEqual({ files: [], urls: ["https://x.test/page", "https://x.test/cat.jpg"] });
  // Same address twice, and nothing that isn't on the web.
  expect(
    droppedSources(
      data({
        "text/uri-list": "https://x.test/cat.jpg",
        "text/html": '<img src="https://x.test/cat.jpg"><img src="file:///etc/passwd">',
      }),
    ).urls,
  ).toEqual(["https://x.test/cat.jpg"]);
  expect(droppedSources(data({ "text/plain": "hello" }))).toEqual({ files: [], urls: [] });
  // Chromium on Linux: an image comes as HTML and plain text only. Text with an image in it stays text.
  expect(
    droppedSources(
      data({
        "text/plain": "https://x.test/cat.jpg",
        "text/html": '<img src="https://x.test/cat.jpg">',
      }),
    ).urls,
  ).toEqual(["https://x.test/cat.jpg"]);
  expect(
    droppedSources(data({ "text/html": 'Look <img src="https://x.test/cat.jpg"> here' })).urls,
  ).toEqual([]);
  expect(droppedSources(null)).toEqual({ files: [], urls: [] });
});

test("an image the page holds inline becomes a file", async () => {
  const dropped = droppedSources(
    data({ "text/html": `<img src="data:image/png;base64,${btoa("png!")}">` }),
  );
  expect(dropped.urls).toEqual([]);
  expect(dropped.files.map((f) => [f.name, f.type])).toEqual([["image.png", "image/png"]]);
  expect(await dropped.files[0].text()).toBe("png!");
  expect(dataUrlFile("data:text/html;base64,PGI+")).toBeNull();
  expect(dataUrlFile("data:image/png;base64,***")).toBeNull();
});

test("only files and links count as something to attach", () => {
  expect(carriesAttachment(data({}, [new File([], "a")]))).toBe(true);
  expect(carriesAttachment(data({ "text/uri-list": "https://x.test" }))).toBe(true);
  expect(carriesAttachment(data({ "text/plain": "hi" }))).toBe(false);
  expect(carriesAttachment(null)).toBe(false);
});

test("the page gets drops on macOS and Windows; Linux keeps Tauri's paths (WebKitGTK gives the page no file)", () => {
  const main = tauriConf.app.windows[0];
  expect(main.dragDropEnabled).toBe(false);
  expect(tauriMacConf.app.windows[0].dragDropEnabled).toBe(false);
  // Platform config replaces the windows array whole, so the copy must not drift.
  expect(tauriLinuxConf.app.windows).toEqual([{ ...main, dragDropEnabled: true }]);
});
