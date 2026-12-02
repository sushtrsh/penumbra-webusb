/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * Main thread: owns USBDevice and all WebUSB calls.
 * Worker only runs wasm and Atomics.wait.
 * SharedArrayBuffer is sent via postMessage without a transfer list.
 */
import '../ui.css';
import { createSharedBridge, classifyConnection, type SharedBridge } from './usb-bridge.js';
import { closeDevice, resetDevice, setDevice, execute, setFileWriter, setFileReader, setFileSelector, setUsbLogger } from './usb-dispatch.js';
import { confirmAction, copyLogText, setActivity, setDeviceBadge, setTransport, setUiStatus } from './ui-presentation.js';
import { filterScatterXml } from './scatter-filter.js';

let fileWriter: FileSystemWritableFileStream | undefined;
let currentPartitionSize = 0;

const log = document.querySelector<HTMLPreElement>('#log')!;
const connectBtn = document.querySelector<HTMLButtonElement>('#connect')!;
const loadPartitionsBtn = document.querySelector<HTMLButtonElement>('#load-partitions')!;
const deviceActionSelect = document.querySelector<HTMLSelectElement>('#device-action')!;
const executeDeviceActionBtn = document.querySelector<HTMLButtonElement>('#execute-device-action')!;
const getActiveSlotBtn = document.querySelector<HTMLButtonElement>('#get-active-slot')!;
const storageInfoBtn = document.querySelector<HTMLButtonElement>('#storage-info')!;
const exportPgptBtn = document.querySelector<HTMLButtonElement>('#export-pgpt')!;
const bootSlotSelect = document.querySelector<HTMLSelectElement>('#boot-slot')!;
const setActiveSlotBtn = document.querySelector<HTMLButtonElement>('#set-active-slot')!;
const daFileInput = document.querySelector<HTMLInputElement>('#da-file')!;
const preloaderFileInput = document.querySelector<HTMLInputElement>('#preloader-file')!;
const authFileInput = document.querySelector<HTMLInputElement>('#auth-file')!;
const connectHint = document.querySelector<HTMLElement>('#connect-hint')!;
const deviceControls = document.querySelector<HTMLElement>('#device-controls')!;
type FileTileKey = 'da' | 'preloader' | 'auth';
interface FileTileRefs { tile: HTMLElement; name: HTMLElement; clear: HTMLButtonElement; input: HTMLInputElement; }
const fileTiles: Record<FileTileKey, FileTileRefs> = {
    da: { tile: document.querySelector<HTMLElement>('[data-file-tile="da"]')!, name: document.querySelector<HTMLElement>('[data-file-tile="da"] .file-tile-name')!, clear: document.querySelector<HTMLButtonElement>('[data-clear-file="da"]')!, input: daFileInput },
    preloader: { tile: document.querySelector<HTMLElement>('[data-file-tile="preloader"]')!, name: document.querySelector<HTMLElement>('[data-file-tile="preloader"] .file-tile-name')!, clear: document.querySelector<HTMLButtonElement>('[data-clear-file="preloader"]')!, input: preloaderFileInput },
    auth: { tile: document.querySelector<HTMLElement>('[data-file-tile="auth"]')!, name: document.querySelector<HTMLElement>('[data-file-tile="auth"] .file-tile-name')!, clear: document.querySelector<HTMLButtonElement>('[data-clear-file="auth"]')!, input: authFileInput },
};
let cachedPreloaderData: Uint8Array | undefined;
let cachedAuthData: Uint8Array | undefined;
const progressWrap = document.querySelector<HTMLDivElement>('#progress-wrap')!;
const progressBar = document.querySelector<HTMLProgressElement>('#progress-bar')!;
const progressText = document.querySelector<HTMLSpanElement>('#progress-text')!;
const cancelTransferBtn = document.querySelector<HTMLButtonElement>('#cancel-transfer')!;
const downloadLink = document.querySelector<HTMLAnchorElement>('#download-link')!;
const partitionsSection = document.querySelector<HTMLElement>('#partitions-section')!;
const partitionsBody = document.querySelector<HTMLTableSectionElement>('#partitions-body')!;
const partitionCount = document.querySelector<HTMLElement>('#partition-count')!;
const partitionsSummary = document.querySelector<HTMLElement>('#partitions-summary')!;
const scatterXmlInput = document.querySelector<HTMLInputElement>('#scatter-xml')!;
const scatterImagesInput = document.querySelector<HTMLInputElement>('#scatter-images')!;
const scatterDirInput = document.querySelector<HTMLInputElement>('#scatter-dir')!;
const scatterDirLabel = document.querySelector<HTMLLabelElement>('#scatter-dir-label')!;
const scatterFilesStatus = document.querySelector<HTMLElement>('#scatter-files-status')!;
if (!('webkitdirectory' in HTMLInputElement.prototype)) {
    scatterDirInput.hidden = true;
    scatterDirLabel.hidden = true;
}
const flashScatterBtn = document.querySelector<HTMLButtonElement>('#flash-scatter')!;
const scatterCard = document.querySelector<HTMLDetailsElement>('#scatter-card')!;
const scatterPreview = document.querySelector<HTMLDivElement>('#scatter-preview')!;
const rscPanel = document.querySelector<HTMLDetailsElement>('#rsc-panel')!;
const rscPartitionSelect = document.querySelector<HTMLSelectElement>('#rsc-partition')!;
const rscFileInput = document.querySelector<HTMLInputElement>('#rsc-file')!;
const flashRscBtn = document.querySelector<HTMLButtonElement>('#flash-rsc')!;
const scatterBody = document.querySelector<HTMLTableSectionElement>('#scatter-body')!;
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
let bridge: SharedBridge | undefined;
let workerReady = false;
let deviceConnected = false;
let connectionBusy = false;
let readbackBusy = false;
let flashBusy = false;
let transferCancelled = false;
/** One-shot guard: a partition load that returns an empty table triggers a
 *  single fresh-handshake retry so an unrecovered device cannot loop. */
let partitionRetryDone = false;
/** Set when a retry connect must load partitions as soon as it reports ready. */
let pendingPartitionsAfterConnect = false;
/** True while the auto-reconnect after a cancelled transfer is running. A USB
 *  disconnect event during this window must not clear the saved DA session or
 *  start a competing reconnect loop. */
let cancelRecovery = false;
let cachedDaData: Uint8Array | undefined;
let reconnectGeneration = 0;
let resumedDaSession = false;
/** Cleared while the browser cannot support WebUSB / SharedArrayBuffer. */
let connectAllowed = true;
/** Last Download Agent restored from IndexedDB (no File object is available). */
let restoredDa: { name: string; size: number; data: Uint8Array } | undefined;

interface SavedDeviceSession {
    storage_type?: string;
    hw_code: number;
    target_config: number;
    hw_subcode: number;
    hw_ver: number;
    sw_ver: number;
    soc_id: string;
    meid: string;
    da_mode: boolean;
}
const SESSION_STORAGE_KEY = 'penumbra.deviceSession';

function loadSavedSession(): SavedDeviceSession | undefined {
    try {
        const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
        if (!raw) return undefined;
        const parsed = JSON.parse(raw) as Partial<SavedDeviceSession>;
        if (typeof parsed.hw_code !== 'number' || parsed.hw_code === 0 || !parsed.da_mode) return undefined;
        return parsed as SavedDeviceSession;
    } catch {
        return undefined;
    }
}

function saveDeviceSession(summary: Partial<SavedDeviceSession>, daMode: boolean): void {
    try {
        if (typeof summary.hw_code !== 'number' || summary.hw_code === 0) return;
        const payload: SavedDeviceSession = {
            hw_code: summary.hw_code,
            target_config: summary.target_config ?? 0,
            hw_subcode: summary.hw_subcode ?? 0,
            hw_ver: summary.hw_ver ?? 0,
            sw_ver: summary.sw_ver ?? 0,
            soc_id: summary.soc_id ?? '',
            meid: summary.meid ?? '',
            da_mode: daMode,
        };
        window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload));
    } catch { /* ignore storage errors */ }
}

function markSavedSessionDaMode(): void {
    try {
        const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as SavedDeviceSession;
        if (!parsed.da_mode) {
            parsed.da_mode = true;
            window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(parsed));
        }
    } catch { /* ignore storage errors */ }
}

