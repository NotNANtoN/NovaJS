import { STANDARD_COMMODITIES } from 'novadatainterface/CommodityData';
import { GovtData } from 'novadatainterface/GovtData';
import { MissionData, MissionOfferLocation } from 'novadatainterface/MissionData';
import { PlanetData } from 'novadatainterface/PlanetData';
import { SystemData } from 'novadatainterface/SystemData';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { Entity } from 'nova_ecs/entity';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { resourceId, sameResourceId as sameId } from '../common/resource_id';
import {
    conquestFactionFromGovt,
    isConquestMode,
    playerConquestFaction,
} from '../nova_plugin/conquest_config';
import {
    formatConquestContractProgress,
    generateConquestWarContracts,
} from '../nova_plugin/conquest_contracts';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { JumpRouteComponent } from '../nova_plugin/jump_plugin';
import {
    getOfferableMissions,
    MissionPlanetSelector,
} from '../nova_plugin/mission_availability';
import {
    abortMission,
    acceptMission,
    MissionDestinationOptions,
    refuseMission,
    ResolvedMissionDestinations,
    resolveMissionDestinations,
    startPendingNcbMissions,
} from '../nova_plugin/mission_plugin';
import {
    formatVisibleMissionText,
    missionInfoDisplayText,
    missionOfferDisplayText,
} from '../nova_plugin/mission_text';
import { NcbRuntime } from '../nova_plugin/ncb_runtime';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import {
    ActiveMission,
    cargoTons,
    formatGameDate,
    getFreeSpace,
    PlayerState,
    PlayerStateComponent,
    setCargoCapacity,
} from '../nova_plugin/player_state';
import {
    generateProceduralMissions,
    ProceduralMissionOffer,
    seededRandom,
} from '../nova_plugin/procedural_missions';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { visibleGalaxy } from '../nova_plugin/system_variants';
import { isTextEntryTarget } from '../ui/dom_modal_manager';
import { DomModal, el, isDomAvailable, makeArtImage, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';
import { contributeForPlayer } from './player_contribute_context';
import { shipInfoCargo } from './ship_info_content';

export interface MissionBoardWorld {
    systems: readonly SystemData[];
    planets: readonly MissionPlanetSelector[];
    governments: readonly GovtData[];
    planetNames: ReadonlyMap<string, string>;
    systemNames: ReadonlyMap<string, string>;
}

interface MissionOffer {
    mission: MissionData;
    resolved: ResolvedMissionDestinations;
    available: boolean;
}

function preparedMission(
    mission: MissionData,
    seed: string,
): MissionData {
    const random = seededRandom(`${seed}:${mission.id}`);
    let cargo = mission.cargo;
    let cargoType = mission.cargoType;
    if (cargoType === 1000) {
        cargoType = Math.floor(random() * STANDARD_COMMODITIES.length);
        cargo = STANDARD_COMMODITIES[cargoType]!;
    }
    let cargoQty = mission.cargoQty;
    if (cargoQty <= -2) {
        const nominal = Math.abs(cargoQty);
        cargoQty = Math.max(1, Math.round(nominal * (0.5 + random())));
    }
    return {
        ...mission,
        cargoType,
        cargoQty,
        cargo: cargo?.replace(/^\*/, '') ?? null,
    };
}

const worldCache = new WeakMap<GameData, Promise<MissionBoardWorld>>();
const catalogCache = new WeakMap<GameData, Promise<Map<string, MissionData>>>();

export async function loadMissionWorld(gameData: GameData): Promise<MissionBoardWorld> {
    const cached = worldCache.get(gameData);
    if (cached) {
        return cached;
    }

    const promise = (async () => {
        const preload = (await gameData.preloadData) ?? {};
        const preloadSystems = preload.System ? Object.values(preload.System) : [];
        let systems: SystemData[] = preloadSystems as SystemData[];
        if (systems.length === 0) {
            const ids = await gameData.ids;
            systems = (await Promise.all((ids.System ?? []).map(async id => {
                try {
                    return await gameData.data.System.get(id);
                } catch {
                    return undefined;
                }
            }))).filter((system): system is SystemData => system !== undefined);
        }

        const preloadPlanets = preload.Planet ? Object.entries(preload.Planet) : [];
        let planetsWithData: (readonly [PlanetData, string])[] = preloadPlanets.map(
            ([id, planet]) => [planet as PlanetData, id] as const);
        if (planetsWithData.length === 0) {
            const planetIds = [...new Set(systems.flatMap(system => system.planets))];
            planetsWithData = (await Promise.all(planetIds.map(async id => {
                try {
                    const planet = await gameData.data.Planet.get(id);
                    return [planet, id] as const;
                } catch {
                    return undefined;
                }
            }))).filter((entry): entry is readonly [PlanetData, string] =>
                entry !== undefined);
        }

        const planets: MissionPlanetSelector[] = planetsWithData.map(([planet, id]) => ({
            id,
            inhabited: planet.inhabited,
            government: planet.government,
            systemId: systems.find(system => system.planets.some(
                planetId => sameId(planetId, id)))?.id,
        }));

        const preloadGovts = preload.Govt ? Object.values(preload.Govt) : [];
        const governments: GovtData[] = preloadGovts as GovtData[];

        const planetNames = new Map(
            planetsWithData.map(([planet, id]) => [id, planet.name]),
        );
        const systemNames = new Map(systems.map(system => [system.id, system.name]));
        return { systems, planets, governments, planetNames, systemNames };
    })();
    worldCache.set(gameData, promise);
    return promise;
}

const liveWorldCache = new WeakMap<MissionBoardWorld, { key: string, world: MissionBoardWorld }>();

/**
 * The mission world as it exists for this pilot: hidden storyline copies of
 * systems and the stellars only they contain are removed, and links point at
 * the live copies.
 */
export function liveMissionWorld(
    world: MissionBoardWorld,
    missionBits: readonly boolean[] | ReadonlySet<number> | undefined,
): MissionBoardWorld {
    const bits = missionBits instanceof Set ? [...missionBits] : [...(missionBits ?? [])]
        .flatMap((on, bit) => on ? [bit] : []);
    const key = bits.join(',');
    const cached = liveWorldCache.get(world);
    if (cached?.key === key) return cached.world;
    const galaxy = visibleGalaxy(world.systems, world.planets, missionBits);
    const live = { ...world, systems: galaxy.systems, planets: galaxy.planets };
    liveWorldCache.set(world, { key, world: live });
    return live;
}

async function loadMissionCatalog(
    gameData: GameData,
): Promise<Map<string, MissionData>> {
    const cached = catalogCache.get(gameData);
    if (cached) {
        return cached;
    }

    const promise = (async () => {
        await gameData.preloadData;
        const missionGettable = gameData.data.Mission;
        if (!missionGettable) {
            return new Map<string, MissionData>();
        }
        if (Object.keys(missionGettable.gotten).length > 0) {
            return new Map(Object.entries(missionGettable.gotten));
        }
        const ids = await gameData.ids;
        const entries = await Promise.all((ids.Mission ?? []).map(async id => {
            try {
                return [id, await missionGettable.get(id)] as const;
            } catch {
                return undefined;
            }
        }));
        return new Map(entries.filter(
            (entry): entry is readonly [string, MissionData] =>
                entry !== undefined,
        ));
    })();
    catalogCache.set(gameData, promise);
    return promise;
}

function planetName(
    id: string | '*' | undefined,
    world: MissionBoardWorld,
): string {
    if (!id || id === '*') {
        return 'any destination';
    }
    for (const [planetId, name] of world.planetNames) {
        if (sameId(planetId, id)) {
            return name;
        }
    }
    return id;
}

function systemNameForPlanet(
    id: string | '*' | undefined,
    world: MissionBoardWorld,
): string | undefined {
    if (!id || id === '*') {
        return undefined;
    }
    const system = world.systems.find(system =>
        system.planets.some(planetId => sameId(planetId, id)));
    return system ? world.systemNames.get(system.id) : undefined;
}

function missionValues(
    mission: MissionData,
    _planetId: string,
    world: MissionBoardWorld,
    stateDate: number,
    resolved?: ResolvedMissionDestinations,
    state?: Pick<
        PlayerState,
        'pilotName' | 'shipName' | 'shipId' | 'gender' |
        'missionBits' | 'activeRanks'
    >,
) {
    const travelDestination = resolved?.travelDestination
        ?? (mission.travelStel === -1 ? '*' : undefined);
    const returnDestination = resolved?.returnDestination
        ?? (mission.returnStel === -1 ? '*' : undefined);
    const destinationLabel = planetName(travelDestination, world);
    const returnLabel = planetName(returnDestination, world);
    const destinationSystem = systemNameForPlanet(travelDestination, world);
    const returnSystem = systemNameForPlanet(returnDestination, world);
    return {
        destination: destinationLabel,
        destinationSystem,
        returnDestination: returnLabel,
        returnSystem,
        cargo: mission.cargo ?? undefined,
        quantity: mission.cargoQty >= 0 ? mission.cargoQty : undefined,
        deadline: mission.timeLimit > 0
            ? formatGameDate(stateDate + mission.timeLimit)
            : undefined,
        pay: mission.payVal > 0 ? mission.payVal : undefined,
        pilotName: state?.pilotName,
        shipName: state?.shipName,
        shipType: state?.shipId,
        gender: state?.gender,
        missionBits: state?.missionBits,
        activeRanks: state?.activeRanks,
    };
}

/**
 * Active Missions log ("I"), available both in flight and while landed.
 */
export class MissionInfo extends DomModal<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    private listEl?: HTMLDivElement;
    private detailEl?: HTMLPreElement;
    private abortBtn?: HTMLButtonElement;
    private listTextValue = '';
    private detailTextValue = '';
    private statusTextValue = '';
    private missionWorld?: MissionBoardWorld;
    private entries: Array<{
        entry: ActiveMission;
        mission: MissionData;
    }> = [];
    private selectionIndex = -1;
    private readonly ncbRuntime: NcbRuntime;
    private cargoNames: readonly string[] = [];

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Active Missions',
            size: 'lg',
            closeOnBackdropClick: true,
            testId: 'mission-log',
        });
        this.ncbRuntime = new NcbRuntime(gameData);
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            buy: () => this.abortSelected(),
            missions: () => this.done(),
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.listEl = el('div', { className: 'nova-ui-field nova-ui-list' });
        this.detailEl = el('pre', { className: 'nova-ui-field nova-ui-pre nova-ui-detail-pane' });
        this.bodyEl.append(
            el('div', { className: 'nova-ui-split' }, this.listEl, this.detailEl),
        );

        this.abortBtn = makeUiButton('Abort Mission', {
            variant: 'danger',
            testId: 'mission-log-abort',
            onClick: () => this.abortSelected(),
        });
        const doneBtn = makeUiButton('Done', {
            variant: 'secondary',
            testId: 'mission-log-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(
            this.abortBtn,
            el('div', { className: 'nova-ui-footer-spacer' }),
            doneBtn,
        );
    }

    get listText(): string { return this.listTextValue; }
    get detailText(): string { return this.detailTextValue; }
    get statusText(): string { return this.statusTextValue; }

    protected override onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (!this.controls.isBound || isTextEntryTarget(event.target)) {
            return false;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === 'ArrowUp') { this.moveSelection(-1); return true; }
            if (event.key === 'ArrowDown') { this.moveSelection(1); return true; }
        }
        return super.onModalKeyDown(event);
    }

    private async loadCargoNames() {
        try {
            const list = await this.gameData.data.StringList?.get('nova:4000');
            if (list) {
                this.cargoNames = list.strings;
            }
        } catch {
            this.cargoNames = [];
        }
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        await this.refresh();
        return super.show(input);
    }

    private async refresh() {
        const state = plainSnapshot(
            this.input.components.get(PlayerStateComponent));
        this.entries = [];
        try {
            this.missionWorld = await loadMissionWorld(this.gameData);
        } catch {
            this.missionWorld = undefined;
        }
        if (this.cargoNames.length === 0) {
            await this.loadCargoNames();
        }
        if (state) {
            const missions = await Promise.all(state.activeMissions
                .filter(entry => entry.state === 'active' || entry.state === 'failed')
                .map(async entry => {
                    try {
                        const mission = entry.missionData
                            && typeof entry.missionData === 'object'
                            ? entry.missionData as MissionData
                            : await this.gameData.data.Mission.get(entry.missionId);
                        return { entry, mission };
                    } catch {
                        return undefined;
                    }
                }));
            this.entries = missions.filter((entry): entry is {
                entry: ActiveMission;
                mission: MissionData;
            } => entry !== undefined && entry.mission !== undefined
                && (entry.mission.flags & 0x0400) === 0);
        }
        this.selectionIndex = this.entries.length > 0 ? 0 : -1;
        this.render();
    }

    private moveSelection(delta: number) {
        if (this.entries.length === 0) return;
        this.selectionIndex = Math.max(
            0,
            Math.min(this.entries.length - 1, this.selectionIndex + delta),
        );
        this.render();
    }

    private setStatusText(text: string): void {
        this.statusTextValue = text;
        this.setStatus(text);
    }

    private render() {
        const world = this.missionWorld;
        const state = plainSnapshot(this.input.components.get(PlayerStateComponent));
        const jumpRoute = this.input.components.get(JumpRouteComponent)?.route;

        if (this.entries.length === 0 || this.selectionIndex < 0) {
            this.listTextValue = 'No active missions.';
            if (this.listEl && isDomAvailable()) {
                this.listEl.replaceChildren(el('p', { className: 'nova-ui-pre', textContent: this.listTextValue }));
            }
            if (this.abortBtn) this.abortBtn.disabled = true;

            const totalCapacity = state?.cargoCapacity ?? 0;
            const usedTons = state ? cargoTons(state) : 0;
            const freeTons = Math.max(0, totalCapacity - usedTons);
            const holdsSummary = state ? shipInfoCargo(state, this.cargoNames) : 'Hold empty';
            const currentSystem = state?.currentSystem
                ? (world?.systemNames.get(state.currentSystem) ?? state.currentSystem)
                : 'Unknown';
            const routeText = jumpRoute && jumpRoute.length > 0
                ? `${jumpRoute.length} jump${jumpRoute.length === 1 ? '' : 's'} plotted`
                : 'No hyperjump route';

            this.detailTextValue = [
                'CARGO MANIFEST',
                `Hold: ${usedTons} of ${totalCapacity} tons (${freeTons}t free)`,
                `Holds: ${holdsSummary}`,
                '',
                `Current System: ${currentSystem}`,
                `Navigation: ${routeText}`,
            ].join('\n');
            if (this.detailEl) this.detailEl.textContent = this.detailTextValue;
            this.setStatusText('No active contracts in pilot log.');
            return;
        }

        const rows = this.entries.map(({ entry, mission }, index) => {
            const destinationId = entry.travelDestination ?? entry.destination;
            const destination = world
                ? planetName(destinationId, world) : destinationId ?? 'any destination';
            const name = formatVisibleMissionText(mission.name, {
                destination,
                destinationSystem: systemNameForPlanet(destinationId, world ?? {
                    systems: [], planets: [], governments: [],
                    planetNames: new Map(), systemNames: new Map(),
                }),
                cargo: mission.cargo?.replace(/^\*/, '') ?? undefined,
                quantity: entry.cargo?.quantity,
                pilotName: state?.pilotName,
                shipName: state?.shipName,
                shipType: state?.shipId,
            });
            const statusTag = entry.state === 'failed' ? ' [failed]' : '';
            return `${index === this.selectionIndex ? '▶ ' : '  '}${name}${statusTag}`;
        });
        this.listTextValue = rows.join('\n');
        if (this.listEl && isDomAvailable()) {
            this.listEl.replaceChildren(...rows.map((rowText, idx) => {
                const isSelected = idx === this.selectionIndex;
                const item = el('button', {
                    type: 'button',
                    className: isSelected ? 'nova-ui-list-item is-selected' : 'nova-ui-list-item',
                    textContent: rowText.trim(),
                });
                item.addEventListener('click', () => {
                    this.selectionIndex = idx;
                    this.render();
                });
                return item;
            }));
        }

        const selected = this.entries[this.selectionIndex];
        if (!selected) return;

        if (this.abortBtn) {
            this.abortBtn.disabled = !(selected.mission.canAbort && selected.entry.state === 'active');
        }
        const worldForMission = world ?? {
            systems: [], planets: [], governments: [],
            planetNames: new Map(), systemNames: new Map(),
        };
        const destinationStel = selected.entry.travelDestination ?? selected.entry.destination;
        const returnStel = selected.entry.returnDestination ?? selected.entry.destination;
        const destination = planetName(destinationStel, worldForMission);
        const returnDestination = planetName(returnStel, worldForMission);
        const destinationSystem = systemNameForPlanet(destinationStel, worldForMission);
        const deadline = selected.entry.acceptedDate !== undefined
            && selected.mission.timeLimit > 0
            ? formatGameDate(selected.entry.acceptedDate + selected.mission.timeLimit)
            : undefined;

        let objective = '';
        const isPassenger = (selected.mission.flags & 0x0002) !== 0
            || Boolean(selected.mission.cargo?.toLowerCase().includes('passenger'))
            || Boolean(selected.mission.name.toLowerCase().includes('passenger'));

        if (isPassenger) {
            objective = `Transport passenger(s) to ${destination}`;
        } else if (selected.entry.cargo?.quantity || (selected.mission.cargoQty > 0 && selected.mission.cargo)) {
            const qty = selected.entry.cargo?.quantity ?? selected.mission.cargoQty;
            const cargoName = selected.mission.cargo?.replace(/^\*/, '') ?? 'cargo';
            objective = `Deliver ${qty}t ${cargoName} to ${destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 0) {
            objective = `Destroy target vessel in ${destinationSystem ?? destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 1) {
            objective = `Disable target vessel in ${destinationSystem ?? destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 2) {
            objective = `Board target vessel in ${destinationSystem ?? destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 3) {
            objective = `Escort convoy to ${destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 4) {
            objective = `Observe target vessel in ${destinationSystem ?? destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 5) {
            objective = `Rescue vessel in ${destinationSystem ?? destination}`;
        } else if (selected.mission.shipCount > 0 && selected.mission.shipGoal === 6) {
            objective = `Defend against attackers in ${destinationSystem ?? destination}`;
        } else {
            objective = `Travel to ${destination}`;
        }

        const brief = formatVisibleMissionText(
            missionInfoDisplayText(selected.mission),
            {
                destination,
                destinationSystem,
                returnDestination,
                deadline,
                cargo: selected.mission.cargo ?? undefined,
                quantity: selected.entry.cargo?.quantity,
                pay: selected.mission.payVal > 0 ? selected.mission.payVal : undefined,
                pilotName: state?.pilotName,
                shipName: state?.shipName,
                shipType: state?.shipId,
                gender: state?.gender,
                missionBits: state?.missionBits,
                activeRanks: state?.activeRanks,
            },
        );

        const conquestProgress = formatConquestContractProgress(selected.entry);
        const detailLines = [
            brief,
            conquestProgress ? `Progress: ${conquestProgress}` : `Objective: ${objective}`,
            destination && destination !== 'any destination'
                ? `Destination: ${destination}${destinationSystem ? ` (${destinationSystem})` : ''}`
                : undefined,
            returnDestination && returnDestination !== destination && returnDestination !== 'any destination'
                ? `Return: ${returnDestination}` : undefined,
        ].filter((line): line is string => line !== undefined);

        this.detailTextValue = detailLines.join('\n');
        if (this.detailEl) this.detailEl.textContent = this.detailTextValue;

        const payText = selected.mission.payVal > 0
            ? `${selected.mission.payVal.toLocaleString()} cr` : 'None';
        const deadlineText = deadline ? `Due: ${deadline}` : 'No deadline';
        const abortText = selected.entry.state === 'failed'
            ? 'Mission failed. Land anywhere to dismiss.'
            : selected.mission.canAbort
                ? 'Select Abort to cancel.'
                : 'Non-abortable.';

        this.setStatusText(`${deadlineText}  |  Pay: ${payText}  |  ${abortText}`);
    }

    private abortSelected() {
        const selected = this.entries[this.selectionIndex];
        const state = this.input.components.get(PlayerStateComponent);
        if (!selected || !state
            || !selected.mission.canAbort
            || selected.entry.state !== 'active') {
            return;
        }
        const ncb = this.ncbRuntime.setContext(this.input, state);
        if (abortMission(state, selected.entry, selected.mission, undefined, ncb)) {
            if (ncb.outfits) {
                this.input.components.set(OutfitsStateComponent, ncb.outfits);
            }
            this.setStatusText('Mission aborted.');
            this.onUpdateShip?.(this.input);
            void startPendingNcbMissions(this.gameData, state, {
                initialPlanetId: state.lastLandedPlanet,
                initialSystemId: state.currentSystem,
                currentSystemId: state.currentSystem,
                ncb,
            }).then(() => {
                void this.refresh();
                this.onUpdateShip?.(this.input);
            });
        }
    }
}

/**
 * Shared Mission Computer / Bar mission board DOM modal.
 */
export abstract class MissionBoard extends DomModal<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    protected boardSplitEl?: HTMLDivElement;
    protected boardListEl?: HTMLDivElement;
    protected boardDetailEl?: HTMLPreElement;
    protected boardGraphicSlotEl?: HTMLDivElement;
    protected boardFooterEl?: HTMLDivElement;
    protected acceptBtn?: HTMLButtonElement;
    protected refuseBtn?: HTMLButtonElement;

    private offers: MissionOffer[] = [];
    protected get offerCount(): number {
        return this.offers.length;
    }
    private world?: MissionBoardWorld;
    private selectionIndex = -1;
    private readonly planetId: string;
    private readonly offerLocation: MissionOfferLocation;
    private readonly onInfo?: () => void | Promise<void>;
    private readonly ncbRuntime: NcbRuntime;
    private showing?: Promise<Entity>;
    private refreshGeneration = 0;
    private sessionKey?: string;
    private shipTypeName?: string;
    private loading = false;

    constructor(
        gameData: GameData,
        planetId: string,
        controlEvents: Observable<ControlEvent>,
        offerLocation: MissionOfferLocation,
        flavorText: string,
        onInfo?: () => void | Promise<void>,
    ) {
        super(gameData, controlEvents, {
            title: offerLocation === MissionOfferLocation.Bar ? 'The Bar' : 'Mission Computer',
            subtitle: flavorText || undefined,
            size: 'lg',
            testId: offerLocation === MissionOfferLocation.Bar ? 'bar' : 'mission-bbs',
        });
        this.ncbRuntime = new NcbRuntime(gameData);
        this.planetId = planetId;
        this.offerLocation = offerLocation;
        this.onInfo = onInfo;

        this.buildBoardDom();
        this.controls = new MenuControls(controlEvents, {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            buy: () => this.acceptSelected(),
            missions: () => this.onInfo?.(),
            depart: () => this.done(),
        });
    }

    private buildBoardDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.boardListEl = el('div', { className: 'nova-ui-field nova-ui-list' });
        this.boardGraphicSlotEl = el('div');
        this.boardDetailEl = el('pre', { className: 'nova-ui-pre nova-ui-brief-text nova-ui-scroll' });
        const detailWrap = el('div', { className: 'nova-ui-field nova-ui-detail-pane' },
            el('div', { className: 'nova-ui-brief-layout' },
                this.boardDetailEl,
                this.boardGraphicSlotEl,
            ),
        );
        this.boardSplitEl = el('div', { className: 'nova-ui-split' },
            this.boardListEl,
            detailWrap,
        );
        this.bodyEl.append(this.boardSplitEl);

        this.acceptBtn = makeUiButton('Accept', {
            testId: 'mission-accept',
            onClick: () => this.acceptSelected(),
        });
        this.refuseBtn = makeUiButton('Refuse', {
            variant: 'secondary',
            testId: 'mission-refuse',
            onClick: () => this.refuseSelected(),
        });
        const infoBtn = makeUiButton('Active Log', {
            variant: 'secondary',
            testId: 'mission-info-btn',
            onClick: () => void this.onInfo?.(),
        });
        const doneBtn = makeUiButton('Done', {
            variant: 'secondary',
            testId: 'mission-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.boardFooterEl = el('div', { className: 'nova-ui-footer' });
        this.boardFooterEl.style.padding = '0';
        this.boardFooterEl.style.border = 'none';
        this.boardFooterEl.style.background = 'transparent';
        this.boardFooterEl.style.width = '100%';
        this.boardFooterEl.append(
            this.acceptBtn,
            this.refuseBtn,
            infoBtn,
            el('div', { className: 'nova-ui-footer-spacer' }),
            doneBtn,
        );
        this.footerEl.append(this.boardFooterEl);
    }

    protected override onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (!this.controls.isBound || isTextEntryTarget(event.target)) {
            return false;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === 'ArrowUp') { this.moveSelection(-1); return true; }
            if (event.key === 'ArrowDown') { this.moveSelection(1); return true; }
        }
        return super.onModalKeyDown(event);
    }

    override async show(input: Entity): Promise<Entity> {
        if (this.showing) {
            this.container.visible = true;
            this.resumeControls();
            return this.showing;
        }
        const showing = this.showOnce(input);
        let guarded: Promise<Entity>;
        guarded = showing.finally(() => {
            if (this.showing === guarded) {
                this.showing = undefined;
            }
        });
        this.showing = guarded;
        return guarded;
    }

    private async showOnce(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        const state = input.components.get(PlayerStateComponent);
        if (this.offerLocation === MissionOfferLocation.MissionComputer) {
            this.setHeaderMeta(state ? formatGameDate(state.gameDate) : '');
        }
        const nextSessionKey = state
            ? `${this.planetId}:${state.currentSystem}:${state.gameDate}`
            : undefined;
        const needsRefresh = nextSessionKey !== this.sessionKey;
        if (needsRefresh) {
            this.loading = true;
            this.offers = [];
            this.selectionIndex = -1;
            if (this.boardListEl) {
                this.boardListEl.replaceChildren(el('p', { className: 'nova-ui-pre', textContent: 'Loading mission postings…' }));
            }
            if (this.boardDetailEl) this.boardDetailEl.textContent = '';
            this.setStatus('');
            if (this.acceptBtn) this.acceptBtn.disabled = true;
        } else if (this.loading) {
            if (this.boardListEl) {
                this.boardListEl.replaceChildren(el('p', { className: 'nova-ui-pre', textContent: 'Loading mission postings…' }));
            }
            if (this.boardDetailEl) this.boardDetailEl.textContent = '';
            this.setStatus('');
        } else {
            this.render();
        }
        const result = super.show(input);
        if (needsRefresh) {
            this.sessionKey = nextSessionKey;
            void this.refreshOffers().catch(error => {
                console.error('Unable to load mission postings', error);
                this.loading = false;
                this.offers = [];
                if (this.boardListEl) {
                    this.boardListEl.replaceChildren(el('p', {
                        className: 'nova-ui-pre',
                        textContent: 'Mission postings are temporarily unavailable.',
                    }));
                }
                if (this.boardDetailEl) this.boardDetailEl.textContent = '';
                this.setStatus('');
                this.onOffersUpdated();
            });
        }
        return result;
    }

    protected onOffersUpdated(): void {}

    private async refreshOffers(statusOverride?: string) {
        const generation = ++this.refreshGeneration;
        const shipId = this.input.components.get(PlayerStateComponent)?.shipId;
        if (shipId === undefined) {
            this.offers = [];
            this.loading = false;
            this.render();
            this.onOffersUpdated();
            return;
        }
        const ship = await this.syncCargoCapacity(shipId);
        this.shipTypeName = ship.name;
        const state = plainSnapshot(this.input.components.get(PlayerStateComponent));
        if (!state) {
            this.offers = [];
            this.loading = false;
            this.render();
            this.onOffersUpdated();
            return;
        }
        if (isConquestMode(state)) {
            if (this.offerLocation !== MissionOfferLocation.MissionComputer) {
                this.offers = [];
                this.loading = false;
                this.render();
                this.onOffersUpdated();
                return;
            }
            const fullWorld = await loadMissionWorld(this.gameData);
            if (generation !== this.refreshGeneration) return;
            const world = liveMissionWorld(fullWorld, state.missionBits);
            this.world = world;
            const faction = conquestFactionFromGovt(playerConquestFaction(state));
            const warContracts = generateConquestWarContracts({
                currentSystemId: state.currentSystem,
                currentPlanetId: this.planetId,
                faction,
                activeMissions: state.activeMissions,
            });
            this.offers = warContracts.map(offer => ({
                mission: offer.mission,
                resolved: {
                    travelDestination: offer.destinationPlanetId,
                    returnDestination: offer.destinationPlanetId,
                    shipSystem: offer.destinationSystemId,
                },
                available: true,
            }));
            this.selectionIndex = this.offers.length > 0 ? 0 : -1;
            this.loading = false;
            this.render();
            this.onOffersUpdated();
            if (statusOverride) this.setStatus(statusOverride);
            return;
        }

        const outfits = plainSnapshot(this.input.components.get(OutfitsStateComponent));
        const playerShipAI = this.input.components.get(ShipDataComponent)?.inherentAI;
        const [fullWorld, missions, contribute] = await Promise.all([
            loadMissionWorld(this.gameData),
            loadMissionCatalog(this.gameData),
            contributeForPlayer(this.gameData, state, outfits),
        ]);
        if (generation !== this.refreshGeneration) return;
        const world = liveMissionWorld(fullWorld, state.missionBits);
        this.world = world;
        const currentSystem = world.systems.find(system =>
            sameId(system.id, state.currentSystem)) ?? {
                id: state.currentSystem,
                links: [],
                planets: [],
            };
        const currentPlanet = world.planets.find(planet =>
            sameId(planet.id, this.planetId)) ?? { id: this.planetId };
        const offerable = getOfferableMissions({
            missionIds: [...missions.keys()],
            missions,
            playerState: state,
            currentPlanet,
            currentSystem,
            offerLocation: this.offerLocation,
            destinationPlanets: world.planets,
            destinationSystems: world.systems,
            governments: world.governments,
            outfits,
            playerShipGovt: ship?.inherentGovt,
            playerShipAI,
            contribute,
        }).sort((a, b) => b.displayWeight - a.displayWeight);
        const offerSeed = this.sessionKey
            ?? `${state.currentSystem}:${this.planetId}:${state.gameDate}`;
        const resourceOffers = offerable
            .map(sourceMission => {
                const mission = preparedMission(sourceMission, offerSeed);
                return {
                    mission,
                    resolved: resolveMissionDestinations(state, mission, {
                        initialPlanetId: this.planetId,
                        planets: world.planets,
                        systems: world.systems,
                        governments: world.governments,
                        initialSystemId: state.currentSystem,
                        currentSystemId: state.currentSystem,
                        random: seededRandom(`${offerSeed}:${mission.id}:destination`),
                    }),
                    available: mission.cargoType < 0 || mission.cargoQty === -1
                        || mission.cargoQty <= getFreeSpace(state),
                };
            })
            .filter((offer): offer is MissionOffer => offer.resolved !== undefined);
        const proceduralOffers: MissionOffer[] = this.offerLocation === MissionOfferLocation.MissionComputer
            ? generateProceduralMissions({
                currentSystemId: state.currentSystem,
                currentPlanetId: this.planetId,
                gameDate: state.gameDate,
                freeSpace: getFreeSpace(state),
                systems: world.systems.map(s => ({
                    ...s,
                    name: world.systemNames.get(s.id) ?? (s as any).name,
                })),
                planets: world.planets.map(planet => ({
                    ...planet,
                    name: world.planetNames.get(planet.id),
                })),
            }).filter(offer => !state.activeMissions.some(active =>
                active.state === 'active'
                && active.missionId === offer.mission.id))
            .map((offer: ProceduralMissionOffer) => ({
                mission: offer.mission,
                resolved: {
                    travelDestination: offer.destinationPlanetId,
                    returnDestination: offer.destinationPlanetId,
                    shipSystem: offer.destinationSystemId,
                },
                available: offer.available,
            }))
            : [];
        this.offers = [...resourceOffers, ...proceduralOffers];
        this.selectionIndex = this.offers.length > 0 ? 0 : -1;
        this.loading = false;
        this.render();
        this.onOffersUpdated();
        if (statusOverride) this.setStatus(statusOverride);
    }

    private async syncCargoCapacity(
        shipId: string,
    ): Promise<{ name?: string, inherentGovt?: number }> {
        const applyCapacity = (capacity: number) => {
            const live = this.input.components.get(PlayerStateComponent);
            if (live) {
                setCargoCapacity(live, capacity);
            }
        };
        const shipData = this.input.components.get(ShipDataComponent);
        if (shipData) {
            applyCapacity(shipData.cargoCapacity);
            return {
                name: shipData.name,
                inherentGovt: shipData.inherentGovt,
            };
        }
        try {
            const ship = await this.gameData.data.Ship.get(shipId);
            applyCapacity(ship.cargoCapacity);
            return {
                name: ship.name,
                inherentGovt: ship.inherentGovt,
            };
        } catch {
            return {};
        }
    }

    private moveSelection(delta: number) {
        if (this.offers.length === 0) return;
        this.selectionIndex = Math.max(
            0,
            Math.min(this.offers.length - 1, this.selectionIndex + delta),
        );
        this.render();
    }

    private destinationOptions(
        state: Pick<PlayerState, 'currentSystem'>,
        resolved: ResolvedMissionDestinations,
    ): MissionDestinationOptions {
        return {
            initialPlanetId: this.planetId,
            planets: this.world?.planets,
            systems: this.world?.systems,
            governments: this.world?.governments,
            initialSystemId: state.currentSystem,
            currentSystemId: state.currentSystem,
            resolved,
        };
    }

    private render() {
        if (this.boardGraphicSlotEl) this.boardGraphicSlotEl.replaceChildren();
        const state = this.input?.components.get(PlayerStateComponent);
        if (this.offerLocation === MissionOfferLocation.MissionComputer) {
            this.setHeaderMeta(state ? formatGameDate(state.gameDate) : '');
        }
        if (this.offers.length === 0 || this.selectionIndex < 0) {
            if (this.boardListEl && isDomAvailable()) {
                this.boardListEl.replaceChildren(el('p', {
                    className: 'nova-ui-pre',
                    textContent: 'No missions are available here.',
                }));
            }
            if (this.boardDetailEl) this.boardDetailEl.textContent = '';
            this.setStatus('');
            if (this.acceptBtn) this.acceptBtn.disabled = true;
            if (this.refuseBtn) this.refuseBtn.disabled = true;
            return;
        }
        if (this.refuseBtn) this.refuseBtn.disabled = false;
        const world = this.world;
        if (!world) return;

        const valuesFor = (offer: MissionOffer) => ({
            ...missionValues(
                offer.mission, this.planetId, world, state?.gameDate ?? 0,
                offer.resolved, state),
            shipType: this.shipTypeName ?? state?.shipId,
        });

        if (this.boardListEl && isDomAvailable()) {
            this.boardListEl.replaceChildren(...this.offers.map((candidate, idx) => {
                const isSelected = idx === this.selectionIndex;
                const name = formatVisibleMissionText(candidate.mission.name, valuesFor(candidate));
                const classes = ['nova-ui-list-item'];
                if (isSelected) classes.push('is-selected');
                if (!candidate.available) classes.push('is-unavailable');
                const item = el('button', {
                    type: 'button',
                    className: classes.join(' '),
                    textContent: `${candidate.available ? '' : '[NO ROOM] '}${name}`,
                });
                item.addEventListener('click', () => {
                    this.selectionIndex = idx;
                    this.render();
                });
                return item;
            }));
        }

        const offer = this.offers[this.selectionIndex];
        if (!offer) return;

        if (this.acceptBtn) this.acceptBtn.disabled = !offer.available;
        const values = valuesFor(offer);
        const detailText = formatVisibleMissionText(
            missionOfferDisplayText(offer.mission),
            values,
        );
        if (this.boardDetailEl) {
            this.boardDetailEl.textContent = detailText;
        }
        this.setStatus(
            `Payment: ${offer.mission.payVal > 0
                ? `${offer.mission.payVal.toLocaleString()} cr` : 'none'}`
            + (offer.mission.cargo ? `   ·   Cargo: ${offer.mission.cargo}` : ''),
        );

        if (offer.mission.briefGraphic && offer.mission.briefGraphic > 0 && this.boardGraphicSlotEl) {
            const img = makeArtImage(
                resourceId(offer.mission.briefGraphic),
                offer.mission.name,
                'nova-ui-brief-graphic',
            );
            if (img) this.boardGraphicSlotEl.append(img);
        }
    }

    private acceptSelected() {
        const offer = this.offers[this.selectionIndex];
        const state = this.input.components.get(PlayerStateComponent);
        if (!offer || !state || !offer.available) {
            if (offer && !offer.available) {
                this.setStatus('This mission needs more cargo space.', 'error');
            }
            return;
        }

        const ncb = this.ncbRuntime.setContext(this.input, state);
        ncb.onStartMission = (missionId: number) => {
            const target = this.offers.find(candidate =>
                sameId(candidate.mission.id, missionId));
            if (!target || !target.available) return;
            acceptMission(state, target.mission, {
                ...this.destinationOptions(state, target.resolved),
                ncb: this.ncbRuntime.setContext(this.input, state),
            });
            this.onUpdateShip?.(this.input);
        };
        const accepted = acceptMission(state, offer.mission, {
            ...this.destinationOptions(state, offer.resolved),
            ncb,
        });
        if (!accepted) {
            this.setStatus('This mission cannot be accepted.', 'error');
            return;
        }
        void startPendingNcbMissions(this.gameData, state, {
            ...this.destinationOptions(state, offer.resolved),
            ncb,
        }).then(() => {
            if (ncb.outfits) {
                this.input.components.set(OutfitsStateComponent, ncb.outfits);
            }
            this.onUpdateShip?.(this.input);
        });
        if (ncb.outfits) {
            this.input.components.set(OutfitsStateComponent, ncb.outfits);
        }
        this.onUpdateShip?.(this.input);
        this.offers = this.offers.filter(entry => entry.mission.id !== offer.mission.id);
        const freeSpace = getFreeSpace(state);
        for (const entry of this.offers) {
            entry.available = entry.mission.cargoType < 0
                || entry.mission.cargoQty === -1
                || entry.mission.cargoQty <= freeSpace;
        }
        this.selectionIndex = Math.min(this.selectionIndex, this.offers.length - 1);
        this.render();
        this.onOffersUpdated();
        this.setStatus(
            `Mission accepted: ${formatVisibleMissionText(
                offer.mission.name,
                missionValues(offer.mission, this.planetId, this.world!, state.gameDate, offer.resolved, state),
            )}`,
            'success',
        );
    }

    private refuseSelected() {
        const offer = this.offers[this.selectionIndex];
        const state = this.input.components.get(PlayerStateComponent);
        if (!offer || !state) return;
        const ncb = this.ncbRuntime.setContext(this.input, state);
        refuseMission(state, offer.mission, undefined, ncb);
        void startPendingNcbMissions(this.gameData, state, {
            ...this.destinationOptions(state, offer.resolved),
            ncb,
        }).then(() => {
            if (ncb.outfits) {
                this.input.components.set(OutfitsStateComponent, ncb.outfits);
            }
            this.onUpdateShip?.(this.input);
        });
        if (ncb.outfits) {
            this.input.components.set(OutfitsStateComponent, ncb.outfits);
        }
        this.onUpdateShip?.(this.input);
        this.offers = this.offers.filter(entry => entry.mission.id !== offer.mission.id);
        const freeSpace = getFreeSpace(state);
        for (const entry of this.offers) {
            entry.available = entry.mission.cargoType < 0
                || entry.mission.cargoQty === -1
                || entry.mission.cargoQty <= freeSpace;
        }
        this.selectionIndex = Math.min(this.selectionIndex, this.offers.length - 1);
        this.render();
        this.onOffersUpdated();
        this.setStatus(formatVisibleMissionText(
            offer.mission.refuseText || 'Mission refused.',
            missionValues(offer.mission, this.planetId, this.world!, state.gameDate, offer.resolved, state),
        ));
    }
}

