/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * build.mjs — production bundle script.
 *
 * Output layout in dist/:
 *   dist/ui.js                  — main thread bundle
 *   dist/worker.js              — worker bundle
 *   dist/penumbra_web.js        — wasm-bindgen glue (from pkg/)
 *   dist/penumbra_web_bg.wasm   — compiled wasm
 *   dist/index.html             — entry HTML
 *   dist/_headers               — COOP/COEP headers for Cloudflare Pages
 *
 * The worker imports penumbra_web.js from './penumbra_web.js' (sibling in dist/).
 * The wasm module loads penumbra_web_bg.wasm relative to penumbra_web.js.
 */

import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dist = 'dist';
mkdirSync(dist, { recursive: true });

// 1. Bundle main thread (ui.ts). Worker URL is a string literal resolved at runtime.
await build({
    entryPoints: ['www/src/ui.ts'],
    bundle: true,
    format: 'esm',
    outfile: `${dist}/ui.js`,
    // Worker is loaded via new Worker(new URL('./worker.js', import.meta.url))
    // at runtime; mark it external so the bundle doesn't inline the worker source.
    external: [],
});
console.log('Built ui.js');

// 2. Bundle worker (worker.ts).
// penumbra_web.js is a sibling in dist/; mark it external so it isn't inlined.
// At runtime the worker fetches it relative to its own URL.
await build({
    entryPoints: ['www/src/worker.ts'],
    bundle: true,
    format: 'esm',
    outfile: `${dist}/worker.js`,
    // Both penumbra_web.js and penumbra_usb.js must stay external so worker.js
    // and penumbra_web.js share the same penumbra_usb.js module instance.
    external: ['../../pkg/penumbra_web.js', './penumbra_usb.js'],
    define: {
        // Rewrite the import path: in the worker bundle, pkg/ is a sibling.
        // esbuild does not rewrite string literals so we patch after build if needed.
    },
});
console.log('Built worker.js (penumbra_web.js kept external)');

// 3. Bundle penumbra_usb.ts as a standalone module so the browser can load it.
// penumbra_web.js imports "penumbra_usb" as a bare specifier; we patch it to
// "./penumbra_usb.js" so it resolves without an import map.
await build({
    entryPoints: ['www/src/penumbra_usb.ts'],
    bundle: true,
    format: 'esm',
    outfile: `${dist}/penumbra_usb.js`,
    // usb-bridge.ts is bundled inline; nothing else is external.
    external: [],
});
console.log('Built penumbra_usb.js');

// 4. Copy pkg/ artefacts.
cpSync('pkg/penumbra_web.js', `${dist}/penumbra_web.js`);
cpSync('pkg/penumbra_web_bg.wasm', `${dist}/penumbra_web_bg.wasm`);
cpSync('pkg/penumbra_web_bg.wasm.d.ts', `${dist}/penumbra_web_bg.wasm.d.ts`);
console.log('Copied wasm-bindgen artefacts from pkg/');

// Patch penumbra_web.js: rewrite bare "penumbra_usb" import SPECIFIERS to "./penumbra_usb.js"
// so the browser resolves the ESM static import correctly.
// IMPORTANT: only rewrite `from "penumbra_usb"` lines, NOT the object key `"penumbra_usb": importN`
// because WebAssembly.instantiate expects the key to match the wasm import module name.
let webJs = readFileSync(`${dist}/penumbra_web.js`, 'utf8');
// Match only: from "penumbra_usb"  (import statement specifier)
webJs = webJs.replace(/from ["']penumbra_usb["']/g, 'from "./penumbra_usb.js"');
writeFileSync(`${dist}/penumbra_web.js`, webJs);
console.log('Patched penumbra_web.js import specifiers: "penumbra_usb" → "./penumbra_usb.js"');

// 4. Generate dist/index.html referencing the bundled ui.js (not src/ui.ts).
const indexHtml = (await import('node:fs')).readFileSync('www/index.html', 'utf8')
    .replace('./src/ui.ts', './ui.js');
(await import('node:fs')).writeFileSync(`${dist}/index.html`, indexHtml);
console.log('Generated dist/index.html (references ui.js)');

// 5. Copy static PWA assets and COOP/COEP headers.
cpSync('www/public/_headers', `${dist}/_headers`);
cpSync('www/public/sw.js', `${dist}/sw.js`);
cpSync('www/public/manifest.webmanifest', `${dist}/manifest.webmanifest`);
cpSync('www/public/icons', `${dist}/icons`, { recursive: true });
console.log('Copied _headers, service worker, manifest, and icons');

// 6. Rewrite external import path in worker.js.
// The bundle emits: import ... from "../../pkg/penumbra_web.js"
// We want:          import ... from "./penumbra_web.js"
let workerJs = readFileSync(`${dist}/worker.js`, 'utf8');
workerJs = workerJs.replaceAll('../../pkg/penumbra_web.js', './penumbra_web.js');
writeFileSync(`${dist}/worker.js`, workerJs);
console.log('Patched worker.js import path');

// 7. Rewrite worker URL in ui.js.
// esbuild produces: new Worker(new URL("./worker.ts", import.meta.url), ...)
// We want:          new Worker(new URL("./worker.js", import.meta.url), ...)
let uiJs = readFileSync(`${dist}/ui.js`, 'utf8');
uiJs = uiJs.replace('./worker.ts', './worker.js');
writeFileSync(`${dist}/ui.js`, uiJs);
console.log('Patched ui.js worker URL');

// 8. Verify imports in worker.js resolve to files in dist/ and penumbra_usb.js is shared (not inlined).
const workerFinal = readFileSync(`${dist}/worker.js`, 'utf8');
if (workerFinal.includes('../../pkg/')) {
    throw new Error('worker.js still contains unrewritten pkg/ import — build failed');
}
if (!workerFinal.includes('./penumbra_usb.js')) {
    throw new Error('worker.js must import ./penumbra_usb.js externally so it shares state with penumbra_web.js');
}
console.log('\ndist/ contents: ui.js, worker.js, penumbra_web.js, penumbra_web_bg.wasm, index.html');
console.log('Build complete. All imports in worker.js resolve to dist/ siblings.');
