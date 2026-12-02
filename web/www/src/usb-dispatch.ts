/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * usb-dispatch.ts — USB command dispatcher for the main thread.
 *
 * This module owns the USBDevice and all WebUSB state. It is imported by
 * ui.ts for production use and by bridge-test.ts for unit tests (which
 * inject a mock USBDevice via setDevice/resetState).
 *
 * No USB algorithm is duplicated elsewhere; tests use this exact code with
 * a mock device object.
 */
import { Command, type SharedBridge } from './usb-bridge.js';

/** Local subset of USB control transfer setup (avoids DOM type dependency). */
interface UsbControlSetup {
    requestType: 'standard' | 'class' | 'vendor';
    recipient: 'device' | 'interface' | 'endpoint' | 'other';
    request: number;
    value: number;
    index: number;
}

/** Minimal interface a mock device must satisfy for tests. */
export interface UsbDevice {
    readonly opened: boolean;
    readonly vendorId: number;
    readonly productId: number;
    open(): Promise<void>;
    close(): Promise<void>;
    /** USB device reset, when supported by the browser/device. */
    reset?(): Promise<void>;
    /** Clear endpoint stall/halt without issuing a USB bus reset. */
    clearHalt?(direction: 'in' | 'out', endpointNumber: number): Promise<void>;
    selectConfiguration(value: number): Promise<void>;
    claimInterface(interfaceNumber: number): Promise<void>;
    releaseInterface(interfaceNumber: number): Promise<void>;
    selectAlternateInterface(interfaceNumber: number, alternateSetting: number): Promise<void>;
    transferIn(endpointNumber: number, length: number): Promise<{ status: string; data?: DataView }>;
    transferOut(endpointNumber: number, data: BufferSource): Promise<{ status: string; bytesWritten: number }>;
    controlTransferIn(setup: UsbControlSetup, length: number): Promise<{ status: string; data?: DataView }>;
    controlTransferOut(setup: UsbControlSetup, data?: BufferSource): Promise<{ status: string }>;
    configuration?: {
        interfaces: Array<{
            interfaceNumber: number;
            classCode?: number;
            subclassCode?: number;
            protocolCode?: number;
            alternates: Array<{
                alternateSetting: number;
                interfaceClass?: number;
                interfaceSubclass?: number;
                interfaceProtocol?: number;
                endpoints: Array<{ type: string; direction: string; endpointNumber: number; packetSize: number }>;
            }>;
        }>;
    };
}

// --- Mutable dispatch state (owned by main thread) ---
let _device: UsbDevice | undefined;
let _claimed: { interfaceNumber: number } | undefined;
let _ctrlClaimed: { interfaceNumber: number } | undefined;
let _epIn = 0;
let _epOut = 0;
let _packetSize = 64;
let _connectionType = 1;
let _readTimeout = 1000;
let _carry: Uint8Array = new Uint8Array(0);
let _pendingIn: Promise<Uint8Array> | undefined;
let _usbLogger: ((message: string) => void) | undefined;

export function setUsbLogger(fn: ((message: string) => void) | undefined): void {
    _usbLogger = fn;
}

function usbLog(message: string): void {
    _usbLogger?.(message);
}

/** Inject a device (production or mock). */
export function setDevice(d: UsbDevice, connType: number): void {
    _device = d;
    _connectionType = connType;
    _claimed = undefined;
    _ctrlClaimed = undefined;
    _carry = new Uint8Array(0);
    _pendingIn = undefined;
}

/**
 * Optional hook for REENUMERATE: called when the device re-appears after a
 * mode change. Returns the new device or undefined (UI will prompt to reconnect).
 * Default uses navigator.usb.getDevices() — override in tests or other envs.
 */
let _reenumerateHook: (() => Promise<UsbDevice | undefined>) | undefined;
export function setReenumerateHook(fn: () => Promise<UsbDevice | undefined>): void {
    _reenumerateHook = fn;
}

