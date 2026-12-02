/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * browser-test.mjs — headless Chromium verification via Playwright.
 *
 * Verifies:
 *   1. crossOriginIsolated === true (COOP/COEP headers work)
 *   2. SharedArrayBuffer is available
 *   3. Worker loads and posts 'ready'
 *   4. wasm module loads without console errors
 *   5. No JavaScript errors during page load
 *
 * WebUSB hardware is not available headless; we do NOT test Device::init()
 * here — that requires a real device on a real browser. This test verifies
 * the page infrastructure is correct.
 */

import pkg from 'playwright';
const { chromium } = pkg;
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, 'dist');

// Serve dist/ with COOP/COEP headers.
const server = createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const types = {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.wasm': 'application/wasm',
        '.ts': 'text/javascript',
    };
    const p = normalize(join(root, req.url === '/' ? '/index.html' : req.url));
    if (!p.startsWith(root)) { res.writeHead(403); return res.end(); }
    try {
        const b = await readFile(p);
        res.writeHead(200, { 'Content-Type': types[extname(p)] ?? 'application/octet-stream' });
        res.end(b);
    } catch {
        res.writeHead(404);
        res.end('Not found');
    }
});

await new Promise(resolve => server.listen(0, resolve));
const port = server.address().port;
const url = `http://localhost:${port}`;
console.log(`Dev server on ${url}`);

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage();

const errors = [];
const logs = [];
const requests = [];
page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
    else logs.push(`[${msg.type()}] ${msg.text()}`);
});
page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
page.on('request', r => requests.push(r.url().replace(/^http:\/\/localhost:\d+/, '')));
page.on('requestfailed', r => errors.push(`network fail: ${r.url()} - ${r.failure()?.errorText}`));
page.on('response', r => { if (!r.ok()) errors.push(`HTTP ${r.status()} ${r.url().replace(/^http:\/\/localhost:\d+/, '')}`); });

await page.goto(url);

// Wait 5s for page to settle.
await page.waitForTimeout(5000);

// Wait up to 15s for worker to become ready.
let workerReady = false;
try {
    await page.waitForFunction(
        () => document.querySelector('#log')?.textContent?.includes('Worker ready'),
        { timeout: 15_000 });
    workerReady = true;
    console.log('#log contains "Worker ready" — worker + wasm loaded successfully');
} catch {
    const logText = await page.evaluate(() => document.querySelector('#log')?.textContent ?? '(empty)');
    console.error(`Timed out waiting for "Worker ready". Log: ${logText.slice(0, 200)}`);
}

// Check crossOriginIsolated.
const isolated = await page.evaluate(() => crossOriginIsolated);
console.log(`crossOriginIsolated: ${isolated}`);

// Check SharedArrayBuffer availability.
const sabAvail = await page.evaluate(() => typeof SharedArrayBuffer !== 'undefined');
console.log(`SharedArrayBuffer available: ${sabAvail}`);

// Check Atomics.waitAsync availability.
const waitAsyncAvail = await page.evaluate(() => typeof Atomics.waitAsync === 'function');
console.log(`Atomics.waitAsync available: ${waitAsyncAvail}`);

// RSC panel must be gated: hidden until connect() reports an XFlash V5 DA.
const rscGated = await page.evaluate(() => {
    const el = document.querySelector('#rsc-panel');
    return !!el && el.hidden === true;
});
console.log(`RSC panel hidden before DA detection: ${rscGated}`);

console.log('\nNetwork requests:');
requests.forEach(r => console.log(' ', r));

console.log('\nConsole logs:');
logs.forEach(l => console.log(' ', l));

if (errors.length) {
    console.error('\nConsole errors:');
    errors.forEach(e => console.error(' ', e));
}

await browser.close();
server.close();

const passed = isolated && sabAvail && waitAsyncAvail && workerReady && rscGated && errors.length === 0;
console.log(`\nHeadless browser test: ${passed ? 'PASS' : 'FAIL'}`);
if (!passed) process.exit(1);
