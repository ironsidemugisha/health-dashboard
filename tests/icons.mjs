// Draws the app icons.
import { createRequire } from "node:module"; const { chromium } = createRequire(import.meta.url)("playwright");
const b = await chromium.launch(), p = await b.newPage();
for (const s of [180, 192, 512]) { await p.setViewportSize({ width: s, height: s });
  await p.setContent(`<body style="margin:0;background:#0b0b0b"><svg viewBox="0 0 100 100" width="${s}" height="${s}"><path d="M22 68a34 34 0 1 1 56 0" fill="none" stroke="#303030" stroke-width="10" stroke-linecap="round"/><path d="M22 68a34 34 0 0 1 48-46" fill="none" stroke="#338ced" stroke-width="10" stroke-linecap="round"/><circle cx="70" cy="22" r="7" fill="#efefef"/></svg>`);
  await p.screenshot({ path: new URL(`../docs/icon-${s}.png`, import.meta.url).pathname }); }
await b.close();
