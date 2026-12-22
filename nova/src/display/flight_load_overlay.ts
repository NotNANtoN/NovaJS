import { ensureStartMenuStyles } from '../client/start_menu_styles';

export interface EnteringOverlayOptions {
    onCancel?: () => void;
    /** Delay before showing the Cancel / Return to Menu escape hatch (default 4000ms). */
    cancelDelayMs?: number;
}

const DEFAULT_CANCEL_DELAY_MS = 4_000;

const OVERLAY_STYLE = `
    position: fixed; inset: 0; z-index: 1400; overflow: hidden;
    display: flex; align-items: center; justify-content: center;
    padding: 16px; box-sizing: border-box;
    color: #f4f0e4; font-family: Charcoal, Geneva, Arial, sans-serif;
    background: radial-gradient(circle at 50% 40%, rgba(86, 18, 16, .28) 0%, #030306 70%);
`;

const PANEL_LAYOUT_STYLE = `
    width: min(92vw, 520px); padding: 24px 28px 22px;
    text-align: center;
`;

const HEADER_ROW_STYLE = `
    display: flex; align-items: center; justify-content: center;
    letter-spacing: .12em; font-size: 18px; text-transform: uppercase;
    color: #f4dcc4; text-shadow: 2px 2px #160000;
`;

const WAIT_DOT_STYLE = `
    display: inline-block; width: 0.9em; text-align: left;
    animation: novaEnterWait 1s steps(1, end) infinite;
`;

const PROGRESS_CONTAINER_STYLE = `
    display: flex; flex-direction: column; width: 100%; margin-top: 18px;
`;

const PROGRESS_BAR_TRACK_STYLE = `
    box-sizing: border-box; width: 100%; height: 16px;
    background: #0b0707; border: 1px solid #77766f; border-radius: 2px;
    box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.9), 0 1px 0 rgba(255, 255, 255, 0.15);
    overflow: hidden; position: relative;
`;

const PROGRESS_BAR_FILL_STYLE = `
    height: 100%; width: 0%;
    transition: width 0.12s ease-out;
    background: linear-gradient(to bottom, #8eeaff 0%, #00a8d6 50%, #004c73 100%);
    box-shadow: 0 0 10px rgba(0, 200, 255, 0.5);
`;

const PROGRESS_LABELS_STYLE = `
    display: flex; justify-content: space-between; align-items: center;
    margin-top: 8px; font-size: 12px; font-family: Geneva, Arial, sans-serif;
    color: #b8b0a2; letter-spacing: 0.04em; text-transform: none;
`;

const ERROR_BODY_STYLE = `
    margin: 14px 0 0; padding: 12px 14px; text-align: left;
    color: #f3d9cf; font: 13px/1.5 Geneva, Arial, sans-serif;
    letter-spacing: 0; text-transform: none; overflow-wrap: anywhere;
`;

const ACTIONS_ROW_STYLE = `
    display: flex; justify-content: center; gap: 12px; margin-top: 18px;
`;

let overlay: HTMLDivElement | undefined;
let panelNode: HTMLDivElement | undefined;
let statusNode: HTMLSpanElement | undefined;
let waitDotNode: HTMLSpanElement | undefined;
let progressContainer: HTMLDivElement | undefined;
let progressBarInner: HTMLDivElement | undefined;
let detailNode: HTMLSpanElement | undefined;
let percentNode: HTMLSpanElement | undefined;
let errorBodyNode: HTMLDivElement | undefined;
let cancelRowNode: HTMLDivElement | undefined;
let cancelButtonNode: HTMLButtonElement | undefined;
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

