// Друкує закладку (javascript:…) з tools/groups-bookmarklet.js
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("./groups-bookmarklet.js", import.meta.url), "utf8");
console.log("javascript:" + encodeURIComponent(src.replace(/^\s*\/\/.*\n/gm, "").replace(/\n\s*/g, "\n").trim()));