function clearSavedSession(): void {
    try {
        window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
}
let scatterXml: string | undefined;
let scatterEntries: ScatterEntry[] = [];
let selectedScatterFiles = new Set<string>();
/** Raw files chosen by the user (both file picker and folder picker). */
let scatterFilePool: File[] = [];
/** Filtered view of `scatterFilePool` indexed by the relative paths scatter
 *  may reference. The scatter file determines needed files, not extension. */
let scatterFiles = new Map<string, File>();
let knownPartitions = new Map<string, PartitionRow>();
let lastPartitions: PartitionRow[] = [];
/** "xflash-v5" | "xml-v6" | "v3-unsupported" — set from connect() summary. */
let daProtocol: string | undefined;

setFileSelector(async (path) => {
    const file = resolveScatterFile(path);
    if (!file) return false;
    let offset = 0;
    setFileReader(async (len) => {
        if (transferCancelled) throw new Error('Scatter flash cancelled by user');
        const chunk = new Uint8Array(await file.slice(offset, Math.min(file.size, offset + len)).arrayBuffer());
        offset += chunk.byteLength;
        return chunk;
    });
    return true;
});

interface PartitionRow { name: string; size: number; address: number; kind: string; }
interface ScatterEntry { name: string; file: string; size: number; download: boolean; storage_type: string; }
let activeStorageType = '';

/**
 * Resolve a scatter-referenced image path the same way the CLI/TUI do
 * (`app/src/helpers.rs` ScatterFiles::resolve): strip "./", "backup/" and
 * "out/" prefixes, then match the path relative to the selected folder or
 * fall back to a unique basename match. Any extension is accepted — the
 * scatter file itself decides which files are needed.
 */
function resolveScatterFile(path: string): File | undefined {
    let clean = path.trim().replace(/^[\\/]+/, '');
    if (clean.startsWith('./')) clean = clean.slice(2);
    if (clean.startsWith('backup/')) clean = clean.slice('backup/'.length);
    if (clean.startsWith('out/')) clean = clean.slice('out/'.length);
    const direct = scatterFiles.get(clean);
    if (direct) return direct;
    // Only use a basename fallback when it is unambiguous. Duplicate names
    // in different subfolders must not silently select the wrong image.
    const base = clean.split(/[\\/]/).pop() ?? clean;
    const matches = Array.from(scatterFiles.values()).filter((f) => f.name === base);
    return matches.length === 1 ? matches[0] : undefined;
}

function formatBytes(n: number): string {
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

const DA_DB = 'penumbra-web';
const DA_STORE = 'files';
const FILE_KEYS = Object.keys(fileTiles) as FileTileKey[];

function openDaDb(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DA_DB, 1);
        request.onupgradeneeded = () => { request.result.createObjectStore(DA_STORE); };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function writeFileToDb(key: FileTileKey, record: { name: string; size: number; data: Blob } | undefined): Promise<void> {
    try {
        const db = await openDaDb();
        await new Promise<void>((resolve, reject) => {
            const store = db.transaction(DA_STORE, 'readwrite').objectStore(DA_STORE);
            if (record) store.put(record, key);
            else store.delete(key);
            store.transaction.oncomplete = () => resolve();
            store.transaction.onerror = () => reject(store.transaction.error);
        });
        db.close();
    } catch { /* IndexedDB is optional; a failure only means re-picking the file. */ }
}

function saveFileToDb(key: FileTileKey, file: File): void {
    void writeFileToDb(key, { name: file.name, size: file.size, data: file });
}

function deleteFileFromDb(key: FileTileKey): void {
    void writeFileToDb(key, undefined);
}

async function applyRestoredFile(key: FileTileKey, record: { name: string; size: number; data: Blob }): Promise<void> {
    const bytes = new Uint8Array(await record.data.arrayBuffer());
    updateFileTile(key, new File([record.data], record.name));
    if (key === 'da') {
        restoredDa = { name: record.name, size: record.size, data: bytes };
        cachedDaData = bytes;
        syncConnectEnabled();
        updateRscControls();
        append(`Restored Download Agent from this browser: ${record.name} (${formatBytes(record.size)}).`);
    } else if (key === 'preloader') {
        cachedPreloaderData = bytes;
        append(`Restored preloader from this browser: ${record.name} (${formatBytes(record.size)}).`);
    } else {
        cachedAuthData = bytes;
        append(`Restored authentication file from this browser: ${record.name} (${formatBytes(record.size)}).`);
    }
}

/** Restore DA, preloader and auth saved in this browser so files need not be re-picked. */
async function restoreFilesFromDb(): Promise<void> {
    try {
        const db = await openDaDb();
        const getRecord = (key: string) => new Promise<{ name: string; size: number; data: Blob } | undefined>((resolve, reject) => {
            const get = db.transaction(DA_STORE).objectStore(DA_STORE).get(key);
            get.onsuccess = () => resolve(get.result as { name: string; size: number; data: Blob } | undefined);
            get.onerror = () => reject(get.error);
        });
        const records = await Promise.all(FILE_KEYS.map((key) => getRecord(key)));
        db.close();
        for (const [index, record] of records.entries()) {
            if (record?.data) await applyRestoredFile(FILE_KEYS[index], record);
        }
    } catch { /* IndexedDB is optional */ }
}

function updateFileTile(key: FileTileKey, file?: File): void {
    const refs = fileTiles[key];
    refs.tile.classList.toggle('has-file', Boolean(file));
    refs.name.textContent = file ? `${file.name} · ${formatBytes(file.size)}` : (refs.name.dataset.empty ?? 'No file selected');
    refs.clear.hidden = !file;
}

function clearFileTile(key: FileTileKey): void {
    fileTiles[key].input.value = '';
    updateFileTile(key);
    if (key === 'da') { cachedDaData = undefined; restoredDa = undefined; daProtocol = undefined; deleteFileFromDb(key); }
    if (key === 'preloader') { cachedPreloaderData = undefined; deleteFileFromDb(key); }
    if (key === 'auth') { cachedAuthData = undefined; deleteFileFromDb(key); }
    syncConnectEnabled();
    updateRscControls();
}

/** Connect stays disabled until a DA is available and the runtime supports WebUSB. */
function syncConnectEnabled(): void {
    const hasDa = Boolean(cachedDaData?.byteLength) || Boolean(daFileInput.files?.[0]);
    connectBtn.disabled = connectionBusy || !connectAllowed || !hasDa;
    // Explain the disabled Connect button only when it is disabled for a missing DA.
    connectHint.hidden = hasDa;
    syncLoadPartitionsEnabled();
}

/** Load partitions is only usable while a device is connected and no transfer runs. */
function syncLoadPartitionsEnabled(): void {
    loadPartitionsBtn.disabled = !deviceConnected || connectionBusy || readbackBusy || flashBusy;
}

function setDeviceControlsVisible(visible: boolean): void {
    deviceControls.hidden = !visible;
    scatterCard.classList.toggle('is-locked', !visible);
    scatterCard.setAttribute('aria-disabled', String(!visible));
    if (!visible) scatterCard.open = false;
}

function renderPartitions(parts: PartitionRow[]): void {
    lastPartitions = parts;
    knownPartitions = new Map(parts.map((p) => [p.name, p]));
    partitionCount.textContent = String(parts.length);
    partitionsSummary.textContent = `${parts.length} partitions detected · ready for readback and confirmed flashing`;
    exportPgptBtn.disabled = parts.length === 0;
    renderScatter(scatterEntries);
    partitionsBody.replaceChildren();
    for (const p of parts) {
        const tr = document.createElement('tr');
        const tdName = document.createElement('td');
        const nameLine = document.createElement('div');
        nameLine.textContent = p.name;
        const metaLine = document.createElement('div');
        metaLine.className = 'part-meta';
        metaLine.textContent = `0x${(p.address ?? 0).toString(16).toUpperCase().padStart(8, '0')} · ${p.kind}`;
        tdName.append(nameLine, metaLine);
        const tdSize = document.createElement('td');
        tdSize.textContent = formatBytes(p.size);
        const tdAction = document.createElement('td');
        const actionWrap = document.createElement('div');
        actionWrap.className = 'partition-actions';
        const readBtn = document.createElement('button');
        readBtn.textContent = 'Readback';
        readBtn.onclick = () => startReadback(p);
        const flashBtn = document.createElement('button');
        flashBtn.className = 'danger';
        flashBtn.textContent = 'Flash';
        flashBtn.onclick = () => startFlash(p);
        actionWrap.append(readBtn, flashBtn);
        tdAction.append(actionWrap);
        tr.append(tdName, tdSize, tdAction);
        partitionsBody.appendChild(tr);
    }
    partitionsSection.hidden = false;
    renderRscOptions(parts);
}

/** Fills the RSC partition list; the panel itself is gated on DA protocol. */
function renderRscOptions(parts: PartitionRow[]): void {
    const previous = rscPartitionSelect.value;
    rscPartitionSelect.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Select a partition';
    rscPartitionSelect.appendChild(placeholder);
    for (const part of parts) {
        const option = document.createElement('option');
        option.value = part.name;
        option.textContent = part.name;
        rscPartitionSelect.appendChild(option);
    }
    if (parts.some((part) => part.name === previous)) rscPartitionSelect.value = previous;
    rscPartitionSelect.disabled = parts.length === 0;
    updateRscControls();
}

function updateRscControls(): void {
    const rscSupported = daProtocol === 'xflash-v5';
    rscPanel.hidden = !rscSupported;
    if (!rscSupported) return;
    const enabled = deviceConnected && rscPartitionSelect.value !== '' && !readbackBusy && !flashBusy;
    flashRscBtn.disabled = !enabled;
    rscFileInput.disabled = !deviceConnected || rscPartitionSelect.value === '' || flashBusy;
}

function filesChanged(): void {
    scatterFilePool = [
        ...Array.from(scatterImagesInput.files ?? []),
        ...Array.from(scatterDirInput.files ?? []),
    ];
    scatterFiles.clear();
    for (const file of scatterFilePool) {
        // Directory pickers include the selected root folder in
        // webkitRelativePath (for example firmware/vendor_boot.img), while a
        // scatter normally references vendor_boot.img. Index both the full
        // path and the path without its folder root so resolution works.
        // Keep the first file for an exact path; basename fallback below still
        // rejects genuinely ambiguous duplicate files.
        const relative = file.webkitRelativePath || file.name;
        const parts = relative.split(/[\\/]/).filter(Boolean);
        const normalized = parts.length > 1 ? parts.slice(1).join('/') : relative;
        scatterFiles.set(normalized, file);
        scatterFiles.set(relative, file);
    }
    scatterFilesStatus.textContent = scatterFilePool.length === 0
        ? 'No scatter files selected.'
        : `${scatterFiles.size} file${scatterFiles.size === 1 ? '' : 's'} selected and ready.`;
    if (scatterXmlInput.files?.[0]) {
        void scatterXmlInput.files[0].text().then((text) => {
            scatterXml = text;
            worker.postMessage({ type: 'inspect-scatter', xml: text });
        }).catch((e) => append(`Error reading scatter XML: ${e}`));
    }
}
function resolveScatterImage(entry: ScatterEntry): File | undefined {
    const direct = resolveScatterFile(entry.file);
    if (direct) return direct;
    const counterpart = entry.name.endsWith('_b')
        ? entriesByPartitionName.get(entry.name.slice(0, -2) + '_a')
        : undefined;
    return counterpart ? resolveScatterFile(counterpart.file) : undefined;
}

const entriesByPartitionName = new Map<string, ScatterEntry>();

function renderScatter(entries: ScatterEntry[]): void {
    scatterEntries = entries;
    const storageEntries = activeStorageType
        ? entries.filter((e) => e.storage_type === activeStorageType)
        : entries;
    entriesByPartitionName.clear();
    for (const entry of storageEntries) entriesByPartitionName.set(entry.name, entry);
    scatterBody.replaceChildren();
    let anySelectedReady = false;
    const downloadableEntries = storageEntries.filter((e) => e.download || resolveScatterImage(e));
    const partitionCounts = new Map<string, number>();
    for (const entry of downloadableEntries) {
        partitionCounts.set(entry.name, (partitionCounts.get(entry.name) ?? 0) + 1);
    }
    for (const entry of downloadableEntries) {
        const file = resolveScatterImage(entry);
        const duplicateCount = partitionCounts.get(entry.name) ?? 1;
        const tr = document.createElement('tr');
        const selectCell = document.createElement('td');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selectedScatterFiles.has(entry.name);
        checkbox.disabled = !file || file.size === 0;
        checkbox.setAttribute('aria-label', `Flash ${entry.name}`);
        checkbox.dataset.scatterFile = entry.file;
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) selectedScatterFiles.add(entry.name);
            else selectedScatterFiles.delete(entry.name);
            renderScatter(scatterEntries);
        });
        selectCell.appendChild(checkbox);
        selectCell.dataset.label = 'Flash';
        tr.appendChild(selectCell);
        const columns: [string, string][] = [
            ['Partition', duplicateCount > 1 ? `${entry.name} (duplicate ${duplicateCount} scatter entries)` : entry.name],
            ['Scatter File', entry.file === 'NONE' && file ? `${file.name} (shared from A slot)` : entry.file],
            ['Scatter Size', formatBytes(entry.size)],
            ['Local Image', file ? `${file.name} (${formatBytes(file.size)})` : 'Missing'],
        ];
        for (const [label, text] of columns) {
            const td = document.createElement('td');
            td.dataset.label = label;
            td.textContent = text;
            tr.appendChild(td);
        }
        const status = document.createElement('td');
        status.dataset.label = 'Status';
        const okay = !!file && file.size > 0;
        status.textContent = !file ? 'Select matching local image' : file.size === 0 ? 'Image is empty' : 'Ready';
        tr.appendChild(status); scatterBody.appendChild(tr);
        if (selectedScatterFiles.has(entry.name) && okay) anySelectedReady = true;
    }
    scatterPreview.hidden = entries.length === 0;
    flashScatterBtn.disabled = !deviceConnected || !anySelectedReady || flashBusy || readbackBusy;
    if (scatterFilePool.length > 0) {
        const downloadEntries = storageEntries.filter((e) => e.download);
        const wanted = downloadEntries.length;
        const matched = downloadEntries.filter((e) => Boolean(resolveScatterFile(e.file))).length;
        // Count pool files actually referenced; a file shared by several
        // partitions (e.g. one boot.img for boot_a and boot_b) counts once.
        const referenced = scatterFilePool.filter((poolFile) =>
            downloadEntries.some((e) => resolveScatterFile(e.file) === poolFile)
        ).length;
        const extra = scatterFilePool.length - referenced;
        scatterFilesStatus.textContent = wanted === 0
            ? 'No downloadable files referenced by this scatter file.'
            : `${matched}/${wanted} scatter files matched${extra > 0 ? ` · ${extra} other selected file${extra === 1 ? '' : 's'} not referenced` : ''}.`;
    }
}
function setPartitionButtonsDisabled(disabled: boolean): void {
    partitionsBody.querySelectorAll<HTMLButtonElement>('button').forEach((btn) => {
        btn.disabled = disabled;
    });
}

