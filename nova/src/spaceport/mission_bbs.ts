import { JumpRouteComponent } from '../nova_plugin/jump_plugin';
import { shortestRoute } from './route_planning';
import { shipInfoCargo } from './ship_info_content';
import { MissionData, MissionOfferLocation } from 'novadatainterface/MissionData';
import { PlanetData } from 'novadatainterface/PlanetData';
import { SystemData } from 'novadatainterface/SystemData';
import { GovtData } from 'novadatainterface/GovtData';
import { STANDARD_COMMODITIES } from 'novadatainterface/CommodityData';
import { Entity } from 'nova_ecs/entity';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { resourceId, sameResourceId as sameId } from '../common/resource_id';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import {
    acceptMission,
    abortMission,
    MissionDestinationOptions,
    PendingMissionJumpComponent,
    PendingMissionSoundComponent,
    resolveMissionDestinations,
    ResolvedMissionDestinations,
    refuseMission,
    startPendingNcbMissions,
} from '../nova_plugin/mission_plugin';
import {
    formatVisibleMissionText,
    missionInfoDisplayText,
    missionOfferDisplayText,
} from '../nova_plugin/mission_text';
import { NcbRuntime } from '../nova_plugin/ncb_runtime';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import {
    getOfferableMissions,
    MissionPlanetSelector,
} from '../nova_plugin/mission_availability';
import { isGateStellar } from '../nova_plugin/stellar_selector';
import { visibleGalaxy } from '../nova_plugin/system_variants';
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
    conquestFactionFromGovt,
    ConquestSectorOwner,
    isArenaMode,
    isConquestMode,
    isFfaMode,
    playerConquestFaction,
} from '../nova_plugin/conquest_config';
import { loadFleetCargoCapacity } from '../nova_plugin/escort_terms';
import {
    formatConquestContractProgress,
    generateConquestWarContracts,
} from '../nova_plugin/conquest_contracts';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import {
    generateProceduralMissions,
    ProceduralMissionOffer,
    seededRandom,
} from '../nova_plugin/procedural_missions';
import { Button } from './button';
import { Menu } from './menu';
import { MenuControls } from './menu_controls';
import { contributeForPlayer } from './player_contribute_context';
import {
    barOfferView,
    BAR_LAYOUT,
    fitLinesToHeight,
    MISSION_BBS_LAYOUT,
    MISSION_BBS_HEADER_TEXT,
    MISSION_INFO_LAYOUT,
    MissionPanelLayout,
    preferRetailOffers,
    selectionPage,
} from './mission_bbs_layout';

const MISSION_FONT = {
    title: {
        fontFamily: 'Geneva', fontSize: 16, fill: 0xffffff, align: 'center',
    } as const,
    flavor: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0xffffff,
        align: 'left', wordWrap: true, wordWrapWidth: 420,
    } as const,
    list: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0xffffff,
        align: 'left', wordWrap: true, wordWrapWidth: 205,
    } as const,
    unavailableList: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0x777777,
        align: 'left', wordWrap: true, wordWrapWidth: 205,
    } as const,
    detail: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0xffffff,
        align: 'left', wordWrap: true, wordWrapWidth: 215,
    } as const,
    status: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0xffff00,
        align: 'left', wordWrap: true, wordWrapWidth: 420,
    } as const,
};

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

function panelPosition(
    layout: MissionPanelLayout,
    region: { x: number; y: number },
) {
    return {
        x: region.x - layout.width / 2,
        y: region.y - layout.height / 2,
    };
}