let _fileWriter: ((chunk: Uint8Array) => Promise<void>) | undefined;
export function setFileWriter(fn: ((chunk: Uint8Array) => Promise<void>) | undefined): void {
    _fileWriter = fn;
}

let _fileReader: ((len: number) => Promise<Uint8Array>) | undefined;
let _fileSelector: ((path: string) => Promise<boolean>) | undefined;
let _fileWriteOpener: ((name: string) => Promise<boolean>) | undefined;
let _fileWriteCloser: (() => Promise<void>) | undefined;
export function setFileSelector(fn: ((path: string) => Promise<boolean>) | undefined): void { _fileSelector = fn; }
export function setFileReader(fn: ((len: number) => Promise<Uint8Array>) | undefined): void {
    _fileReader = fn;
}
export function setFileWriteOpener(fn: ((name: string) => Promise<boolean>) | undefined): void {
    _fileWriteOpener = fn;
}
export function setFileWriteCloser(fn: (() => Promise<void>) | undefined): void {
    _fileWriteCloser = fn;
}

/** Reset all state (used in tests between cases). */
export function resetState(): void {
    _device = undefined;
    _claimed = undefined;
    _ctrlClaimed = undefined;
    _epIn = 0; _epOut = 0;
    _packetSize = 64;
    _connectionType = 1;
    _readTimeout = 1000;
    _carry = new Uint8Array(0);
    _pendingIn = undefined;
    _reenumerateHook = undefined;
    _fileWriter = undefined;
    _fileReader = undefined;
    _fileSelector = undefined;
    _fileWriteOpener = undefined;
    _fileWriteCloser = undefined;
    _usbLogger = undefined;
}

export function getConnectionType(): number { return _connectionType; }

function formatConfigSummary(d: UsbDevice): string {
    const ifaces = d.configuration?.interfaces ?? [];
    if (ifaces.length === 0) return 'none';
    return ifaces.map(iface => {
        const alts = iface.alternates.map(alt => {
            const eps = alt.endpoints.map(ep => `ep${ep.endpointNumber}:${ep.type}/${ep.direction}/${ep.packetSize}`).join(',');
            return `alt${alt.alternateSetting}[${eps}]`;
        }).join(' ');
        const classes = iface.alternates.map(alt => `class=${(alt.interfaceClass ?? 0).toString(16).padStart(2, '0')}/${(alt.interfaceSubclass ?? 0).toString(16).padStart(2, '0')}/${(alt.interfaceProtocol ?? 0).toString(16).padStart(2, '0')}`).join(',');
        return `if${iface.interfaceNumber}(${classes}){${alts}}`;
    }).join(' ');
}