function pickImageFile(): Promise<File | undefined> {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.img,.bin,*/*';
        let settled = false;
        const finish = (file: File | undefined) => {
            if (settled) return;
            settled = true;
            resolve(file);
        };
        input.onchange = () => finish(input.files?.[0]);
        input.oncancel = () => finish(undefined);
        input.click();
    });
}

/**
 * Fallback sink for browsers without the File System Access API (Chrome Android
 * has no showSaveFilePicker). Chunks are buffered in memory and handed to a
 * normal browser download when readback completes.
 */
let downloadSink: { name: string; chunks: ArrayBuffer[]; bytes: number } | undefined;

let downloadUrl: string | undefined;

function toggleDownloadLink(hide: boolean): void {
    if (hide) {
        if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = undefined; }
        downloadLink.hidden = true;
        downloadLink.removeAttribute('href');
        downloadLink.download = '';
        downloadLink.textContent = 'Save readback';
    } else {
        downloadLink.hidden = false;
    }
}
function triggerDownload(name: string, chunks: ArrayBuffer[], bytes: number): void {
    const blob = new Blob(chunks, { type: 'application/octet-stream' });
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(blob);
    downloadLink.href = downloadUrl;
    downloadLink.download = name;
    downloadLink.textContent = `Save ${name} (${formatBytes(bytes)})`;
    downloadLink.hidden = false;
    append(`Readback is ready. Tap 'Save ${name}' above to download it.`);
}

async function startReadback(part: PartitionRow): Promise<void> {
    if (readbackBusy || flashBusy) {
        return;
    }
    toggleDownloadLink(true);
    readbackBusy = true;
    setActivity(true);
    setUiStatus('working', `Preparing readback of ${part.name}…`);
    setPartitionButtonsDisabled(true);
    let localWriter: FileSystemWritableFileStream | undefined;
    try {
        if ('showSaveFilePicker' in window) {
            const picker = window as unknown as { showSaveFilePicker(opts: { suggestedName: string }): Promise<FileSystemFileHandle> };
            const handle = await picker.showSaveFilePicker({ suggestedName: `${part.name}.bin` });
            localWriter = await handle.createWritable();
            fileWriter = localWriter;
            setFileWriter(async (chunk) => {
                if (transferCancelled) throw new Error('Readback cancelled by user');
                await fileWriter!.write(chunk.slice().buffer);
            });
        } else {
            // No streaming-to-disk API here; buffer chunks and download a Blob.
            downloadSink = { name: `${part.name}.bin`, chunks: [], bytes: 0 };
            append('Save file picker is unavailable in this browser; readback will download a file instead.');
            if (part.size > 1024 ** 3) {
                append(`Warning: '${part.name}' is ${formatBytes(part.size)}; the browser must hold it in memory before downloading.`);
            }
            setFileWriter(async (chunk) => {
                if (transferCancelled) throw new Error('Readback cancelled by user');
                const copy = new Uint8Array(chunk.byteLength);
                copy.set(chunk);
                downloadSink!.chunks.push(copy.buffer);
                downloadSink!.bytes += copy.byteLength;
            });
        }
        currentPartitionSize = part.size;
        transferCancelled = false;
        progressBar.value = 0;
        progressText.textContent = `0% (${part.name})`;
        progressWrap.hidden = false;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = true;
        append(`Reading partition '${part.name}' (${formatBytes(part.size)})…`);
        worker.postMessage({ type: 'read-partition', name: part.name });
    } catch (e) {
        readbackBusy = false;
        transferCancelled = false;
        downloadSink = undefined;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        if (e instanceof Error && e.name === 'AbortError') {
            append(`Save dialog cancelled for '${part.name}'; readback was not started.`);
        } else {
            append(`Error starting readback: ${e}`);
        }
        if (localWriter) {
            await localWriter.abort().catch(() => {});
            if (fileWriter === localWriter) {
                fileWriter = undefined;
                setFileWriter(undefined);
            }
        }
    }
}

