import { fetchNewPilotState } from './new_pilot_state';
import {
    createInitialPlayerState,
    PlayerData,
    PlayerQuarantine,
    PlayerState,
    PlayerSnapshotSummary,
} from '../nova_plugin/player_state';
import { ensureConquestPocketState } from '../nova_plugin/conquest_config';
import { applySandboxOrigin } from '../nova_plugin/sandbox_config';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { artworkUrl } from './artwork_url';
import { showEnteringOverlay } from '../display/flight_load_overlay';
import {
    CompatibilityProfileName,
    RetailMenuDialogs,
    canEnterShip,
    containDialogFocus,
    makeThemedButton,
    shouldArchivePilot,
} from './start_menu_dialogs';
import {
    ensureStartMenuStyles,
    PILOT_STATS_RED,
} from './start_menu_styles';
import {
    RETAIL_LOGO_FRAME_DURATION_MS,
    nextLogoFrameDeadline,
    nextLogoFrame,
} from './menu_logo_timing';
import {
    CONQUEST_FACTION_OPTIONS,
    ConquestFaction,
    GAME_MODE_OPTIONS,
    MenuRolloverEvent,
    MenuRolloverState,
    NovaGameMode,
    PilotStatBlock,
    PilotTargetPictureCache,
    RetailMenuAction,
    SANDBOX_ORIGIN_LIST,
    SandboxOriginId,
    buildPilotStatBlock,
    getSandboxOrigin,
    menuRolloverFrame,
    nextMenuRolloverState,
    normalizeConquestFaction,
    normalizeGameMode,
    normalizeSandboxOrigin,
    requestPilotTargetPicture,
} from './start_menu_model';

export { PILOT_STATS_RED };

export interface StartMenuSelection {
    playerState: PlayerState;
    ship?: EncodedEntity;
    continued: boolean;
}

export type RestoreSnapshot = (
    snapshotId: string,
) => Promise<PlayerData | undefined>;

export type LoadSnapshotSummaries = () => Promise<PlayerSnapshotSummary[]>;

export interface ArchivePilotRequest {
    state: PlayerState;
    ship?: EncodedEntity;
    replaceCurrent?: PlayerState;
    replaceShip?: EncodedEntity;
}

export type ArchivePilot = (
    request: ArchivePilotRequest,
) => Promise<PlayerSnapshotSummary[] | undefined>;

export interface StartMenuOptions {
    compatibilityProfile?: CompatibilityProfileName;
    controls?: unknown;
}

const DESIGN_WIDTH = 1024;
const DESIGN_HEIGHT = 768;
const LOGO_FRAME_HEIGHT = 209;
const ROLLOVER_WIDTH = 136;
const ROLLOVER_HEIGHT = 98;
const INITIAL_PLAYER_STATE = createInitialPlayerState();
export const PILOT_TARGET_PICT_SLOT = {
    left: 458,
    top: 646,
    width: 112,
    height: 56,
} as const;
export const RETAIL_ROLLOVER_SLOT = {
    left: 444,
    top: 470,
    width: ROLLOVER_WIDTH,
    height: ROLLOVER_HEIGHT,
} as const;

export function pilotDeathNotice(
    state: PlayerState | undefined,
): string | undefined {
    let diedAt: number | undefined;
    try {
        diedAt = state?.diedAt;
    } catch {
        return 'PILOT DECEASED — LOAD A SAVED PILOT OR CREATE A NEW PILOT';
    }
    return diedAt === undefined
        ? undefined
        : 'PILOT DECEASED — LOAD A SAVED PILOT OR CREATE A NEW PILOT';
}

export function pilotQuarantineNotice(
    quarantine: PlayerQuarantine | undefined,
): string | undefined {
    if (quarantine === 'record') {
        return 'THIS PILOT\'S SAVE COULD NOT BE READ — NOTHING WAS DELETED. '
            + 'OPEN A SAVED PILOT, AND PLEASE REPORT THIS.';
    }
    if (quarantine === 'file') {
        return 'PILOT DATA COULD NOT BE READ — NOTHING WAS DELETED, BUT '
            + 'NOTHING CAN BE SAVED. PLEASE REPORT THIS.';
    }
    return undefined;
}

export function isStartMenuActionDisabled(
    action: RetailMenuAction,
    state: PlayerState | undefined,
    quarantine: PlayerQuarantine | undefined,
): boolean {
    const blocked = quarantine === 'record' || quarantine === 'file';
    if (blocked && (action === 'New Pilot' || action === 'Enter Ship')) {
        return true;
    }
    return action === 'Enter Ship' && !canEnterShip(state);
}

const RETAIL_BUTTON_SPECS = [
    ['New Pilot', '8050', 120, 61, 349, 400],
    ['Open Pilot', '8051', 99, 60, 344, 464],
    ['Quit Nova', '8052', 100, 60, 345, 528],
    ['Enter Ship', '8053', 120, 60, 555, 401],
    ['Set Prefs', '8054', 99, 61, 581, 464],
    ['About Nova', '8055', 98, 60, 580, 528],
] as const;

export function retailRolloverPosition(): { left: number; top: number } {
    return {
        left: RETAIL_ROLLOVER_SLOT.left,
        top: RETAIL_ROLLOVER_SLOT.top,
    };
}

