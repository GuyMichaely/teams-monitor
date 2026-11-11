import { readFileSync } from "node:fs";

// Kept as a plain HTML file so the page can be edited without escaping.
export const DASHBOARD_PAGE = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
