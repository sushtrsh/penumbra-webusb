/* SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * Web Worker: runs wasm only. All USB and file-system calls are delegated.
 */
import init, { connect, flash_partition, flash_rsc, flash_scatter, get_active_slot, get_storage_info, inspect_scatter, list_partitions, read_all_partitions, read_partition, reboot, set_active_slot, shutdown, write_all_partitions, type InitOutput } from '../../pkg/penumbra_web.js';
import { configure, setProgressHandler } from './penumbra_usb.js';
import type { SharedBridge } from './usb-bridge.js';
import * as usbImports from './penumbra_usb.js';

let bridge: SharedBridge;
let ready = false;
const extraImports = { penumbra_usb: usbImports };

self.onmessage = async (event: MessageEvent) => {
    const msg = event.data as {
        type: string;
        name?: string;
        size?: number;
        daData?: Uint8Array;
        preloaderData?: Uint8Array;
        authData?: Uint8Array;
        resumeInfo?: unknown;
        xml?: string;
        fileSizes?: Record<string, number>;
        skip?: string[];
        ignoreMissing?: boolean;
        mode?: string;
        slot?: string;
        storageType?: string;
    };

    if (msg.type === 'init') {
        bridge = (event.data as { bridge: SharedBridge }).bridge;
        try {
            self.postMessage({ type: 'debug', message: 'Worker: loading wasm module…' });
            const output: InitOutput = await init(extraImports as Parameters<typeof init>[0]);
            self.postMessage({ type: 'debug', message: 'Worker: wasm module loaded; configuring USB bridge…' });
            configure(bridge, output.memory);
            ready = true;
            self.postMessage({ type: 'ready' });
        } catch (e) {
            self.postMessage({ type: 'error', error: String(e) });
        }
        return;
    }

    if (!ready) {
        self.postMessage({ type: 'error', error: 'Wasm not ready' });
        return;
    }

    try {
        if (msg.type === 'connect') {
            const info = connect(
                null,
                null,
                msg.daData ?? null,
                msg.preloaderData ?? null,
                msg.authData ?? null,
                msg.resumeInfo ?? null,
            );
            self.postMessage({ type: 'info', value: info });
        } else if (msg.type === 'partitions') {
            const parts = list_partitions();
            self.postMessage({ type: 'partitions', value: parts });
        } else if (msg.type === 'read-all') {
            setProgressHandler((read, total) => self.postMessage({ type: 'progress', read, total }));
            const summary = read_all_partitions(msg.skip ?? []);
            setProgressHandler(() => {});
            self.postMessage({ type: 'read-all-complete', value: summary });
        } else if (msg.type === 'write-all') {
            setProgressHandler((written, total) => self.postMessage({ type: 'progress', read: written, total }));
            const summary = write_all_partitions(msg.fileSizes ?? {}, Boolean(msg.ignoreMissing));
            setProgressHandler(() => {});
            self.postMessage({ type: 'write-all-complete', value: summary });
        } else if (msg.type === 'get-active-slot') {
            self.postMessage({ type: 'active-slot', value: get_active_slot() });
        } else if (msg.type === 'set-active-slot' && msg.slot) {
            self.postMessage({ type: 'active-slot-set', value: set_active_slot(msg.slot) });
        } else if (msg.type === 'storage-info') {
            self.postMessage({ type: 'storage-info', value: get_storage_info() });
        } else if (msg.type === 'shutdown') {
            self.postMessage({ type: 'debug', message: 'Worker: calling shutdown()' });
            shutdown();
            self.postMessage({ type: 'debug', message: 'Worker: shutdown() returned successfully' });
            self.postMessage({ type: 'device-command-complete', command: 'shutdown' });
        } else if (msg.type === 'reboot' && msg.mode) {
            self.postMessage({ type: 'debug', message: `Worker: calling reboot(${msg.mode})` });
            reboot(msg.mode);
            self.postMessage({ type: 'debug', message: `Worker: reboot(${msg.mode}) returned successfully` });
            if (msg.mode === 'fastboot') {
                self.postMessage({ type: 'debug', message: 'Worker: triggering reboot(normal) after fastboot command' });
                reboot('normal');
                self.postMessage({ type: 'debug', message: 'Worker: reboot(normal) returned successfully' });
            }
            self.postMessage({ type: 'device-command-complete', command: `reboot:${msg.mode}` });
        } else if (msg.type === 'read-partition' && msg.name) {
            setProgressHandler((read, total) => self.postMessage({ type: 'progress', read, total }));
            read_partition(msg.name);
            setProgressHandler(() => {});
            self.postMessage({ type: 'read-complete', name: msg.name });
        } else if (msg.type === 'inspect-scatter' && msg.xml) {
            self.postMessage({ type: 'scatter', value: inspect_scatter(msg.xml) });
        } else if (msg.type === 'flash-scatter' && msg.xml) {
            setProgressHandler((written, total) => self.postMessage({ type: 'progress', read: written, total }));
            flash_scatter(msg.xml, msg.fileSizes ?? {});
            setProgressHandler(() => {});
            self.postMessage({ type: 'flash-scatter-complete' });
        } else if (msg.type === 'flash-partition' && msg.name && typeof msg.size === 'number') {
            setProgressHandler((written, total) => self.postMessage({ type: 'progress', read: written, total }));
            flash_partition(msg.name, BigInt(msg.size));
            setProgressHandler(() => {});
            self.postMessage({ type: 'flash-complete', name: msg.name });
        } else if (msg.type === 'flash-rsc' && msg.name && typeof msg.size === 'number') {
            setProgressHandler((written, total) => self.postMessage({ type: 'progress', read: written, total }));
            flash_rsc(msg.name, BigInt(msg.size));
            setProgressHandler(() => {});
            self.postMessage({ type: 'flash-rsc-complete', name: msg.name });
        }
    } catch (e) {
        setProgressHandler(() => {});
        self.postMessage({ type: 'error', error: String(e) });
    }
};
