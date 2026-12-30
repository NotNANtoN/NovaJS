import { fetchNewPilotState } from './new_pilot_state';
import { setActivePlayerRealm } from '../communication/player_identity';
import {
    createInitialPlayerState,
    PlayerData,
    PlayerQuarantine,
    PlayerState,
    PlayerSnapshotSummary,
} from '../nova_plugin/player_state';
import {
    CONQUEST_STARTING_SHIP_ID,
    ensureConquestPocketState,
} from '../nova_plugin/conquest_config';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { artworkUrl } from './artwork_url';
import { reportClientError } from './client_telemetry';
import {
    formatEnteringSystemTitle,
    showEnteringOverlay,
} from '../display/flight_load_overlay';
import { domModalManager } from '../ui/dom_modal_manager';
import {
    CompatibilityProfileName,
    canEnterShip,
    containDialogFocus,
    makeThemedButton,
    shouldArchivePilot,
} from './start_menu_dialog_helpers';
import type {
    RetailDialogOptions,
    RetailMenuDialogs,
} from './start_menu_dialogs';
import { ensureStartMenuStyles } from './start_menu_styles';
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
    buildPilotStatBlock,
    menuRolloverFrame,
    nextMenuRolloverState,
    normalizeConquestFaction,
    normalizeGameMode,
    requestPilotTargetPicture,
} from './start_menu_model';

export type StartMenuDialogsModule = typeof import('./start_menu_dialogs');

/**
 * Creates a cached dynamic loader for the Start Menu dialogs chunk.
 * Reuses the in-flight/resolved promise across clicks and automatically clears
 * the cache on transient load failures so a subsequent click can retry cleanly.
 */
export function createStartMenuDialogsLoader<T = StartMenuDialogsModule>(
    importer: () => Promise<T> = () => import('./start_menu_dialogs') as Promise<T>,
): () => Promise<T> {
    let cached: Promise<T> | undefined;
    return () => {
        if (!cached) {
            cached = importer().catch(error => {
                cached = undefined;
                throw error;
            });
        }
        return cached;
    };
}

export const loadStartMenuDialogsModule = createStartMenuDialogsLoader();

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

export type LoadRealmPlayerData = (
    realm: NovaGameMode,
) => Promise<PlayerData | undefined>;

export interface StartMenuOptions {
    compatibilityProfile?: CompatibilityProfileName;
    controls?: unknown;
    loadRealmPlayerData?: LoadRealmPlayerData;
    loadDialogs?: () => Promise<StartMenuDialogsModule>;
}

const DESIGN_WIDTH = 1024;
const DESIGN_HEIGHT = 768;
const LOGO_FRAME_HEIGHT = 209;
const ROLLOVER_WIDTH = 136;
const ROLLOVER_HEIGHT = 98;
const INITIAL_PLAYER_STATE = createInitialPlayerState();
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

const REALM_BAY_LABELS: Readonly<Record<NovaGameMode, string>> = {
    story: 'STORY',
    ffa_mega: 'SOL ARENA',
    ffa: 'CORRIDOR',
    conquest: 'CONQUEST',
};

const REALM_BAY_ARIA_LABELS: Readonly<Record<NovaGameMode, string>> = {
    story: 'Story & Co-op Universe',
    ffa_mega: 'Sol Arena — FFA Mega-System',
    ffa: 'FFA Corridor (Legacy)',
    conquest: 'Galactic Conquest',
};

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