type RetailMenuAssets = {
    background: string;
    logo: string;
    logoFrameCount: number;
    buttons: Record<string, string>;
    rollover?: string;
};

type RetailMenuLoad = {
    assets: RetailMenuAssets;
    rollover: Promise<string | undefined>;
};

export type RetailMenuAssetStatus = 'loading' | 'ready' | 'unavailable';

export function menuPresentationForRetailAssets(
    status: RetailMenuAssetStatus,
): 'fallback' | 'retail' {
    return status === 'ready' ? 'retail' : 'fallback';
}

function preloadImage(url: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => {
            void image.decode().then(() => resolve(image)).catch(reject);
        };
        image.onerror = () =>
            reject(new Error(`Failed to load menu artwork: ${url}`));
        image.src = url;
    });
}

async function loadRetailMenuAssets(
    gameData: GameDataInterface | undefined,
): Promise<RetailMenuLoad | undefined> {
    if (!gameData) {
        return undefined;
    }

    try {
        const ids = await gameData.ids;
        const has = (type: 'PictImage' | 'SpriteSheetImage', id: string) =>
            (ids as unknown as Record<string, string[]>)[type]?.includes(id)
            ?? false;
        const buttonIds = ['8050', '8051', '8052', '8053', '8054', '8055'];
        if (!has('PictImage', 'nova:8000')
            || !has('PictImage', 'nova:8010')
            || buttonIds.some(id => !has('SpriteSheetImage', `nova:${id}`))) {
            return undefined;
        }
        const assets = {
            background: artworkUrl('PictImage', 'nova:8000'),
            logo: artworkUrl('PictImage', 'nova:8010'),
            logoFrameCount: 1,
            buttons: Object.fromEntries(buttonIds.map(id => [
                id, artworkUrl('SpriteSheetImage', `nova:${id}`),
            ])),
            rollover: undefined as string | undefined,
        };
        const rollover = has('SpriteSheetImage', 'nova:8020')
            ? artworkUrl('SpriteSheetImage', 'nova:8020')
            : undefined;
        const [, logoImage] = await Promise.all([
            preloadImage(assets.background),
            preloadImage(assets.logo),
            ...Object.values(assets.buttons).map(preloadImage),
        ]);
        assets.logoFrameCount = Math.max(
            1,
            Math.floor(logoImage.naturalHeight / LOGO_FRAME_HEIGHT),
        );
        const rolloverLoad = rollover
            ? preloadImage(rollover)
                .then(() => rollover)
                .catch(() => undefined)
            : Promise.resolve(undefined);
        return { assets, rollover: rolloverLoad };
    } catch {
        // A server without the retail data should retain the usable DOM menu.
        return undefined;
    }
}

function makeRetailButton(
    text: RetailMenuAction,
    spriteUrl: string,
    width: number,
    height: number,
    x: number,
    y: number,
    onRollover?: (event: MenuRolloverEvent) => void,
): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.setAttribute('aria-label', text);
    button.title = text;
    button.className = 'nova-retail-btn';
    button.style.left = `${x}px`;
    button.style.top = `${y}px`;
    button.style.width = `${width}px`;
    button.style.height = `${height}px`;
    button.style.backgroundImage = `url("${spriteUrl}")`;
    button.style.backgroundSize = `${width * 2}px auto`;
    const setFrame = (frame: number) => {
        if (!button.disabled) {
            button.style.backgroundPosition = `${-width * frame}px 0`;
        }
    };
    button.addEventListener('mouseenter', () => {
        setFrame(1);
        onRollover?.({ type: 'pointer-enter', action: text });
    });
    button.addEventListener('mouseleave', () => {
        setFrame(0);
        onRollover?.({ type: 'pointer-leave', action: text });
    });
    button.addEventListener('focus', () => {
        setFrame(1);
        onRollover?.({ type: 'focus', action: text });
    });
    button.addEventListener('blur', () => {
        setFrame(0);
        onRollover?.({ type: 'blur', action: text });
    });
    button.addEventListener('mousedown', () => setFrame(1));
    button.addEventListener('mouseup', () => setFrame(1));
    return button;
}

export function makePilotStatBlockElement(
    stats: PilotStatBlock | undefined,
    deathNotice?: string,
): HTMLElement | undefined {
    if (!stats) {
        return undefined;
    }
    ensureStartMenuStyles();
    const section = document.createElement('section');
    section.className = 'nova-pilot-stats';
    section.dataset.pilotStats = '';
    section.setAttribute('aria-label', 'Pilot statistics');
    const makeColumn = (fields: readonly { label: string; value: string }[]) => {
        const list = document.createElement('dl');
        for (const field of fields) {
            const row = document.createElement('div');
            const label = document.createElement('dt');
            label.textContent = field.label;
            const value = document.createElement('dd');
            value.textContent = field.value;
            row.append(label, value);
            list.appendChild(row);
        }
        return list;
    };
    section.append(makeColumn(stats.left), makeColumn(stats.right));
    if (deathNotice) {
        const notice = document.createElement('p');
        notice.className = 'nova-pilot-death';
        notice.dataset.pilotDeath = '';
        notice.textContent = deathNotice;
        section.appendChild(notice);
    }
    return section;
}

