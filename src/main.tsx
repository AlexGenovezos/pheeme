import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/global.css";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { platform } from "./lib/platform";
import { loadBindings } from "./keyboard/bindings";
import { isPreview, isTauri } from "./preview/runtime";
import { syncNativeWindow, vibrancy } from "./theme/nativeWindow";
import { initTheme } from "./theme/theme";
import { watchThemeFolder } from "./theme/themeFolder";
import { initReadingSize } from "./settings/readingSettings";
import { openTimer } from "./mail/openTiming";
import { guardDrops } from "./lib/dropGuard";
import { watchWindowProblems } from "./lib/windowProblems";
import { watchViews } from "./shell/watchViews";

const root = document.documentElement;
root.dataset.platform = platform;
root.dataset.runtime = isTauri() ? "tauri" : "browser";
if (vibrancy) root.dataset.vibrancy = "";

// Theme tokens land on :root before the first React render, so nothing paints unthemed.
initTheme(isTauri() ? syncNativeWindow : undefined);
initReadingSize();
loadBindings();
// From the first click: how long each conversation takes to show goes to the diagnostics log.
openTimer();
// And how long Calendar mode and the Tasks panel take to show.
watchViews();
// Uncaught errors and a frozen window go to the diagnostics log too.
watchWindowProblems();
// Nothing dropped on the window opens in its place.
guardDrops();

function render() {
  // After the preview fixtures are in, so the browser preview answers the folder read too.
  watchThemeFolder();
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

if (isPreview()) {
  // Plain browser: answer IPC from fixtures. Loaded lazily so the desktop bundle skips it.
  import("./preview/install")
    .then(({ installPreview }) => installPreview())
    .catch((err) => console.error("preview mode failed to start", err))
    .finally(render);
} else {
  render();
}
