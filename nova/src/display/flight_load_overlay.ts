import { ensureStartMenuStyles } from '../client/start_menu_styles';

export interface EnteringOverlayOptions {
    onCancel?: () => void;
    /** Delay before showing the Cancel / Return to Menu escape hatch (default 4000ms). */
    cancelDelayMs?: number;
}

const DEFAULT_CANCEL_DELAY_MS = 4_000;
const TITLE_ID = 'nova-entering-title';

let overlay: HTMLDivElement | undefined;
let panelNode: HTMLDivElement | undefined;
let statusNode: HTMLSpanElement | undefined;
let waitDotNode: HTMLSpanElement | undefined;
let metaRowNode: HTMLDivElement | undefined;
let gaugeSlotNode: HTMLDivElement | undefined;
let progressBarNode: HTMLProgressElement | undefined;
let detailNode: HTMLSpanElement | undefined;
let percentNode: HTMLSpanElement | undefined;
let errorBodyNode: HTMLDivElement | undefined;
let lowerDeckNode: HTMLDivElement | undefined;
let cancelRowNode: HTMLDivElement | undefined;
let cancelButtonNode: HTMLButtonElement | undefined;
let errorActionsNode: HTMLDivElement | undefined;
let cancelTimer: ReturnType<typeof setTimeout> | undefined;
let activeCancelHandler: (() => void) | undefined;

/**
 * Formats a human-readable destination heading for the entering overlay,
 * never falling back to placeholder names like "default".
 */
export function formatEnteringSystemTitle(
    systemName?: string,
    realmMode?: string,
): string {
    const trimmed = systemName?.trim();
    if (trimmed && trimmed.toLowerCase() !== 'default') {
        return `Entering ${trimmed}`;
    }
    if (realmMode === 'conquest') {
        return 'Entering Conquest Sector';
    }
    if (realmMode === 'ffa_mega') {
        return 'Entering FFA Mega-System';
    }
    if (realmMode === 'ffa') {
        return 'Entering FFA Arena';
    }
    return 'Entering Star System';
}

function clearCancelTimer(): void {
    if (cancelTimer !== undefined) {
        clearTimeout(cancelTimer);
        cancelTimer = undefined;
    }
}

function showCancelButton(): void {
    if (cancelRowNode) {
        cancelRowNode.style.display = 'flex';
    }
}

export function setEnteringCancelHandler(
    onCancel: (() => void) | undefined,
    cancelDelayMs = DEFAULT_CANCEL_DELAY_MS,
): void {
    activeCancelHandler = onCancel;
    clearCancelTimer();
    if (!cancelRowNode) return;
    if (!onCancel) {
        cancelRowNode.style.display = 'none';
        return;
    }
    if (cancelDelayMs <= 0) {
        showCancelButton();
    } else {
        cancelTimer = setTimeout(() => {
            cancelTimer = undefined;
            if (activeCancelHandler) {
                showCancelButton();
            }
        }, cancelDelayMs);
    }
}