async function startFlash(part: PartitionRow): Promise<void> {
    if (readbackBusy || flashBusy) {
        return;
    }
    flashBusy = true;
    setActivity(true);
    setUiStatus('working', `Preparing flash of ${part.name}…`);
    setPartitionButtonsDisabled(true);
    let started = false;
    try {
        const file = await pickImageFile();
        if (!file) {
            append(`Image selection cancelled for '${part.name}'; flash was not started.`);
            return;
        }
        if (file.size === 0) {
            append(`Error: selected image '${file.name}' is empty.`);
            return;
        }
        if (file.size > part.size) {
            append(`Error: image '${file.name}' (${formatBytes(file.size)}, ${file.size} bytes) exceeds partition '${part.name}' size (${formatBytes(part.size)}, ${part.size} bytes).`);
            return;
        }
        const confirmed = window.confirm(
            `Flash partition '${part.name}'?\n\n` +
            `Target partition: ${part.name} (${formatBytes(part.size)}, ${part.size} bytes)\n` +
            `Image file: ${file.name}\n` +
            `Image size: ${formatBytes(file.size)} (${file.size} bytes)\n\n` +
            `This will overwrite '${part.name}' on the connected device.`
        );
        if (!confirmed) {
            append(`Flash cancelled for '${part.name}'; no data was written.`);
            return;
        }
        currentPartitionSize = file.size;
        transferCancelled = false;
        progressBar.value = 0;
        progressText.textContent = `0% (${part.name})`;
        progressWrap.hidden = false;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = true;
        let offset = 0;
        setFileReader(async (len) => {
            if (transferCancelled) throw new Error('Flash cancelled by user');
            if (offset >= file.size) return new Uint8Array(0);
            const end = Math.min(file.size, offset + len);
            const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
            offset += buf.byteLength;
            return buf;
        });
        started = true;
        append(`Flashing '${file.name}' (${formatBytes(file.size)}) to partition '${part.name}'…`);
        worker.postMessage({ type: 'flash-partition', name: part.name, size: file.size });
    } finally {
        if (!started) {
            flashBusy = false;
            setActivity(false);
            setUiStatus(deviceConnected ? 'connected' : 'disconnected', deviceConnected ? 'Connected; no data was written.' : 'No device connected yet.');
            transferCancelled = false;
            cancelTransferBtn.hidden = true;
            cancelTransferBtn.disabled = false;
            setPartitionButtonsDisabled(false);
            setFileReader(undefined);
        }
    }
}

