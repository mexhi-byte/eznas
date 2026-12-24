import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./themes.css";
import "@xterm/xterm/css/xterm.css";

/**
 * Stamp the theme before React mounts.
 *
 * Read from localStorage rather than waited for from the server: the settings
 * request takes a round trip, and painting the default palette first makes
 * every page load flash. With nothing saved, the browser's own
 * light-or-dark preference decides — otherwise a first-time daytime visitor
 * saw the sign-in page in dark-on-dark whatever their OS said.
 */
const saved =
  localStorage.getItem("tnui:theme") ??
  (window.matchMedia?.("(prefers-color-scheme: light)").matches ? "daylight" : "midnight");
document.documentElement.dataset.theme = saved;

/*
 * Keep the browser's own chrome in step with the theme: the address bar on a
 * phone, and the form controls the page does not draw itself. index.html used
 * to declare the page dark whatever was chosen, so Daylight got dark
 * scrollbars and a black bar above a white page.
 */
function followTheme(): void {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const scheme = css.colorScheme || "dark";
  document
    .querySelector('meta[name="color-scheme"]')
    ?.setAttribute("content", scheme.includes("light") ? "light" : "dark");
  const bg = css.getPropertyValue("--bg").trim();
  if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
}
followTheme();
new MutationObserver(followTheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-theme"],
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