export function showEnteringOverlay(
    status = 'Entering Star System',
    percentage?: number,
    detail?: string,
    options?: EnteringOverlayOptions,
): void {
    if (typeof document === 'undefined') {
        return;
    }
    ensureStartMenuStyles();
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.dataset.novaOverlay = 'entering';
        overlay.className = 'nova-load-overlay';
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'polite');

        panelNode = document.createElement('div');
        panelNode.className = 'nova-panel nova-load-frame';

        const statusWell = document.createElement('div');
        statusWell.className = 'nova-load-status-well';

        const headerRow = document.createElement('div');
        headerRow.className = 'nova-load-header-row';

        statusNode = document.createElement('span');
        statusNode.id = TITLE_ID;
        waitDotNode = document.createElement('span');
        waitDotNode.className = 'nova-load-wait-dot';
        waitDotNode.textContent = '...';
        headerRow.append(statusNode, waitDotNode);

        metaRowNode = document.createElement('div');
        metaRowNode.className = 'nova-load-meta-row';

        detailNode = document.createElement('span');
        detailNode.className = 'nova-load-detail';
        detailNode.textContent = 'Initializing...';

        percentNode = document.createElement('span');
        percentNode.className = 'nova-load-percent';
        percentNode.textContent = '0%';

        metaRowNode.append(detailNode, percentNode);
        statusWell.append(headerRow, metaRowNode);

        gaugeSlotNode = document.createElement('div');
        gaugeSlotNode.className = 'nova-load-gauge-slot';

        progressBarNode = document.createElement('progress');
        progressBarNode.className = 'nova-load-progress';
        progressBarNode.dataset.novaProgressBar = 'fill';
        progressBarNode.max = 100;
        progressBarNode.value = 0;
        progressBarNode.setAttribute('max', '100');
        progressBarNode.setAttribute('value', '0');
        progressBarNode.setAttribute('aria-labelledby', TITLE_ID);
        gaugeSlotNode.append(progressBarNode);

        errorBodyNode = document.createElement('div');
        errorBodyNode.className = 'nova-field nova-load-error-body';
        errorBodyNode.dataset.novaOverlayError = '';
        errorBodyNode.style.display = 'none';

        lowerDeckNode = document.createElement('div');
        lowerDeckNode.className = 'nova-load-lower-deck';

        cancelRowNode = document.createElement('div');
        cancelRowNode.className = 'nova-load-actions';
        cancelRowNode.style.display = 'none';

        cancelButtonNode = document.createElement('button');
        cancelButtonNode.type = 'button';
        cancelButtonNode.className = 'nova-btn nova-btn-wide';
        cancelButtonNode.dataset.novaOverlayCancel = '';
        cancelButtonNode.textContent = 'Cancel / Return to Menu';
        cancelButtonNode.addEventListener('click', () => {
            const handler = activeCancelHandler;
            activeCancelHandler = undefined;
            hideEnteringOverlay();
            handler?.();
        });
        cancelRowNode.append(cancelButtonNode);
        lowerDeckNode.append(cancelRowNode);

        panelNode.append(statusWell, gaugeSlotNode, errorBodyNode, lowerDeckNode);
        overlay.append(panelNode);
        document.body.append(overlay);
    }
    panelNode?.classList.remove('is-error');
    if (errorActionsNode) {
        errorActionsNode.remove();
        errorActionsNode = undefined;
    }
    if (statusNode) {
        statusNode.textContent = status;
    }
    if (waitDotNode) {
        waitDotNode.style.display = 'inline-block';
    }
    if (metaRowNode) {
        metaRowNode.style.display = 'flex';
    }
    if (gaugeSlotNode) {
        gaugeSlotNode.style.display = 'flex';
    }
    if (errorBodyNode) {
        errorBodyNode.style.display = 'none';
        errorBodyNode.textContent = '';
    }
    if (percentage !== undefined) {
        setEnteringProgress(percentage, detail);
    } else if (detail !== undefined && detailNode) {
        detailNode.textContent = detail;
    }
    if (options?.onCancel !== undefined) {
        setEnteringCancelHandler(options.onCancel, options.cancelDelayMs);
    }
}

export function setEnteringProgress(percentage: number, detail?: string): void {
    if (typeof document === 'undefined' || !overlay || panelNode?.classList.contains('is-error')) {
        return;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(percentage)));
    if (metaRowNode) {
        metaRowNode.style.display = 'flex';
    }
    if (gaugeSlotNode) {
        gaugeSlotNode.style.display = 'flex';
    }
    if (progressBarNode) {
        progressBarNode.max = 100;
        progressBarNode.value = clamped;
        progressBarNode.setAttribute('value', String(clamped));
    }
    if (percentNode) {
        percentNode.textContent = `${clamped}%`;
    }
    if (detailNode && detail !== undefined) {
        detailNode.textContent = detail;
    }
}

export async function showFlightLoadError(error: unknown): Promise<void> {
    try {
        const payload = JSON.stringify({
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            context: 'showFlightLoadError',
            time: Date.now(),
        });
        if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
            navigator.sendBeacon('/client-error', new Blob([payload], { type: 'application/json' }));
        }
    } catch {}
    if (typeof document === 'undefined') return;
    clearCancelTimer();
    activeCancelHandler = undefined;

    const message = error instanceof Error && error.message.trim().length > 0
        ? error.message
        : 'Could not enter the star system. Please retry.';
    showEnteringOverlay('Unable to Enter System');
    panelNode?.classList.add('is-error');
    if (waitDotNode) {
        waitDotNode.style.display = 'none';
    }
    if (metaRowNode) {
        metaRowNode.style.display = 'none';
    }
    if (gaugeSlotNode) {
        gaugeSlotNode.style.display = 'none';
    }
    if (cancelRowNode) {
        cancelRowNode.style.display = 'none';
    }
    if (errorBodyNode) {
        errorBodyNode.textContent = message;
        errorBodyNode.style.display = 'block';
    }
    if (!panelNode || !lowerDeckNode) return;

    const actions = document.createElement('div');
    actions.className = 'nova-load-actions';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nova-btn nova-btn-wide';
    button.textContent = 'Return to Menu';
    actions.append(button);
    lowerDeckNode.append(actions);
    errorActionsNode = actions;
    button.focus?.();
    await new Promise<void>(resolve =>
        button.addEventListener('click', () => resolve(), { once: true }),
    );
    hideEnteringOverlay();
}

export function hideEnteringOverlay(): void {
    clearCancelTimer();
    activeCancelHandler = undefined;
    if (typeof document !== 'undefined') {
        overlay?.remove();
    }
    overlay = undefined;
    panelNode = undefined;
    statusNode = undefined;
    waitDotNode = undefined;
    metaRowNode = undefined;
    gaugeSlotNode = undefined;
    progressBarNode = undefined;
    detailNode = undefined;
    percentNode = undefined;
    errorBodyNode = undefined;
    lowerDeckNode = undefined;
    cancelRowNode = undefined;
    cancelButtonNode = undefined;
    errorActionsNode = undefined;
}