function addViewportMask(
    owner: PIXI.Container,
    target: PIXI.Container,
    layout: MissionPanelLayout,
    region: { x: number; y: number; width: number; height: number },
) {
    const mask = new PIXI.Graphics();
    const position = panelPosition(layout, region);
    mask.rect(position.x, position.y, region.width, region.height).fill(0xffffff);
    target.mask = mask;
    owner.addChild(mask, target);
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
            ...(isGateStellar({ flags2: planet.flags2 }) ? { gate: true } : {}),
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
 * the live copies. Offers and random destinations must never pick Earth 426
 * while the pilot's galaxy has Earth 128 (and vice versa).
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

function firstBriefLine(mission: MissionData): string {
    const text = mission.quickBrief || mission.briefText || mission.offerText;
    return text.split(/\r?\n/, 1)[0] || 'Mission briefing unavailable.';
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
    planetId: string,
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
    const destinationSystem = systemNameForPlanet(
        travelDestination, world);
    const returnSystem = systemNameForPlanet(
        returnDestination, world);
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

export class MissionInfo extends Menu<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    private readonly title = new PIXI.Text({ text: 'Active Missions', style: MISSION_FONT.title });
    private readonly list = new PIXI.Text({ text: '', style: MISSION_FONT.list });
    private readonly detail = new PIXI.Text({ text: '', style: MISSION_FONT.detail });
    private readonly status = new PIXI.Text({ text: '', style: MISSION_FONT.status });
    private missionWorld?: MissionBoardWorld;
    private readonly abortButton: Button;
    private entries: Array<{
        entry: ActiveMission;
        mission: MissionData;
    }> = [];
    private selectionIndex = -1;
    private firstVisible = 0;
    private readonly ncbRuntime: NcbRuntime;
    private cargoNames: readonly string[] = [];

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, MISSION_INFO_LAYOUT.background, controlEvents);
        this.ncbRuntime = new NcbRuntime(gameData);
        this.abortButton = new Button(gameData, 'Abort', 50, { x: -85, y: 44 });
        const done = new Button(gameData, 'Done', 50, { x: 15, y: 44 });
        this.addButtons({ abort: this.abortButton, done });
        this.abortButton.click.subscribe(() => this.abortSelected());
        done.click.subscribe(this.done.bind(this));

        this.title.anchor.x = 0.5;
        this.title.style.fontSize = 10;
        this.title.position.set(0, -74);
        this.list.position.set(-226.5, -53.5);
        this.detail.position.set(-21.5, -53.5);
        this.status.position.set(-21.5, 18);
        this.status.style.wordWrapWidth = 240;
        this.container.addChild(this.title);
        addViewportMask(
            this.container, this.list, MISSION_INFO_LAYOUT,
            MISSION_INFO_LAYOUT.list);
        addViewportMask(
            this.container, this.detail, MISSION_INFO_LAYOUT,
            MISSION_INFO_LAYOUT.detail!);
        addViewportMask(
            this.container, this.status, MISSION_INFO_LAYOUT,
            MISSION_INFO_LAYOUT.detail!);
        this.controls = new MenuControls(controlEvents, {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            buy: () => this.abortSelected(),
            missions: this.done.bind(this),
            depart: this.done.bind(this),
        });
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
        // The mission log is available in flight, so the world keeps stepping
        const state = this.input.components.get(PlayerStateComponent);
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
                        return {
                            entry,
                            mission,
                        };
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
        this.firstVisible = 0;
        this.render();
    }

    private moveSelection(delta: number) {
        if (this.entries.length === 0) {
            return;
        }
        this.selectionIndex = Math.max(
            0,
            Math.min(this.entries.length - 1, this.selectionIndex + delta),
        );
        this.render();
    }

    private render() {
        const world = this.missionWorld;
        const state = this.input.components.get(PlayerStateComponent);
        const jumpRoute = this.input.components.get(JumpRouteComponent)?.route;

        if (this.entries.length === 0 || this.selectionIndex < 0) {
            this.list.text = 'No active missions.';
            this.abortButton.state = 'grey';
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

            this.detail.text = [
                'CARGO MANIFEST',
                `Hold: ${usedTons} of ${totalCapacity} tons (${freeTons}t free)`,
                `Holds: ${holdsSummary}`,
                '',
                `Current System: ${currentSystem}`,
                `Navigation: ${routeText}`,
            ].join('\n');
            this.status.text = 'No active contracts in pilot log.';
            return;
        }

        const rows = this.entries.map(({ entry, mission }, index) => {
            const destinationId = entry.travelDestination
                ?? entry.destination;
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
        const heights = rows.map(row => Math.max(
            14,
            PIXI.CanvasTextMetrics.measureText(row, this.list.style).height + 3));
        const page = selectionPage(
            heights, this.selectionIndex, this.firstVisible,
            MISSION_INFO_LAYOUT.list.height);
        this.firstVisible = page.start;
        this.list.text = rows.slice(page.start, page.end).join('\n');
        const selected = this.entries[this.selectionIndex];
        if (!selected) {
            return;
        }
        this.abortButton.state = selected.mission.canAbort
            && selected.entry.state === 'active' ? 'normal' : 'grey';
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
            ? formatGameDate(
                selected.entry.acceptedDate + selected.mission.timeLimit)
            : undefined;

        // Destination hops calculation
        const destSystem = destinationStel ? worldForMission.systems.find(sys =>
            sys.planets.some(p => sameId(p, destinationStel))) : undefined;
        const currentSystemId = state?.currentSystem;
        let hopsText = '';
        if (destSystem && currentSystemId) {
            if (sameId(destSystem.id, currentSystemId)) {
                hopsText = 'In this system';
            } else {
                const route = shortestRoute(
                    worldForMission.systems,
                    currentSystemId,
                    destSystem.id,
                    state?.exploredSystems,
                );
                if (route && route.length > 0) {
                    const hopsCount = route.length;
                    const hopsList = route.slice(0, 3).map((id: string) => worldForMission.systemNames.get(id) ?? id).join(' → ');
                    hopsText = `${hopsCount} jump${hopsCount === 1 ? '' : 's'} (${hopsList}${hopsCount > 3 ? '…' : ''})`;
                } else {
                    hopsText = 'Route uncharted';
                }
            }
        }

        const plottedHops = jumpRoute && jumpRoute.length > 0
            ? `${jumpRoute.length} jump${jumpRoute.length === 1 ? '' : 's'} plotted`
            : undefined;

        // Mission objective summary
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

        const totalCapacity = state?.cargoCapacity ?? 0;
        const usedTons = state ? cargoTons(state) : 0;
        const freeTons = Math.max(0, totalCapacity - usedTons);
        const holdManifest = state ? shipInfoCargo(state, this.cargoNames) : '';

        const brief = formatVisibleMissionText(
            missionInfoDisplayText(selected.mission),
            {
                destination,
                destinationSystem,
                returnDestination,
                deadline,
                cargo: selected.mission.cargo ?? undefined,
                quantity: selected.entry.cargo?.quantity,
                pay: selected.mission.payVal > 0
                    ? selected.mission.payVal : undefined,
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

        this.detail.text = detailLines.join('\n');

        const payText = selected.mission.payVal > 0
            ? `${selected.mission.payVal.toLocaleString()} cr` : 'None';
        const deadlineText = deadline ? `Due: ${deadline}` : 'No deadline';
        const abortText = selected.entry.state === 'failed'
            ? 'Mission failed. Land anywhere to dismiss.'
            : selected.mission.canAbort
                ? 'Select Abort to cancel.'
                : 'Non-abortable.';

        this.status.text = `${deadlineText}  |  Pay: ${payText}  |  ${abortText}`;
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
            this.status.text = 'Mission aborted.';
            this.onUpdateShip?.(this.input);
            void startPendingNcbMissions(this.gameData, state, {
                initialPlanetId: state.lastLandedPlanet,
                initialSystemId: state.currentSystem,
                currentSystemId: state.currentSystem,
                ncb,
            }).then(() => {
                this.refresh();
                this.onUpdateShip?.(this.input);
            });
        }
    }
}

/**
 * Shared BBS/bar implementation. The two public subclasses only select the
 * Bible AvailLoc and their flavor copy.
 */
/** Height reserved for the status line under a text pane. */
const STATUS_HEIGHT = 16;

export abstract class MissionBoard extends Menu<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    private frontierOwner?: ConquestSectorOwner;
    setFrontierOwner(owner?: ConquestSectorOwner) {
        this.frontierOwner = owner;
    }
    private readonly title: PIXI.Text;
    private readonly date?: PIXI.Text;
    private readonly flavor: PIXI.Text;
    private readonly list: PIXI.Text;
    private readonly detail: PIXI.Text;
    private readonly status: PIXI.Text;
    private readonly briefingGraphic = new PIXI.Container();
    private readonly layout: MissionPanelLayout;
    private offers: MissionOffer[] = [];

    /** How many offers are posted here, so a caller can hide an empty board. */
    protected get offerCount(): number {
        return this.offers.length;
    }
    private world?: MissionBoardWorld;
    private selectionIndex = -1;
    private firstVisible = 0;
    private readonly planetId: string;
    private readonly offerLocation: MissionOfferLocation;
    private readonly onInfo?: () => void | Promise<void>;
    private readonly ncbRuntime: NcbRuntime;
    private readonly acceptButton: Button;
    private refuseButton?: Button;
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
        super(
            gameData,
            offerLocation === MissionOfferLocation.Bar
                ? BAR_LAYOUT.background : MISSION_BBS_LAYOUT.background,
            controlEvents,
        );
        this.ncbRuntime = new NcbRuntime(gameData);
        this.layout = offerLocation === MissionOfferLocation.Bar
            ? BAR_LAYOUT : MISSION_BBS_LAYOUT;
        this.planetId = planetId;
        this.offerLocation = offerLocation;
        this.onInfo = onInfo;

        this.title = new PIXI.Text({
            text: offerLocation === MissionOfferLocation.Bar
                ? 'The Bar' : 'Mission Computer',
            style: MISSION_FONT.title,
        });
        this.date = offerLocation === MissionOfferLocation.MissionComputer
            ? new PIXI.Text({ text: '', style: MISSION_FONT.title })
            : undefined;
        this.flavor = new PIXI.Text({ text: flavorText, style: MISSION_FONT.flavor });
        this.list = new PIXI.Text({ text: '', style: MISSION_FONT.list });
        this.detail = new PIXI.Text({ text: '', style: MISSION_FONT.detail });
        this.status = new PIXI.Text({ text: '', style: MISSION_FONT.status });
        this.title.style.fontSize = 10;
        const headerPosition = panelPosition(
            this.layout, this.layout.header);
        if (this.date) {
            const titleSlot = MISSION_BBS_HEADER_TEXT.title;
            this.title.anchor.x = 0;
            this.title.position.set(
                headerPosition.x + titleSlot.x - this.layout.header.x,
                headerPosition.y + titleSlot.y - this.layout.header.y,
            );
            this.date.anchor.x = 1;
            this.date.style.fontSize = 10;
            const dateSlot = MISSION_BBS_HEADER_TEXT.date;
            this.date.position.set(
                headerPosition.x + dateSlot.x - this.layout.header.x
                    + dateSlot.width,
                headerPosition.y + dateSlot.y - this.layout.header.y,
            );
        } else {
            this.title.anchor.x = 0.5;
            this.title.position.set(
                0, this.layout.header.y - this.layout.height / 2);
        }
        this.flavor.visible = false;
        const listPosition = panelPosition(this.layout, this.layout.list);
        this.list.position.set(listPosition.x, listPosition.y);
        this.list.style.wordWrapWidth = this.layout.list.width - 4;
        if (this.layout.detail) {
            const detailPosition = panelPosition(
                this.layout, this.layout.detail);
            this.detail.position.set(detailPosition.x, detailPosition.y);
            this.detail.style.wordWrapWidth = this.layout.detail.width - 4;
            this.status.position.set(
                detailPosition.x,
                detailPosition.y + this.layout.detail.height - STATUS_HEIGHT);
            this.status.style.wordWrapWidth = this.layout.detail.width - 4;
        } else {
            // A single-pane board (the bar) has nowhere to put a detail
            // column, so the status line sits at the foot of the one pane.
            this.detail.visible = false;
            this.status.position.set(
                listPosition.x,
                listPosition.y + this.layout.list.height - STATUS_HEIGHT);
            this.status.style.wordWrapWidth = this.layout.list.width - 4;
        }

        const footerY = this.layout.footerY - this.layout.height / 2;
        const buttonStart = -this.layout.width / 2 + 8;
        const buttonGap = this.layout === BAR_LAYOUT ? 64 : 120;
        const accept = new Button(
            gameData, 'Accept', 35, { x: buttonStart, y: footerY });
        this.acceptButton = accept;
        const refuse = new Button(
            gameData, 'Refuse', 35, { x: buttonStart + buttonGap, y: footerY });
        this.refuseButton = refuse;
        const info = new Button(
            gameData, 'Info', 30, { x: buttonStart + buttonGap * 2, y: footerY });
        const done = new Button(
            gameData, 'Done', 30, {
                x: buttonStart + buttonGap * 3 - 5, y: footerY,
            });
        this.addButtons({ accept, refuse, info, done });
        accept.click.subscribe(() => this.acceptSelected());
        refuse.click.subscribe(() => this.refuseSelected());
        info.click.subscribe(() => this.onInfo?.());
        done.click.subscribe(this.done.bind(this));

        this.container.addChild(this.title);
        if (this.date) {
            this.container.addChild(this.date);
        }
        this.container.addChild(this.flavor, this.briefingGraphic);
        addViewportMask(
            this.container, this.list, this.layout, this.layout.list);
        if (this.layout.detail) {
            addViewportMask(
                this.container, this.detail, this.layout, this.layout.detail);
            addViewportMask(
                this.container, this.status, this.layout, this.layout.detail);
        } else {
            addViewportMask(
                this.container, this.status, this.layout, this.layout.list);
        }
        this.controls = new MenuControls(controlEvents, {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            buy: () => this.acceptSelected(),
            missions: () => this.onInfo?.(),
            depart: this.done.bind(this),
        });
    }

    override async show(input: Entity): Promise<Entity> {
        if (this.showing) {
            // A previous show() is still pending. Its container may have been
            // hidden while another dialog was on top, so make this board
            // visible and interactive again instead of handing back a promise
            // nothing can close.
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
        if (this.date) {
            this.date.text = state ? formatGameDate(state.gameDate) : '';
        }
        const nextSessionKey = state
            ? `${this.planetId}:${state.currentSystem}:${state.gameDate}`
            : undefined;
        const needsRefresh = nextSessionKey !== this.sessionKey;
        if (needsRefresh) {
            this.loading = true;
            this.offers = [];
            this.selectionIndex = -1;
            this.firstVisible = 0;
            this.list.text = 'Loading mission postings…';
            this.detail.text = '';
            this.status.text = '';
            this.acceptButton.state = 'grey';
        } else if (this.loading) {
            this.list.text = 'Loading mission postings…';
            this.detail.text = '';
            this.status.text = '';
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
                this.list.text = 'Mission postings are temporarily unavailable.';
                this.detail.text = '';
                this.status.text = '';
            });
        }
        return result;
    }

    private async refreshOffers(statusOverride?: string) {
        const generation = ++this.refreshGeneration;
        const shipId = this.input.components
            .get(PlayerStateComponent)?.shipId;
        if (shipId === undefined) {
            this.offers = [];
            this.loading = false;
            this.render();
            return;
        }
        const ship = await this.syncCargoCapacity(shipId);
        this.shipTypeName = ship.name;
        const state = this.input.components.get(PlayerStateComponent);
        if (!state) {
            this.offers = [];
            this.loading = false;
            this.render();
            return;
        }
        if (isFfaMode(state)) {
            this.offers = [];
            this.loading = false;
            this.render();
            return;
        }
        if (isConquestMode(state)) {
            if (this.offerLocation !== MissionOfferLocation.MissionComputer) {
                this.offers = [];
                this.loading = false;
                this.render();
                return;
            }
            const fullWorld = await loadMissionWorld(this.gameData);
            if (generation !== this.refreshGeneration) {
                return;
            }
            const world = liveMissionWorld(fullWorld, state.missionBits);
            this.world = world;
            const faction = conquestFactionFromGovt(playerConquestFaction(state));
            const warContracts = generateConquestWarContracts({
                currentSystemId: state.currentSystem,
                currentPlanetId: this.planetId,
                faction,
                frontierOwner: this.frontierOwner,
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
            this.firstVisible = 0;
            this.loading = false;
            this.render();
            if (statusOverride) {
                this.status.text = statusOverride;
            }
            return;
        }
        const outfits = this.input.components.get(OutfitsStateComponent);
        const playerShipAI = this.input.components
            .get(ShipDataComponent)?.inherentAI;
        const [fullWorld, missions, contribute] = await Promise.all([
            loadMissionWorld(this.gameData),
            loadMissionCatalog(this.gameData),
            contributeForPlayer(this.gameData, state, outfits),
        ]);
        if (generation !== this.refreshGeneration) {
            return;
        }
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
            .filter((offer): offer is MissionOffer =>
                offer.resolved !== undefined);
        const proceduralOffers: MissionOffer[] = this.offerLocation
            === MissionOfferLocation.MissionComputer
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
        // Present retail and story missions at the top, followed by
        // available procedural contracts (deliveries, bounties, ferry).
        this.offers = [...resourceOffers, ...proceduralOffers];
        this.selectionIndex = this.offers.length > 0 ? 0 : -1;
        this.firstVisible = 0;
        this.loading = false;
        this.render();
        if (statusOverride) {
            this.status.text = statusOverride;
        }
    }

    /**
     * Capacity is written to the component as it stands after the await,
     * because loading ship data lets the world step: a draft read beforehand
     * is revoked by then, and writing to a copy would drop the change.
     */
    private async syncCargoCapacity(
        shipId: string,
    ): Promise<{ name?: string, inherentGovt?: number }> {
        let shipData = this.input.components.get(ShipDataComponent);
        if (!shipData) {
            try {
                shipData = await this.gameData.data.Ship.get(shipId);
            } catch {
                // The persisted fallback capacity remains usable for old data
                // providers which do not expose ship cargo fields.
                return {};
            }
        }
        const liveBefore = this.input.components.get(PlayerStateComponent);
        if (liveBefore && !isArenaMode(liveBefore)) {
            const outfits = this.input.components.get(OutfitsStateComponent);
            const outfitEntries = outfits
                ? [...outfits.entries()].map(([id, val]) => [id, val.count] as const)
                : Object.entries(shipData.outfits);
            const capacity = await loadFleetCargoCapacity(
                shipData,
                outfitEntries,
                liveBefore.escorts,
                this.gameData,
            );
            const live = this.input.components.get(PlayerStateComponent);
            if (live && !isArenaMode(live)) {
                setCargoCapacity(live, capacity);
            }
        }
        return {
            name: shipData.name,
            inherentGovt: shipData.inherentGovt,
        };
    }

    /** Vertical room the status line needs at the foot of a pane. */
    private get listTextHeight(): number {
        return this.layout.detail
            ? this.layout.list.height
            : this.layout.list.height - STATUS_HEIGHT;
    }

    private moveSelection(delta: number) {
        if (this.offers.length === 0) {
            return;
        }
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

    /** Trims text that would spill past the bottom of the list pane. */
    private fitToListPane(text: string): string {
        const heights = text.split('\n').map(line => PIXI.CanvasTextMetrics
            .measureText(line || ' ', this.list.style).height);
        return fitLinesToHeight(text, heights, this.listTextHeight);
    }

    private render() {
        for (const child of this.briefingGraphic.removeChildren()) {
            child.destroy();
        }
        const state = this.input.components.get(PlayerStateComponent);
        if (this.date) {
            this.date.text = state ? formatGameDate(state.gameDate) : '';
        }
        if (this.offers.length === 0 || this.selectionIndex < 0) {
            this.list.text = 'No missions are available here.';
            this.detail.text = '';
            this.status.text = '';
            this.acceptButton.state = 'grey';
            // Info stays live because it opens the mission log, which is
            // useful with nothing on offer.
            if (this.refuseButton) {
                this.refuseButton.state = 'grey';
            }
            return;
        }
        if (this.refuseButton) {
            this.refuseButton.state = 'normal';
        }
        const world = this.world;
        if (!world) {
            return;
        }
        const valuesFor = (offer: MissionOffer) => ({
            ...missionValues(
                offer.mission, this.planetId, world, state?.gameDate ?? 0,
                offer.resolved, state),
            shipType: this.shipTypeName ?? state?.shipId,
        });
        const rows = this.offers.map((candidate, index) => {
            const values = valuesFor(candidate);
            const name = formatVisibleMissionText(
                candidate.mission.name, values);
            const summary = formatVisibleMissionText(
                firstBriefLine(candidate.mission), values);
            const body = this.layout === BAR_LAYOUT
                ? `${name}: ${summary}` : name;
            return `${index === this.selectionIndex ? '▶ ' : '  '}${
                candidate.available ? '' : '[NO ROOM] '}${body}`;
        });
        const heights = rows.map(row => Math.max(
            14,
            PIXI.CanvasTextMetrics.measureText(row, this.list.style).height + 3));
        const offer = this.offers[this.selectionIndex];
        if (!offer) {
            return;
        }
        if (this.layout.detail) {
            const page = selectionPage(
                heights, this.selectionIndex, this.firstVisible,
                this.listTextHeight);
            this.firstVisible = page.start;
            this.list.text = rows.slice(page.start, page.end).join('\n');
        } else {
            this.firstVisible = this.selectionIndex;
            this.list.text = this.fitToListPane(barOfferView(
                {
                    name: formatVisibleMissionText(
                        offer.mission.name, valuesFor(offer)),
                    text: formatVisibleMissionText(
                        missionOfferDisplayText(offer.mission),
                        valuesFor(offer)),
                },
                this.selectionIndex,
                this.offers.length,
            ));
        }
        this.acceptButton.state = offer.available ? 'normal' : 'grey';
        const values = valuesFor(offer);
        const detailText = formatVisibleMissionText(
            missionOfferDisplayText(offer.mission),
            values,
        );
        this.status.text = `Payment: ${offer.mission.payVal > 0
            ? `${offer.mission.payVal.toLocaleString()} cr` : 'none'}`
            + (offer.mission.cargo ? `  Cargo: ${offer.mission.cargo}` : '');
        if (this.layout.detail) {
            const availableHeight = this.layout.detail.height - STATUS_HEIGHT - 4;
            const heights = detailText.split('\n').map(line => PIXI.CanvasTextMetrics
                .measureText(line || ' ', this.detail.style).height);
            this.detail.text = fitLinesToHeight(detailText, heights, availableHeight);
        } else {
            this.detail.text = detailText;
        }

        if (offer.mission.briefGraphic && offer.mission.briefGraphic > 0) {
            try {
                const sprite = this.gameData.spriteFromPict(resourceId(offer.mission.briefGraphic));
                sprite.anchor.set(1, 0);
                const maxWidth = 90;
                const maxHeight = 60;
                const scale = Math.min(
                    maxWidth / (sprite.width || maxWidth),
                    maxHeight / (sprite.height || maxHeight),
                    1,
                );
                sprite.scale.set(scale);
                if (this.layout.detail) {
                    const pos = panelPosition(this.layout, {
                        x: this.layout.detail.x + this.layout.detail.width,
                        y: this.layout.detail.y,
                    });
                    sprite.position.set(pos.x, pos.y);
                }
                this.briefingGraphic.addChild(sprite);
            } catch {
                // Ignore missing graphic
            }
        }
    }

    private acceptSelected() {
        const offer = this.offers[this.selectionIndex];
        const state = this.input.components.get(PlayerStateComponent);
        if (!offer || !state || !offer.available) {
            if (offer && !offer.available) {
                this.status.text = 'This mission needs more cargo space.';
            }
            return;
        }

        const ncb = this.ncbRuntime.setContext(this.input, state);
        ncb.onStartMission = (missionId: number) => {
            const target = this.offers.find(candidate =>
                sameId(candidate.mission.id, missionId));
            if (!target || !target.available) {
                return;
            }
            acceptMission(state, target.mission, {
                ...this.destinationOptions(state, target.resolved),
                ncb: this.ncbRuntime.setContext(this.input, state),
            });
            this.onUpdateShip?.(this.input);
        };
        const accepted = acceptMission(
            state, offer.mission, {
                ...this.destinationOptions(state, offer.resolved),
                ncb,
            });
        if (!accepted) {
            this.status.text = 'This mission cannot be accepted.';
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
        this.offers = this.offers.filter(entry =>
            entry.mission.id !== offer.mission.id);
        const freeSpace = getFreeSpace(state);
        for (const entry of this.offers) {
            entry.available = entry.mission.cargoType < 0
                || entry.mission.cargoQty === -1
                || entry.mission.cargoQty <= freeSpace;
        }
        this.selectionIndex = Math.min(
            this.selectionIndex, this.offers.length - 1);
        this.render();
        this.status.text = `Mission accepted: ${formatVisibleMissionText(
            offer.mission.name,
            missionValues(
                offer.mission, this.planetId, this.world!,
                state.gameDate, offer.resolved, state),
        )}`;
    }

    private refuseSelected() {
        const offer = this.offers[this.selectionIndex];
        const state = this.input.components.get(PlayerStateComponent);
        if (!offer || !state) {
            return;
        }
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
        this.offers = this.offers.filter(entry =>
            entry.mission.id !== offer.mission.id);
        const freeSpace = getFreeSpace(state);
        for (const entry of this.offers) {
            entry.available = entry.mission.cargoType < 0
                || entry.mission.cargoQty === -1
                || entry.mission.cargoQty <= freeSpace;
        }
        this.selectionIndex = Math.min(
            this.selectionIndex, this.offers.length - 1);
        this.render();
        this.status.text = formatVisibleMissionText(
            offer.mission.refuseText || 'Mission refused.',
            missionValues(
                offer.mission, this.planetId, this.world!, state.gameDate,
                offer.resolved, state),
        );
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
            'The mission computer lists contracts currently posted by local employers.',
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
    const state = input.components.get(PlayerStateComponent);
    const ship = input.components.get(ShipDataComponent);
    if (!state || !ship) {
        return {
            offers: [],
            destinationOptions: (resolved) => ({ initialPlanetId: planetId, resolved }),
        };
    }
    const playerShipGovt = ship.inherentGovt;
    const playerShipAI = ship.inherentAI;
    const outfits = input.components.get(OutfitsStateComponent);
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
        if (!resolved) {
            continue;
        }
        const values = missionValues(
            mission, planetId, world, state.gameDate, resolved, state);
        const title = formatVisibleMissionText(mission.name, values) || 'Special Assignment';
        const rawText = mission.offerText || mission.briefText || 'You are approached with a special assignment.';
        const displayText = formatVisibleMissionText(rawText, values);
        resourceOffers.push({
            mission,
            resolved,
            title,
            displayText,
        });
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
    /**
     * Only consider this mïsn: a përs ship's LinkMission. AvailStel does not
     * apply to a ship offer (the offer comes from the ship, wherever it is),
     * so it is ignored for this mission.
     */
    missionId?: string;
    /** Seeds AvailRandom and destinations, e.g. per hailed ship. */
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
    const state = rawState;
    const outfits = input.components.get(OutfitsStateComponent);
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
        // AvailStel -1 only asks for an inhabited current stellar, which a
        // ship in space does not have.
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
        if (!resolved) {
            continue;
        }
        const values = missionValues(
            mission, state.lastLandedPlanet || 'nova:128', world, state.gameDate, resolved, state);
        const title = formatVisibleMissionText(mission.name, values) || 'Shipboard Contract';
        const rawText = mission.offerText || mission.briefText || 'An urgent distress hail comes over the comms.';
        const displayText = formatVisibleMissionText(rawText, values);
        resourceOffers.push({
            mission,
            resolved,
            title,
            displayText,
        });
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