/**
 * The menu remains DOM-based for keyboard and accessibility support. The
 * retail title screen is a 1024x768 composition: PICT 8000 is the background,
 * PICT 8010 is a seven-frame opaque logo animation, and the six button
 * sprites are placed using the cölr resource's original coordinates.
 */
export class StartMenu {
    private readonly root = document.createElement('div');
    private readonly scene = document.createElement('div');
    private readonly content = document.createElement('div');
    private logoAnimationFrame: number | undefined;
    private retailAssets: RetailMenuAssets | undefined;
    private retailAssetStatus: RetailMenuAssetStatus = 'loading';
    private dialogs: RetailMenuDialogs | undefined;
    private dialogCleanup: (() => void) | undefined;
    private menuRenderVersion = 0;
    private selectedGameMode: NovaGameMode = normalizeGameMode(
        typeof localStorage !== 'undefined'
            ? localStorage.getItem('novaGameMode')
            : undefined,
    );
    private selectedConquestFaction: ConquestFaction = normalizeConquestFaction(
        typeof localStorage !== 'undefined'
            ? localStorage.getItem('novaConquestFaction')
            : undefined,
    );
    private selectedSandboxOrigin: SandboxOriginId = normalizeSandboxOrigin(
        typeof localStorage !== 'undefined'
            ? localStorage.getItem('novaSandboxOrigin')
            : undefined,
    );
    private readonly targetPictImages =
        new PilotTargetPictureCache<HTMLImageElement>();
    private readonly resizeScene = () => {
        const scale = Math.min(
            window.innerWidth / DESIGN_WIDTH,
            window.innerHeight / DESIGN_HEIGHT,
        );
        this.scene.style.transform =
            `translate(-50%, -50%) scale(${scale})`;
    };

    constructor(
        private readonly gameData?: GameDataInterface,
        private readonly options: StartMenuOptions = {},
    ) {
        ensureStartMenuStyles();
        this.root.className = 'nova-menu-root';
        this.root.setAttribute('aria-label', 'Nova main menu');
        this.scene.className = 'nova-menu-scene';
        this.content.className = 'nova-menu-content';
        this.scene.appendChild(this.content);
        this.root.appendChild(this.scene);
        document.body.appendChild(this.root);
        window.addEventListener('resize', this.resizeScene);
        this.resizeScene();
    }

    async show(
        playerData: PlayerData | undefined,
        restoreSnapshot?: RestoreSnapshot,
        loadSnapshotSummaries?: LoadSnapshotSummaries,
        archivePilot?: ArchivePilot,
    ): Promise<StartMenuSelection> {
        let current = playerData?.playerState;
        let currentShip = playerData?.ship;
        const quarantine = playerData?.quarantine;
        let savedAt = playerData?.savedAt;
        let currentIsNew = false;
        const snapshots: PlayerSnapshotSummary[] = [
            ...(playerData?.snapshots ?? []),
        ];
        const refreshSnapshots = async () => {
            if (!loadSnapshotSummaries) {
                return snapshots;
            }
            const loaded = await loadSnapshotSummaries();
            snapshots.length = 0;
            snapshots.push(...loaded);
            return snapshots;
        };
        return new Promise(resolvePromise => {
            let resolved = false;
            const resolve = (
                state: PlayerState,
                continued: boolean,
                ship?: EncodedEntity,
            ) => {
                if (resolved) {
                    return;
                }
                resolved = true;
                this.dialogs?.clear();
                this.dialogCleanup?.();
                const activeElement = document.activeElement;
                if (activeElement instanceof HTMLElement) {
                    activeElement.blur();
                }
                this.stopLogoAnimation();
                window.removeEventListener('resize', this.resizeScene);
                showEnteringOverlay();
                this.root.remove();
                const previousFaction = state.conquestFaction;
                state.gameMode = this.selectedGameMode;
                if (this.selectedGameMode === 'conquest') {
                    state.conquestFaction = this.selectedConquestFaction;
                    ensureConquestPocketState(
                        state,
                        previousFaction !== undefined
                            && previousFaction !== this.selectedConquestFaction,
                    );
                } else if (state.gameMode === 'sandbox' && !state.sandboxOrigin) {
                    void applySandboxOrigin(state, this.selectedSandboxOrigin, this.gameData)
                        .finally(() => {
                            resolvePromise({ playerState: state, ship: undefined, continued });
                        });
                    return;
                }
                resolvePromise({ playerState: state, ship, continued });
            };
            let showMainMenu: (focusLabel?: string) => void;
            const onNewPilotCreated = (state: PlayerState) => {
                const previous = current;
                const previousShip = currentShip;
                const archive = shouldArchivePilot(
                    previous, currentIsNew, savedAt);
                const applyNewPilot = () => {
                    state.gameMode = this.selectedGameMode;
                    if (this.selectedGameMode === 'conquest') {
                        state.conquestFaction = this.selectedConquestFaction;
                        ensureConquestPocketState(state, true);
                    }
                    current = state;
                    currentShip = undefined;
                    savedAt = undefined;
                    currentIsNew = true;
                    showMainMenu('New Pilot');
                };
                if (!archive || !archivePilot || !previous) {
                    applyNewPilot();
                    return;
                }
                void archivePilot({
                    state: previous,
                    ship: previousShip,
                    replaceCurrent: state,
                }).then(updated => {
                    if (updated) {
                        snapshots.length = 0;
                        snapshots.push(...updated);
                    }
                    applyNewPilot();
                }).catch(() => applyNewPilot());
            };
            showMainMenu = (focusLabel?: string) => this.renderMainMenu(
                current,
                currentShip,
                quarantine,
                snapshots,
                savedAt,
                resolve,
                !currentIsNew,
                onNewPilotCreated,
                showMainMenu,
                focusLabel,
                refreshSnapshots,
            );
            this.dialogs = new RetailMenuDialogs({
                content: this.content,
                compatibilityProfile:
                    this.options.compatibilityProfile ?? 'modern',
                controls: this.options.controls,
                restoreSnapshot,
                resolveSystemName: async systemId => {
                    try {
                        return (await this.gameData?.data.System.get(systemId))
                            ?.name;
                    } catch {
                        return undefined;
                    }
                },
                onBack: showMainMenu,
                onPilotSelected: (state, selectedAt, ship) => {
                    current = state;
                    currentShip = ship;
                    savedAt = selectedAt;
                    currentIsNew = false;
                    void refreshSnapshots().finally(() =>
                        showMainMenu('Open Pilot'));
                },
            });
            const upgradeVisibleMenu = () => {
                if (!this.root.isConnected
                    || !this.content.querySelector('[data-menu-action]')) {
                    return;
                }
                const activeElement = document.activeElement;
                const focusLabel = activeElement instanceof HTMLElement
                    && this.content.contains(activeElement)
                    ? activeElement.dataset.menuAction
                    : undefined;
                showMainMenu(focusLabel);
            };
            showMainMenu();
            void loadRetailMenuAssets(this.gameData).then(retailLoad => {
                if (!retailLoad) {
                    this.retailAssetStatus = 'unavailable';
                    return;
                }
                this.retailAssets = retailLoad.assets;
                this.retailAssetStatus = 'ready';
                upgradeVisibleMenu();
                void retailLoad.rollover.then(rollover => {
                    if (!rollover
                        || this.retailAssets !== retailLoad.assets) {
                        return;
                    }
                    retailLoad.assets.rollover = rollover;
                    upgradeVisibleMenu();
                });
            });
        });
    }

