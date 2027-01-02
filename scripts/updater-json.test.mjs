// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildUpdaterJson } from "./updater-json.mjs";

// As `gh api …/releases/{id}/assets` lists them while the release is still a draft.
const asset = (name, id) => ({
  name,
  url: `https://api.github.com/repos/o/r/releases/assets/${id}`,
  browser_download_url: `https://github.com/o/r/releases/download/untagged-1a2b3c/${name}`,
});

// The v1.1 release's assets.
const assets = [
  asset("Pheeme_1.1.0_aarch64.app.tar.gz", 1),
  asset("Pheeme_1.1.0_aarch64.app.tar.gz.sig", 2),
  asset("Pheeme_1.1.0_aarch64.dmg", 3),
  asset("Pheeme_1.1.0_x64-setup.exe", 4),
  asset("Pheeme_1.1.0_x64-setup.exe.sig", 5),
  asset("Pheeme_1.1.0_amd64.AppImage", 6),
  asset("Pheeme_1.1.0_amd64.AppImage.sig", 7),
  asset("Pheeme_1.1.0_amd64.deb", 8),
  asset("Pheeme_1.1.0_amd64.deb.sig", 9),
];
const signatures = Object.fromEntries(
  assets.filter((a) => a.name.endsWith(".sig")).map((a) => [a.name.slice(0, -4), `sig-${a.name}`]),
);
/** The public link to the `id`th asset, under the tag the release is published with. */
const url = (id) => `https://github.com/o/r/releases/download/v1.1/${assets[id - 1].name}`;

describe("buildUpdaterJson", () => {
  const json = buildUpdaterJson({
    version: "1.1.0",
    tag: "v1.1",
    assets,
    signatures,
    pubDate: "now",
  });

  it("serves each platform its bundle, Windows the NSIS exe and Linux the AppImage first", () => {
    const entry = (id) => ({ url: url(id), signature: `sig-${assets[id - 1].name}.sig` });
    expect(json).toEqual({
      version: "1.1.0",
      notes: "",
      pub_date: "now",
      platforms: {
        "darwin-aarch64": entry(1),
        "darwin-aarch64-app": entry(1),
        "windows-x86_64": entry(4),
        "windows-x86_64-nsis": entry(4),
        "linux-x86_64": entry(6),
        "linux-x86_64-appimage": entry(6),
        "linux-x86_64-deb": entry(8),
      },
    });
  });

  it("links the public download, not GitHub's rate-limited API, under the release's tag", () => {
    const published = { ...assets[0], browser_download_url: url(1) };
    const { platforms } = buildUpdaterJson({
      version: "1.1.0",
      assets: [published],
      signatures,
      pubDate: "now",
    });
    expect(platforms["darwin-aarch64"].url).toBe(url(1));
    expect(() =>
      buildUpdaterJson({ version: "1.1.0", assets: [assets[0]], signatures, pubDate: "now" }),
    ).toThrow(/tag is needed/);
  });

  it("fails on a signed asset it has no platform for", () => {
    expect(() =>
      buildUpdaterJson({
        version: "1.1.0",
        assets: [asset("Pheeme_1.1.0_x86_64.rpm", 1)],
        signatures: { "Pheeme_1.1.0_x86_64.rpm": "s" },
        pubDate: "now",
      }),
    ).toThrow(/no updater platform/);
  });
});