const CDC_CONTROL_TIMEOUT_MS = 1000;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, rej) => {
                timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/** Open device: select config, claim interface, pick endpoints, CDC setup. */
export async function openDevice(): Promise<void> {
    if (!_device) throw new Error('No device selected');
    if (_device.opened && _claimed) {
        usbLog(`openDevice: already opened and claimed (if${_claimed.interfaceNumber})`);
        return;
    }
    usbLog(`openDevice: opening vid=0x${_device.vendorId.toString(16).padStart(4, '0')} pid=0x${_device.productId.toString(16).padStart(4, '0')} (alreadyOpened=${_device.opened})`);
    await _device.open();
    usbLog(`openDevice: opened=${_device.opened}, hasConfig=${Boolean(_device.configuration)}`);
    if (!_device.configuration) {
        await _device.selectConfiguration(1);
        usbLog('openDevice: selectConfiguration(1) succeeded');
    }
    usbLog(`openDevice: interfaces = ${formatConfigSummary(_device)}`);

    const interfaces = _device.configuration!.interfaces;
    const dataInterface = interfaces.flatMap(iface => iface.alternates
        .filter(alt => alt.endpoints.some(ep => ep.type === 'bulk' && ep.direction === 'in')
            && alt.endpoints.some(ep => ep.type === 'bulk' && ep.direction === 'out'))
        .map(alt => ({ iface, alt })))[0];
    if (!dataInterface) throw new Error('Bulk IN/OUT interface not found');

    // Android Chrome's automatic cdc_acm detach path may require claiming the
    // CDC control interface before the paired bulk data interface.
    const controlInterface = interfaces.find(iface => iface.interfaceNumber !== dataInterface.iface.interfaceNumber
        && iface.alternates.some(alt => alt.interfaceClass === 0x02));
    if (controlInterface) {
        usbLog(`openDevice: CDC control interface candidate if${controlInterface.interfaceNumber}; attempting claim before data if${dataInterface.iface.interfaceNumber}`);
        try {
            await _device.claimInterface(controlInterface.interfaceNumber);
            _ctrlClaimed = controlInterface;
            usbLog(`openDevice: claim CDC control if${controlInterface.interfaceNumber} succeeded`);
        } catch (e) {
            usbLog(`openDevice: claim CDC control if${controlInterface.interfaceNumber} failed: ${e}`);
            throw e;
        }
    } else {
        usbLog('openDevice: no separate CDC control interface identified; using data interface directly');
    }

    let sel: { iface: { interfaceNumber: number }; alt: { alternateSetting: number }; epIn: { endpointNumber: number; packetSize: number }; epOut: { endpointNumber: number } } | undefined;
    for (const iface of _device.configuration!.interfaces) {
        for (const alt of iface.alternates) {
            const ins = alt.endpoints.filter(e => e.type === 'bulk' && e.direction === 'in');
            const outs = alt.endpoints.filter(e => e.type === 'bulk' && e.direction === 'out');
            if (ins.length && outs.length) {
                sel = { iface, alt, epIn: ins[0], epOut: outs[0] };
                break;
            }
        }
        if (sel) break;
    }
    if (!sel) throw new Error('Bulk IN/OUT interface not found');

    usbLog(`openDevice: claiming if${sel.iface.interfaceNumber} alt${sel.alt.alternateSetting} (epIn=${sel.epIn.endpointNumber} maxPkt=${sel.epIn.packetSize}, epOut=${sel.epOut.endpointNumber})`);
    await _device.claimInterface(sel.iface.interfaceNumber);
    usbLog(`openDevice: claimInterface(${sel.iface.interfaceNumber}) succeeded`);
    if (sel.alt.alternateSetting !== 0) {
        await _device.selectAlternateInterface(sel.iface.interfaceNumber, sel.alt.alternateSetting);
        usbLog(`openDevice: selectAlternateInterface(${sel.iface.interfaceNumber}, ${sel.alt.alternateSetting}) succeeded`);
    }
    _claimed = sel.iface;
    _epIn = sel.epIn.endpointNumber;
    _epOut = sel.epOut.endpointNumber;
    _packetSize = sel.epIn.packetSize || 64;
    _carry = new Uint8Array(0);
    _pendingIn = undefined;

    // CDC setup for Preloader/DA (non-BROM). Failure or timeout is non-fatal.
    if (_connectionType !== 0) {
        const cdcIndex = _ctrlClaimed?.interfaceNumber ?? sel.iface.interfaceNumber;
        try {
            usbLog(`openDevice: CDC line coding start on if${cdcIndex}`);
            await withTimeout(
                _device.controlTransferOut(
                    { requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: cdcIndex },
                    new Uint8Array([0x00, 0x10, 0x0e, 0x00, 0x00, 0x00, 0x08])),
                CDC_CONTROL_TIMEOUT_MS,
                `CDC line coding on if${cdcIndex}`);
            usbLog(`openDevice: CDC line coding complete on if${cdcIndex}`);
            usbLog(`openDevice: CDC control line state start on if${cdcIndex}`);
            await withTimeout(
                _device.controlTransferOut(
                    { requestType: 'class', recipient: 'interface', request: 0x22, value: 3, index: cdcIndex }),
                CDC_CONTROL_TIMEOUT_MS,
                `CDC control line state on if${cdcIndex}`);
            usbLog(`openDevice: CDC control line state complete on if${cdcIndex}`);
            usbLog(`openDevice: CDC control setup succeeded on if${cdcIndex}`);
        } catch (e) {
            usbLog(`openDevice: CDC control setup warning (continuing): ${e}`);
            console.warn('CDC setup failed (continuing):', e);
        }
    }
}

export async function closeDevice(): Promise<void> {
    // The device close below cancels any in-flight bulk transfer. Drop the
    // reused promise, but swallow its late rejection so a cancelled read does
    // not surface as an unhandled promise error after cleanup.
    _pendingIn?.catch(() => {});
    _pendingIn = undefined;
    _carry = new Uint8Array(0);
    try {
        if (_claimed && _device?.opened) await _device.releaseInterface(_claimed.interfaceNumber);
        if (_ctrlClaimed && _device?.opened) await _device.releaseInterface(_ctrlClaimed.interfaceNumber);
    } catch { /* ignore */ }
    _claimed = undefined;
    _ctrlClaimed = undefined;
    _epIn = 0; _epOut = 0;
    if (_device?.opened) await _device.close();
}

/**
 * Transport cleanup for an interrupted bulk transfer (cancelled readback or
 * flash). Releases claimed interfaces and closes the WebUSB handle cleanly.
 *
 * Avoids USBDevice.reset() (drops MediaTek DA into charger mode on Android OTG)
 * and clearHalt() (hangs on MediaTek DA and jams Chromium's interface-state
 * queue so releaseInterface/close fail with "An operation that changes
 * interface state is in progress").
 */
export async function resetDevice(): Promise<void> {
    _pendingIn?.catch(() => {});
    _pendingIn = undefined;
    _carry = new Uint8Array(0);
    const device = _device;
    const claimed = _claimed;
    const ctrlClaimed = _ctrlClaimed;
    _claimed = undefined;
    _ctrlClaimed = undefined;
    _epIn = 0; _epOut = 0;
    try {
        if (claimed && device?.opened) await device.releaseInterface(claimed.interfaceNumber);
        if (ctrlClaimed && device?.opened) await device.releaseInterface(ctrlClaimed.interfaceNumber);
    } catch (e) {
        usbLog(`resetDevice: releaseInterface warning (${e instanceof Error ? e.message : String(e)})`);
    }
    if (device?.opened) {
        try {
            await device.close();
            usbLog('resetDevice: closed WebUSB handle cleanly');
        } catch (e) {
            usbLog(`resetDevice: close failed (${e instanceof Error ? e.message : String(e)})`);
        }
    }
}

/** Reuse in-flight pending transferIn or start a new one. */
const MAX_BULK_IN_BYTES = 256 * 1024;

function readPacket(wantBytes: number): Promise<Uint8Array> {
    if (!_pendingIn) {
        const reqLen = Math.max(
            _packetSize,
            Math.min(MAX_BULK_IN_BYTES, Math.ceil(Math.max(1, wantBytes) / _packetSize) * _packetSize),
        );
        _pendingIn = _device!.transferIn(_epIn, reqLen).then(r => {
            if (r.status !== 'ok') throw new Error(`USB IN ${r.status}`);
            return r.data
                ? new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength).slice()
                : new Uint8Array(0);
        });
    }
    return _pendingIn;
}