    private renderMainMenu(
        existing: PlayerState | undefined,
        existingShip: EncodedEntity | undefined,
        quarantine: PlayerQuarantine | undefined,
        snapshots: PlayerSnapshotSummary[],
        savedAt: number | undefined,
        resolve: (
            state: PlayerState,
            continued: boolean,
            ship?: EncodedEntity,
        ) => void,
        continued: boolean,
        onNewPilotCreated: (state: PlayerState) => void,
        showMainMenu: (focusLabel?: string) => void,
        focusLabel?: string,
        refreshSnapshots?: () => Promise<readonly PlayerSnapshotSummary[]>,
    ) {
        const renderVersion = ++this.menuRenderVersion;
        this.dialogs?.clear();
        this.dialogCleanup?.();
        this.dialogCleanup = undefined;
        this.stopLogoAnimation();
        for (const artwork of this.scene.querySelectorAll(
            '[data-nova-menu-artwork]')) {
            artwork.remove();
        }
        this.content.replaceChildren();
        this.content.className = 'nova-menu-content';

        const quarantineNotice = pilotQuarantineNotice(quarantine);
        const invokeAction = (action: RetailMenuAction, stopLogo: boolean) => {
            if (action === 'New Pilot') {
                this.menuRenderVersion++;
                this.showNameEntry(
                    onNewPilotCreated,
                    () => showMainMenu('New Pilot'),
                );
            } else if (action === 'Enter Ship') {
                if (canEnterShip(existing)) {
                    resolve(existing, continued, existingShip);
                }
            } else if (action === 'Open Pilot') {
                this.menuRenderVersion++;
                if (stopLogo) this.stopLogoAnimation(true);
                this.dialogs?.showOpenPilot(
                    existing,
                    existingShip,
                    snapshots,
                    savedAt,
                    refreshSnapshots,
                );
            } else if (action === 'Set Prefs') {
                this.menuRenderVersion++;
                if (stopLogo) this.stopLogoAnimation(true);
                this.dialogs?.showPreferences();
            } else if (action === 'Quit Nova') {
                this.menuRenderVersion++;
                if (stopLogo) this.stopLogoAnimation(true);
                this.dialogs?.showQuit();
            } else if (action === 'About Nova') {
                this.menuRenderVersion++;
                if (stopLogo) this.stopLogoAnimation(true);
                this.dialogs?.showAbout();
            }
        };

        if (menuPresentationForRetailAssets(this.retailAssetStatus) === 'retail'
            && this.retailAssets) {
            this.scene.style.backgroundImage =
                `url("${this.retailAssets.background}")`;
            const title = document.createElement('h1');
            title.dataset.novaMenuArtwork = '';
            title.textContent = 'Escape Velocity Nova';
            title.className = 'nova-sr-only';

            const logo = document.createElement('div');
            logo.dataset.novaMenuArtwork = '';
            logo.dataset.novaLogo = '';
            logo.setAttribute('role', 'img');
            logo.setAttribute('aria-label', 'Escape Velocity Nova');
            logo.className = 'nova-menu-logo';
            logo.style.backgroundImage = `url("${this.retailAssets.logo}")`;
            // PICT 8010 contains the background pixels around the logo. It is
            // opaque by design, so it must be drawn at cölr LogoX/LogoY
            // (191,162) rather than treated as a centered transparent image.
            let logoFrame = 0;
            let nextFrameAt: number | undefined;
            const displayLogoFrame = (frame: number, now: number) => {
                logo.style.backgroundPosition =
                    `0 -${frame * LOGO_FRAME_HEIGHT}px`;
                logo.dataset.logoFrame = String(frame);
                logo.dataset.logoTimestamp = String(now);
            };
            const advanceLogo = (now: number) => {
                nextFrameAt ??= now + RETAIL_LOGO_FRAME_DURATION_MS;
                if (now >= nextFrameAt) {
                    logoFrame = nextLogoFrame(
                        logoFrame,
                        Math.random(),
                        this.retailAssets?.logoFrameCount,
                    );
                    displayLogoFrame(logoFrame, now);
                    nextFrameAt = nextLogoFrameDeadline(
                        now,
                        nextFrameAt,
                        RETAIL_LOGO_FRAME_DURATION_MS,
                    );
                }
                this.logoAnimationFrame =
                    window.requestAnimationFrame(advanceLogo);
            };
            displayLogoFrame(logoFrame, performance.now());
            this.logoAnimationFrame = window.requestAnimationFrame(advanceLogo);
            this.scene.insertBefore(title, this.content);
            this.scene.insertBefore(logo, this.content);

            let rolloverState: MenuRolloverState = {};
            let rollover: HTMLDivElement | undefined;
            const displayRolloverFrame = () => {
                if (!rollover) {
                    return;
                }
                const frame = menuRolloverFrame(rolloverState);
                rollover.style.backgroundPosition =
                    `${-ROLLOVER_WIDTH * frame}px 0`;
                rollover.dataset.rolloverFrame = String(frame);
            };
            const updateRollover = (event: MenuRolloverEvent) => {
                rolloverState = nextMenuRolloverState(rolloverState, event);
                if (event.type === 'pointer-leave' || event.type === 'blur') {
                    // Browser transitions dispatch leave/blur before the next
                    // enter/focus. Rendering after that event pair prevents a
                    // one-frame flash of the idle art between buttons.
                    queueMicrotask(displayRolloverFrame);
                } else {
                    displayRolloverFrame();
                }
            };
            if (this.retailAssets.rollover) {
                rollover = document.createElement('div');
                rollover.dataset.menuRollover = '';
                rollover.setAttribute('aria-hidden', 'true');
                rollover.className = 'nova-menu-rollover';
                rollover.style.backgroundImage =
                    `url("${this.retailAssets.rollover}")`;
                displayRolloverFrame();
                this.content.appendChild(rollover);
            }
            for (const [
                label, id, width, height, x, y,
            ] of RETAIL_BUTTON_SPECS) {
                const button = makeRetailButton(
                    label, this.retailAssets.buttons[id],
                    width, height, x, y,
                    rollover ? updateRollover : undefined);
                button.dataset.menuAction = label;
                button.disabled = isStartMenuActionDisabled(
                    label, existing, quarantine);
                if (id === '8050' && button.disabled && quarantineNotice) {
                    button.title = quarantineNotice;
                } else if (id === '8051') {
                    button.title = 'Choose a saved pilot or snapshot';
                } else if (id === '8053') {
                    button.title = quarantineNotice
                        ?? pilotDeathNotice(existing)
                        ?? (existing
                            ? 'Enter the ship with the selected pilot'
                            : 'No saved pilot selected');
                }
                button.addEventListener('click', () => {
                    if (!button.disabled) {
                        invokeAction(label, true);
                    }
                });
                this.content.appendChild(button);
            }
            this.content.appendChild(this.makeGameModeSelectorElement(true, existing));
            if (quarantineNotice) {
                const notice = document.createElement('p');
                notice.className = 'nova-pilot-quarantine';
                notice.dataset.pilotQuarantine = '';
                notice.textContent = quarantineNotice;
                this.content.appendChild(notice);
            }
            void buildPilotStatBlock(existing, this.gameData)
                .then(stats => {
                    if (renderVersion !== this.menuRenderVersion
                        || !this.root.isConnected
                        || !this.content.querySelector('[data-menu-action]')
                        || !stats) {
                        return;
                    }
                    const statBlock = makePilotStatBlockElement(
                        stats,
                        pilotDeathNotice(existing),
                    );
                    if (statBlock) {
                        this.content.appendChild(statBlock);
                        void this.targetPictureFor(stats).then(image => {
                            if (!image
                                || renderVersion !== this.menuRenderVersion
                                || !this.root.isConnected
                                || !this.content.querySelector(
                                    '[data-menu-action]')) {
                                return;
                            }
                            this.content.appendChild(image);
                        });
                    }
                })
                .catch(() => {
                    // A malformed old save should not make the menu unusable.
                });
        } else {
            this.scene.style.backgroundImage = '';
            this.content.className = 'nova-menu-content nova-menu-fallback-content';
            const fallback = document.createElement('section');
            fallback.className = 'nova-panel nova-fallback-panel';
            const title = document.createElement('h1');
            title.textContent = 'Escape Velocity Nova';
            title.className = 'nova-fallback-title';
            fallback.appendChild(title);
            const deathNotice = pilotDeathNotice(existing);
            const noticeText = quarantineNotice ?? deathNotice;
            if (noticeText) {
                const notice = document.createElement('p');
                if (quarantineNotice) {
                    notice.dataset.pilotQuarantine = '';
                } else {
                    notice.dataset.pilotDeath = '';
                }
                notice.textContent = noticeText;
                notice.className = 'nova-fallback-notice';
                fallback.appendChild(notice);
            }
            const actions = document.createElement('div');
            actions.className = 'nova-fallback-actions';
            const labels = [
                'New Pilot',
                'Enter Ship',
                'Open Pilot',
                'Set Prefs',
                'Quit Nova',
                'About Nova',
            ] as const;
            for (const label of labels) {
                const button = makeThemedButton(label);
                button.dataset.menuAction = label;
                button.disabled = isStartMenuActionDisabled(
                    label, existing, quarantine);
                if (button.disabled) {
                    button.title = quarantineNotice
                        ?? pilotDeathNotice(existing)
                        ?? 'No saved pilot selected';
                }
                button.addEventListener('click', () => {
                    if (!button.disabled) {
                        invokeAction(label, false);
                    }
                });
                actions.appendChild(button);
            }
            fallback.appendChild(actions);
            fallback.appendChild(this.makeGameModeSelectorElement(false, existing));
            this.content.appendChild(fallback);
        }
        if (focusLabel) {
            window.requestAnimationFrame(() => {
                const button = this.content.querySelector<HTMLButtonElement>(
                    `[data-menu-action="${focusLabel}"]`,
                );
                button?.focus();
            });
        }
    }

