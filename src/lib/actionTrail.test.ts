import { describe, expect, it } from "vitest";
import { createActionTrail, pressTarget, SLOW_DRAW_MS, TRAIL_SIZE } from "./actionTrail";

function setup({ visible = true } = {}) {
  let now = 0;
  const frames: Array<() => void> = [];
  const slow: Array<[string, number]> = [];
  const state = { visible };
  const trail = createActionTrail({
    now: () => now,
    afterPaint: (fn) => frames.push(fn),
    visible: () => state.visible,
    slow: (action, ms) => slow.push([action, ms]),
  });
  return {
    trail,
    slow,
    state,
    advance(ms: number) {
      now += ms;
    },
    paint() {
      frames.splice(0).forEach((fn) => fn());
    },
  };
}

describe("action trail", () => {
  it("lists actions newest first with how long each took to draw", () => {
    const s = setup();
    s.trail.note("click thread-row");
    s.advance(12);
    s.paint();
    s.advance(2000);
    s.trail.note("screen settings.about");
    s.advance(300);
    expect(s.trail.describe()).toBe(
      "screen settings.about 0.3s ago not drawn yet; click thread-row 2.3s ago drew 12ms",
    );
  });

  it("reports an action whose next frame took half a second or more", () => {
    const s = setup();
    s.trail.note("conversation.copy (key)");
    s.advance(SLOW_DRAW_MS - 1);
    s.paint();
    s.trail.note("screen settings.about");
    s.advance(1840);
    s.paint();
    expect(s.slow).toEqual([["screen settings.about", 1840]]);
  });

  it("doesn't time actions taken while the window is hidden", () => {
    const s = setup({ visible: false });
    s.trail.note("app.checkForUpdates (palette)");
    s.state.visible = true;
    s.advance(5000);
    s.paint();
    expect(s.slow).toEqual([]);
    expect(s.trail.describe()).toBe("app.checkForUpdates (palette) 5.0s ago hidden");
  });

  it("keeps only the last few actions", () => {
    const s = setup();
    for (let i = 0; i < TRAIL_SIZE + 3; i++) s.trail.note(`a${i}`);
    const listed = s.trail.describe()!.split("; ");
    expect(listed).toHaveLength(TRAIL_SIZE);
    expect(listed[0]).toMatch(/^a12 /);
    expect(s.trail.describe()).not.toMatch(/\ba2 /);
  });

  it("says nothing before the first action", () => {
    expect(setup().trail.describe()).toBeNull();
  });
});

describe("pressTarget", () => {
  const el = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return host.querySelector("#t");
  };

  it("names the component by its class block", () => {
    expect(
      pressTarget(
        el(`<div class="thread-row"><span id="t" class="thread-row__stamp">3pm</span></div>`),
      ),
    ).toBe("thread-row");
    expect(pressTarget(el(`<div class="list-pane is-active"><b><i id="t">x</i></b></div>`))).toBe(
      "list-pane",
    );
  });

  it("leaves command buttons to their command, and unnamed presses out", () => {
    expect(
      pressTarget(el(`<button data-command="go.inbox"><svg id="t" class="icon"></svg></button>`)),
    ).toBeNull();
    expect(pressTarget(el(`<div><span id="t">x</span></div>`))).toBeNull();
    expect(pressTarget(null)).toBeNull();
  });

  it("never names a press by classes in foreign HTML (a signature, the editor's text)", () => {
    const signature = `<div class="signature-preview" data-user-html><table class="secret-client"><tr><td><span id="t" class="vip-name">Bob</span></td></tr></table></div>`;
    expect(pressTarget(el(signature))).toBe("signature-preview");
    const editor = `<div class="compose-body"><div class="ProseMirror" contenteditable="true"><div contenteditable="false" class="gmail_signature"><p class="secret-client" contenteditable="true"><b id="t" class="x-y">Bob</b></p></div></div></div>`;
    expect(pressTarget(el(editor))).toBe("compose-body");
  });
});
