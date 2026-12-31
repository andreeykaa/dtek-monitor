// Друкує закладку (javascript:…): node tools/build-bookmarklet.mjs groups|schedule
import { readFileSync } from "node:fs";

const name = process.argv[2] || "groups";
const src = readFileSync(new URL(`./${name}-bookmarklet.js`, import.meta.url), "utf8");
console.log("javascript:" + encodeURIComponent(src.replace(/^\s*\/\/.*\n/gm, "").replace(/\n\s*/g, "\n").trim()));