    private makeGameModeSelectorElement(
        retailLayout: boolean,
        existing: PlayerState | undefined,
    ): HTMLElement {
        if (existing?.gameMode) {
            this.selectedGameMode = normalizeGameMode(existing.gameMode);
        }
        if (existing?.conquestFaction) {
            this.selectedConquestFaction = normalizeConquestFaction(
                existing.conquestFaction,
            );
        }
        if (existing?.sandboxOrigin) {
            this.selectedSandboxOrigin = normalizeSandboxOrigin(existing.sandboxOrigin);
        }
        const wrapper = document.createElement('div');
        wrapper.dataset.gameModeSelector = '';
        wrapper.className = retailLayout
            ? 'nova-mode-selector nova-mode-retail'
            : 'nova-mode-selector nova-mode-fallback';
        const modeRow = document.createElement('div');
        modeRow.style.cssText = 'display: inline-flex; align-items: center; gap: 6px;';
        const label = document.createElement('label');
        label.textContent = 'Realm:';
        const select = document.createElement('select');
        select.setAttribute('aria-label', 'Game mode selector');
        select.className = 'nova-mode-select';
        for (const option of GAME_MODE_OPTIONS) {
            const opt = document.createElement('option');
            opt.value = option.id;
            opt.textContent = option.label;
            opt.title = option.description;
            opt.selected = option.id === this.selectedGameMode;
            select.appendChild(opt);
        }
        modeRow.append(label, select);

        const factionRow = document.createElement('div');
        factionRow.dataset.conquestFactionSelector = '';
        factionRow.style.cssText = `
          display: ${this.selectedGameMode === 'conquest' ? 'inline-flex' : 'none'};
          align-items: center; gap: 5px;
        `;
        const factionLabel = document.createElement('span');
        factionLabel.textContent = 'Faction:';
        factionRow.appendChild(factionLabel);

        const factionButtons: Array<{
            id: ConquestFaction;
            button: HTMLButtonElement;
            accentColor: string;
        }> = [];

        const syncFactionButtonStyles = () => {
            for (const entry of factionButtons) {
                const active = entry.id === this.selectedConquestFaction;
                entry.button.setAttribute('aria-pressed', String(active));
                entry.button.style.borderColor = active ? entry.accentColor : '#5a3a32';
                entry.button.style.background = active
                    ? (entry.id === 'federation'
                        ? 'rgba(59, 130, 246, 0.28)'
                        : 'rgba(239, 68, 68, 0.28)')
                    : '#140808';
                entry.button.style.color = active ? '#ffffff' : '#c9b4a0';
                entry.button.style.fontWeight = active ? '700' : '400';
            }
        };

        for (const option of CONQUEST_FACTION_OPTIONS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.conquestFaction = option.id;
            btn.textContent = option.shortLabel;
            btn.title = option.description;
            btn.style.cssText = `
              padding: 2px 8px; border-radius: 2px; border: 1px solid #5a3a32;
              background: #140808; color: #c9b4a0; font: inherit; cursor: pointer;
              transition: background 120ms ease, border-color 120ms ease;
            `;
            btn.addEventListener('click', () => {
                this.selectedConquestFaction = option.id;
                if (existing) {
                    existing.conquestFaction = option.id;
                }
                try {
                    if (typeof localStorage !== 'undefined') {
                        localStorage.setItem('novaConquestFaction', option.id);
                    }
                } catch {
                    // Ignore storage quota / privacy mode errors
                }
                syncFactionButtonStyles();
            });
            factionButtons.push({
                id: option.id,
                button: btn,
                accentColor: option.accentColor,
            });
            factionRow.appendChild(btn);
        }
        syncFactionButtonStyles();

        const originRow = document.createElement('div');
        originRow.dataset.sandboxOriginSelector = '';
        originRow.style.cssText = `
          display: ${this.selectedGameMode === 'sandbox' ? 'inline-flex' : 'none'};
          align-items: center; justify-content: center; flex-wrap: wrap; gap: 6px;
        `;
        const originLabel = document.createElement('label');
        originLabel.textContent = 'Career Origin:';
        const originSelect = document.createElement('select');
        originSelect.setAttribute('aria-label', 'Sandbox career origin');
        originSelect.className = 'nova-mode-select';
        for (const origin of SANDBOX_ORIGIN_LIST) {
            const opt = document.createElement('option');
            opt.value = origin.id;
            opt.textContent = origin.name;
            opt.title = origin.description;
            opt.selected = origin.id === this.selectedSandboxOrigin;
            originSelect.appendChild(opt);
        }
        const originHint = document.createElement('span');
        originHint.dataset.sandboxOriginSummary = '';
        originHint.textContent = getSandboxOrigin(this.selectedSandboxOrigin).tagline;
        originHint.style.cssText = `
          color: #f0c98a; font-size: ${retailLayout ? '9px' : '11px'};
        `;
        originSelect.addEventListener('change', () => {
            this.selectedSandboxOrigin = normalizeSandboxOrigin(originSelect.value);
            originHint.textContent = getSandboxOrigin(this.selectedSandboxOrigin).tagline;
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('novaSandboxOrigin', this.selectedSandboxOrigin);
                }
            } catch {
                // Ignore storage quota / privacy mode errors
            }
        });
        originRow.append(originLabel, originSelect, originHint);

        select.addEventListener('change', () => {
            this.selectedGameMode = normalizeGameMode(select.value);
            factionRow.style.display = this.selectedGameMode === 'conquest'
                ? 'inline-flex'
                : 'none';
            originRow.style.display = this.selectedGameMode === 'sandbox'
                ? 'inline-flex'
                : 'none';
            if (existing) {
                existing.gameMode = this.selectedGameMode;
                if (this.selectedGameMode === 'conquest') {
                    existing.conquestFaction = this.selectedConquestFaction;
                }
            }
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('novaGameMode', this.selectedGameMode);
                }
            } catch {
                // Ignore storage quota / privacy mode errors
            }
        });
        wrapper.append(modeRow, factionRow, originRow);
        return wrapper;
    }

    private stopLogoAnimation(removeArtwork = false) {
        if (this.logoAnimationFrame !== undefined) {
            window.cancelAnimationFrame(this.logoAnimationFrame);
            this.logoAnimationFrame = undefined;
        }
        if (removeArtwork) {
            for (const artwork of this.scene.querySelectorAll(
                '[data-nova-menu-artwork]')) {
                artwork.remove();
            }
        }
    }

    private targetPictureFor(
        stats: PilotStatBlock,
    ): Promise<HTMLImageElement | undefined> {
        return this.targetPictImages.get(stats, current =>
            requestPilotTargetPicture(current, this.gameData)
                .then(async targetPict => {
                    if (!targetPict) {
                        return undefined;
                    }
                    const image = await preloadImage(
                        artworkUrl('PictImage', targetPict),
                    );
                    image.dataset.pilotTargetPict = targetPict;
                    image.className = 'nova-pilot-target-pict';
                    image.alt = `${
                        current.left.find(
                            field => field.label === 'Ship Class',
                        )?.value ?? 'Pilot ship'
                    } targeting silhouette`;
                    return image;
                })
                .catch(() => undefined),
        );
    }

    private showNameEntry(
        onCreated: (state: PlayerState) => void,
        showMainMenu: () => void,
    ) {
        this.dialogs?.clear();
        this.dialogCleanup?.();
        this.dialogCleanup = undefined;
        this.stopLogoAnimation();
        this.content.replaceChildren();
        const isSandbox = this.selectedGameMode === 'sandbox';
        const dialog = document.createElement('section');
        dialog.tabIndex = -1;
        dialog.className = 'nova-panel nova-dialog nova-dialog-name';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', 'Create new pilot');
        if (isSandbox) {
            dialog.style.left = '212px';
            dialog.style.top = '196px';
            dialog.style.width = '600px';
        }
        const heading = document.createElement('h2');
        heading.textContent = isSandbox ? 'NEW FREELANCER PILOT' : 'NEW PILOT';
        heading.className = 'nova-dialog-heading';
        const subtitle = document.createElement('p');
        subtitle.textContent = isSandbox
            ? 'Enter your callsign and choose your starting career'
            : 'Enter your name, Captain';
        subtitle.className = 'nova-dialog-subtitle';
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 32;
        input.autocomplete = 'off';
        input.placeholder = 'Pilot name';
        input.value = INITIAL_PLAYER_STATE.pilotName;
        input.className = 'nova-name-input';

        let originGrid: HTMLDivElement | undefined;
        if (isSandbox) {
            originGrid = document.createElement('div');
            originGrid.dataset.sandboxOriginPicker = '';
            originGrid.style.cssText = `
              display: grid; grid-template-columns: 1fr 1fr; gap: 10px;
              margin: 0 0 16px; text-align: left;
            `;
            const cardButtons: HTMLButtonElement[] = [];
            const updateCardStyles = () => {
                for (const card of cardButtons) {
                    const selected = card.dataset.sandboxOrigin === this.selectedSandboxOrigin;
                    card.setAttribute('aria-pressed', selected ? 'true' : 'false');
                    card.style.borderColor = selected ? '#f0a868' : '#5c3028';
                    card.style.background = selected
                        ? 'linear-gradient(#341610, #1f0c09)'
                        : 'linear-gradient(#1a0b09, #100605)';
                    card.style.boxShadow = selected
                        ? '0 0 0 1px rgba(240, 168, 104, 0.45), inset 0 1px 4px rgba(0,0,0,0.6)'
                        : 'inset 0 1px 4px rgba(0,0,0,0.6)';
                }
            };
            for (const origin of SANDBOX_ORIGIN_LIST) {
                const card = document.createElement('button');
                card.type = 'button';
                card.dataset.sandboxOrigin = origin.id;
                card.style.cssText = `
                  padding: 9px 11px; border: 1px solid #5c3028; border-radius: 3px;
                  color: #f4e2d0; text-align: left; cursor: pointer;
                  font: 11px/14px Geneva, Arial, sans-serif;
                `;
                const title = document.createElement('div');
                title.textContent = origin.name;
                title.style.cssText = 'font-weight: bold; font-size: 13px; color: #ffe0b8; margin-bottom: 3px;';
                const tag = document.createElement('div');
                tag.textContent = origin.tagline;
                tag.style.cssText = 'font-size: 10px; color: #e8b37a; margin-bottom: 4px;';
                const desc = document.createElement('div');
                desc.textContent = origin.description;
                desc.style.cssText = 'font-size: 10px; color: #c9beb2;';
                card.append(title, tag, desc);
                card.addEventListener('click', () => {
                    this.selectedSandboxOrigin = origin.id;
                    try {
                        if (typeof localStorage !== 'undefined') {
                            localStorage.setItem('novaSandboxOrigin', origin.id);
                        }
                    } catch {
                        // Ignore storage errors
                    }
                    updateCardStyles();
                });
                cardButtons.push(card);
                originGrid.appendChild(card);
            }
            updateCardStyles();
        }

        const launch = makeThemedButton('Launch', 'nova-btn-wide');
        const cancel = makeThemedButton('Back', 'nova-btn-wide');
        const actions = document.createElement('div');
        actions.className = 'nova-dialog-actions';
        actions.append(launch, cancel);
        if (originGrid) {
            dialog.append(heading, subtitle, input, originGrid, actions);
        } else {
            dialog.append(heading, subtitle, input, actions);
        }
        this.content.appendChild(dialog);
        input.focus();
        let submitting = false;
        const submit = async () => {
            if (submitting) {
                return;
            }
            submitting = true;
            launch.disabled = true;
            const name = input.value.trim();
            const state = await fetchNewPilotState();
            state.pilotName = name || state.pilotName
                || INITIAL_PLAYER_STATE.pilotName;
            if (this.selectedGameMode === 'sandbox') {
                await applySandboxOrigin(state, this.selectedSandboxOrigin, this.gameData);
            }
            onCreated(state);
        };
        const goBack = () => {
            input.blur();
            showMainMenu();
        };
        launch.addEventListener('click', () => void submit());
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
            }
        });
        cancel.addEventListener('click', goBack);
        this.dialogCleanup = containDialogFocus(dialog, goBack, launch);
    }
}