function ensureKeyframes(): void {
    if (typeof document === 'undefined' || !document.head) {
        return;
    }
    if (document.getElementById('nova-enter-wait-style')) {
        return;
    }
    const style = document.createElement('style');
    style.id = 'nova-enter-wait-style';
    style.textContent = `
        @keyframes novaEnterWait {
            0%, 49% { opacity: 1; }
            50%, 100% { opacity: 0; }
        }
    `;
    document.head.appendChild(style);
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
    ensureKeyframes();
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.dataset.novaOverlay = 'entering';
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'polite');
        overlay.setAttribute('style', OVERLAY_STYLE);

        panelNode = document.createElement('div');
        panelNode.className = 'nova-panel';
        panelNode.setAttribute('style', PANEL_LAYOUT_STYLE);

        const headerRow = document.createElement('div');
        headerRow.setAttribute('style', HEADER_ROW_STYLE);

        statusNode = document.createElement('span');
        waitDotNode = document.createElement('span');
        waitDotNode.textContent = '...';
        waitDotNode.setAttribute('style', WAIT_DOT_STYLE);
        headerRow.append(statusNode, waitDotNode);

        progressContainer = document.createElement('div');
        progressContainer.setAttribute('style', PROGRESS_CONTAINER_STYLE);

        const track = document.createElement('div');
        track.setAttribute('style', PROGRESS_BAR_TRACK_STYLE);

        progressBarInner = document.createElement('div');
        progressBarInner.dataset.novaProgressBar = 'fill';
        progressBarInner.setAttribute('style', PROGRESS_BAR_FILL_STYLE);
        track.append(progressBarInner);

        const labelsRow = document.createElement('div');
        labelsRow.setAttribute('style', PROGRESS_LABELS_STYLE);

        detailNode = document.createElement('span');
        detailNode.textContent = 'Initializing...';

        percentNode = document.createElement('span');
        percentNode.style.cssText = 'font-weight: bold; color: #f4f0e4; margin-left: 12px;';
        percentNode.textContent = '0%';

        labelsRow.append(detailNode, percentNode);
        progressContainer.append(track, labelsRow);

        errorBodyNode = document.createElement('div');
        errorBodyNode.className = 'nova-field';
        errorBodyNode.dataset.novaOverlayError = '';
        errorBodyNode.setAttribute('style', `${ERROR_BODY_STYLE} display: none;`);

        cancelRowNode = document.createElement('div');
        cancelRowNode.setAttribute('style', `${ACTIONS_ROW_STYLE} display: none;`);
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

        panelNode.append(headerRow, progressContainer, errorBodyNode, cancelRowNode);
        overlay.append(panelNode);
        document.body.append(overlay);
    }
    if (statusNode) {
        statusNode.textContent = status;
    }
    if (waitDotNode) {
        waitDotNode.style.display = 'inline-block';
    }
    if (errorBodyNode) {
        errorBodyNode.style.display = 'none';
        errorBodyNode.textContent = '';
    }
    if (percentage !== undefined) {
        setEnteringProgress(percentage, detail);
    }
    if (options?.onCancel !== undefined) {
        setEnteringCancelHandler(options.onCancel, options.cancelDelayMs);
    }
}

export function setEnteringProgress(percentage: number, detail?: string): void {
    if (typeof document === 'undefined' || !overlay) {
        return;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(percentage)));
    if (progressContainer) {
        progressContainer.style.display = 'flex';
    }
    if (progressBarInner) {
        progressBarInner.style.width = `${clamped}%`;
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
    if (waitDotNode) {
        waitDotNode.style.display = 'none';
    }
    if (progressContainer) {
        progressContainer.style.display = 'none';
    }
    if (cancelRowNode) {
        cancelRowNode.style.display = 'none';
    }
    if (errorBodyNode) {
        errorBodyNode.textContent = message;
        errorBodyNode.style.display = 'block';
    }
    if (!panelNode) return;

    const actions = document.createElement('div');
    actions.setAttribute('style', ACTIONS_ROW_STYLE);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nova-btn nova-btn-wide';
    button.textContent = 'Return to Menu';
    actions.append(button);
    panelNode.append(actions);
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
    progressContainer = undefined;
    progressBarInner = undefined;
    detailNode = undefined;
    percentNode = undefined;
    errorBodyNode = undefined;
    cancelRowNode = undefined;
    cancelButtonNode = undefined;
}