/**
 * Execute one SAB command. Reads arguments from bridge.words, writes payload
 * to bridge.data, returns i32 result for bridge.control[2].
 *
 * This is the production dispatcher — imported by ui.ts and tested directly.
 */
export async function execute(cmd: number, bridge: SharedBridge): Promise<number> {
    const w = bridge.words;
    try {
        switch (cmd) {
            case Command.FIND: return _device ? 1 : 0;

            case Command.OPEN:
                if (!_device) return -3;
                await openDevice();
                return 0;

            case Command.CLOSE:
                await closeDevice();
                return 0;

            case Command.REENUMERATE: {
                // After BROM→Preloader or Preloader→DA the device re-appears with a
                // new VID/PID. Use the reenumerate hook; if not set, try navigator.usb.
                let found: UsbDevice | undefined;
                if (_reenumerateHook) {
                    found = await _reenumerateHook();
                } else {
                    // Default: scan already-permitted devices via navigator.usb.
                    const knownVidPids: [number, number][] = [
                        [0x0e8d, 0x0003], [0x0e8d, 0x6000], [0x0e8d, 0x2000], [0x0e8d, 0x2001],
                        [0x0e8d, 0x20ff], [0x0e8d, 0x3000], [0x1004, 0x6000], [0x22d9, 0x0006],
                        [0x0fce, 0xf200], [0x0fce, 0xd1e9], [0x0fce, 0xd1e2], [0x0fce, 0xd1ec],
                        [0x0fce, 0xd1dd],
                    ];
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const permitted: { vendorId: number; productId: number }[] =
                        await (navigator as unknown as { usb: { getDevices(): Promise<{ vendorId: number; productId: number }[]> } }).usb.getDevices();
                    const dv = permitted.find(d =>
                        knownVidPids.some(([v, p]) => v === d.vendorId && p === d.productId));
                    found = dv as unknown as UsbDevice | undefined;
                }
                if (!found) return -3; // caller/UI will show reconnect prompt
                _device = found;
                _connectionType = classifyVidPid(_device.vendorId, _device.productId);
                await openDevice();
                return 0;
            }

            case Command.READ: {
                const len = w[2];
                if (!_device?.opened) {
                    usbLog(`READ rejected: device opened=${_device?.opened ?? false}`);
                    return -3;
                }
                let got = 0;
                const end = Date.now() + _readTimeout;
                while (got < len) {
                    if (!_carry.length) {
                        const left = end - Date.now();
                        if (left <= 0) return -2;
                        let timer: ReturnType<typeof setTimeout> | undefined;
                        try {
                            const current = readPacket(len - got);
                            const packet = await Promise.race([
                                current,
                                new Promise<never>((_, rej) => {
                                    timer = setTimeout(
                                        () => rej(Object.assign(new Error('timeout'), { timeout: true })),
                                        left);
                                }),
                            ]);
                            clearTimeout(timer);
                            if (_pendingIn === current) _pendingIn = undefined;
                            // ZLP is not EOF; keep waiting for real data.
                            if (packet.length) _carry = packet;
                        } catch (e: unknown) {
                            if (timer !== undefined) clearTimeout(timer);
                            if (e instanceof Error && (e as { timeout?: boolean }).timeout) return -2;
                            _pendingIn = undefined;
                            throw e;
                        }
                    }
                    const n = Math.min(len - got, _carry.length);
                    if (n) {
                        // Write data to SAB at offset `got` from the start of data region.
                        // Worker (penumbra_usb.ts copyOut) copies bridge.data[0..got+n] into
                        // wasm memory at the ptr given in words[1].
                        bridge.data.set(_carry.subarray(0, n), got);
                        _carry = n === _carry.length ? new Uint8Array(0) : _carry.subarray(n);
                        got += n;
                    }
                }
                return got;
            }

            case Command.WRITE: {
                const len = w[1];
                if (!_device?.opened) return -3;
                // Worker wrote the bytes into bridge.data[0..len].
                let at = 0;
                while (at < len) {
                    const chunk = bridge.data.slice(at, Math.min(len, at + _packetSize * 1024));
                    let r: { status: string; bytesWritten: number };
                    try {
                        r = await withTimeout(
                            _device.transferOut(_epOut, chunk),
                            Math.max(_readTimeout, 5000),
                            'USB OUT',
                        );
                    } catch {
                        return -2;
                    }
                    if (r.status !== 'ok') return -4;
                    at += r.bytesWritten;
                }
                return 0;
            }

            case Command.FLUSH:
                return 0;

            case Command.FILE_WRITE: {
                if (!_fileWriter) return -4;
                await _fileWriter(bridge.data.slice(0, w[1]));
                return 0;
            }

            case Command.FILE_SELECT: {
                if (!_fileSelector) return -4;
                const path = new TextDecoder().decode(bridge.data.slice(0, w[1]));
                return await _fileSelector(path) ? 0 : -4;
            }

            case Command.FILE_OPEN_WRITE: {
                if (!_fileWriteOpener) return -4;
                const name = new TextDecoder().decode(bridge.data.slice(0, w[1]));
                return await _fileWriteOpener(name) ? 0 : -4;
            }

            case Command.FILE_CLOSE_WRITE: {
                if (_fileWriteCloser) await _fileWriteCloser();
                return 0;
            }

            case Command.FILE_READ: {
                if (!_fileReader) return -4;
                const want = Math.min(w[1] >>> 0, bridge.data.length);
                if (want === 0) return 0;
                const chunk = await _fileReader(want);
                const n = Math.min(chunk.byteLength, want);
                if (n > 0) bridge.data.set(chunk.subarray(0, n), 0);
                return n;
            }

            case Command.CTRL_OUT: {
                const [t, r, v, i, len] = [w[1], w[2], w[3], w[4], w[5]];
                const requestType = (t & 0x60) ? ((t & 0x40) ? 'vendor' : 'class') : 'standard';
                const recipient = ((t & 0x1f) ? 'interface' : 'device') as UsbControlSetup['recipient'];
                const data = bridge.data.slice(0, len);
                const x = await withTimeout(
                    _device!.controlTransferOut({ requestType, recipient, request: r, value: v, index: i }, data),
                    CDC_CONTROL_TIMEOUT_MS,
                    'controlTransferOut');
                if (x.status !== 'ok') return -4;
                return 0;
            }

            case Command.CTRL_IN: {
                const [t, r, v, i, len] = [w[1], w[2], w[3], w[4], w[5]];
                const requestType = (t & 0x60) ? ((t & 0x40) ? 'vendor' : 'class') : 'standard';
                const recipient = ((t & 0x1f) ? 'interface' : 'device') as UsbControlSetup['recipient'];
                const x = await withTimeout(
                    _device!.controlTransferIn({ requestType, recipient, request: r, value: v, index: i }, len),
                    CDC_CONTROL_TIMEOUT_MS,
                    'controlTransferIn');
                if (x.status !== 'ok') return -4;
                const b = x.data ? new Uint8Array(x.data.buffer, x.data.byteOffset, x.data.byteLength) : new Uint8Array(0);
                bridge.data.set(b.subarray(0, len));
                return b.length;
            }

            case Command.GET_BAUD:
                return 0;

            case Command.GET_NAME: {
                const maxLen = w[1];
                const text = `USB ${_device?.vendorId?.toString(16) ?? '?'}:${_device?.productId?.toString(16) ?? '?'}`;
                const b = new TextEncoder().encode(text);
                bridge.data.set(b.subarray(0, maxLen));
                return Math.min(b.length, maxLen);
            }

            case Command.SET_TIMEOUT:
                _readTimeout = w[1];
                return 0;

            case Command.GET_TIMEOUT:
                return _readTimeout;

            case Command.GET_CONN:
                return _connectionType;

            case Command.SET_CONN:
                _connectionType = w[1];
                return 0;

            default:
                return -4;
        }
    } catch (e) {
        console.error('USB command error:', e);
        return -4;
    }
}

function classifyVidPid(vid: number, pid: number): number {
    const known: [number, number, number][] = [
        [0x0e8d, 0x0003, 0], [0x0e8d, 0x6000, 1], [0x0e8d, 0x2000, 1], [0x0e8d, 0x2001, 2],
        [0x0e8d, 0x20ff, 1], [0x0e8d, 0x3000, 1], [0x1004, 0x6000, 1], [0x22d9, 0x0006, 1],
        [0x0fce, 0xf200, 0], [0x0fce, 0xd1e9, 0], [0x0fce, 0xd1e2, 0], [0x0fce, 0xd1ec, 0],
        [0x0fce, 0xd1dd, 0],
    ];
    return known.find(([v, p]) => v === vid && p === pid)?.[2] ?? 1;
}