export class MissionBbs extends MissionBoard {
    constructor(
        gameData: GameData,
        planetId: string,
        controlEvents: Observable<ControlEvent>,
        onInfo?: () => void | Promise<void>,
    ) {
        super(
            gameData,
            planetId,
            controlEvents,
            MissionOfferLocation.MissionComputer,
            'Contracts currently posted by local employers',
            onInfo,
        );
    }
}

export interface ConcourseMissionOffer {
    mission: MissionData;
    resolved: ResolvedMissionDestinations;
    title: string;
    displayText: string;
}

export async function getConcourseMissionOffers(
    gameData: GameData,
    input: Entity,
    planetId: string,
    offerLocation: MissionOfferLocation = MissionOfferLocation.MainSpaceport,
): Promise<{
    offers: ConcourseMissionOffer[];
    destinationOptions: (resolved: ResolvedMissionDestinations) => MissionDestinationOptions;
}> {
    const state = plainSnapshot(input.components.get(PlayerStateComponent));
    const ship = input.components.get(ShipDataComponent);
    if (!state || !ship) {
        return {
            offers: [],
            destinationOptions: (resolved) => ({ initialPlanetId: planetId, resolved }),
        };
    }
    const playerShipGovt = ship.inherentGovt;
    const playerShipAI = ship.inherentAI;
    const outfits = plainSnapshot(input.components.get(OutfitsStateComponent));
    const [fullWorld, missions, contribute] = await Promise.all([
        loadMissionWorld(gameData),
        loadMissionCatalog(gameData),
        contributeForPlayer(gameData, state, outfits),
    ]);
    const world = liveMissionWorld(fullWorld, state.missionBits);
    const currentSystem = world.systems.find(system =>
        sameId(system.id, state.currentSystem)) ?? {
            id: state.currentSystem,
            links: [],
            planets: [],
        };
    const currentPlanet = world.planets.find(planet =>
        sameId(planet.id, planetId)) ?? { id: planetId };

    const offerable = getOfferableMissions({
        missionIds: [...missions.keys()],
        missions,
        playerState: state,
        currentPlanet,
        currentSystem,
        offerLocation,
        destinationPlanets: world.planets,
        destinationSystems: world.systems,
        governments: world.governments,
        outfits,
        playerShipGovt,
        playerShipAI,
        contribute,
    }).sort((a, b) => b.displayWeight - a.displayWeight);

    const offerSeed = `${state.currentSystem}:${planetId}:${state.gameDate}:concourse:${offerLocation}`;
    const resourceOffers: ConcourseMissionOffer[] = [];
    for (const sourceMission of offerable) {
        const mission = preparedMission(sourceMission, offerSeed);
        const resolved = resolveMissionDestinations(state, mission, {
            initialPlanetId: planetId,
            planets: world.planets,
            systems: world.systems,
            governments: world.governments,
            initialSystemId: state.currentSystem,
            currentSystemId: state.currentSystem,
            random: seededRandom(`${offerSeed}:${mission.id}:destination`),
        });
        if (!resolved) continue;
        const values = missionValues(mission, planetId, world, state.gameDate, resolved, state);
        const title = formatVisibleMissionText(mission.name, values) || 'Special Assignment';
        const rawText = mission.offerText || mission.briefText || 'You are approached with a special assignment.';
        const displayText = formatVisibleMissionText(rawText, values);
        resourceOffers.push({ mission, resolved, title, displayText });
    }

    const currentSystemId = state.currentSystem;
    const destinationOptions = (resolved: ResolvedMissionDestinations): MissionDestinationOptions => ({
        initialPlanetId: planetId,
        planets: world.planets,
        systems: world.systems,
        governments: world.governments,
        initialSystemId: currentSystemId,
        currentSystemId,
        resolved,
    });

    return { offers: resourceOffers, destinationOptions };
}

