/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-FileCopyrightText: 2025-2026 Shomy
 *
 * Presentational helpers only. USB and worker behavior remain in ui.ts.
 */
export type UiStatus =
    | 'unsupported'
    | 'disconnected'
    | 'connecting'
    | 'connected'
    | 'working'
    | 'success'
    | 'failed';

const labels: Record<UiStatus, string> = {
    unsupported: 'Unsupported browser',
    disconnected: 'Not connected',
    connecting: 'Connecting',
    connected: 'Connected',
    working: 'Working',
    success: 'Done',
    failed: 'Failed',
};

const statusElement = document.querySelector<HTMLElement>('#connection-status')!;
const statusDetail = document.querySelector<HTMLElement>('#status-detail')!;
const statusMode = document.querySelector<HTMLElement>('#status-mode')!;
const liveRegion = document.querySelector<HTMLElement>('#status-live')!;

export function setUiStatus(status: UiStatus, detail: string): void {
    const isConnected = status === 'connected' || status === 'success' || status === 'working';
    statusElement.dataset.status = isConnected ? 'connected' : 'disconnected';
    statusElement.querySelector<HTMLElement>('.status-label')!.textContent = isConnected ? 'Connected' : 'Not connected';
    statusDetail.textContent = detail;
    liveRegion.textContent = `${labels[status]}. ${detail}`;
}

/** Connection mode shown as a badge at the right edge of the status strip.
 *  Accepts the core `connection_type` value: "DA" | "Preloader" | "BROM". */
const MODE_LABELS: Record<string, string> = {
    da: 'DA',
    preloader: 'Preloader',
    brom: 'BROM',
};

export function setDeviceBadge(mode: string | undefined): void {
    if (!mode) {
        statusMode.hidden = true;
        statusMode.textContent = '';
        delete statusMode.dataset.mode;
        return;
    }
    const key = mode.toLowerCase();
    statusMode.dataset.mode = key in MODE_LABELS ? key : 'brom';
    statusMode.textContent = MODE_LABELS[key] ?? mode;
    statusMode.hidden = false;
}

export interface ConfirmOptions {
    title: string;
    body: string;
    confirmLabel?: string;
}

export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
    const dialog = document.querySelector<HTMLDialogElement>('#confirm-dialog')!;
    const title = dialog.querySelector<HTMLElement>('#confirm-title')!;
    const body = dialog.querySelector<HTMLElement>('#confirm-body')!;
    const ok = dialog.querySelector<HTMLButtonElement>('#confirm-ok')!;
    const cancel = dialog.querySelector<HTMLButtonElement>('#confirm-cancel')!;
    title.textContent = opts.title;
    body.textContent = opts.body;
    ok.textContent = opts.confirmLabel ?? 'Confirm';
    if (dialog.open) dialog.close();
    return new Promise<boolean>((resolve) => {
        const finish = (value: boolean) => {
            ok.removeEventListener('click', onOk);
            cancel.removeEventListener('click', onCancel);
            dialog.removeEventListener('cancel', onCancel);
            if (dialog.open) dialog.close();
            resolve(value);
        };
        const onOk = () => finish(true);
        const onCancel = () => finish(false);
        ok.addEventListener('click', onOk);
        cancel.addEventListener('click', onCancel);
        dialog.addEventListener('cancel', onCancel);
        dialog.showModal();
        ok.focus();
    });
}

export function setActivity(active: boolean): void {
    document.body.classList.toggle('is-working', active);
}

const transportPill = document.querySelector<HTMLElement>('#transport-pill')!;
const transportLabels = { usb: 'USB', serial: 'Serial' } as const;

export function setTransport(kind: 'usb' | 'serial', state: 'idle' | 'working' | 'active'): void {
    transportPill.dataset.state = state === 'active' ? 'active' : state === 'working' ? 'working' : 'off';
    transportPill.textContent = `${transportLabels[kind]} · ${state[0].toUpperCase()}${state.slice(1)}`;
}

export async function copyLogText(log: HTMLPreElement, button: HTMLButtonElement): Promise<void> {
    const original = button.textContent;
    try {
        await navigator.clipboard.writeText(log.textContent ?? '');
        button.textContent = 'Copied';
    } catch {
        button.textContent = 'Copy failed';
    }
    window.setTimeout(() => { button.textContent = original; }, 1500);
}
