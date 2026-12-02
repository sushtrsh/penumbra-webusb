/* tslint:disable */
/* eslint-disable */

export function connect(vid?: number | null, pid?: number | null, da_data?: Uint8Array | null, preloader_data?: Uint8Array | null, auth_data?: Uint8Array | null, resume_info?: any | null): any;

export function flash_partition(name: string, size: bigint): void;

/**
 * RSC flash (XFlash V5 only). The UI shows this control only when the loaded
 * DA is detected as XFlash V5, but the protocol guard here is authoritative:
 * any other protocol is rejected with WrongProtocolVersion.
 */
export function flash_rsc(name: string, size: bigint): void;

export function flash_scatter(xml: string, file_sizes: any): void;

export function get_active_slot(): any;

export function get_storage_info(): any;

export function inspect_scatter(xml: string): any;

export function list_partitions(): any;

export function read_all_partitions(skip: any): any;

export function read_partition(name: string): void;

export function reboot(mode: string): void;

export function set_active_slot(slot: string): any;

export function shutdown(): void;

export function source_url(): string;

export function start(): void;

export function write_all_partitions(file_sizes: any, ignore_missing: boolean): any;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly connect: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly flash_partition: (a: number, b: number, c: number, d: bigint) => void;
    readonly flash_rsc: (a: number, b: number, c: number, d: bigint) => void;
    readonly flash_scatter: (a: number, b: number, c: number, d: number) => void;
    readonly get_active_slot: (a: number) => void;
    readonly get_storage_info: (a: number) => void;
    readonly inspect_scatter: (a: number, b: number, c: number) => void;
    readonly list_partitions: (a: number) => void;
    readonly read_all_partitions: (a: number, b: number) => void;
    readonly read_partition: (a: number, b: number, c: number) => void;
    readonly reboot: (a: number, b: number, c: number) => void;
    readonly set_active_slot: (a: number, b: number, c: number) => void;
    readonly shutdown: (a: number) => void;
    readonly source_url: (a: number) => void;
    readonly write_all_partitions: (a: number, b: number, c: number) => void;
    readonly start: () => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