export interface ShipboardOfferOptions {
    missionId?: string;
    seed?: string;
}

export async function getShipboardMissionOffers(
    gameData: GameData,
    input: Entity,
    options: ShipboardOfferOptions = {},
): Promise<{
    offers: ConcourseMissionOffer[];
    destinationOptions: (resolved: ResolvedMissionDestinations) => MissionDestinationOptions;
}> {
    const rawState = input.components.get(PlayerStateComponent);
    const playerShipGovt = input.components.get(ShipDataComponent)?.inherentGovt;
    const playerShipAI = input.components.get(ShipDataComponent)?.inherentAI;
    if (!rawState) {
        return {
            offers: [],
            destinationOptions: (resolved) => ({ initialPlanetId: '', resolved }),
        };
    }
    const state = plainSnapshot(rawState);
    const outfits = plainSnapshot(input.components.get(OutfitsStateComponent));
    const [fullWorld, missions, contribute] = await Promise.all([
        loadMissionWorld(gameData),
        loadMissionCatalog(gameData),
        contributeForPlayer(gameData, state, outfits),
    ]);
    const world = liveMissionWorld(fullWorld, state.missionBits);
    const currentSystem = world.systems.find(system =>
        sameId(system.id, state.currentSystem)) ?? {
            id: state.currentSystem,
            links: [],
            planets: [],
        };
    const landedPlanet = world.planets.find(planet =>
        sameId(planet.id, state.lastLandedPlanet)) ?? { id: state.lastLandedPlanet || 'nova:128' };
    let missionIds = [...missions.keys()];
    let offerMissions: ReadonlyMap<string, MissionData> = missions;
    let currentPlanet: MissionPlanetSelector = landedPlanet;
    if (options.missionId !== undefined) {
        const linked = [...missions.values()].find(mission =>
            sameId(mission.id, options.missionId!));
        missionIds = linked ? [linked.id] : [];
        offerMissions = new Map(linked
            ? [[linked.id, { ...linked, availStel: -1 }]] : []);
        currentPlanet = { ...landedPlanet, inhabited: true };
    }
    const offerSeed = options.seed
        ?? `${state.currentSystem}:shipboard:${state.gameDate}`;

    const offerable = getOfferableMissions({
        missionIds,
        missions: offerMissions,
        playerState: state,
        currentPlanet,
        currentSystem,
        offerLocation: MissionOfferLocation.Ship,
        destinationPlanets: world.planets,
        destinationSystems: world.systems,
        governments: world.governments,
        outfits,
        playerShipGovt,
        playerShipAI,
        contribute,
        random: options.seed
            ? seededRandom(`${options.seed}:availability`) : undefined,
    }).sort((a, b) => b.displayWeight - a.displayWeight);

    const resourceOffers: ConcourseMissionOffer[] = [];
    for (const sourceMission of offerable) {
        const mission = preparedMission(sourceMission, offerSeed);
        const resolved = resolveMissionDestinations(state, mission, {
            initialPlanetId: state.lastLandedPlanet || 'nova:128',
            planets: world.planets,
            systems: world.systems,
            governments: world.governments,
            initialSystemId: state.currentSystem,
            currentSystemId: state.currentSystem,
            random: seededRandom(`${offerSeed}:${mission.id}:destination`),
        });
        if (!resolved) continue;
        const values = missionValues(
            mission, state.lastLandedPlanet || 'nova:128', world, state.gameDate, resolved, state);
        const title = formatVisibleMissionText(mission.name, values) || 'Shipboard Contract';
        const rawText = mission.offerText || mission.briefText || 'An urgent distress hail comes over the comms.';
        const displayText = formatVisibleMissionText(rawText, values);
        resourceOffers.push({ mission, resolved, title, displayText });
    }

    const currentSystemId = state.currentSystem;
    const initialPlanetId = state.lastLandedPlanet || 'nova:128';
    const destinationOptions = (resolved: ResolvedMissionDestinations): MissionDestinationOptions => ({
        initialPlanetId,
        planets: world.planets,
        systems: world.systems,
        governments: world.governments,
        initialSystemId: currentSystemId,
        currentSystemId,
        resolved,
    });

    return { offers: resourceOffers, destinationOptions };
}
