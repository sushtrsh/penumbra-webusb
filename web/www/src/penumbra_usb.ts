/* SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * penumbra_usb.ts — wasm import module ("penumbra_usb").
 * Runs in the Web Worker. Bridges synchronous Rust calls to main-thread USB.
 */
import { blockingSleep, SharedBridge, DATA_BYTES, ERROR_CLOSED, ERROR_NOT_OPEN, ERROR_TIMEOUT, Command } from './usb-bridge.js';

let bridge: SharedBridge;
let memory: WebAssembly.Memory | undefined;
export function configure(b: SharedBridge, m: WebAssembly.Memory): void { bridge = b; memory = m; }

function call(command: number, args: number[] = []): number {
    Atomics.store(bridge.control, 1, 0);
    bridge.words.fill(0);
    bridge.words[0] = command;
    args.forEach((v, i) => { bridge.words[i + 1] = v; });
    Atomics.store(bridge.control, 0, 1);
    Atomics.notify(bridge.control, 0);
    if (Atomics.wait(bridge.control, 1, 0, 30_000) === 'timed-out') return ERROR_CLOSED;
    return Atomics.load(bridge.control, 2);
}
function copyIn(ptr: number, len: number): void { bridge.data.set(new Uint8Array(memory!.buffer, ptr, Math.min(len, DATA_BYTES))); }
function copyOut(ptr: number, len: number): void { new Uint8Array(memory!.buffer, ptr, len).set(bridge.data.subarray(0, len)); }

export function penumbra_usb_sleep(ms: number): void { blockingSleep(ms); }
export function penumbra_usb_find_device(v: number, p: number): number { return call(Command.FIND, [v, p]); }
export function penumbra_usb_open(): number { return call(Command.OPEN); }
export function penumbra_usb_close(): number { return call(Command.CLOSE); }
export function penumbra_usb_reenumerate(v: number, p: number): number { return call(Command.REENUMERATE, [v, p]); }
export function penumbra_usb_read(ptr: number, len: number): number { const r = call(Command.READ, [ptr, Math.min(len, DATA_BYTES)]); if (r > 0) copyOut(ptr, r); return r; }
export function penumbra_usb_write(ptr: number, len: number): number { for (let at = 0; at < len;) { const n = Math.min(len - at, DATA_BYTES); copyIn(ptr + at, n); const r = call(Command.WRITE, [n]); if (r < 0) return r; at += n; } return 0; }
export function penumbra_usb_flush(): number { return call(Command.FLUSH); }
export function penumbra_usb_ctrl_out(t: number, r: number, v: number, i: number, ptr: number, len: number): number { copyIn(ptr, len); return call(Command.CTRL_OUT, [t, r, v, i, len]); }
export function penumbra_usb_ctrl_in(t: number, r: number, v: number, i: number, ptr: number, len: number): number { const n = call(Command.CTRL_IN, [t, r, v, i, len]); if (n > 0) copyOut(ptr, n); return n; }
export function penumbra_usb_get_baudrate(): number { return call(Command.GET_BAUD); }
export function penumbra_usb_get_port_name(ptr: number, len: number): number { const n = call(Command.GET_NAME, [len]); if (n > 0) copyOut(ptr, n); return n; }
export function penumbra_usb_set_timeout(ms: number): number { return call(Command.SET_TIMEOUT, [ms]); }
export function penumbra_usb_get_timeout(): number { return call(Command.GET_TIMEOUT); }
export function penumbra_usb_connection_type(): number { return call(Command.GET_CONN); }
export function penumbra_usb_set_connection_type(v: number): number { return call(Command.SET_CONN, [v]); }

let progressHandler: ((read: number, total: number) => void) | undefined;
export function setProgressHandler(fn: (read: number, total: number) => void): void { progressHandler = fn; }

// File writes are chunked by Rust and serviced on the main thread via FileSystemWritableFileStream.
export function penumbra_usb_file_write(ptr: number, len: number): number {
    for (let at = 0; at < len;) {
        const n = Math.min(len - at, DATA_BYTES);
        copyIn(ptr + at, n);
        const r = call(Command.FILE_WRITE, [n]);
        if (r < 0) return r;
        at += n;
    }
    return 0;
}
export function penumbra_usb_file_select(ptr: number, len: number): number {
    copyIn(ptr, len);
    return call(Command.FILE_SELECT, [len]);
}
export function penumbra_usb_file_open_write(ptr: number, len: number): number {
    copyIn(ptr, len);
    return call(Command.FILE_OPEN_WRITE, [len]);
}
export function penumbra_usb_file_close_write(): number {
    return call(Command.FILE_CLOSE_WRITE);
}
export function penumbra_usb_file_read(ptr: number, len: number): number {
    const want = Math.min(len, DATA_BYTES);
    if (want === 0) return 0;
    const n = call(Command.FILE_READ, [want]);
    if (n > 0) copyOut(ptr, n);
    return n;
}
export function penumbra_usb_progress(read: number, total: number): void {
    progressHandler?.(read, total);
}
export const errors = { ERROR_CLOSED, ERROR_NOT_OPEN, ERROR_TIMEOUT };
