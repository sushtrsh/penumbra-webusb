/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * bridge-test.ts — integration tests for the production USB bridge dispatcher.
 *
 * Tests import the production execute() from usb-dispatch.ts directly.
 * Only USBDevice is mocked; no algorithms are duplicated.
 *
 * Also includes the existing UsbIo unit tests from usb-bridge.ts to verify
 * the read/write helper logic used inside the dispatcher.
 *
 * Run with: npm exec --no -- tsx src/bridge-test.ts
 */
import { execute, setDevice, resetState, setFileWriter, setFileReader, setFileSelector, setFileWriteOpener, setFileWriteCloser, setUsbLogger, openDevice, closeDevice, type UsbDevice } from '../www/src/usb-dispatch.js';
import { createSharedBridge, Command, ERROR_TIMEOUT, runBridgeTests } from '../www/src/usb-bridge.js';

// --- helpers ---
function ok(cond: boolean, msg: string): void {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}

function makeDefaultConfig(epInPkt = 64) {
    return {
        interfaces: [{
            interfaceNumber: 1,
            alternates: [{
                alternateSetting: 0,
                endpoints: [
                    { type: 'bulk', direction: 'in', endpointNumber: 1, packetSize: epInPkt },
                    { type: 'bulk', direction: 'out', endpointNumber: 2, packetSize: 64 },
                ],
            }],
        }],
    };
}

/** Build a minimal mock UsbDevice. Override properties per test. */
function makeMockDevice(overrides: Partial<UsbDevice> = {}): UsbDevice {
    let _opened = false;
    return {
        get opened() { return _opened; },
        vendorId: 0x0e8d,
        productId: 0x2000,
        async open() { _opened = true; },
        async close() { _opened = false; },
        async selectConfiguration() {},
        async claimInterface() {},
        async releaseInterface() {},
        async selectAlternateInterface() {},
        async transferIn() { return { status: 'ok', data: undefined }; },
        async transferOut(_ep: number, data: BufferSource) {
            const len = data instanceof Uint8Array ? data.byteLength : (data as ArrayBuffer).byteLength;
            return { status: 'ok', bytesWritten: len };
        },
        async controlTransferIn(_setup: Parameters<UsbDevice['controlTransferIn']>[0], len: number) {
            return { status: 'ok', data: new DataView(new Uint8Array(len).buffer) };
        },
        async controlTransferOut() { return { status: 'ok' }; },
        configuration: makeDefaultConfig(),
        ...overrides,
    } as unknown as UsbDevice;
}

// ---- Test: single write ----
async function testWrite(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    let written = 0;
    const dev = makeMockDevice({
        async transferOut(_ep, data) {
            const len = (data as Uint8Array).byteLength;
            written += len;
            return { status: 'ok', bytesWritten: len };
        },
    });
    setDevice(dev, 1);
    // Open the device first
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    const openR = await execute(Command.OPEN, bridge);
    ok(openR === 0, `open returned ${openR}`);

    // Write 4 bytes
    const payload = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    bridge.data.set(payload);
    bridge.words.fill(0); bridge.words[0] = Command.WRITE; bridge.words[1] = 4;
    const writeR = await execute(Command.WRITE, bridge);
    ok(writeR === 0, `write returned ${writeR}`);
    ok(written === 4, `written=${written}`);
    console.log('  write: PASS');
}

