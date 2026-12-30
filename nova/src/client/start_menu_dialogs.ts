import type {
    PlayerSnapshotSummary,
    PlayerState,
} from '../nova_plugin/player_state';
import { createInitialPlayerState } from '../nova_plugin/player_state';
import type { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import {
    getMasterVolume,
    masterVolumeToSliderPercent,
    setMasterVolume,
    sliderPercentToMasterVolume,
} from '../display/music';
import {
    clearCustomControlOverrides,
    CustomControlOverrides,
    loadCustomControlOverrides,
    mergeControlSettings,
    rebindControlAction,
} from '../nova_plugin/custom_controls';
import { getBuildInfo } from './build_info';
import { ensureStartMenuStyles } from './start_menu_styles';
import {
    canEnterShip,
    CompatibilityProfileName,
    containDialogFocus,
    CONTROL_LABELS,
    controlReference,
    humanizeKey,
    makeThemedButton,
    shouldArchivePilot,
} from './start_menu_dialog_helpers';

export { canEnterShip, controlReference, shouldArchivePilot };

const INITIAL_PLAYER_STATE = createInitialPlayerState();

export interface PilotChoice {
    kind: 'current' | 'snapshot';
    id: string;
    pilotName: string;
    currentSystem: string;
    savedAt?: number;
    reason?: PlayerSnapshotSummary['reason'];
    diedAt?: number;
    state?: PlayerState;
    ship?: EncodedEntity;
}

function pilotChoiceSortKey(choice: PilotChoice): [number, number] {
    const deceased = choice.diedAt !== undefined ? 1 : 0;
    const lastUsed = choice.savedAt
        ?? (choice.kind === 'current' ? Number.MAX_SAFE_INTEGER : 0);
    return [deceased, -lastUsed];
}

function sortPilotChoices(choices: PilotChoice[]): PilotChoice[] {
    return [...choices].sort((left, right) => {
        const [leftDeceased, leftUsed] = pilotChoiceSortKey(left);
        const [rightDeceased, rightUsed] = pilotChoiceSortKey(right);
        return leftDeceased !== rightDeceased
            ? leftDeceased - rightDeceased
            : leftUsed - rightUsed;
    });
}

export interface RetailDialogOptions {
    content: HTMLElement;
    compatibilityProfile: CompatibilityProfileName;
    controls?: unknown;
    resolveSystemName?: (systemId: string) => Promise<string | undefined>;
    restoreSnapshot?: (
        snapshotId: string,
    ) => Promise<{
        playerState?: PlayerState;
        ship?: EncodedEntity;
    } | undefined>;
    onBack: (actionLabel: string) => void;
    onPilotSelected: (
        state: PlayerState,
        savedAt?: number,
        ship?: EncodedEntity,
    ) => void;
}

export function buildPilotChoices(
    current: PlayerState | undefined,
    snapshots: readonly PlayerSnapshotSummary[],
    savedAt?: number,
    currentShip?: EncodedEntity,
): PilotChoice[] {
    const choices: PilotChoice[] = [];
    if (current && canEnterShip(current)) {
        choices.push({
            kind: 'current',
            id: 'current',
            pilotName: current.pilotName || INITIAL_PLAYER_STATE.pilotName,
            currentSystem: current.currentSystem
                || INITIAL_PLAYER_STATE.currentSystem,
            savedAt: savedAt ?? Date.now(),
            state: current,
            ship: currentShip,
        });
    }
    for (const snapshot of snapshots) {
        choices.push({
            kind: 'snapshot',
            id: snapshot.id,
            pilotName: snapshot.pilotName
                ?? current?.pilotName
                ?? INITIAL_PLAYER_STATE.pilotName,
            currentSystem:
                snapshot.currentSystem
                ?? current?.currentSystem
                ?? INITIAL_PLAYER_STATE.currentSystem,
            savedAt: snapshot.createdAt,
            reason: snapshot.reason,
            diedAt: snapshot.diedAt,
        });
    }
    return sortPilotChoices(choices);
}

function makeDialogShell(
    variantClass: string,
    labelledBy: string,
    role: 'dialog' | 'alertdialog' = 'dialog',
): {
    dialog: HTMLElement;
    header: HTMLDivElement;
    body: HTMLDivElement;
    footer: HTMLDivElement;
} {
    ensureStartMenuStyles();
    const dialog = document.createElement('section');
    dialog.tabIndex = -1;
    dialog.className = `nova-panel nova-dialog nova-dialog-framed ${variantClass}`;
    dialog.setAttribute('role', role);
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', labelledBy);

    const header = document.createElement('div');
    header.className = 'nova-dialog-header';
    const body = document.createElement('div');
    body.className = 'nova-dialog-body';
    const footer = document.createElement('div');
    footer.className = 'nova-dialog-footer';
    dialog.append(header, body, footer);
    return { dialog, header, body, footer };
}

function makeHeading(text: string, subtitle?: string): HTMLElement[] {
    const heading = document.createElement('h2');
    heading.textContent = text;
    heading.className = subtitle
        ? 'nova-dialog-heading'
        : 'nova-dialog-heading nova-dialog-heading-solo';
    if (!subtitle) {
        return [heading];
    }
    const description = document.createElement('p');
    description.textContent = subtitle;
    description.className = 'nova-dialog-subtitle';
    return [heading, description];
}

function makeActions(primary: HTMLButtonElement, back: HTMLButtonElement) {
    const actions = document.createElement('div');
    actions.className = 'nova-dialog-actions';
    primary.classList.add('nova-btn-wide');
    back.classList.add('nova-btn-wide');
    actions.append(primary, back);
    return actions;
}

function formatDate(timestamp: number | undefined): string {
    if (timestamp === undefined) {
        return 'Date unavailable';
    }
    const date = new Date(timestamp);
    return Number.isNaN(date.getTime())
        ? 'Date unavailable'
        : date.toLocaleString([], {
            dateStyle: 'medium',
            timeStyle: 'short',
        });
}

export class RetailMenuDialogs {
    private cleanup: (() => void) | undefined;

    constructor(private readonly options: RetailDialogOptions) {}

    clear() {
        this.cleanup?.();
        this.cleanup = undefined;
    }

    showOpenPilot(
        current: PlayerState | undefined,
        currentShip: EncodedEntity | undefined,
        snapshots: readonly PlayerSnapshotSummary[],
        savedAt?: number,
        loadSnapshots?: () => Promise<readonly PlayerSnapshotSummary[]>,
    ) {
        this.clear();
        this.options.content.replaceChildren();
        const { dialog, header, body, footer } = makeDialogShell(
            'nova-dialog-open', 'nova-open-pilot-heading');
        const [heading, subtitle] = makeHeading(
            'OPEN PILOT',
            'Living pilots appear first, most recently used at the top. '
            + 'Deceased pilots remain available for restore.',
        );
        heading.id = 'nova-open-pilot-heading';
        header.appendChild(heading);
        const list = document.createElement('div');
        list.className = 'nova-field nova-pilot-list';
        list.setAttribute('role', 'radiogroup');
        list.setAttribute('aria-label', 'Pilot saves');
        const status = document.createElement('p');
        status.className = 'nova-dialog-status';
        status.setAttribute('role', 'status');

        let choices: PilotChoice[] = [];
        let selected: PilotChoice | undefined;
        const rows: HTMLButtonElement[] = [];
        const select = makeThemedButton('Select Pilot');
        const back = makeThemedButton('Back');
        const goBack = () => this.options.onBack('Open Pilot');
        const updateSelection = (choice: PilotChoice) => {
            selected = choice;
            for (const [index, row] of rows.entries()) {
                const isSelected = choices[index] === selected;
                row.setAttribute('aria-checked', String(isSelected));
                row.tabIndex = isSelected ? 0 : -1;
                row.setAttribute('tabindex', isSelected ? '0' : '-1');
            }
            const deceased = choice.diedAt !== undefined;
            select.disabled = choices.length === 0
                || (deceased && choice.kind === 'current');
        };
        const renderChoices = (
            nextSnapshots: readonly PlayerSnapshotSummary[],
        ) => {
            choices = buildPilotChoices(
                current, nextSnapshots, savedAt, currentShip);
            list.replaceChildren();
            rows.length = 0;
            for (const [rowIndex, choice] of choices.entries()) {
                const row = document.createElement('button');
                row.type = 'button';
                row.setAttribute('role', 'radio');
                row.tabIndex = -1;
                row.setAttribute('tabindex', '-1');
                row.className = choice.diedAt !== undefined
                    ? 'nova-pilot-row nova-pilot-deceased'
                    : 'nova-pilot-row';

                const name = document.createElement('strong');
                name.textContent = choice.pilotName;
                name.className = 'nova-pilot-name';

                const kind = document.createElement('span');
                if (choice.diedAt !== undefined) {
                    kind.textContent = 'DECEASED';
                    kind.className = 'nova-pilot-kind nova-pilot-kind-dead';
                } else {
                    kind.textContent = choice.kind === 'current'
                        ? 'CURRENT PILOT'
                        : choice.reason === 'manual'
                            ? 'MANUAL SNAPSHOT'
                            : 'LANDING SNAPSHOT';
                    kind.className = 'nova-pilot-kind';
                }

                const date = document.createElement('span');
                date.textContent = formatDate(choice.savedAt);
                date.className = 'nova-pilot-date';

                const location = document.createElement('span');
                location.textContent = choice.currentSystem;
                location.dataset.systemId = choice.currentSystem;
                location.className = 'nova-pilot-loc';

                row.append(name, kind, date, location);
                row.addEventListener('click', () => updateSelection(choice));
                row.addEventListener('keydown', event => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
                        event.preventDefault();
                        const nextIndex = (rowIndex + 1) % choices.length;
                        updateSelection(choices[nextIndex]);
                        rows[nextIndex]?.focus();
                    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
                        event.preventDefault();
                        const nextIndex = (rowIndex - 1 + choices.length) % choices.length;
                        updateSelection(choices[nextIndex]);
                        rows[nextIndex]?.focus();
                    } else if (event.key === 'Enter') {
                        event.preventDefault();
                        updateSelection(choice);
                        select.click();
                    }
                });
                row.addEventListener('dblclick', () => {
                    updateSelection(choice);
                    select.click();
                });
                rows.push(row);
                list.appendChild(row);
                if (this.options.resolveSystemName) {
                    void this.options.resolveSystemName(choice.currentSystem)
                        .then(systemName => {
                            if (systemName && location.isConnected) {
                                location.textContent = systemName;
                                location.title = choice.currentSystem;
                            }
                        });
                }
            }
            if (choices.length === 0) {
                const empty = document.createElement('p');
                empty.className = 'nova-pilot-empty';
                empty.textContent =
                    'No saved pilot was found. Return and choose New Pilot to begin.';
                list.appendChild(empty);
            }
            select.disabled = choices.length === 0;
            if (!select.disabled) {
                updateSelection(choices[0]);
                rows[0]?.focus();
            }
        };
        select.addEventListener('click', async () => {
            if (!selected) {
                return;
            }
            select.disabled = true;
            if (selected.kind === 'current' && selected.state) {
                this.options.onPilotSelected(
                    selected.state, selected.savedAt, selected.ship);
                return;
            }
            if (!this.options.restoreSnapshot) {
                status.textContent = 'Snapshot restore is not available.';
                select.disabled = false;
                return;
            }
            status.textContent = 'Restoring pilot snapshot…';
            try {
                const restored = await this.options.restoreSnapshot(selected.id);
                if (restored?.playerState) {
                    this.options.onPilotSelected(
                        restored.playerState,
                        selected.savedAt,
                        restored.ship,
                    );
                    return;
                }
            } catch {
                // The status below is the user-facing recovery path.
            }
            status.textContent = 'Snapshot could not be restored.';
            select.disabled = false;
        });
        back.addEventListener('click', goBack);
        body.append(subtitle!, list, status);
        footer.appendChild(makeActions(select, back));
        this.options.content.appendChild(dialog);
        if (loadSnapshots) {
            status.textContent = 'Loading saved pilots…';
            void loadSnapshots()
                .then(renderChoices)
                .catch(() => renderChoices(snapshots))
                .finally(() => {
                    if (status.textContent === 'Loading saved pilots…') {
                        status.textContent = '';
                    }
                });
        } else {
            renderChoices(snapshots);
        }
        if (!rows[0]) {
            back.focus();
        }
        this.cleanup = containDialogFocus(dialog, goBack, select);
    }

    showPreferences() {
        this.clear();
        this.options.content.replaceChildren();
        const { dialog, header, body, footer } = makeDialogShell(
            'nova-dialog-prefs', 'nova-prefs-heading');
        const [heading] = makeHeading('SET PREFS');
        heading.id = 'nova-prefs-heading';
        header.appendChild(heading);

        const settings = document.createElement('div');
        settings.className = 'nova-prefs-grid';

        const volumeBox = document.createElement('section');
        volumeBox.className = 'nova-field nova-prefs-box';
        const volumeLabel = document.createElement('label');
        volumeLabel.htmlFor = 'nova-master-volume';
        volumeLabel.textContent = 'MASTER VOLUME';
        volumeLabel.className = 'nova-prefs-label';
        const volumeValue = document.createElement('span');
        const volume = document.createElement('input');
        volume.id = 'nova-master-volume';
        volume.type = 'range';
        volume.min = '0';
        volume.max = '100';
        volume.step = '1';
        volume.value = String(masterVolumeToSliderPercent(getMasterVolume()));
        volume.setAttribute('aria-valuetext', `${volume.value} percent`);
        volume.className = 'nova-prefs-range';
        const syncVolumeDisplay = (percent: number) => {
            volumeValue.textContent = `${percent}%`;
            volume.setAttribute('aria-valuetext', `${percent} percent`);
            if (typeof volume.style.setProperty === 'function') {
                volume.style.setProperty('--attr-min', volume.min || '0');
                volume.style.setProperty('--attr-max', volume.max || '100');
                volume.style.setProperty('--control-value', String(percent));
            }
        };
        const updateVolume = () => {
            const percent = Number(volume.value);
            syncVolumeDisplay(percent);
            setMasterVolume(sliderPercentToMasterVolume(percent));
        };
        volumeLabel.appendChild(volumeValue);
        volumeBox.append(volumeLabel, volume);
        syncVolumeDisplay(Number(volume.value));
        volume.addEventListener('input', updateVolume);

        const displayBox = document.createElement('section');
        displayBox.className = 'nova-field nova-prefs-box';
        const displayLabel = document.createElement('h3');
        displayLabel.textContent = 'DISPLAY';
        displayLabel.className = 'nova-prefs-label nova-prefs-display-heading';
        const fullscreen = makeThemedButton('', 'nova-btn-compact');
        const fullscreenStatus = document.createElement('p');
        fullscreenStatus.setAttribute('role', 'status');
        fullscreenStatus.className = 'nova-prefs-fs-status';
        const updateFullscreenLabel = () => {
            fullscreen.textContent = document.fullscreenElement
                ? 'Exit Full Screen'
                : 'Enter Full Screen';
        };
        updateFullscreenLabel();
        fullscreen.addEventListener('click', async () => {
            fullscreen.disabled = true;
            fullscreenStatus.textContent = '';
            try {
                if (document.fullscreenElement) {
                    await document.exitFullscreen();
                } else {
                    await document.documentElement.requestFullscreen();
                }
            } catch {
                fullscreenStatus.textContent =
                    'Full screen was not allowed by this browser.';
            } finally {
                fullscreen.disabled = false;
                updateFullscreenLabel();
            }
        });
        document.addEventListener('fullscreenchange', updateFullscreenLabel);
        displayBox.append(displayLabel, fullscreen, fullscreenStatus);
        settings.append(volumeBox, displayBox);

        const compatibility = document.createElement('section');
        compatibility.className = 'nova-field nova-prefs-compat';
        const profileName = this.options.compatibilityProfile === 'classic'
            ? 'CLASSIC' : 'MODERN';
        compatibility.innerHTML = `
          <strong>COMPATIBILITY PROFILE: ${profileName}</strong><br>
          This profile is selected by the server and applies to every pilot.
          It is shown here as read-only; a browser-only change would not alter
          simulation behavior.
        `;

        let customOverrides: CustomControlOverrides = loadCustomControlOverrides();
        let capturingAction: string | undefined;

        const controlsHeading = document.createElement('div');
        controlsHeading.className = 'nova-prefs-controls-head';
        const controlsTitle = document.createElement('span');
        controlsTitle.textContent = 'CONTROLS';
        const controlsStatus = document.createElement('span');
        controlsStatus.setAttribute('role', 'status');
        controlsStatus.textContent = 'CLICK ANY KEY TO REBIND';
        controlsStatus.className = 'nova-prefs-readonly';
        const resetDefaults = makeThemedButton('Reset to Defaults', 'nova-btn-mini');
        controlsHeading.append(controlsTitle, controlsStatus, resetDefaults);

        const controlsList = document.createElement('div');
        controlsList.className = 'nova-field nova-prefs-controls-list';

        const renderControlsRows = (focusAction?: string) => {
            controlsList.replaceChildren();
            const merged = mergeControlSettings(this.options.controls, customOverrides);
            let focusTarget: HTMLButtonElement | undefined;
            for (const entry of controlReference(merged)) {
                const actionKey = entry.key ?? entry.action;
                const row = document.createElement('div');
                row.className = 'nova-prefs-control-row';
                const action = document.createElement('span');
                action.textContent = entry.action;

                const isCapturing = capturingAction === actionKey;
                const isCustomized = Object.prototype.hasOwnProperty.call(customOverrides, actionKey);
                const bindingBtn = document.createElement('button');
                bindingBtn.type = 'button';
                bindingBtn.dataset.controlAction = actionKey;
                bindingBtn.dataset.customized = String(isCustomized);
                bindingBtn.dataset.capturing = String(isCapturing);
                bindingBtn.textContent = isCapturing ? 'Press key…' : entry.binding;
                bindingBtn.title = `Click to rebind ${entry.action}`;
                bindingBtn.className = isCapturing
                    ? 'nova-prefs-kbd is-capturing'
                    : isCustomized
                        ? 'nova-prefs-kbd is-customized'
                        : 'nova-prefs-kbd';
                bindingBtn.addEventListener('click', () => {
                    capturingAction = capturingAction === actionKey ? undefined : actionKey;
                    controlsStatus.textContent = capturingAction
                        ? `Press any key for "${entry.action}" (Esc to cancel)`
                        : 'CLICK ANY KEY TO REBIND';
                    renderControlsRows(actionKey);
                });
                if (focusAction === actionKey) {
                    focusTarget = bindingBtn;
                }
                row.append(action, bindingBtn);
                controlsList.appendChild(row);
            }
            focusTarget?.focus();
        };

        const onCaptureKeyDown = (event: KeyboardEvent) => {
            if (!capturingAction) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            const targetKey = capturingAction;
            capturingAction = undefined;
            if (event.code === 'Escape' || event.key === 'Escape') {
                controlsStatus.textContent = 'Rebind cancelled.';
                renderControlsRows(targetKey);
                return;
            }
            customOverrides = rebindControlAction(customOverrides, targetKey, event.code);
            const label = CONTROL_LABELS[targetKey] ?? targetKey;
            controlsStatus.textContent = `Rebound "${label}" to ${humanizeKey(event.code)}`;
            renderControlsRows(targetKey);
        };

        resetDefaults.addEventListener('click', () => {
            capturingAction = undefined;
            clearCustomControlOverrides();
            customOverrides = {};
            controlsStatus.textContent = 'Controls reset to defaults.';
            renderControlsRows();
        });

        renderControlsRows();
        window.addEventListener('keydown', onCaptureKeyDown, true);

        const back = makeThemedButton('Back', 'nova-btn-back');
        const actions = document.createElement('div');
        actions.className = 'nova-dialog-actions-single';
        actions.appendChild(back);
        const goBack = () => this.options.onBack('Set Prefs');
        back.addEventListener('click', goBack);
        body.append(
            settings,
            compatibility,
            controlsHeading,
            controlsList,
        );
        footer.appendChild(actions);
        this.options.content.appendChild(dialog);
        volume.focus();
        const focusCleanup = containDialogFocus(dialog, goBack, back);
        this.cleanup = () => {
            capturingAction = undefined;
            window.removeEventListener('keydown', onCaptureKeyDown, true);
            focusCleanup();
            document.removeEventListener(
                'fullscreenchange',
                updateFullscreenLabel,
            );
        };
    }

    showAbout() {
        this.clear();
        this.options.content.replaceChildren();
        const { dialog, header, body, footer } = makeDialogShell(
            'nova-dialog-about', 'nova-about-heading');
        const [heading, subtitle] = makeHeading(
            'ABOUT NOVA',
            'Credits and preservation context',
        );
        heading.id = 'nova-about-heading';
        header.appendChild(heading);
        const buildInfo = getBuildInfo();
        const scroll = document.createElement('div');
        scroll.className = 'nova-about-scroll';
        const credits = document.createElement('div');
        credits.className = 'nova-field nova-about-credits';
        credits.innerHTML = `
          <h3>ORIGINAL ESCAPE VELOCITY: NOVA</h3>
          <p>
            Created by Matt Burch and ATMOS Software; published by Ambrosia
            Software. Original game names, artwork, writing, and other
            materials are credited to their respective creators and rights
            holders.
          </p>
          <h3>NOVAJS</h3>
          <p>
            An open-source browser reimplementation initiated by Matt
            Soulanille, maintained separately from the original commercial
            release for engineering and preservation purposes.
          </p>
          <p class="nova-about-links">
            <a href="https://github.com/mattsoulanille/NovaJS"
              target="_blank" rel="noopener noreferrer">Upstream NovaJS</a>
            <span aria-hidden="true" class="nova-about-sep"> · </span>
            <a href="https://github.com/NotNANtoN/NovaJS"
              target="_blank" rel="noopener noreferrer">This fork</a>
          </p>
          <h3 class="nova-about-build-heading">BUILD INFORMATION</h3>
          <p class="nova-about-build">
            <span class="nova-about-meta">Commit:</span> <code>${buildInfo.commit}</code> — ${buildInfo.message}<br>
            <span class="nova-about-meta">Updated:</span> ${buildInfo.date}
          </p>
        `;
        const note = document.createElement('p');
        note.className = 'nova-about-note';
        note.textContent =
            'This screen supplies attribution and historical context; it is not legal advice.';
        scroll.append(subtitle!, credits, note);
        body.appendChild(scroll);
        const back = makeThemedButton('Back', 'nova-btn-back');
        const goBack = () => this.options.onBack('About Nova');
        back.addEventListener('click', goBack);
        footer.appendChild(back);
        this.options.content.appendChild(dialog);
        back.focus();
        this.cleanup = containDialogFocus(dialog, goBack, back);
    }

    showQuit() {
        this.clear();
        this.options.content.replaceChildren();
        const { dialog, header, body, footer } = makeDialogShell(
            'nova-dialog-quit', 'nova-quit-heading', 'alertdialog');
        dialog.setAttribute('aria-describedby', 'nova-quit-message');
        const [heading] = makeHeading('QUIT NOVA');
        heading.id = 'nova-quit-heading';
        header.appendChild(heading);
        body.classList.add('nova-dialog-body-center');
        const message = document.createElement('p');
        message.id = 'nova-quit-message';
        message.className = 'nova-quit-message';
        message.textContent = 'Quit Nova and close this browser tab?';
        const quit = makeThemedButton('Quit Nova');
        const cancel = makeThemedButton('Cancel');
        const goBack = () => this.options.onBack('Quit Nova');
        cancel.addEventListener('click', goBack);
        quit.addEventListener('click', () => {
            quit.disabled = true;
            cancel.disabled = true;
            message.textContent = 'Closing Nova…';
            window.close();
            window.setTimeout(() => {
                if (!dialog.isConnected) {
                    return;
                }
                message.textContent = 'You can safely close this tab.';
                cancel.disabled = false;
                cancel.textContent = 'Back';
                cancel.focus();
            }, 180);
        });
        body.appendChild(message);
        footer.appendChild(makeActions(quit, cancel));
        this.options.content.appendChild(dialog);
        cancel.focus();
        this.cleanup = containDialogFocus(dialog, goBack, quit);
    }
}