export class EscapeMenu {
    readonly root = document.createElement('div');
    private readonly card = document.createElement('div');
    private shown = false;

    constructor(
        private readonly onResume: () => void,
        private readonly onMainMenu: () => void | Promise<void>,
    ) {
        ensureStartMenuStyles();
        this.root.className = 'nova-menu-root nova-escape-root';
        this.card.className = 'nova-panel nova-escape-card';
        const heading = document.createElement('h2');
        heading.textContent = 'Paused';
        heading.className = 'nova-escape-heading';
        const resume = makeThemedButton('Resume', 'nova-btn-full');
        const mainMenu = makeThemedButton('Return to Main Menu', 'nova-btn-full');
        this.card.append(heading, resume, mainMenu);
        this.root.appendChild(this.card);
        document.body.appendChild(this.root);
        resume.addEventListener('click', () => {
            this.hide();
            this.onResume();
        });
        mainMenu.addEventListener('click', () => {
            mainMenu.disabled = true;
            void Promise.resolve(this.onMainMenu()).finally(() => {
                mainMenu.disabled = false;
            });
        });
    }

    get visible() {
        return this.shown;
    }

    show() {
        this.shown = true;
        this.root.style.display = 'flex';
    }

    hide() {
        this.shown = false;
        this.root.style.display = 'none';
    }
}