// ---- Test: single read ----
async function testRead(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    const dev = makeMockDevice({
        async transferIn() {
            return { status: 'ok', data: new DataView(new Uint8Array([0xAB, 0xCD]).buffer) };
        },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);

    // Set 500ms timeout
    bridge.words.fill(0); bridge.words[0] = Command.SET_TIMEOUT; bridge.words[1] = 500;
    await execute(Command.SET_TIMEOUT, bridge);

    // Read 2 bytes
    bridge.words.fill(0); bridge.words[0] = Command.READ; bridge.words[1] = 0; bridge.words[2] = 2;
    const r = await execute(Command.READ, bridge);
    ok(r === 2, `read returned ${r}`);
    ok(bridge.data[0] === 0xAB && bridge.data[1] === 0xCD, `data=${bridge.data[0]},${bridge.data[1]}`);
    console.log('  read: PASS');
}

// ---- Test: ZLP (Zero-Length Packet) ----
async function testZLP(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    let calls = 0;
    const dev = makeMockDevice({
        async transferIn() {
            calls++;
            if (calls === 1) return { status: 'ok', data: undefined }; // ZLP
            return { status: 'ok', data: new DataView(new Uint8Array([0x55]).buffer) };
        },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);
    bridge.words.fill(0); bridge.words[0] = Command.SET_TIMEOUT; bridge.words[1] = 500;
    await execute(Command.SET_TIMEOUT, bridge);

    bridge.words.fill(0); bridge.words[0] = Command.READ; bridge.words[1] = 0; bridge.words[2] = 1;
    const r = await execute(Command.READ, bridge);
    ok(r === 1, `ZLP read returned ${r}`);
    ok(bridge.data[0] === 0x55, `data=${bridge.data[0]}`);
    ok(calls === 2, `transferIn called ${calls} times (expected 2)`);
    console.log('  ZLP: PASS');
}

// ---- Test: read one byte (carry buffer) ----
async function testReadOneByte(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    let calls = 0;
    const dev = makeMockDevice({
        async transferIn() {
            calls++;
            if (calls === 1) return { status: 'ok', data: new DataView(new Uint8Array([0x43, 0x44]).buffer) };
            throw new Error('unexpected second transferIn');
        },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);
    bridge.words.fill(0); bridge.words[0] = Command.SET_TIMEOUT; bridge.words[1] = 500;
    await execute(Command.SET_TIMEOUT, bridge);

    // Read first byte
    bridge.words.fill(0); bridge.words[0] = Command.READ; bridge.words[1] = 0; bridge.words[2] = 1;
    const r1 = await execute(Command.READ, bridge);
    ok(r1 === 1 && bridge.data[0] === 0x43, `first byte: r=${r1} data=${bridge.data[0]}`);

    // Second byte should come from carry
    bridge.words.fill(0); bridge.words[0] = Command.READ; bridge.words[1] = 1; bridge.words[2] = 1;
    const r2 = await execute(Command.READ, bridge);
    ok(r2 === 1 && bridge.data[0] === 0x44, `second byte: r=${r2} data=${bridge.data[0]}`);
    ok(calls === 1, `transferIn called ${calls} times (expected 1)`);
    console.log('  carry read: PASS');
}

// ---- Test: timeout ----
async function testTimeout(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    let released = false;
    let resolveFn!: (v: { status: string; data: DataView }) => void;
    const pending = new Promise<{ status: string; data: DataView }>(r => { resolveFn = r; });
    const dev = makeMockDevice({
        async transferIn() { return pending; },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);
    bridge.words.fill(0); bridge.words[0] = Command.SET_TIMEOUT; bridge.words[1] = 10;
    await execute(Command.SET_TIMEOUT, bridge);

    bridge.words.fill(0); bridge.words[0] = Command.READ; bridge.words[1] = 0; bridge.words[2] = 1;
    const r = await execute(Command.READ, bridge);
    ok(r === ERROR_TIMEOUT, `timeout: expected ${ERROR_TIMEOUT} got ${r}`);

    // After timeout the pending is kept; resolve it and read it in next call.
    resolveFn({ status: 'ok', data: new DataView(new Uint8Array([0x42]).buffer) });
    released = true;
    bridge.words.fill(0); bridge.words[0] = Command.SET_TIMEOUT; bridge.words[1] = 500;
    await execute(Command.SET_TIMEOUT, bridge);
    bridge.words.fill(0); bridge.words[0] = Command.READ; bridge.words[1] = 0; bridge.words[2] = 1;
    const r2 = await execute(Command.READ, bridge);
    ok(r2 === 1 && bridge.data[0] === 0x42, `pending reuse: r=${r2} data=${bridge.data[0]}`);
    ok(released, 'pending was resolved');
    console.log('  timeout + pending reuse: PASS');
}

// ---- Test: large write ----
async function testLargeWrite(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    let written = 0;
    const dev = makeMockDevice({
        async transferOut(_ep, data) {
            const len = (data as Uint8Array).byteLength;
            written += len;
            return { status: 'ok', bytesWritten: len };
        },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);

    // Write 200 KB in one command (data already in bridge.data).
    const size = 200_000;
    for (let i = 0; i < Math.min(size, bridge.data.length); i++) bridge.data[i] = i & 0xff;
    bridge.words.fill(0); bridge.words[0] = Command.WRITE; bridge.words[1] = size;
    const r = await execute(Command.WRITE, bridge);
    ok(r === 0, `large write returned ${r}`);
    ok(written === size, `written=${written}`);
    console.log('  large write: PASS');
}

// ---- Test: ctrl_in / ctrl_out ----
async function testCtrl(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    let ctrlOutCalled = false;
    let ctrlInCalled = false;
    const dev = makeMockDevice({
        async controlTransferOut() { ctrlOutCalled = true; return { status: 'ok' }; },
        async controlTransferIn(_, len) {
            ctrlInCalled = true;
            return { status: 'ok', data: new DataView(new Uint8Array([0x12, 0x34]).buffer) };
        },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);

    // ctrl_out: requestType=0x40 (vendor|device), request=1, value=0, index=0, len=2
    bridge.data.set([0xAA, 0xBB]);
    bridge.words.fill(0); bridge.words[0] = Command.CTRL_OUT;
    bridge.words[1] = 0x40; bridge.words[2] = 1; bridge.words[3] = 0; bridge.words[4] = 0; bridge.words[5] = 2;
    const co = await execute(Command.CTRL_OUT, bridge);
    ok(co === 0 && ctrlOutCalled, `ctrl_out: ${co}`);

    // ctrl_in: requestType=0x40, request=2, value=0, index=0, len=2
    bridge.words.fill(0); bridge.words[0] = Command.CTRL_IN;
    bridge.words[1] = 0x40; bridge.words[2] = 2; bridge.words[3] = 0; bridge.words[4] = 0; bridge.words[5] = 2;
    const ci = await execute(Command.CTRL_IN, bridge);
    ok(ci === 2 && ctrlInCalled, `ctrl_in: ${ci}`);
    ok(bridge.data[0] === 0x12 && bridge.data[1] === 0x34, `ctrl_in data: ${bridge.data[0]},${bridge.data[1]}`);
    console.log('  ctrl_in/out: PASS');
}

// ---- Test: timeout/name getters ----
async function testGetters(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    setDevice(makeMockDevice({ vendorId: 0x0e8d, productId: 0x2000 }), 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    await execute(Command.OPEN, bridge);

    bridge.words.fill(0); bridge.words[0] = Command.SET_TIMEOUT; bridge.words[1] = 2500;
    await execute(Command.SET_TIMEOUT, bridge);
    bridge.words.fill(0); bridge.words[0] = Command.GET_TIMEOUT;
    const t = await execute(Command.GET_TIMEOUT, bridge);
    ok(t === 2500, `timeout: ${t}`);

    bridge.words.fill(0); bridge.words[0] = Command.GET_NAME; bridge.words[1] = 64;
    const n = await execute(Command.GET_NAME, bridge);
    ok(n > 0, `name len: ${n}`);
    const name = new TextDecoder().decode(bridge.data.subarray(0, n));
    // VID 0x0e8d is formatted as 'e8d' (no leading zero in .toString(16))
    ok(name.includes('e8d'), `name: ${name}`);

    bridge.words.fill(0); bridge.words[0] = Command.GET_CONN;
    const c = await execute(Command.GET_CONN, bridge);
    ok(c === 1, `conn type: ${c}`);
    console.log('  getters: PASS');
}

// ---- Test: file_write ----
async function testFileRead(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    const payload = Uint8Array.from([0x11, 0x22, 0x33, 0x44]);
    let requested = 0;
    setFileReader(async (len) => {
        requested = len;
        return payload;
    });
    bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = 4;
    const n = await execute(Command.FILE_READ, bridge);
    ok(n === 4 && requested === 4, `file_read len=${n}, requested=${requested}`);
    ok(bridge.data[0] === 0x11 && bridge.data[3] === 0x44, 'file_read payload mismatch');

    // Multi-chunk Blob.slice() streaming (mirrors ui.ts)
    const totalSize = 600_000;
    const src = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i++) src[i] = (i * 31) & 0xff;
    const blob = new Blob([src]);
    let offset = 0;
    setFileReader(async (len) => {
        if (offset >= blob.size) return new Uint8Array(0);
        const end = Math.min(blob.size, offset + len);
        const buf = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        offset += buf.byteLength;
        return buf;
    });
    const reassembled = new Uint8Array(totalSize);
    let at = 0;
    while (at < totalSize) {
        const chunkLen = Math.min(256 * 1024, totalSize - at);
        bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = chunkLen;
        const got = await execute(Command.FILE_READ, bridge);
        ok(got > 0 && got <= chunkLen, `streamed chunk got=${got}`);
        reassembled.set(bridge.data.subarray(0, got), at);
        at += got;
    }
    for (let i = 0; i < totalSize; i++) {
        if (reassembled[i] !== src[i]) throw new Error(`streamed byte mismatch at ${i}`);
    }
    bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = 64;
    const eof = await execute(Command.FILE_READ, bridge);
    ok(eof === 0, `expected EOF 0, got ${eof}`);

    // Cancelled reader should return -4
    setFileReader(async () => { throw new Error('Flash cancelled by user'); });
    bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = 64;
    const cancelled = await execute(Command.FILE_READ, bridge);
    ok(cancelled === -4, `expected -4 on cancelled reader, got ${cancelled}`);

    setFileReader(undefined);
    const noReader = await execute(Command.FILE_READ, bridge);
    ok(noReader === -4, `expected -4 without reader, got ${noReader}`);
    console.log('  file_read: PASS');
}

async function testFileWrite(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    bridge.words.fill(0); bridge.words[0] = Command.FILE_WRITE; bridge.words[1] = 4;
    const noWriter = await execute(Command.FILE_WRITE, bridge);
    ok(noWriter === -4, `expected -4 without writer, got ${noWriter}`);

    const chunks: Uint8Array[] = [];
    setFileWriter(async (chunk) => {
        ok(!(chunk.buffer instanceof SharedArrayBuffer), 'chunk must not share SAB');
        chunks.push(chunk);
    });
    const payload = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
    bridge.data.set(payload);
    bridge.words.fill(0); bridge.words[0] = Command.FILE_WRITE; bridge.words[1] = 4;
    const okWrite = await execute(Command.FILE_WRITE, bridge);
    ok(okWrite === 0, `file_write returned ${okWrite}`);
    ok(chunks.length === 1 && chunks[0].length === 4 && chunks[0][3] === 0x40, 'chunk data mismatch');
    console.log('  file_write: PASS');
}

async function testCdcControlClaimOrder(): Promise<void> {
    resetState();
    const claimed: number[] = [];
    const released: number[] = [];
    const dev: UsbDevice = {
        opened: false,
        vendorId: 0x0e8d,
        productId: 0x2000,
        async open() { (this as { opened: boolean }).opened = true; },
        async close() { (this as { opened: boolean }).opened = false; },
        async selectConfiguration() {},
        async claimInterface(n: number) { claimed.push(n); },
        async releaseInterface(n: number) { released.push(n); },
        async selectAlternateInterface() {},
        async transferIn() { return { status: 'ok', data: undefined }; },
        async transferOut(_ep: number, data: BufferSource) {
            return { status: 'ok', bytesWritten: data instanceof Uint8Array ? data.byteLength : data.byteLength };
        },
        async controlTransferIn() { return { status: 'ok', data: undefined }; },
        async controlTransferOut() { return { status: 'ok' }; },
        configuration: {
            interfaces: [
                {
                    interfaceNumber: 1,
                    alternates: [{
                        alternateSetting: 0,
                        interfaceClass: 0x0a,
                        interfaceSubclass: 0x00,
                        interfaceProtocol: 0x00,
                        endpoints: [
                            { type: 'bulk', direction: 'out', endpointNumber: 1, packetSize: 512 },
                            { type: 'bulk', direction: 'in', endpointNumber: 1, packetSize: 512 },
                        ],
                    }],
                },
                {
                    interfaceNumber: 0,
                    alternates: [{
                        alternateSetting: 0,
                        interfaceClass: 0x02,
                        interfaceSubclass: 0x02,
                        interfaceProtocol: 0x01,
                        endpoints: [
                            { type: 'interrupt', direction: 'in', endpointNumber: 3, packetSize: 64 },
                        ],
                    }],
                },
            ],
        },
    };
    setDevice(dev, 1);
    await openDevice();
    ok(claimed.length === 2 && claimed[0] === 0 && claimed[1] === 1, `expected claim order [0, 1], got ${JSON.stringify(claimed)}`);
    await closeDevice();
    ok(released.includes(0) && released.includes(1), `expected both interfaces released, got ${JSON.stringify(released)}`);
    console.log('  cdc_claim_order: PASS');
}

async function testCdcLineCodingTimeoutDoesNotHangOpen(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    const logs: string[] = [];
    setUsbLogger((msg) => logs.push(msg));
    const dev = makeMockDevice({
        configuration: {
            interfaces: [
                {
                    interfaceNumber: 1,
                    alternates: [{
                        alternateSetting: 0,
                        interfaceClass: 0x0a,
                        interfaceSubclass: 0x00,
                        interfaceProtocol: 0x00,
                        endpoints: [
                            { type: 'bulk', direction: 'out', endpointNumber: 1, packetSize: 512 },
                            { type: 'bulk', direction: 'in', endpointNumber: 1, packetSize: 512 },
                        ],
                    }],
                },
                {
                    interfaceNumber: 0,
                    alternates: [{
                        alternateSetting: 0,
                        interfaceClass: 0x02,
                        interfaceSubclass: 0x02,
                        interfaceProtocol: 0x01,
                        endpoints: [
                            { type: 'interrupt', direction: 'in', endpointNumber: 3, packetSize: 64 },
                        ],
                    }],
                },
            ],
        },
        // Simulate hung EP0 SET_LINE_CODING (0x20) on if0
        controlTransferOut(setup) {
            if (setup.request === 0x20) return new Promise(() => {});
            return Promise.resolve({ status: 'ok' });
        },
    });
    setDevice(dev, 1);
    bridge.words.fill(0); bridge.words[0] = Command.OPEN;
    const openR = await execute(Command.OPEN, bridge);
    ok(openR === 0, `expected OPEN to succeed despite CDC timeout, got ${openR}`);
    ok(dev.opened, 'device should remain open after CDC timeout');
    ok(logs.some((l) => l.includes('CDC control setup warning (continuing)') && l.includes('timed out')),
        `expected CDC timeout warning in logs: ${JSON.stringify(logs)}`);
    const closeR = await execute(Command.CLOSE, bridge);
    ok(closeR === 0, `expected CLOSE to succeed after OPEN, got ${closeR}`);
    console.log('  cdc_line_coding_timeout: PASS');
}

async function testFileSelectAndScatter(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();
    const enc = new TextEncoder();

    const selectPath = async (p: string): Promise<number> => {
        const bytes = enc.encode(p);
        bridge.data.set(bytes, 0);
        bridge.words.fill(0);
        bridge.words[0] = Command.FILE_SELECT;
        bridge.words[1] = bytes.byteLength;
        return execute(Command.FILE_SELECT, bridge);
    };

    // Without selector -> -4
    ok(await selectPath('boot.img') === -4, 'expected -4 without selector');

    const bootData = Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd]);
    const vbmetaData = new Uint8Array(400_000);
    for (let i = 0; i < vbmetaData.length; i++) vbmetaData[i] = (i * 13) & 0xff;
    const files = new Map<string, Blob>([
        ['boot.img', new Blob([bootData])],
        ['vbmeta.img', new Blob([vbmetaData])],
    ]);
    let cancelled = false;
    setFileSelector(async (path) => {
        const base = path.split(/[\\/]/).pop() ?? path;
        const blob = files.get(path) ?? files.get(base);
        if (!blob) return false;
        let offset = 0;
        setFileReader(async (len) => {
            if (cancelled) throw new Error('Scatter flash cancelled by user');
            if (offset >= blob.size) return new Uint8Array(0);
            const end = Math.min(blob.size, offset + len);
            const buf = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
            offset += buf.byteLength;
            return buf;
        });
        return true;
    });

    // Missing file -> -4
    ok(await selectPath('missing.img') === -4, 'expected -4 for missing scatter file');

    // First select (mirrors core total_bytes preflight pass)
    ok(await selectPath('images/boot.img') === 0, 'expected 0 for boot.img');
    bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = 2;
    ok(await execute(Command.FILE_READ, bridge) === 2 && bridge.data[0] === 0xaa, 'partial read failed');

    // Re-selecting same file must reset offset to 0 (mirrors CMD_DOWNLOAD_FILE pass)
    ok(await selectPath('images/boot.img') === 0, 'expected 0 on re-select');
    bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = 4;
    const bootRead = await execute(Command.FILE_READ, bridge);
    ok(bootRead === 4 && bridge.data[0] === 0xaa && bridge.data[3] === 0xdd, 're-select did not reset offset');

    // Switch to second partition image and stream multi-chunk
    ok(await selectPath('vbmeta.img') === 0, 'expected 0 for vbmeta.img');
    const out = new Uint8Array(vbmetaData.length);
    let at = 0;
    while (at < vbmetaData.length) {
        const want = Math.min(256 * 1024, vbmetaData.length - at);
        bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = want;
        const got = await execute(Command.FILE_READ, bridge);
        ok(got > 0 && got <= want, `scatter chunk got=${got}`);
        out.set(bridge.data.subarray(0, got), at);
        at += got;
    }
    for (let i = 0; i < vbmetaData.length; i++) {
        if (out[i] !== vbmetaData[i]) throw new Error(`scatter vbmeta byte mismatch at ${i}`);
    }

    // Cancellation during scatter read returns -4
    cancelled = true;
    bridge.words.fill(0); bridge.words[0] = Command.FILE_READ; bridge.words[1] = 64;
    ok(await execute(Command.FILE_READ, bridge) === -4, 'expected -4 on cancelled scatter read');

    console.log('  file_select_scatter: PASS');
}

// ---- Test: file_open_write / file_close_write (read-all bulk backup) ----
async function testFileOpenAndCloseWrite(): Promise<void> {
    resetState();
    const bridge = createSharedBridge();

    const openEmpty = await execute(Command.FILE_OPEN_WRITE, bridge);
    ok(openEmpty === -4, `expected -4 without opener, got ${openEmpty}`);

    const files = new Map<string, Uint8Array[]>();
    let currentName: string | undefined;
    let closedCount = 0;

    setFileWriteOpener(async (name) => {
        if (name === 'forbidden') return false;
        currentName = name;
        files.set(name, []);
        setFileWriter(async (chunk) => {
            files.get(currentName!)!.push(chunk);
        });
        return true;
    });
    setFileWriteCloser(async () => {
        closedCount++;
        currentName = undefined;
        setFileWriter(undefined);
    });

    const openWrite = async (name: string): Promise<number> => {
        const b = new TextEncoder().encode(name);
        bridge.data.set(b, 0);
        bridge.words.fill(0);
        bridge.words[0] = Command.FILE_OPEN_WRITE;
        bridge.words[1] = b.length;
        return execute(Command.FILE_OPEN_WRITE, bridge);
    };

    ok(await openWrite('forbidden') === -4, 'expected -4 for rejected file open');
    ok(await openWrite('boot_a') === 0, 'expected 0 for boot_a open');
    bridge.data.set([0xde, 0xad, 0xbe, 0xef]);
    bridge.words.fill(0); bridge.words[0] = Command.FILE_WRITE; bridge.words[1] = 4;
    ok(await execute(Command.FILE_WRITE, bridge) === 0, 'expected 0 writing boot_a');
    ok(await execute(Command.FILE_CLOSE_WRITE, bridge) === 0, 'expected 0 closing boot_a');

    ok(await openWrite('vbmeta_a') === 0, 'expected 0 for vbmeta_a open');
    bridge.data.set([0x11, 0x22]);
    bridge.words.fill(0); bridge.words[0] = Command.FILE_WRITE; bridge.words[1] = 2;
    ok(await execute(Command.FILE_WRITE, bridge) === 0, 'expected 0 writing vbmeta_a');
    ok(await execute(Command.FILE_CLOSE_WRITE, bridge) === 0, 'expected 0 closing vbmeta_a');

    ok(closedCount === 2, `expected 2 closes, got ${closedCount}`);
    ok(files.get('boot_a')?.[0]?.length === 4 && files.get('vbmeta_a')?.[0]?.length === 2, 'bulk file contents mismatch');
    console.log('  file_open_close_write: PASS');
}

// ---- Run all tests ----
async function main(): Promise<void> {
    console.log('Running UsbIo unit tests (usb-bridge.ts)…');
    await runBridgeTests();
    console.log('  UsbIo tests: PASS');

    console.log('Running dispatcher production tests (usb-dispatch.ts execute())…');
    await testWrite();
    await testRead();
    await testZLP();
    await testReadOneByte();
    await testTimeout();
    await testLargeWrite();
    await testCtrl();
    await testGetters();
    await testFileWrite();
    await testFileRead();
    await testCdcControlClaimOrder();
    await testCdcLineCodingTimeoutDoesNotHangOpen();
    await testFileSelectAndScatter();
    await testFileOpenAndCloseWrite();

    console.log('\nAll tests PASS');
}

main().catch(e => { console.error('FAIL:', e); throw e; });