function isCompactViewport(): boolean {
    return typeof window !== 'undefined' && window.innerWidth <= 640;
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
    button.style.left = `${(x / DESIGN_WIDTH) * 100}%`;
    button.style.top = `${(y / DESIGN_HEIGHT) * 100}%`;
    button.style.width = `${(width / DESIGN_WIDTH) * 100}%`;
    button.style.height = `${(height / DESIGN_HEIGHT) * 100}%`;
    button.style.backgroundImage = `url("${spriteUrl}")`;
    button.style.backgroundSize = '200% 100%';
    const setFrame = (frame: number) => {
        if (!button.disabled) {
            button.style.backgroundPosition = frame === 0 ? '0% 0%' : '100% 0%';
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

function makePilotStatBlockElement(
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
    private dialogOptions: RetailDialogOptions | undefined;
    private dialogCleanup: (() => void) | undefined;
    private menuRenderVersion = 0;
    private inDialog = false;
    private dialogLoadErrorNotice: string | undefined;
    private selectedGameMode: NovaGameMode = normalizeGameMode(
        (() => {
            try {
                return typeof localStorage !== 'undefined'
                    ? localStorage.getItem('novaGameMode')
                    : undefined;
            } catch {
                return undefined;
            }
        })(),
    );
    private selectedConquestFaction: ConquestFaction = normalizeConquestFaction(
        (() => {
            try {
                return typeof localStorage !== 'undefined'
                    ? localStorage.getItem('novaConquestFaction')
                    : undefined;
            } catch {
                return undefined;
            }
        })(),
    );
    private readonly targetPictImages =
        new PilotTargetPictureCache<HTMLImageElement>();
    private lastCompactViewport = isCompactViewport();
    private onViewportModeChange?: () => void;
    private readonly handleViewportResize = () => {
        const compact = isCompactViewport();
        if (compact !== this.lastCompactViewport) {
            this.lastCompactViewport = compact;
            this.onViewportModeChange?.();
        }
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
        window.addEventListener('resize', this.handleViewportResize);
    }

    async show(
        playerData: PlayerData | undefined,
        restoreSnapshot?: RestoreSnapshot,
        loadSnapshotSummaries?: LoadSnapshotSummaries,
        archivePilot?: ArchivePilot,
    ): Promise<StartMenuSelection> {
        interface RealmPilotSlot {
            current: PlayerState | undefined;
            ship: EncodedEntity | undefined;
            quarantine: PlayerQuarantine | undefined;
            savedAt: number | undefined;
            snapshots: PlayerSnapshotSummary[];
            isNew: boolean;
            loaded: boolean;
            loadingPromise?: Promise<void>;
        }
        const emptySlot = (): RealmPilotSlot => ({
            current: undefined,
            ship: undefined,
            quarantine: undefined,
            savedAt: undefined,
            snapshots: [],
            isNew: false,
            loaded: false,
            loadingPromise: undefined,
        });
        const slots: Record<NovaGameMode, RealmPilotSlot> = {
            story: emptySlot(),
            ffa_mega: emptySlot(),
            ffa: emptySlot(),
            conquest: emptySlot(),
        };
        let needsInitialRealmSync = false;
        if (playerData?.playerState) {
            const pilotRealm = normalizeGameMode(playerData.playerState.gameMode);
            if (pilotRealm === this.selectedGameMode || !this.options.loadRealmPlayerData) {
                this.selectedGameMode = pilotRealm;
                setActivePlayerRealm(pilotRealm);
                if (pilotRealm === 'conquest' && playerData.playerState.conquestFaction) {
                    this.selectedConquestFaction = normalizeConquestFaction(
                        playerData.playerState.conquestFaction,
                    );
                }
                slots[pilotRealm] = {
                    current: playerData.playerState,
                    ship: playerData.ship,
                    quarantine: playerData.quarantine,
                    savedAt: playerData.savedAt,
                    snapshots: [...(playerData.snapshots ?? [])],
                    isNew: false,
                    loaded: true,
                };
            } else {
                // Loaded pilot belongs to a different realm than the active realm
                // slot (e.g., a legacy pilot stored on the other token or a
                // cross-tab realm toggle during boot). Do not cross-contaminate
                // either slot; re-sync the active realm with the server.
                needsInitialRealmSync = true;
            }
        } else if (playerData) {
            slots[this.selectedGameMode] = {
                current: undefined,
                ship: playerData.ship,
                quarantine: playerData.quarantine,
                savedAt: playerData.savedAt,
                snapshots: [...(playerData.snapshots ?? [])],
                isNew: false,
                loaded: true,
            };
        } else {
            slots[this.selectedGameMode].loaded = true;
        }
        const activeSlot = (): RealmPilotSlot => slots[this.selectedGameMode];
        let realmSwitchSeq = 0;

        const refreshSnapshots = async () => {
            const slot = activeSlot();
            if (!loadSnapshotSummaries) {
                return slot.snapshots;
            }
            const loaded = await loadSnapshotSummaries();
            slot.snapshots.length = 0;
            slot.snapshots.push(...loaded);
            return slot.snapshots;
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
                this.dialogOptions = undefined;
                this.dialogCleanup?.();
                this.onViewportModeChange = undefined;
                const activeElement = document.activeElement;
                if (activeElement instanceof HTMLElement) {
                    activeElement.blur();
                }
                this.stopLogoAnimation();
                window.removeEventListener('resize', this.handleViewportResize);
                const launchRealm = this.selectedGameMode;
                setActivePlayerRealm(launchRealm);
                if (launchRealm === 'conquest') {
                    const previousFaction = state.conquestFaction;
                    state.gameMode = 'conquest';
                    state.conquestFaction = this.selectedConquestFaction;
                    ensureConquestPocketState(
                        state,
                        previousFaction !== undefined
                            && previousFaction !== this.selectedConquestFaction,
                    );
                } else if (launchRealm === 'ffa' || launchRealm === 'ffa_mega') {
                    state.gameMode = launchRealm;
                    delete state.conquestFaction;
                    if (!continued) {
                        state.shipId = CONQUEST_STARTING_SHIP_ID;
                    }
                    ensureConquestPocketState(state, !continued);
                } else {
                    state.gameMode = 'story';
                }
                const cachedSysName = state.currentSystem
                    ? this.gameData?.data.System?.getCached?.(state.currentSystem)?.name
                    : undefined;
                showEnteringOverlay(
                    formatEnteringSystemTitle(cachedSysName, launchRealm),
                    2,
                    'Preparing launch sequence...',
                );
                this.root.remove();
                resolvePromise({ playerState: state, ship, continued });
            };
            let showMainMenu: (focusTarget?: string) => void;
            const captureFocusedControlSelector = (): string | undefined => {
                const activeElement = document.activeElement;
                if (!(activeElement instanceof HTMLElement)
                    || !this.content.contains(activeElement)) {
                    return undefined;
                }
                if (activeElement.dataset.menuAction) {
                    return `[data-menu-action="${activeElement.dataset.menuAction}"]`;
                }
                if (activeElement.dataset.realmMode) {
                    return `[data-realm-mode="${activeElement.dataset.realmMode}"]`;
                }
                if (activeElement.dataset.conquestFaction) {
                    return `[data-conquest-faction="${activeElement.dataset.conquestFaction}"]`;
                }
                return undefined;
            };
            const onRealmSelected = (
                nextRealm: NovaGameMode,
                focusSelector?: string,
            ) => {
                if (resolved) {
                    return;
                }
                this.dialogLoadErrorNotice = undefined;
                const restoredFocus = focusSelector ?? captureFocusedControlSelector();
                this.selectedGameMode = nextRealm;
                setActivePlayerRealm(nextRealm);
                const slot = slots[nextRealm];
                if (nextRealm === 'conquest' && slot.current?.conquestFaction) {
                    this.selectedConquestFaction = normalizeConquestFaction(
                        slot.current.conquestFaction,
                    );
                }
                const seq = ++realmSwitchSeq;
                showMainMenu(restoredFocus);
                if (this.options.loadRealmPlayerData) {
                    const loadPromise = this.options.loadRealmPlayerData(nextRealm).then(loaded => {
                        if (resolved || seq !== realmSwitchSeq) {
                            return;
                        }
                        const targetSlot = slots[nextRealm];
                        // Do not overwrite an unsaved pilot just created in this slot.
                        if (!targetSlot.isNew) {
                            const matchesRealm = !loaded?.playerState
                                || normalizeGameMode(loaded.playerState.gameMode) === nextRealm;
                            if (loaded && matchesRealm) {
                                targetSlot.current = loaded.playerState;
                                targetSlot.ship = loaded.ship;
                                targetSlot.quarantine = loaded.quarantine;
                                targetSlot.savedAt = loaded.savedAt;
                                targetSlot.snapshots = [...(loaded.snapshots ?? [])];
                            } else if (!targetSlot.loaded) {
                                targetSlot.current = undefined;
                                targetSlot.ship = undefined;
                                targetSlot.quarantine = loaded?.quarantine;
                                targetSlot.savedAt = undefined;
                                targetSlot.snapshots = [];
                            }
                            targetSlot.loaded = true;
                        }
                        if (nextRealm === 'conquest' && targetSlot.current?.conquestFaction) {
                            this.selectedConquestFaction = normalizeConquestFaction(
                                targetSlot.current.conquestFaction,
                            );
                        }
                        if (this.root.isConnected
                            && !this.inDialog
                            && this.content.querySelector('[data-menu-action]')) {
                            showMainMenu(captureFocusedControlSelector());
                        }
                    }).catch(() => {
                        // Keep the isolated slot state if the server fetch fails.
                    }).finally(() => {
                        if (slots[nextRealm].loadingPromise === loadPromise) {
                            slots[nextRealm].loadingPromise = undefined;
                        }
                    });
                    slot.loadingPromise = loadPromise;
                }
            };
            const onNewPilotCreated = (state: PlayerState, isCancelled?: () => boolean) => {
                const targetRealm = this.selectedGameMode;
                const run = async () => {
                    const slot = slots[targetRealm];
                    if (slot.loadingPromise) {
                        await slot.loadingPromise;
                    }
                    if (resolved || isCancelled?.() || this.selectedGameMode !== targetRealm) {
                        return;
                    }
                    const previous = slot.current;
                    const previousShip = slot.ship;
                    const archive = shouldArchivePilot(
                        previous, slot.isNew, slot.savedAt);
                    state.gameMode = targetRealm;
                    if (targetRealm === 'conquest') {
                        state.conquestFaction = this.selectedConquestFaction;
                        ensureConquestPocketState(state, true);
                    } else if (targetRealm === 'ffa' || targetRealm === 'ffa_mega') {
                        delete state.conquestFaction;
                        state.shipId = CONQUEST_STARTING_SHIP_ID;
                        ensureConquestPocketState(state, true);
                    } else {
                        delete state.conquestFaction;
                    }
                    const launchNewPilot = () => {
                        if (resolved || isCancelled?.() || this.selectedGameMode !== targetRealm) {
                            return;
                        }
                        slot.current = state;
                        slot.ship = undefined;
                        slot.savedAt = undefined;
                        slot.isNew = true;
                        slot.loaded = true;
                        resolve(state, false, undefined);
                    };
                    if (!archive || !archivePilot || !previous) {
                        launchNewPilot();
                        return;
                    }
                    try {
                        const updated = await archivePilot({
                            state: previous,
                            ship: previousShip,
                            replaceCurrent: state,
                        });
                        if (updated) {
                            slot.snapshots.length = 0;
                            slot.snapshots.push(...updated);
                        }
                    } catch {
                        // Proceed launching the new pilot if archive request fails.
                    }
                    launchNewPilot();
                };
                void run();
            };
            showMainMenu = (focusLabel?: string) => {
                const slot = activeSlot();
                this.renderMainMenu(
                    slot.current,
                    slot.ship,
                    slot.quarantine,
                    slot.snapshots,
                    slot.savedAt,
                    resolve,
                    !slot.isNew,
                    onNewPilotCreated,
                    showMainMenu,
                    onRealmSelected,
                    activeSlot,
                    focusLabel,
                    refreshSnapshots,
                );
            };
            this.dialogs = undefined;
            this.dialogOptions = {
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
                    const slot = activeSlot();
                    slot.current = state;
                    slot.ship = ship;
                    slot.savedAt = selectedAt;
                    slot.isNew = false;
                    slot.loaded = true;
                    void refreshSnapshots().finally(() =>
                        showMainMenu('Open Pilot'));
                },
            };
            const upgradeVisibleMenu = () => {
                if (!this.root.isConnected
                    || this.inDialog
                    || !this.content.querySelector('[data-menu-action]')) {
                    return;
                }
                showMainMenu(captureFocusedControlSelector());
            };
            this.onViewportModeChange = upgradeVisibleMenu;
            if (needsInitialRealmSync) {
                onRealmSelected(this.selectedGameMode);
            } else {
                showMainMenu();
            }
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
        onNewPilotCreated: (state: PlayerState, isCancelled?: () => boolean) => void,
        showMainMenu: (focusTarget?: string) => void,
        onRealmSelected: (realm: NovaGameMode, focusSelector?: string) => void,
        getActiveSlot: () => {
            current: PlayerState | undefined;
            ship: EncodedEntity | undefined;
            snapshots: PlayerSnapshotSummary[];
            savedAt: number | undefined;
        },
        focusTarget?: string,
        refreshSnapshots?: () => Promise<readonly PlayerSnapshotSummary[]>,
    ) {
        const renderVersion = ++this.menuRenderVersion;
        this.inDialog = false;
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
        this.scene.classList.remove('is-retail');

        const enterDialogSurface = (stopLogo: boolean) => {
            this.menuRenderVersion++;
            this.inDialog = true;
            if (stopLogo) this.stopLogoAnimation(true);
            this.content.className = 'nova-menu-content';
        };

        const loadDialogs = this.options.loadDialogs ?? loadStartMenuDialogsModule;
        const openLazyDialog = (
            stopLogo: boolean,
            actionLabel: RetailMenuAction,
            renderDialog: (dialogs: RetailMenuDialogs) => void,
        ) => {
            if (!this.dialogs && !this.dialogOptions) {
                return;
            }
            this.dialogLoadErrorNotice = undefined;
            if (this.dialogs) {
                enterDialogSurface(stopLogo);
                renderDialog(this.dialogs);
                return;
            }
            const options = this.dialogOptions;
            if (!options) {
                return;
            }
            // Keep the current menu DOM, retail layout class, and logo animation
            // intact while the chunk downloads; block background menu refreshes
            // and supersede older pending clicks via menuRenderVersion.
            const targetVersion = ++this.menuRenderVersion;
            this.inDialog = true;
            void loadDialogs()
                .then(({ RetailMenuDialogs: DialogsCtor }) => {
                    if (targetVersion !== this.menuRenderVersion
                        || !this.root.isConnected
                        || this.dialogOptions !== options) {
                        return;
                    }
                    enterDialogSurface(stopLogo);
                    this.dialogs ??= new DialogsCtor(options);
                    renderDialog(this.dialogs);
                })
                .catch(error => {
                    console.warn(`Failed to load Start Menu dialog (${actionLabel})`, error);
                    reportClientError(error, 'start-menu-dialog-load');
                    if (targetVersion === this.menuRenderVersion && this.root.isConnected) {
                        this.inDialog = false;
                        this.dialogLoadErrorNotice =
                            'Could not load dialog. Please retry or refresh the page.';
                        showMainMenu(actionLabel);
                    }
                });
        };

        const quarantineNotice = pilotQuarantineNotice(quarantine);
        const invokeAction = (action: RetailMenuAction, stopLogo: boolean) => {
            this.dialogLoadErrorNotice = undefined;
            if (action === 'New Pilot') {
                enterDialogSurface(stopLogo);
                this.showNameEntry(
                    onNewPilotCreated,
                    () => showMainMenu('New Pilot'),
                );
            } else if (action === 'Enter Ship') {
                if (canEnterShip(existing)) {
                    resolve(existing, continued, existingShip);
                }
            } else if (action === 'Open Pilot') {
                openLazyDialog(stopLogo, action, dialogs => {
                    const liveSlot = getActiveSlot();
                    dialogs.showOpenPilot(
                        liveSlot.current,
                        liveSlot.ship,
                        liveSlot.snapshots,
                        liveSlot.savedAt,
                        refreshSnapshots,
                    );
                });
            } else if (action === 'Set Prefs') {
                openLazyDialog(stopLogo, action, dialogs => dialogs.showPreferences());
            } else if (action === 'Quit Nova') {
                openLazyDialog(stopLogo, action, dialogs => dialogs.showQuit());
            } else if (action === 'About Nova') {
                openLazyDialog(stopLogo, action, dialogs => dialogs.showAbout());
            }
        };

        if (menuPresentationForRetailAssets(this.retailAssetStatus) === 'retail'
            && this.retailAssets
            && !isCompactViewport()) {
            this.scene.classList.add('is-retail');
            this.content.className = 'nova-menu-content is-retail-home';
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
            const logoFrames = Math.max(1, this.retailAssets.logoFrameCount);
            logo.style.backgroundSize = `100% ${logoFrames * 100}%`;
            // PICT 8010 contains the background pixels around the logo. It is
            // opaque by design, so it must be drawn at cölr LogoX/LogoY
            // (191,162) rather than treated as a centered transparent image.
            let logoFrame = 0;
            let nextFrameAt: number | undefined;
            const displayLogoFrame = (frame: number, now: number) => {
                const pct = logoFrames > 1 ? (frame / (logoFrames - 1)) * 100 : 0;
                logo.style.backgroundPosition = `0% ${pct}%`;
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
                rollover.style.backgroundPosition = `${(frame / 6) * 100}% 0%`;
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
            this.content.appendChild(
                this.makeGameModeSelectorElement(true, existing, onRealmSelected),
            );
            if (quarantineNotice) {
                const notice = document.createElement('p');
                notice.className = 'nova-pilot-quarantine';
                notice.dataset.pilotQuarantine = '';
                notice.textContent = quarantineNotice;
                this.content.appendChild(notice);
            } else if (this.dialogLoadErrorNotice) {
                const notice = document.createElement('p');
                notice.className = 'nova-pilot-quarantine';
                notice.dataset.dialogLoadError = '';
                notice.setAttribute('role', 'status');
                notice.textContent = this.dialogLoadErrorNotice;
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
            this.scene.classList.remove('is-retail');
            this.scene.style.backgroundImage = '';
            this.content.className = 'nova-menu-content nova-menu-fallback-content';
            const fallback = document.createElement('section');
            fallback.className = 'nova-panel nova-fallback-panel';
            const headerWell = document.createElement('div');
            headerWell.className = 'nova-well nova-fallback-header';
            const title = document.createElement('h1');
            title.textContent = 'Escape Velocity Nova';
            title.className = 'nova-fallback-title';
            headerWell.appendChild(title);
            fallback.appendChild(headerWell);

            const bodyWell = document.createElement('div');
            bodyWell.className = 'nova-well nova-fallback-well';
            const deathNotice = pilotDeathNotice(existing);
            const noticeText = quarantineNotice ?? deathNotice ?? this.dialogLoadErrorNotice;
            if (noticeText) {
                const notice = document.createElement('p');
                if (quarantineNotice) {
                    notice.dataset.pilotQuarantine = '';
                } else if (deathNotice) {
                    notice.dataset.pilotDeath = '';
                } else {
                    notice.dataset.dialogLoadError = '';
                    notice.setAttribute('role', 'status');
                }
                notice.textContent = noticeText;
                notice.className = 'nova-fallback-notice';
                bodyWell.appendChild(notice);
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
            bodyWell.appendChild(actions);
            fallback.appendChild(bodyWell);
            fallback.appendChild(
                this.makeGameModeSelectorElement(false, existing, onRealmSelected),
            );
            this.content.appendChild(fallback);
        }
        if (focusTarget) {
            const selector = focusTarget.startsWith('[')
                ? focusTarget
                : `[data-menu-action="${focusTarget}"]`;
            const target = this.content.querySelector<HTMLButtonElement>(selector);
            if (target && !target.disabled) {
                target.focus();
            } else if (target?.disabled) {
                this.content.querySelector<HTMLButtonElement>(
                    '[data-realm-mode][aria-checked="true"]',
                )?.focus();
            }
        }
    }

    private makeGameModeSelectorElement(
        retailLayout: boolean,
        existing: PlayerState | undefined,
        onRealmSelected: (realm: NovaGameMode, focusSelector?: string) => void,
    ): HTMLElement {
        if (this.selectedGameMode === 'conquest' && existing?.conquestFaction) {
            this.selectedConquestFaction = normalizeConquestFaction(
                existing.conquestFaction,
            );
        }
        const wrapper = document.createElement('div');
        wrapper.dataset.gameModeSelector = '';
        wrapper.className = retailLayout
            ? 'nova-mode-selector nova-mode-retail'
            : 'nova-mode-selector nova-mode-fallback';

        const consoleEl = document.createElement('div');
        consoleEl.className = 'nova-realm-console';
        consoleEl.dataset.realmConsole = '';
        consoleEl.setAttribute('role', 'radiogroup');
        consoleEl.setAttribute('aria-label', 'Game mode selector');

        const headerSlot = document.createElement('div');
        headerSlot.className = 'nova-realm-header';
        headerSlot.setAttribute('aria-hidden', 'true');
        headerSlot.textContent = 'REALM SELECT';
        consoleEl.appendChild(headerSlot);

        for (const [index, option] of GAME_MODE_OPTIONS.entries()) {
            const active = option.id === this.selectedGameMode;
            const bay = document.createElement('button');
            bay.type = 'button';
            bay.className = `nova-realm-bay nova-realm-bay-${index}`;
            bay.dataset.realmMode = option.id;
            bay.setAttribute('role', 'radio');
            bay.setAttribute('aria-checked', String(active));
            bay.setAttribute('aria-label', REALM_BAY_ARIA_LABELS[option.id]);
            bay.title = `${option.label} — ${option.description}`;
            bay.textContent = REALM_BAY_LABELS[option.id];
            bay.tabIndex = active ? 0 : -1;
            bay.setAttribute('tabindex', active ? '0' : '-1');
            bay.addEventListener('click', () => {
                if (option.id !== this.selectedGameMode) {
                    onRealmSelected(option.id, `[data-realm-mode="${option.id}"]`);
                }
            });
            bay.addEventListener('keydown', event => {
                let nextIndex: number | undefined;
                if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                    nextIndex = (index + 1) % GAME_MODE_OPTIONS.length;
                } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                    nextIndex = (index - 1 + GAME_MODE_OPTIONS.length) % GAME_MODE_OPTIONS.length;
                }
                if (nextIndex !== undefined) {
                    event.preventDefault();
                    const nextOption = GAME_MODE_OPTIONS[nextIndex];
                    onRealmSelected(nextOption.id, `[data-realm-mode="${nextOption.id}"]`);
                }
            });
            consoleEl.appendChild(bay);
        }

        const factionRow = document.createElement('div');
        factionRow.dataset.conquestFactionSelector = '';
        factionRow.className = 'nova-faction-bar';
        factionRow.style.display = this.selectedGameMode === 'conquest'
            ? 'inline-flex'
            : 'none';
        const factionLabel = document.createElement('span');
        factionLabel.className = 'nova-faction-label';
        factionLabel.textContent = 'FACTION:';
        factionRow.appendChild(factionLabel);

        const factionButtons: Array<{
            id: ConquestFaction;
            button: HTMLButtonElement;
        }> = [];

        const syncFactionButtonStyles = () => {
            for (const entry of factionButtons) {
                const active = entry.id === this.selectedConquestFaction;
                entry.button.setAttribute('aria-pressed', String(active));
            }
        };

        for (const option of CONQUEST_FACTION_OPTIONS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'nova-faction-btn';
            btn.dataset.conquestFaction = option.id;
            btn.textContent = option.shortLabel;
            btn.title = option.description;
            btn.addEventListener('click', () => {
                this.selectedConquestFaction = option.id;
                if (this.selectedGameMode === 'conquest'
                    && existing?.gameMode === 'conquest') {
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
            });
            factionRow.appendChild(btn);
        }
        syncFactionButtonStyles();

        wrapper.append(consoleEl, factionRow);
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
        onCreated: (state: PlayerState, isCancelled: () => boolean) => void,
        showMainMenu: () => void,
    ) {
        this.dialogs?.clear();
        this.dialogCleanup?.();
        this.dialogCleanup = undefined;
        this.stopLogoAnimation();
        this.content.replaceChildren();
        const dialog = document.createElement('section');
        dialog.tabIndex = -1;
        dialog.className = 'nova-panel nova-dialog nova-dialog-framed nova-dialog-name';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'nova-new-pilot-heading');

        const header = document.createElement('div');
        header.className = 'nova-dialog-header';
        const heading = document.createElement('h2');
        heading.id = 'nova-new-pilot-heading';
        heading.textContent = 'NEW PILOT';
        heading.className = 'nova-dialog-heading';
        header.appendChild(heading);

        const body = document.createElement('div');
        body.className = 'nova-dialog-body nova-dialog-body-center';
        const subtitle = document.createElement('p');
        subtitle.textContent = 'Enter your name, Captain';
        subtitle.className = 'nova-dialog-subtitle';
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 32;
        input.autocomplete = 'off';
        input.placeholder = 'Pilot name';
        input.value = INITIAL_PLAYER_STATE.pilotName;
        input.className = 'nova-name-input';
        body.append(subtitle, input);

        const footer = document.createElement('div');
        footer.className = 'nova-dialog-footer';
        const launch = makeThemedButton('Launch', 'nova-btn-wide');
        const cancel = makeThemedButton('Back', 'nova-btn-wide');
        const actions = document.createElement('div');
        actions.className = 'nova-dialog-actions';
        actions.append(launch, cancel);
        footer.appendChild(actions);

        dialog.append(header, body, footer);
        this.content.appendChild(dialog);
        input.focus();
        let submitting = false;
        let cancelled = false;
        const submit = async () => {
            if (submitting || cancelled) {
                return;
            }
            submitting = true;
            launch.disabled = true;
            const name = input.value.trim();
            const state = await fetchNewPilotState();
            if (cancelled) {
                return;
            }
            state.pilotName = name || state.pilotName
                || INITIAL_PLAYER_STATE.pilotName;
            onCreated(state, () => cancelled);
        };
        const goBack = () => {
            cancelled = true;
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
        const cleanupFocus = containDialogFocus(dialog, goBack, launch);
        this.dialogCleanup = () => {
            cancelled = true;
            cleanupFocus();
        };
    }
}

export class EscapeMenu {
    readonly root = document.createElement('div');
    private readonly card = document.createElement('div');
    private readonly modalId = 'nova-escape-menu';
    private shown = false;

    constructor(
        private readonly onResume: () => void,
        private readonly onMainMenu: () => void | Promise<void>,
    ) {
        ensureStartMenuStyles();
        this.root.className = 'nova-menu-root nova-escape-root';
        this.card.className = 'nova-panel nova-dialog nova-dialog-framed nova-escape-card';
        this.card.setAttribute('role', 'dialog');
        this.card.setAttribute('aria-modal', 'true');
        this.card.setAttribute('aria-labelledby', 'nova-escape-heading');
        this.card.tabIndex = -1;

        const header = document.createElement('div');
        header.className = 'nova-dialog-header';
        const heading = document.createElement('h2');
        heading.id = 'nova-escape-heading';
        heading.textContent = 'PAUSED';
        heading.className = 'nova-dialog-heading nova-escape-heading';
        header.appendChild(heading);

        const body = document.createElement('div');
        body.className = 'nova-dialog-body nova-dialog-body-center';
        const subtitle = document.createElement('p');
        subtitle.className = 'nova-escape-subtitle';
        subtitle.textContent = 'Flight paused. Resume flight or return to the main menu.';
        body.appendChild(subtitle);

        const footer = document.createElement('div');
        footer.className = 'nova-dialog-footer';
        const resume = makeThemedButton('Resume', 'nova-btn-wide');
        const mainMenu = makeThemedButton('Return to Main Menu', 'nova-btn-wide');
        footer.append(resume, mainMenu);

        this.card.append(header, body, footer);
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
        domModalManager.open({
            id: this.modalId,
            element: this.root,
            zIndex: 1300,
            onEscape: () => {
                this.hide();
                this.onResume();
            },
        });
        this.card.focus?.();
    }

    hide() {
        this.shown = false;
        this.root.style.display = 'none';
        domModalManager.close(this.modalId);
    }
}