function describeError(value: unknown): string {
    if (value instanceof Error) return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ''}`;
    return String(value);
}

function formatTimestamp(d = new Date()): string {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
}

/** Expands or collapses the log panel without touching the module-level button ref
 *  (this may run during startup, before the toggle button const is initialised). */
function setLogExpanded(expanded: boolean): void {
    log.classList.toggle('is-expanded', expanded);
    const btn = document.querySelector<HTMLButtonElement>('#toggle-log');
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(expanded));
    btn.textContent = expanded ? 'Collapse' : 'Expand';
}

type LogLevel = 'info' | 'warn' | 'error';

function classifyLogLevel(text: string): LogLevel {
    if (/error|gagal|failed|failure/i.test(text)) return 'error';
    if (/warn|warning|peringatan/i.test(text)) return 'warn';
    return 'info';
}

function append(value: unknown): void {
    const text = String(value);
    const level = classifyLogLevel(text);
    const line = document.createElement('span');
    line.className = `log-line log-${level}`;
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = `[${formatTimestamp()}]`;
    const message = document.createElement('span');
    message.className = 'log-message';
    message.textContent = ` ${text}`;
    line.append(time, message);
    log.append(line, '\n');
    log.scrollTop = log.scrollHeight;
    // Surface failures immediately instead of leaving them hidden in a 2-line box.
    if (level === 'error') setLogExpanded(true);
}

function reportFailure(stage: string, error: unknown): void {
    append(`ERROR [${stage}] ${describeError(error)}`);
    setActivity(false);
    setUiStatus('failed', `Failed at ${stage}. Check the activity log.`);
}

// Runtime capability details stay out of the user-facing activity log.
window.addEventListener('error', (event) => reportFailure('window', event.error ?? event.message));
window.addEventListener('unhandledrejection', (event) => reportFailure('unhandled promise', event.reason));
worker.addEventListener('error', (event) => reportFailure('worker runtime', event.message));
worker.addEventListener('messageerror', () => append('ERROR [worker messaging] Could not deserialize a worker message.'));
setUsbLogger((message) => append(message));

scatterXmlInput.addEventListener('change', filesChanged);
scatterImagesInput.addEventListener('change', filesChanged);
scatterDirInput.addEventListener('change', filesChanged);

for (const [key, refs] of Object.entries(fileTiles) as [FileTileKey, FileTileRefs][]) {
    refs.input.addEventListener('change', async () => {
        const file = refs.input.files?.[0];
        updateFileTile(key, file);
        if (key === 'da') {
            cachedDaData = file ? new Uint8Array(await file.arrayBuffer()) : undefined;
            restoredDa = undefined;
            daProtocol = undefined;
            if (file) saveFileToDb(key, file);
            else deleteFileFromDb(key);
            syncConnectEnabled();
            updateRscControls();
        } else if (key === 'preloader') {
            cachedPreloaderData = file ? new Uint8Array(await file.arrayBuffer()) : undefined;
            if (file) saveFileToDb(key, file);
            else deleteFileFromDb(key);
            if (file) append(`Preloader selected: ${file.name} (${formatBytes(file.size)}).`);
        } else {
            cachedAuthData = file ? new Uint8Array(await file.arrayBuffer()) : undefined;
            if (file) saveFileToDb(key, file);
            else deleteFileFromDb(key);
            if (file) append(`Authentication file selected: ${file.name} (${formatBytes(file.size)}).`);
        }
    });
    refs.clear.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        clearFileTile(key);
    });
}
void restoreFilesFromDb();

async function readOptionalFile(input: HTMLInputElement): Promise<Uint8Array | undefined> {
    const file = input.files?.[0];
    if (!file) return undefined;
    if (file.size === 0) throw new Error(`Selected file '${file.name}' is empty.`);
    return new Uint8Array(await file.arrayBuffer());
}


async function readConnectFiles(): Promise<{ daData: Uint8Array; preloaderData?: Uint8Array; authData?: Uint8Array }> {
    const daFile = daFileInput.files?.[0];
    const daData = cachedDaData ?? (daFile ? new Uint8Array(await daFile.arrayBuffer()) : undefined);
    if (!daData?.byteLength) throw new Error('Select a Download Agent file first.');
    if (preloaderFileInput.files?.[0]?.size === 0) throw new Error('The selected preloader file is empty.');
    if (authFileInput.files?.[0]?.size === 0) throw new Error('The selected authentication file is empty.');
    const preloaderData = cachedPreloaderData ?? (await readOptionalFile(preloaderFileInput));
    const authData = cachedAuthData ?? (await readOptionalFile(authFileInput));
    cachedDaData = daData;
    return { daData, preloaderData, authData };
}

function setDeviceControlsEnabled(enabled: boolean): void {
    syncLoadPartitionsEnabled();
    deviceActionSelect.disabled = !enabled;
    executeDeviceActionBtn.disabled = !enabled;
    getActiveSlotBtn.disabled = !enabled;
    storageInfoBtn.disabled = !enabled;
    exportPgptBtn.disabled = lastPartitions.length === 0;
    bootSlotSelect.disabled = !enabled;
    setActiveSlotBtn.disabled = !enabled;
    updateRscControls();
}

function isKnownDevice(d: USBDevice): boolean {
    return knownFilters().some((f) => f.vendorId === d.vendorId && f.productId === d.productId);
}

async function startDeviceConnect(d: USBDevice): Promise<void> {
    if (connectionBusy) return;
    connectionBusy = true;
    setActivity(true);
    setUiStatus('connecting', 'Opening device and running handshake…');
    setTransport('usb', 'working');
    connectBtn.disabled = true;
    loadPartitionsBtn.disabled = true;
    try {
        let files: { daData: Uint8Array; preloaderData?: Uint8Array; authData?: Uint8Array };
        try {
            files = await readConnectFiles();
        } catch (fileError) {
            append(`Connect cancelled: ${fileError instanceof Error ? fileError.message : String(fileError)}`);
            setUiStatus('failed', 'Select a DA file before connecting.');
            connectionBusy = false;
            setActivity(false);
            syncConnectEnabled();
            loadPartitionsBtn.disabled = true;
            return;
        }
        const { daData, preloaderData, authData } = files;
        const connType = classifyConnection(d.vendorId, d.productId);
        append(`Selected USB device: vid=0x${d.vendorId.toString(16).padStart(4, '0')} pid=0x${d.productId.toString(16).padStart(4, '0')} (${d.manufacturerName ?? 'unknown'} / ${d.productName ?? 'unknown'}), connType=${connType}`);
        // Do not open here. The wasm-side PortType::find_and_open() calls the
        // bridge OPEN command during Device::init(). Opening twice on Android
        // closes the WebUSB handle before the worker gets to use it.
        setDevice(d as unknown as Parameters<typeof setDevice>[0], connType);
        const savedSession = loadSavedSession();
        resumedDaSession = Boolean(savedSession);
        if (savedSession) {
            append(`Resuming DA session from saved state (hw_code=0x${savedSession.hw_code.toString(16)})…`);
        } else {
            append('Initializing device...');
        }
        if (preloaderData?.byteLength) append(`Using preloader file (${formatBytes(preloaderData.byteLength)}).`);
        if (authData?.byteLength) append(`Using authentication file (${formatBytes(authData.byteLength)}).`);
        worker.postMessage({ type: 'connect', daData, preloaderData, authData, resumeInfo: savedSession });
    } catch (e) {
        connectionBusy = false;
        syncConnectEnabled();
        throw e;
    }
}

async function autoReconnectAfterCancel(): Promise<void> {
    try {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            const permitted = await navigator.usb.getDevices();
            const match = permitted.find(isKnownDevice);
            if (match) {
                append('Previously permitted device found; reconnecting with the saved DA session...');
                pendingPartitionsAfterConnect = true;
                await startDeviceConnect(match);
                // The device reappeared in getDevices(), so the reset-induced
                // disconnect window is over; normal disconnect handling resumes.
                cancelRecovery = false;
                return;
            }
            await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
        cancelRecovery = false;
        setActivity(false);
        setUiStatus('disconnected', 'No permitted device found; press Connect to select the device again.');
        append('Automatic reconnect timed out; press Connect to select the device.');
    } catch (e) {
        cancelRecovery = false;
        reportFailure('auto-reconnect after cancel', e);
    }
}

async function reconnectAfterEnumeration(): Promise<void> {
    const generation = ++reconnectGeneration;
    const deadline = Date.now() + 30_000;
    let lastDeviceSnapshot = '';
    append('Waiting for the device to reappear after re-enumeration (up to 30 seconds)…');
    while (Date.now() < deadline && generation === reconnectGeneration) {
        const permitted = await (navigator as Navigator & { usb: { getDevices(): Promise<Array<{ vendorId: number; productId: number }> > } }).usb.getDevices();
        const snapshot = permitted.map((device) => `0x${device.vendorId.toString(16).padStart(4, '0')}:0x${device.productId.toString(16).padStart(4, '0')}`).join(', ') || '(none)';
        if (snapshot !== lastDeviceSnapshot) {
            append(`WebUSB permitted devices: ${snapshot}`);
            lastDeviceSnapshot = snapshot;
        }
        const match = permitted.find((device) => knownFilters().some((filter) => filter.vendorId === device.vendorId && filter.productId === device.productId));
        if (match) {
            append(`Device found again: vid=0x${match.vendorId.toString(16).padStart(4, '0')} pid=0x${match.productId.toString(16).padStart(4, '0')}`);
            await startDeviceConnect(match as Parameters<typeof startDeviceConnect>[0]);
            return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 500));
    }
    if (generation === reconnectGeneration) {
        setUiStatus('disconnected', 'The device did not reappear. Press Connect to select it again.');
        append('Re-enumeration timed out after 30 seconds; manual reconnection is required.');
    }
}

if ('usb' in navigator) {
    navigator.usb.addEventListener('connect', (event) => {
        const d = event.device;
        append(`USB event [connect]: vid=0x${d.vendorId.toString(16).padStart(4, '0')} pid=0x${d.productId.toString(16).padStart(4, '0')}`);
        if (workerReady && !connectionBusy && !deviceConnected && isKnownDevice(d)) {
            append('Auto-connecting permitted device after re-enumeration…');
            void startDeviceConnect(d).catch((e) => reportFailure('auto-connect', e));
        }
    });
    navigator.usb.addEventListener('disconnect', (event) => {
        const d = event.device;
        reconnectGeneration++;
        if (cancelRecovery) {
            append(`USB event [disconnect during cancel recovery]: vid=0x${d.vendorId.toString(16).padStart(4, '0')} pid=0x${d.productId.toString(16).padStart(4, '0')} opened=${d.opened}`);
            return;
        }
        deviceConnected = false;
        daProtocol = undefined;
        setDeviceControlsVisible(false);
        setDeviceControlsEnabled(false);
        setDeviceBadge(undefined);
        setTransport('usb', 'idle');
        updateRscControls();
        connectionBusy = false;
        resumedDaSession = false;
        clearSavedSession();
        setActivity(false);
        setUiStatus('disconnected', 'USB device disconnected; waiting for re-enumeration…');
        append(`USB event [disconnect]: vid=0x${d.vendorId.toString(16).padStart(4, '0')} pid=0x${d.productId.toString(16).padStart(4, '0')} opened=${d.opened}`);
        if (workerReady && !readbackBusy && !flashBusy) {
            void reconnectAfterEnumeration().catch((e) => reportFailure('reconnect', e));
        }
    });
}

/** Known MediaTek VID/PID filters (from KNOWN_PORTS in core). */
function knownFilters(): USBDeviceFilter[] {
    return [
        [0x0e8d, 0x0003], [0x0e8d, 0x6000], [0x0e8d, 0x2000], [0x0e8d, 0x2001],
        [0x0e8d, 0x20ff], [0x0e8d, 0x3000], [0x1004, 0x6000], [0x22d9, 0x0006],
        [0x0fce, 0xf200], [0x0fce, 0xd1e9], [0x0fce, 0xd1e2], [0x0fce, 0xd1ec],
        [0x0fce, 0xd1dd],
    ].map(([vendorId, productId]) => ({ vendorId, productId }));
}

/**
 * Called directly from click handler.
 * requestDevice() must be the first await on this call path so the browser
 * user-gesture token is still valid.
 */
async function chooseAndConnect(): Promise<void> {
    const d = await navigator.usb.requestDevice({ filters: knownFilters() });
    await startDeviceConnect(d);
}

// Event loop: main thread polls SAB for requests, executes, signals result.
// Uses Atomics.waitAsync so the main thread is NEVER blocked.
function startDispatcher(b: SharedBridge): void {
    async function loop(): Promise<void> {
        // Wait for worker to set control[0] = 1 (request pending).
        await Atomics.waitAsync(b.control, 0, 0).value;
        // Double-check: spurious wakeup guard.
        if (Atomics.load(b.control, 0) !== 1) { loop(); return; }

        const cmd = b.words[0];
        const value = await execute(cmd, b);

        // Write result, clear request flag, wake worker.
        // control[2] = numeric result
        // control[1] = 1 → signals "done"; worker Atomics.wait(control,1,0) unblocks.
        // control[0] = 0 → marks idle for the next request.
        Atomics.store(b.control, 2, value);
        Atomics.store(b.control, 0, 0);
        Atomics.store(b.control, 1, 1);  // non-zero to unblock worker Atomics.wait
        Atomics.notify(b.control, 1, 1);

        loop();
    }
    loop();
}

// Worker messages.
worker.onmessage = async (event: MessageEvent) => {
    const d = event.data as { type: string; message?: string; error?: string; value?: unknown; name?: string; read?: number; total?: number; command?: string };
    if (d.type === 'debug') {
        append(`[debug] ${d.message ?? '(no message)'}`);
    } else if (d.type === 'ready') {
        workerReady = true;
        append('Worker ready. Select a DA file, click Connect to pair once, or plug in a previously permitted device to auto-connect.');
        if ('usb' in navigator && !connectionBusy) {
            const permitted = await navigator.usb.getDevices();
            const match = permitted.find(isKnownDevice);
            if (match && cachedDaData?.byteLength) {
                append('Found already-permitted MediaTek device; auto-connecting with cached DA…');
                void startDeviceConnect(match).catch((e) => reportFailure('auto-connect', e));
            } else if (match) {
                append('Found already-permitted MediaTek device, but no DA is loaded; select the DA file before connecting.');
                setUiStatus('disconnected', 'A DA file is required for automatic connection. Select the DA file, then click Connect.');
            }
        }
    } else if (d.type === 'error') {
        const wasConnecting = connectionBusy;
        const wasFlash = flashBusy;
        setActivity(false);
        setUiStatus('failed', 'Operation failed. Check the activity log for details.');
        const wasCancelled = transferCancelled;
        const wasTransfer = readbackBusy || flashBusy;
        connectionBusy = false;
        readbackBusy = false;
        flashBusy = false;
        transferCancelled = false;
        downloadSink = undefined;
        toggleDownloadLink(true);
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        setFileReader(undefined);
        updateRscControls();
        if (wasCancelled) {
            progressText.textContent = 'Cancelled';
            append(wasFlash
                ? 'Flash cancelled by user. Note: target partition may be partially written.'
                : 'Readback cancelled by user.');
        } else {
            append(`ERROR [worker] ${d.error}`);
        }
        // A cancelled transfer leaves the DA mid-command: the device still holds
        // an unread bulk-IN transfer, so a later command can read stale bytes
        // (for example an empty partition table) or wait forever. Release the
        // interface and issue a USB bus reset to re-initialize the device
        // endpoints. The saved DA session and the cached DA bytes are kept, so
        // recovery reuses the DA already running on the device instead of
        // uploading it again, and it reconnects automatically. If the resumed
        // session still answers with an empty table, the partition handler
        // retries once with a full handshake instead of asking for a replug.
        if (wasCancelled && wasTransfer) {
            cancelRecovery = true;
            await resetDevice().catch((closeError) => append(`WebUSB cleanup warning: ${describeError(closeError)}`));
            append('Interrupted DA transfer cleaned up; reconnecting automatically with the uploaded DA...');
            deviceConnected = false;
            daProtocol = undefined;
            setDeviceControlsVisible(false);
            setDeviceControlsEnabled(false);
            setDeviceBadge(undefined);
            setTransport('usb', 'idle');
            setUiStatus('disconnected', 'Transfer cancelled; reconnecting automatically...');
            void autoReconnectAfterCancel();
        } else if (wasConnecting && !deviceConnected) {
            await closeDevice().catch(() => {});
        }
        if (resumedDaSession && !(wasCancelled && wasTransfer)) {
            resumedDaSession = false;
            clearSavedSession();
            append('Cleared saved DA session after error; next Connect will run a fresh handshake.');
        }
        if (fileWriter) {
            await fileWriter.abort().catch(() => {});
            fileWriter = undefined;
            setFileWriter(undefined);
        }
        syncConnectEnabled();
        setDeviceControlsVisible(deviceConnected);
        setDeviceControlsEnabled(deviceConnected);
        renderScatter(scatterEntries);
    } else if (d.type === 'info') {
        connectionBusy = false;
        const summary = d.value as Partial<SavedDeviceSession> & { connection_type?: string; da_protocol?: string; port_name?: string; storage_type?: string };
        if (resumedDaSession && !summary.storage_type) {
            resumedDaSession = false;
            pendingPartitionsAfterConnect = false;
            deviceConnected = false;
            daProtocol = undefined;
            clearSavedSession();
            await closeDevice().catch(() => {});
            setActivity(false);
            setDeviceControlsVisible(false);
            setDeviceControlsEnabled(false);
            setDeviceBadge(undefined);
            setTransport('usb', 'idle');
            setUiStatus('failed', 'Resumed DA session is unresponsive. Unplug and replug the device, then press Connect.');
            append('ERROR [connect] Resumed DA session did not report storage_type (device may still be stuck mid-transfer). Unplug and replug the device, then press Connect.');
            syncConnectEnabled();
            renderScatter(scatterEntries);
            return;
        }
        deviceConnected = true;
        daProtocol = summary.da_protocol;
        activeStorageType = String(summary.storage_type ?? '').toUpperCase();
        updateRscControls();
        renderScatter(scatterEntries);
        saveDeviceSession(summary, summary.connection_type === 'DA' || Boolean(summary.storage_type));
        setActivity(false);
        setUiStatus('connected', 'Device ready. Load partitions for readback or flashing.');
        setDeviceBadge(summary.connection_type);
        setTransport('usb', 'active');
        // Device identifiers stay out of the activity log; the full summary
        // still reaches sessionStorage for session resume.
        const { soc_id, meid, ...loggable } = d.value as Record<string, unknown>;
        append(JSON.stringify(loggable, null, 2));
        append(daProtocol === 'xflash-v5'
            ? 'DA protocol: XFlash V5 — RSC flash is available for this session.'
            : `DA protocol: ${daProtocol ?? 'unknown'} — RSC flash requires an XFlash V5 DA.`);
        syncConnectEnabled();
        setDeviceControlsVisible(true);
        setDeviceControlsEnabled(true);
        renderScatter(scatterEntries);
        if (pendingPartitionsAfterConnect) {
            pendingPartitionsAfterConnect = false;
            loadPartitionsBtn.click();
        }
    } else if (d.type === 'active-slot') {
        markSavedSessionDaMode();
        const info = d.value as { slot: string };
        setActivity(false);
        setDeviceControlsEnabled(deviceConnected);
        if (info.slot === 'A' || info.slot === 'B') {
            bootSlotSelect.value = info.slot.toLowerCase();
        }
        setUiStatus('success', `Active slot: ${info.slot}`);
        append(`Active slot: ${info.slot}`);
    } else if (d.type === 'active-slot-set') {
        markSavedSessionDaMode();
        const info = d.value as { slot: string; changed: boolean };
        setActivity(false);
        setDeviceControlsEnabled(deviceConnected);
        if (info.slot === 'A' || info.slot === 'B') {
            bootSlotSelect.value = info.slot.toLowerCase();
        }
        const msg = info.changed
            ? `Active slot set to ${info.slot} (misc partition updated).`
            : `Active slot is already ${info.slot}; no write performed.`;
        setUiStatus('success', msg);
        append(msg);
    } else if (d.type === 'storage-info') {
        markSavedSessionDaMode();
        const info = d.value as {
            storage_type: string;
            partition_count: number;
            total_size: number;
            block_size: number;
            boot1_size: number;
            boot2_size: number;
            user_size: number;
            rpmb_size: number;
            cid: string;
            emmc_gp?: [number, number, number, number] | null;
        };
        if (!activeStorageType && info.storage_type) {
            activeStorageType = info.storage_type.toUpperCase();
            renderScatter(scatterEntries);
        }
        setActivity(false);
        setDeviceControlsEnabled(deviceConnected);
        setUiStatus('success', `Storage: ${info.storage_type} (${formatBytes(info.total_size)})`);
        const lines = [
            'Storage Information:',
            `  Storage Type: ${info.storage_type}`,
            `  Number of Partitions: ${info.partition_count}`,
            `  Total Size: 0x${info.total_size.toString(16).toUpperCase()} bytes (${formatBytes(info.total_size)})`,
            `  Block Size: 0x${info.block_size.toString(16).toUpperCase()} bytes (${formatBytes(info.block_size)})`,
            `  Boot 1 Size: 0x${info.boot1_size.toString(16).toUpperCase()} bytes (${formatBytes(info.boot1_size)})`,
            `  Boot 2 Size: 0x${info.boot2_size.toString(16).toUpperCase()} bytes (${formatBytes(info.boot2_size)})`,
            `  User Size: 0x${info.user_size.toString(16).toUpperCase()} bytes (${formatBytes(info.user_size)})`,
            `  RPMB Size: 0x${info.rpmb_size.toString(16).toUpperCase()} bytes (${formatBytes(info.rpmb_size)})`,
        ];
        if (info.emmc_gp) {
            info.emmc_gp.forEach((gp, idx) => {
                lines.push(`  EMMC GP${idx + 1} Size: 0x${gp.toString(16).toUpperCase()} bytes (${formatBytes(gp)})`);
            });
            lines.push(`  EMMC CID: ${info.cid}`);
        } else {
            lines.push(`  UFS CID: ${info.cid}`);
        }
        append(lines.join('\n'));
    } else if (d.type === 'device-command-complete') {
        setActivity(false);
        setDeviceControlsEnabled(deviceConnected);
        setUiStatus('success', `${d.command ?? 'Device command'} completed.`);
        append(`${d.command ?? 'Device command'} complete.`);
        if (String(d.command).startsWith('reboot:')) {
            append('Closing WebUSB session after reboot command…');
            await closeDevice().catch((e) => append(`WebUSB close warning: ${describeError(e)}`));
            append('WebUSB session closed; waiting for device mode change.');
        }
        if (String(d.command).startsWith('reboot:') || d.command === 'shutdown') {
            deviceConnected = false;
            resumedDaSession = false;
            clearSavedSession();
            setDeviceControlsVisible(false);
            setDeviceControlsEnabled(false);
            setDeviceBadge(undefined);
            setTransport('usb', 'idle');
            setUiStatus('disconnected', 'Command finished; the device may be re-enumerating or disconnected.');
        }
    } else if (d.type === 'partitions') {
        const parts = d.value as PartitionRow[];
        // A resumed DA session answering with an empty table means the reset did
        // not recover the interrupted transfer: the device is still holding stale
        // bulk data. Report it as a failure and retry once with a full
        // preloader/DA handshake instead of claiming "0 partitions ready".
        if (parts.length === 0) {
            if (!partitionRetryDone) {
                partitionRetryDone = true;
                append('ERROR [partitions] The device returned no partition table; the interrupted transfer may not have been recovered.');
                append('Retrying with a full preloader handshake instead of the saved DA session...');
                clearSavedSession();
                resumedDaSession = false;
                deviceConnected = false;
                daProtocol = undefined;
                setDeviceControlsVisible(false);
                setDeviceControlsEnabled(false);
                setDeviceBadge(undefined);
                setUiStatus('failed', 'No partition table; reconnecting with a fresh handshake.');
                await resetDevice().catch((resetError) => append(`WebUSB cleanup warning: ${describeError(resetError)}`));
                const permitted = await navigator.usb.getDevices().catch(() => [] as USBDevice[]);
                const match = permitted.find(isKnownDevice);
                if (!match) {
                    setActivity(false);
                    setUiStatus('disconnected', 'The device is no longer exposed by WebUSB. Unplug and replug it, then press Connect.');
                    append('Device not visible after reset; unplug and replug it, then press Connect.');
                    syncConnectEnabled();
                    return;
                }
                pendingPartitionsAfterConnect = true;
                await startDeviceConnect(match).catch((connectError) => {
                    pendingPartitionsAfterConnect = false;
                    reportFailure('reconnect', connectError);
                });
                return;
            }
            setActivity(false);
            append('ERROR [partitions] The device still reports no partition table after the fresh handshake.');
            setUiStatus('failed', 'No partition table; unplug and replug the device, then press Connect.');
            deviceConnected = false;
            setDeviceControlsVisible(false);
            setDeviceControlsEnabled(false);
            setDeviceBadge(undefined);
            setTransport('usb', 'idle');
            syncConnectEnabled();
            return;
        }
        markSavedSessionDaMode();
        partitionRetryDone = false;
        if (!activeStorageType && parts.length > 0) {
            const firstKind = parts[0].kind.toUpperCase();
            if (firstKind.startsWith('EMMC')) activeStorageType = 'EMMC';
            else if (firstKind.startsWith('UFS')) activeStorageType = 'UFS';
        }
        setActivity(false);
        setUiStatus('connected', `${parts.length} partitions ready for readback or flashing.`);
        append(`Loaded ${parts.length} partitions.`);
        renderPartitions(parts);
        setDeviceControlsEnabled(deviceConnected);
    } else if (d.type === 'scatter') {
        const entries = d.value as ScatterEntry[];
        const storageEntries = activeStorageType
            ? entries.filter((e) => e.storage_type === activeStorageType)
            : entries;
        const count = storageEntries.filter((e) => e.download).length;
        append(`Scatter parsed: ${count} download partition(s).`);
        selectedScatterFiles = new Set(storageEntries.filter((e) => e.download).map((e) => e.name));
        renderScatter(entries);
    } else if (d.type === 'progress') {
        const total = d.total || currentPartitionSize || 1;
        const pct = Math.min(100, Math.round(((d.read ?? 0) / total) * 100));
        progressBar.value = pct;
        progressText.textContent = `${pct}% (${formatBytes(d.read ?? 0)} / ${formatBytes(total)})`;
    } else if (d.type === 'read-complete') {
        markSavedSessionDaMode();
        readbackBusy = false;
        setActivity(false);
        toggleDownloadLink(true);
        transferCancelled = false;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        renderScatter(scatterEntries);
        if (fileWriter) {
            await fileWriter.close();
            fileWriter = undefined;
            setFileWriter(undefined);
        }
        if (downloadSink) {
            const sink = downloadSink;
            downloadSink = undefined;
            setFileWriter(undefined);
            triggerDownload(sink.name, sink.chunks, sink.bytes);
            setUiStatus('success', `Readback of ${d.name ?? 'partition'} downloaded.`);
        } else {
            setUiStatus('success', `Readback of ${d.name ?? 'partition'} saved.`);
        }
        progressBar.value = 100;
        progressText.textContent = `100% (${d.name} complete)`;
        append(`Readback complete: '${d.name}'.`);
    } else if (d.type === 'flash-complete') {
        markSavedSessionDaMode();
        flashBusy = false;
        setActivity(false);
        setUiStatus('success', `Flash of ${d.name ?? 'partition'} complete.`);
        transferCancelled = false;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        setFileReader(undefined);
        updateRscControls();
        renderScatter(scatterEntries);
        progressBar.value = 100;
        progressText.textContent = `100% (${d.name} complete)`;
        append(`Flash complete: '${d.name}'.`);
    } else if (d.type === 'flash-rsc-complete') {
        markSavedSessionDaMode();
        flashBusy = false;
        setActivity(false);
        setUiStatus('success', `RSC flash of ${d.name ?? 'partition'} complete.`);
        transferCancelled = false;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        setFileReader(undefined);
        updateRscControls();
        renderScatter(scatterEntries);
        progressBar.value = 100;
        progressText.textContent = `100% (RSC ${d.name} complete)`;
        append(`RSC flash complete: '${d.name}'.`);
    } else if (d.type === 'flash-scatter-complete') {
        markSavedSessionDaMode();
        flashBusy = false;
        setActivity(false);
        setUiStatus('success', 'Scatter flash complete.');
        transferCancelled = false;
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        setFileReader(undefined);
        updateRscControls();
        renderScatter(scatterEntries);
        progressBar.value = 100;
        progressText.textContent = '100% (scatter complete)';
        append('Scatter flash complete.');
    } else if (d.type === 'need-reconnect') {
        connectionBusy = false;
        deviceConnected = false;
        setActivity(false);
        setUiStatus('disconnected', 'The device changed modes. Reconnect to continue.');
        setDeviceBadge(undefined);
        setTransport('usb', 'idle');
        setDeviceControlsVisible(false);
        readbackBusy = false;
        flashBusy = false;
        transferCancelled = false;
        downloadSink = undefined;
        toggleDownloadLink(true);
        cancelTransferBtn.hidden = true;
        cancelTransferBtn.disabled = false;
        setPartitionButtonsDisabled(false);
        setFileReader(undefined);
        renderScatter(scatterEntries);
        append('Device re-enumerated — click Connect again.');
        syncConnectEnabled();
    } else {
        append(d.type);
    }
};

// Send SAB to worker without transfer list (SharedArrayBuffer must not be transferred).
try {
    const browserSupportsUsb = 'usb' in navigator;
    if (!browserSupportsUsb) {
        connectAllowed = false;
        setUiStatus('unsupported', 'This browser does not provide WebUSB. Use Chrome or Edge.');
        syncConnectEnabled();
    }
    if (typeof SharedArrayBuffer === 'undefined') {
        connectAllowed = false;
        setUiStatus('unsupported', 'SharedArrayBuffer is unavailable; check HTTPS and COOP/COEP headers.');
        syncConnectEnabled();
        throw new Error('SharedArrayBuffer is unavailable (check COOP/COEP headers and crossOriginIsolated).');
    }
    if (browserSupportsUsb) {
        setUiStatus('disconnected', 'Ready to select a USB device.');
    }
    bridge = createSharedBridge();
    worker.postMessage({ type: 'init', bridge });
    startDispatcher(bridge);
} catch (e) {
    append(`ERROR [init] ${describeError(e)}`);
    connectAllowed = false;
    syncConnectEnabled();
}
syncConnectEnabled();

// Flash scatter stays collapsed until a device is connected. Block the default
// disclosure toggle in the capture phase: `toggle` is dispatched asynchronously,
// so closing it from the toggle handler still lets one frame paint (visible
// flicker). preventDefault runs before any paint, so the panel never opens.
scatterCard.addEventListener('click', (event) => {
    if (!scatterCard.classList.contains('is-locked')) return;
    event.preventDefault();
    event.stopPropagation();
    setUiStatus('disconnected', 'Connect a device before using Flash scatter.');
}, true);

// Safety net: if `open` is ever set programmatically while locked, close it.
scatterCard.addEventListener('toggle', () => {
    if (scatterCard.open && scatterCard.classList.contains('is-locked')) scatterCard.open = false;
});

// Connect button — requestDevice must be called directly from click handler.
connectBtn.onclick = async () => {
    if (!cachedDaData?.byteLength && !daFileInput.files?.[0]) {
        append('Select a Download Agent file before connecting.');
        setUiStatus('failed', 'Select a DA file before connecting.');
        return;
    }
    append('Requesting USB device…');
    try {
        await chooseAndConnect();
    } catch (e) {
        connectionBusy = false;
        reportFailure('connect', e);
        syncConnectEnabled();
    }
};

loadPartitionsBtn.onclick = () => {
    loadPartitionsBtn.disabled = true;
    setActivity(true);
    setUiStatus('working', 'Reading device partition table…');
    append('Reading partitions...');
    worker.postMessage({ type: 'partitions' });
};

executeDeviceActionBtn.onclick = () => {
    const [action, mode] = deviceActionSelect.value.split(':');
    const label = action === 'shutdown' ? 'shutdown the device' : `reboot the device into ${mode}`;
    if (!window.confirm(`Are you sure you want to ${label}?`)) return;
    setDeviceControlsEnabled(false);
    if (action === 'shutdown') {
        append('Shutting down device…');
        worker.postMessage({ type: 'shutdown' });
    } else {
        append(`Rebooting device into ${mode}…`);
        worker.postMessage({ type: 'reboot', mode });
    }
};

getActiveSlotBtn.onclick = () => {
    if (!deviceConnected) return;
    setDeviceControlsEnabled(false);
    setActivity(true);
    setUiStatus('working', 'Reading active boot slot…');
    append('Reading active boot slot...');
    worker.postMessage({ type: 'get-active-slot' });
};

storageInfoBtn.onclick = () => {
    if (!deviceConnected) return;
    setDeviceControlsEnabled(false);
    setActivity(true);
    setUiStatus('working', 'Reading device storage info…');
    append('Reading storage info...');
    worker.postMessage({ type: 'storage-info' });
};

exportPgptBtn.onclick = () => {
    if (lastPartitions.length === 0) return;
    const payload = JSON.stringify(lastPartitions, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pgpt-partitions.json';
    a.click();
    URL.revokeObjectURL(url);
    append(`Exported ${lastPartitions.length} partition table entries to pgpt-partitions.json.`);
};

setActiveSlotBtn.onclick = () => {
    if (!deviceConnected) return;
    const slot = bootSlotSelect.value === 'b' ? 'b' : 'a';
    const confirmed = window.confirm(
        `Set active boot slot to ${slot.toUpperCase()}?\n\n` +
        `This modifies the 'misc' partition (Boot Control) and changes which slot the device will boot from on the next reboot.`
    );
    if (!confirmed) {
        append('Set active slot cancelled; no data was written.');
        return;
    }
    setDeviceControlsEnabled(false);
    setActivity(true);
    setUiStatus('working', `Setting active boot slot to ${slot.toUpperCase()}…`);
    append(`Setting active boot slot to ${slot.toUpperCase()}...`);
    worker.postMessage({ type: 'set-active-slot', slot });
};

scatterXmlInput.onchange = filesChanged;
scatterImagesInput.onchange = filesChanged;
scatterDirInput.onchange = filesChanged;

rscPartitionSelect.onchange = () => updateRscControls();
rscFileInput.onchange = () => updateRscControls();

flashRscBtn.onclick = () => {
    if (daProtocol !== 'xflash-v5' || !deviceConnected || readbackBusy || flashBusy) return;
    const name = rscPartitionSelect.value;
    const part = knownPartitions.get(name);
    const file = rscFileInput.files?.[0];
    if (!part || !file) {
        append('Select a partition and a local image before flashing RSC.');
        return;
    }
    if (file.size === 0 || file.size > part.size) {
        append(file.size === 0 ? `Error: selected image '${file.name}' is empty.` : `Error: image '${file.name}' exceeds partition '${part.name}'.`);
        return;
    }
    if (!window.confirm(`Flash '${file.name}' to '${part.name}' using RSC (XFlash V5)? This overwrites the target partition.`)) return;
    flashBusy = true;
    setActivity(true);
    setUiStatus('working', `Preparing RSC flash of ${part.name}…`);
    transferCancelled = false;
    currentPartitionSize = file.size;
    progressBar.value = 0;
    progressText.textContent = `0% (RSC ${part.name})`;
    progressWrap.hidden = false;
    cancelTransferBtn.hidden = true;
    cancelTransferBtn.disabled = true;
    setPartitionButtonsDisabled(true);
    updateRscControls();
    let offset = 0;
    setFileReader(async (len) => {
        if (transferCancelled) throw new Error('RSC flash cancelled by user');
        if (offset >= file.size) return new Uint8Array(0);
        const end = Math.min(file.size, offset + len);
        const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        offset += buf.byteLength;
        return buf;
    });
    append(`Flashing RSC '${file.name}' to partition '${part.name}'…`);
    worker.postMessage({ type: 'flash-rsc', name: part.name, size: file.size });
};

flashScatterBtn.onclick = async () => {
    if (!scatterXml || !deviceConnected || readbackBusy || flashBusy) return;
    const downloadEntries = scatterEntries.filter((e) =>
        selectedScatterFiles.has(e.name) &&
        (!activeStorageType || e.storage_type === activeStorageType) &&
        Boolean(resolveScatterImage(e))
    );
    // A/B entries such as vendor_boot_b may be marked is_download=false and
    // file_name=NONE in the vendor scatter. An explicitly selected local image
    // makes that entry flashable, using the same image as the A slot.
    if (downloadEntries.length === 0) {
        append('Select at least one image to flash.');
        return;
    }
    const fileSizes: Record<string, number> = {};
    const lines: string[] = [];
    let totalBytes = 0;
    for (const entry of downloadEntries) {
        const file = resolveScatterImage(entry);
        if (!file || file.size === 0) {
            append(`Error: missing or empty image for '${entry.name}' (${entry.file}).`);
            return;
        }
        const scatterFileName = entry.file === 'NONE' ? file.name : entry.file;
        fileSizes[scatterFileName] = file.size;
        totalBytes += file.size;
        lines.push(`- ${entry.name}: ${file.name}${entry.file === 'NONE' ? ' (shared from A slot)' : ''} (${formatBytes(file.size)})`);
    }
    const confirmed = await confirmAction({
        title: 'Flash scatter partitions',
        body:
            `This will overwrite ${downloadEntries.length} partition(s) on the connected device (${formatBytes(totalBytes)} total).\n\n` +
            lines.join('\n') +
            '\n\nMake sure you have backups. This action cannot be undone.',
        confirmLabel: `Flash ${downloadEntries.length} partition(s)`,
    });
    if (!confirmed) {
        append('Scatter flash cancelled before starting; no data was written.');
        return;
    }
    flashBusy = true;
    setActivity(true);
    setUiStatus('working', `Flashing ${downloadEntries.length} partitions from scatter…`);
    transferCancelled = false;
    currentPartitionSize = totalBytes;
    setPartitionButtonsDisabled(true);
    flashScatterBtn.disabled = true;
    progressBar.value = 0;
    progressText.textContent = '0% (scatter)';
    progressWrap.hidden = false;
    cancelTransferBtn.hidden = true;
    cancelTransferBtn.disabled = true;
    append('Flashing from scatter file...');
    // Only the checked partitions may reach the core: it flashes every
    // download partition of the XML it receives, so unselected ones must be
    // removed or the DA would ask for their images too.
    const selectedPartitions = new Set(downloadEntries.map((entry) => entry.name));
    const imageOverrides = new Map<string, string>();
    for (const entry of downloadEntries) {
        if (entry.file === 'NONE') {
            const file = resolveScatterImage(entry);
            if (file) imageOverrides.set(entry.name, file.name);
        }
    }
    const flashXml = filterScatterXml(scatterXml, selectedPartitions, activeStorageType, imageOverrides);
    worker.postMessage({ type: 'flash-scatter', xml: flashXml, fileSizes });
};

cancelTransferBtn.onclick = () => {
    if (!readbackBusy && !flashBusy) return;
    transferCancelled = true;
    cancelTransferBtn.disabled = true;
    progressText.textContent = 'Cancelling…';
    append('Cancelling transfer at next chunk boundary…');
};

document.querySelector<HTMLButtonElement>('#copy-log')!.onclick = () => {
    void copyLogText(log, document.querySelector<HTMLButtonElement>('#copy-log')!);
};

const toggleLogBtn = document.querySelector<HTMLButtonElement>('#toggle-log')!;
toggleLogBtn.onclick = () => {
    const expanded = log.classList.toggle('is-expanded');
    toggleLogBtn.setAttribute('aria-expanded', String(expanded));
    toggleLogBtn.textContent = expanded ? 'Collapse' : 'Expand';
};

const partitionFilterInput = document.querySelector<HTMLInputElement>('#partition-filter')!;
partitionFilterInput.oninput = () => {
    const q = partitionFilterInput.value.trim().toLowerCase();
    for (const tr of Array.from(partitionsBody.rows)) {
        const name = tr.cells[0]?.textContent?.toLowerCase() ?? '';
        tr.hidden = q.length > 0 && !name.includes(q);
    }
};
