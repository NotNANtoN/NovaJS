import { PlanetData } from 'novadatainterface/PlanetData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { World } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { AnimationGraphic } from '../display/animation_graphic';
import { getMasterVolume } from '../display/music';
import { formatCredits } from '../display/status_bar_content';
import { playSpaceportSound } from './spaceport_sound';

const SPACEPORT_OPEN_SOUND_ID = 'nova:602';
const SPACEPORT_CLOSE_SOUND_ID = 'nova:603';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import {
    ArmorComponent,
    computeLandedRepairedHealth,
    IonizationComponent,
    ShieldComponent,
} from '../nova_plugin/health_plugin';
import { MissionNotice } from '../nova_plugin/mission_plugin';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { isVellosPersistentLicenseId } from '../nova_plugin/vellos_disciplines';
import type { PlanetType } from '../nova_plugin/planet_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import {
    combatSellHangarItem,
    combatShopTransaction,
    type RepairedHealth,
} from '../nova_plugin/combat_resources';
import {
    buyFuel,
    clampFuel,
    computeOutfitFuelCapacity,
    effectiveFuelCapacity,
    FUEL_FULL_EPSILON,
    FUEL_PRICE_PER_JUMP,
    type FuelCapacityOutfit,
    isInhabitedStellar,
    refuelsOnLanding,
} from '../nova_plugin/fuel';
import {
    rebuildShipOutfitComponents,
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from '../nova_plugin/ship_plugin';
import { applyShipHullData } from '../nova_plugin/ship_actions';
import { WeaponsStateComponent } from '../nova_plugin/weapons_state';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { ClientSystemPlugin } from '../nova_plugin/client_system_plugin';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from '../nova_plugin/fire_sync';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import { isArenaMode, isConquestMode, isFfaMegaMode, isFfaMode } from '../nova_plugin/conquest_config';
import { applyMegaHubPlanetOverrides, getMegaHubSpec } from '../nova_plugin/mega_system_hubs';
import {
    conquestStationBonusPercent,
    ConquestAutoSellReport,
    conquestCargoUnitPrice,
    formatConquestAutoSellReceipt,
    getRareMaterialProfile,
    isSpaceStationStellar,
    removePlanetHangarTons,
} from '../nova_plugin/conquest_cargo';
import {
    claimCompletedConquestContracts,
    ConquestContractCompletion,
} from '../nova_plugin/conquest_contracts';
import { cloneValue } from 'nova_ecs/patch';
import { Button } from './button';
import {
    ARENA_SPACEPORT_SERVICE_COLUMNS,
    SERVICE_COLUMN,
    SERVICE_FLAG,
    SPACEPORT_ALL_SERVICES,
    SPACEPORT_LAYOUT,
    SPACEPORT_SERVICE_COLUMNS,
    spaceportButtonColumn,
    SpaceportButtonColumn,
    SpaceportService,
} from './spaceport_layout';
import { Bar } from './bar';
import { Menu } from './menu';
import { MenuControls } from './menu_controls';
import { MissionBbs, MissionBoard, MissionInfo } from './mission_bbs';
import { Outfitter } from './outfitter';
import { ShipInfo } from './ship_info';
import { Shipyard } from './shipyard';
import { TradeCenter } from './trade_center';
import {
    LandingNoticeCollectibleIcon,
    LandingNoticeDialog,
    LandingNoticeInput,
} from './landing_notice_dialog';
import { MissionOfferDialog } from './mission_offer_dialog';
import { getConcourseMissionOffers } from './mission_bbs';
import { MissionOfferLocation } from 'novadatainterface/MissionData';
import {
    acceptMission,
    refuseMission,
    startPendingNcbMissions,
} from '../nova_plugin/mission_plugin';
import { NcbRuntime } from '../nova_plugin/ncb_runtime';
import { HangarDialog } from './hangar_dialog';
import { FleetDialog } from './fleet_dialog';
import {
    hasSpaceportService,
    OutfitterShopSection,
    resolveSpaceportPlanetData,
} from './availability';

/** Initial slot for a service button before the column is laid out. */
function buttonSlot(column: SpaceportButtonColumn, index: number) {
    const { firstY, pitch } = SPACEPORT_LAYOUT.buttons;
    const { x } = SPACEPORT_LAYOUT.buttons[column];
    return { x, y: firstY + index * pitch };
}

const LANDSCAPE_WIDTH = 612;
const LANDSCAPE_HEIGHT = 285;
const LANDSCAPE_X = -306;
const LANDSCAPE_Y = -256;

/**
 * Notice text regions strictly inside PICT 8500's center description well
 * (x in [-162, +148], wordWrapWidth <= 306) so notices never bleed over the
 * left (-306..-168) or right (+154..+306) metal button strips.
 */
export const SPACEPORT_NOTICE_LAYOUT = {
    missionNotice: { x: -156, y: 176, wordWrapWidth: 298 },
    rechargeNotice: { x: -156, y: 204, wordWrapWidth: 298 },
    repairNotice: { x: -156, y: 234, wordWrapWidth: 298 },
} as const;

export function formatSpaceportRechargeReceipt(params: {
    buyer: string;
    purchasedJumps: number;
    fuelUnitsAdded: number;
    creditsSpent: number;
    isFfaMega: boolean;
}): string {
    const { buyer, purchasedJumps, fuelUnitsAdded, creditsSpent, isFfaMega } = params;
    if (isFfaMega) {
        const units = Math.max(0, Math.round(fuelUnitsAdded));
        return `${buyer} ${units.toLocaleString()} fuel unit${
            units === 1 ? '' : 's'} (cloak & thruster reserves) for ${
            formatCredits(creditsSpent)} cr.`;
    }
    return `${buyer} ${purchasedJumps} jump${
        purchasedJumps === 1 ? '' : 's'} for ${
        formatCredits(creditsSpent)} cr.`;
}

/**
 * Each opener closes its dialog in a `finally`, so a rejected `show()` looks
 * exactly like a screen that never opened. Log it instead of discarding it.
 */
function reportDialogFailure(dialog: string, error: unknown) {
    console.error(`Spaceport ${dialog} failed to open`, error);
}

/**
 * Whether a stellar's spaceport has a Mission BBS. Per retail EV Nova
 * (upstream bbb49a5 / uninhab), an uninhabited stellar (`spöb` Flags 0x0020)
 * never has a Mission BBS or Recharge, regardless of its other service flags.
 */
function stellarHasMissionBBS(
    planet: Pick<PlanetData, 'inhabited' | 'flags'>,
): boolean {
    return isInhabitedStellar(planet);
}

/**
 * Determines whether a spaceport service button should appear for the given
 * planet and pilot state. In Galactic Conquest mode, `missionBBS` stays
 * available on inhabited planets so War Contracts remain reachable directly
 * from the spaceport UI. In FFA Arena, `tradeCenter` and `missionBBS` are
 * hidden (bulk cargo auto-sells on landing, while rare collectibles store
 * into the local planet's Hangar).
 */
export function isSpaceportServiceAvailable(
    service: SpaceportService,
    data: PlanetData,
    playerState: { gameMode?: 'story' | 'ffa_mega' | 'ffa' | 'conquest' } | undefined,
    tradeCenterAvailable: boolean,
): boolean {
    if (service === 'tradeCenter') {
        if (isArenaMode(playerState)) {
            return false;
        }
        return tradeCenterAvailable;
    }
    if (service === 'hangar') {
        return isArenaMode(playerState) && Boolean(data.inhabited);
    }
    if (service === 'fleet') {
        return isInhabitedStellar(data);
    }
    if (service === 'outfitter') {
        if (isArenaMode(playerState)) {
            return false;
        }
        return hasSpaceportService(data, SERVICE_FLAG.outfitter);
    }
    if (service === 'weapons' || service === 'upgrades') {
        if (!isArenaMode(playerState)) {
            return false;
        }
        if (data.hasOutfitter === false) {
            return false;
        }
        if (isFfaMegaMode(playerState)) {
            return hasSpaceportService(data, SERVICE_FLAG[service]);
        }
        return hasSpaceportService(data, SERVICE_FLAG[service])
            || Boolean(data.inhabited);
    }
    if (service === 'bar') {
        if (isArenaMode(playerState)) {
            return hasSpaceportService(data, SERVICE_FLAG.bar)
                || Boolean(data.inhabited);
        }
        return hasSpaceportService(data, SERVICE_FLAG.bar);
    }
    if (service === 'recharge') {
        return refuelsOnLanding(data);
    }
    if (service === 'missionBBS') {
        if (isFfaMode(playerState) || !stellarHasMissionBBS(data)) {
            return false;
        }
        if (isConquestMode(playerState)) {
            return hasSpaceportService(data, SERVICE_FLAG.missionBBS)
                || Boolean(data.inhabited);
        }
    }
    return hasSpaceportService(data, SERVICE_FLAG[service]);
}

export class Spaceport extends Menu<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    private outfitter: Outfitter;
    private shipyard: Shipyard;
    private missionBbs: MissionBbs;
    setFrontierOwner(owner?: import('../nova_plugin/conquest_config').ConquestSectorOwner) {
        this.missionBbs.setFrontierOwner(owner);
    }
    private bar: Bar;
    private hangar: HangarDialog;
    private fleet: FleetDialog;
    private tradeCenter: TradeCenter;
    private tradeCenterAvailable = false;
    private missionInfo: MissionInfo;
    private shipInfo: ShipInfo;
    private landingNoticeDialog: LandingNoticeDialog;
    private missionOfferDialog: MissionOfferDialog;
    private readonly modalDimmer = new PIXI.Graphics();
    private modalOpenedAt = 0;
    private readonly ncbRuntime: NcbRuntime;
    private readonly dialogContainers = new Set<PIXI.Container>();
    private data?: PlanetData;
    private departurePosition?: [number, number];
    private combatBusy = false;
    setDeparturePosition(position: [number, number]): void {
        this.departurePosition = [position[0], position[1]];
    }
    private pendingAutoSellReport?: ConquestAutoSellReport;
    private pendingContractCompletions?: ConquestContractCompletion[];
    private readonly id: string;
    private serviceButtons?: Record<SpaceportService, Button>;
    private missionNotice = new PIXI.Text({
        text: "",
        style: {
            fontFamily: "Geneva", fontSize: 10, fill: 0xffff00,
            align: "left", wordWrap: true,
            wordWrapWidth: SPACEPORT_NOTICE_LAYOUT.missionNotice.wordWrapWidth,
        },
    });
    // The status bar, which is where a pilot would otherwise watch their fuel
    // and credits change, is hidden behind the landing screen. One click buys
    // every missing jump (or cloak & thruster fuel reserve in ffa_mega), so
    // without a receipt the deduction looks arbitrary.
    private rechargeNotice = new PIXI.Text({
        text: "",
        style: {
            fontFamily: "Geneva", fontSize: 10, fill: 0xffffff,
            align: "left", wordWrap: true,
            wordWrapWidth: SPACEPORT_NOTICE_LAYOUT.rechargeNotice.wordWrapWidth,
        },
    });
    private repairNotice = new PIXI.Text({
        text: "",
        style: {
            fontFamily: "Geneva", fontSize: 10, fill: 0xe8df7a,
            align: "left", wordWrap: true,
            wordWrapWidth: SPACEPORT_NOTICE_LAYOUT.repairNotice.wordWrapWidth,
        },
    });
    private get repairBanner(): PIXI.Text {
        return this.repairNotice;
    }
    private lastRepairText = '';
    private lastRepairFill = 0xe8df7a;
    private activeDialogOpen = false;
    private repairInterval?: ReturnType<typeof setInterval>;
    private repairCompleteTimer?: ReturnType<typeof setTimeout>;
    private lastRepairTickAt = 0;
    private landedRepairOpenedAt?: number;
    private destroyed = false;

    private font = {
        title: {
            fontFamily: "Geneva", fontSize: 18, fill: 0xffffff,
            align: 'center'
        } as const,
        desc: {
            fontFamily: "Geneva", fontSize: 9, fill: 0xffffff,
            align: 'left', wordWrap: true, wordWrapWidth: 301
        } as const,
    };

    constructor(
        gameData: GameData,
        private readonly authoritativePlanet: PlanetType,
        controlEvents: Observable<ControlEvent>,
        private readonly isMegaSystem = false) {
        super(gameData, "nova:8500", controlEvents);
        this.id = authoritativePlanet.id;
        this.container.label = 'Spaceport';

        const buttons = {
            // Positions come from the metal strip measured on PICT 8500;
            // the column is re-laid out per stellar in updateServiceButtons.
            outfitter: new Button(
                gameData, "Outfitter", SPACEPORT_LAYOUT.buttons.right.width,
                buttonSlot('right', 1)),
            weapons: new Button(
                gameData, "Weapons", SPACEPORT_LAYOUT.buttons.right.width,
                buttonSlot('right', 1)),
            upgrades: new Button(
                gameData, "Upgrades", SPACEPORT_LAYOUT.buttons.left.width,
                buttonSlot('left', 1)),
            hangar: new Button(
                gameData, "Hangar", SPACEPORT_LAYOUT.buttons.left.width,
                buttonSlot('left', 2)),
            fleet: new Button(
                gameData, "Fleet", SPACEPORT_LAYOUT.buttons.right.width,
                buttonSlot('right', 2)),
            shipyard: new Button(
                gameData, "Shipyard", SPACEPORT_LAYOUT.buttons.right.width,
                buttonSlot('right', 0)),
            missionBBS: new Button(
                gameData, "Mission BBS", SPACEPORT_LAYOUT.buttons.left.width,
                buttonSlot('left', 1)),
            bar: new Button(
                gameData, "Bar", SPACEPORT_LAYOUT.buttons.left.width,
                buttonSlot('left', 0)),
            tradeCenter: new Button(
                gameData, "Trade Center",
                SPACEPORT_LAYOUT.buttons.left.width,
                buttonSlot('left', 2)),
            // STR# 150 string 6. Retail sells fuel by the jump on landing.
            recharge: new Button(
                gameData, "Recharge", SPACEPORT_LAYOUT.buttons.right.width,
                buttonSlot('right', 2)),
            leave: new Button(
                gameData, "Leave", SPACEPORT_LAYOUT.buttons.right.width, {
                x: SPACEPORT_LAYOUT.buttons.right.x,
                y: SPACEPORT_LAYOUT.buttons.leaveY,
            })
        };
        this.serviceButtons = {
            shipyard: buttons.shipyard,
            outfitter: buttons.outfitter,
            weapons: buttons.weapons,
            upgrades: buttons.upgrades,
            hangar: buttons.hangar,
            fleet: buttons.fleet,
            tradeCenter: buttons.tradeCenter,
            bar: buttons.bar,
            missionBBS: buttons.missionBBS,
            recharge: buttons.recharge,
        };

        buttons.recharge.click.subscribe(() => this.recharge());
        buttons.leave.click.subscribe(this.done.bind(this));

        this.outfitter = new Outfitter(gameData, controlEvents);
        const showOutfitterSection = async (section: OutfitterShopSection) => {
            if (this.combatBusy) return;
            const playerState = this.input.components.get(PlayerStateComponent);
            const arena = isArenaMode(playerState);
            const hasAccess = this.data
                && this.data.hasOutfitter !== false
                && (hasSpaceportService(this.data, "outfitter")
                    || (!isFfaMegaMode(playerState) && arena && Boolean(this.data.inhabited)));
            if (!hasAccess) {
                return;
            }
            this.controls.unbind();
            this.outfitter.setShopSection(section);
            await this.presentServiceMissionOffers(
                MissionOfferLocation.Outfit, this.outfitter.container);
            this.setActiveDialog(this.outfitter.container);
            const outfits = this.input.components.get(OutfitsStateComponent) ?? new Map();
            const previousShipId = playerState?.shipId
                ?? this.input.components.get(ShipComponent)?.id
                ?? this.input.components.get(ShipDataComponent)?.id;
            try {
                this.outfitter.setPlayerState(playerState);
                this.outfitter.setShipEntity(this.input);
                this.outfitter.setShipData(
                    this.input.components.get(ShipDataComponent));
                this.outfitter.onUpdateOutfits = (newOutfits) => {
                    this.input.components.set(OutfitsStateComponent, newOutfits);
                    if (playerState) {
                        this.input.components.set(PlayerStateComponent, playerState);
                    }
                    this.onUpdateShip?.(this.input);
                };
                const newOutfits = await this.outfitter.show(outfits);
                this.input.components.set(OutfitsStateComponent, newOutfits);
                if (playerState) {
                    this.input.components.set(
                        PlayerStateComponent, playerState);
                }
                await rebuildShipOutfitComponents(this.input, newOutfits, gameData);
                if (playerState && !playerState.combatResources) {
                    const nextCapacity = this.effectiveShipFuelCapacity(this.input);
                    playerState.fuel = clampFuel(playerState.fuel ?? 0, nextCapacity);
                }
                this.reconcileRepairAfterOutfitter(previousShipId);
                this.updateRechargeState(this.input);
            } catch (error) {
                reportDialogFailure(section === 'full' ? 'outfitter' : section, error);
            } finally {
                this.outfitter.onUpdateOutfits = undefined;
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };
        const showOutfitter = () => showOutfitterSection(
            isArenaMode(this.input?.components.get(PlayerStateComponent)) ? 'weapons' : 'full',
        );
        buttons.outfitter.click.subscribe(() => void showOutfitterSection('full'));
        buttons.weapons.click.subscribe(() => void showOutfitterSection('weapons'));
        buttons.upgrades.click.subscribe(() => void showOutfitterSection('upgrades'));

        this.shipyard = new Shipyard(gameData, controlEvents);

        const showShipyard = async () => {
            if (this.combatBusy) return;
            if (!this.data || !hasSpaceportService(this.data, "shipyard")) {
                return;
            }
            this.controls.unbind();
            await this.presentServiceMissionOffers(
                MissionOfferLocation.Shipyard, this.shipyard.container);
            this.setActiveDialog(this.shipyard.container);
            try {
                this.shipyard.setPlayerState(
                    this.input.components.get(PlayerStateComponent));
                const previousInput = this.input;
                const previousFireSync = getFireSyncLocalState(
                    previousInput,
                    previousInput.components.get(FireIntentComponent),
                    previousInput.components.get(FireLogComponent),
                );
                const newInput = await this.shipyard.show(this.input);
                if (newInput !== this.input) {
                    // Construct a fake system and run providers so that outfits of the new
                    // ship are provided.
                    const shipBuildWorld = new World('outfit builder');
                    shipBuildWorld.resources.set(GameDataResource, gameData);
                    shipBuildWorld.resources.set(SystemIdResource, 'nova:128');
                    const preservedOutfits = cloneValue(
                        newInput.components.get(OutfitsStateComponent));
                    try {
                        await shipBuildWorld.addPlugin(ClientSystemPlugin);
                        shipBuildWorld.entities.set('ship', newInput);
                        shipBuildWorld.step();
                        await shipBuildWorld.resources.get(AsyncSystemResource)?.done;
                        shipBuildWorld.step();
                        await shipBuildWorld.resources.get(AsyncSystemResource)?.done;
                        shipBuildWorld.step();
                        await shipBuildWorld.resources.get(AsyncSystemResource)?.done;
                        shipBuildWorld.step();
                        shipBuildWorld.entities.delete('ship');
                    } finally {
                        await shipBuildWorld.removeAllPlugins();
                    }
                    newInput.components.set(FireSyncLocalStateComponent, previousFireSync);
                    newInput.components.delete(FireIntentComponent);
                    if (preservedOutfits && preservedOutfits.size > 0) {
                        const currentOutfits = newInput.components.get(OutfitsStateComponent)
                            ?? new Map<string, { count: number }>();
                        for (const [id, val] of preservedOutfits) {
                            if (isVellosPersistentLicenseId(id)) {
                                currentOutfits.set(id, { count: val.count });
                            }
                        }
                        newInput.components.set(OutfitsStateComponent, currentOutfits);
                    }
                    this.stopLandedRepairTicker();
                }
                this.input = newInput;
                const updatedState = newInput.components.get(PlayerStateComponent);
                const origState = previousInput?.components.get(PlayerStateComponent);
                if (updatedState && origState && updatedState !== origState) {
                    Object.assign(origState, updatedState);
                }
            } catch (error) {
                reportDialogFailure('shipyard', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };
        buttons.shipyard.click.subscribe(showShipyard);

        this.missionInfo = new MissionInfo(gameData, controlEvents);
        this.missionInfo.onUpdateShip = (ship) => this.onUpdateShip?.(ship);
        this.landingNoticeDialog = new LandingNoticeDialog(gameData, controlEvents);
        this.ncbRuntime = new NcbRuntime(gameData);
        this.missionOfferDialog = new MissionOfferDialog(gameData, controlEvents);
        /**
         * `from` is the board the mission log was opened from, so control and
         * visibility return to that board rather than always to the mission
         * computer. Getting this wrong leaves the bar's pending show() behind
         * a hidden container, which cannot then be closed.
         */
        const showMissionInfo = async (from?: MissionBoard) => {
            if (this.combatBusy) return;
            this.controls.unbind();
            from?.suspendControls();
            this.setActiveDialog(this.missionInfo.container);
            try {
                await this.missionInfo.show(this.input);
            } catch (error) {
                reportDialogFailure('mission log', error);
            } finally {
                if (from) {
                    this.setActiveDialog(from.container);
                    from.resumeControls();
                } else {
                    this.setActiveDialog();
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
            }
        };
        this.missionBbs = new MissionBbs(
            gameData, this.id, controlEvents,
            () => showMissionInfo(this.missionBbs));
        this.missionBbs.onUpdateShip = (ship) => this.onUpdateShip?.(ship);
        this.bar = new Bar(
            gameData, this.id, controlEvents, () => showMissionInfo(this.bar));
        this.bar.onUpdateShip = (ship) => this.onUpdateShip?.(ship);
        this.tradeCenter = new TradeCenter(gameData, this.id, controlEvents);
        this.tradeCenter.onUpdateShip = (ship) => this.onUpdateShip?.(ship);
        this.dialogContainers.add(this.outfitter.container);
        this.dialogContainers.add(this.shipyard.container);
        this.dialogContainers.add(this.missionBbs.container);
        this.hangar = new HangarDialog(gameData, controlEvents);
        this.fleet = new FleetDialog(gameData, controlEvents);
        this.fleet.onFleetMutated = () => {
            this.onUpdateShip?.(this.input);
            this.updateRechargeState();
        };
        this.fleet.onFlagshipSwapped = async (result) => {
            const ps = this.input.components.get(PlayerStateComponent);
            if (!ps) return;
            const newShipData = await gameData.data.Ship.get(ps.shipId);
            const nextOutfits = new Map<string, { count: number }>();
            if (result.installedOutfits) {
                for (const [id, count] of Object.entries(result.installedOutfits)) {
                    if (count > 0) nextOutfits.set(id, { count });
                }
            }
            for (const [id, count] of Object.entries(result.balance.ammo)) {
                if (count > 0) nextOutfits.set(id, { count });
            }
            if (nextOutfits.size === 0) {
                for (const [id, count] of Object.entries(newShipData.outfits)) {
                    if (count > 0) nextOutfits.set(id, { count });
                }
            }
            applyShipHullData(this.input, newShipData);
            this.input.components.set(OutfitsStateComponent, nextOutfits);
            await rebuildShipOutfitComponents(this.input, nextOutfits, gameData);
            if (result.repairedHealth) {
                this.applyServerRepairedHealth(this.input, result.repairedHealth);
            }
            this.input.components.set(PlayerStateComponent, ps);
            this.stopLandedRepairTicker();
            if (this.data && isInhabitedStellar(this.data) && this.isShipDamaged(this.input)) {
                this.startLandedRepairTicker(this.input, Date.now());
            }
            this.updateRechargeState(this.input);
            this.onUpdateShip?.(this.input);
        };
        this.dialogContainers.add(this.bar.container);
        this.dialogContainers.add(this.hangar.container);
        this.dialogContainers.add(this.fleet.container);
        this.dialogContainers.add(this.tradeCenter.container);
        this.dialogContainers.add(this.missionInfo.container);
        this.dialogContainers.add(this.landingNoticeDialog.container);
        this.dialogContainers.add(this.missionOfferDialog.container);

        const showHangar = async () => {
            if (this.combatBusy) return;
            const playerState = this.input?.components.get(PlayerStateComponent);
            if (!this.data || !isArenaMode(playerState) || !this.data.inhabited) {
                return;
            }
            this.controls.unbind();
            this.hangar.setPlanetData(this.data);
            this.setActiveDialog(this.hangar.container);
            try {
                await this.hangar.show(this.input);
            } catch (error) {
                reportDialogFailure('hangar', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };

        const showFleet = async () => {
            if (this.combatBusy) return;
            if (!this.data || !isInhabitedStellar(this.data)) {
                return;
            }
            this.controls.unbind();
            this.fleet.setPlanetData(this.data);
            this.setActiveDialog(this.fleet.container);
            try {
                await this.fleet.show(this.input);
            } catch (error) {
                reportDialogFailure('fleet', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };

        const showMissionBbs = async () => {
            if (this.combatBusy) return;
            if (!this.data || !stellarHasMissionBBS(this.data)) return;
            if (isFfaMode(this.input?.components.get(PlayerStateComponent))) return;
            this.controls.unbind();
            this.setActiveDialog(this.missionBbs.container);
            try {
                await this.missionBbs.show(this.input);
            } catch (error) {
                reportDialogFailure('mission BBS', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };
        const showBar = async () => {
            if (this.combatBusy) return;
            const playerState = this.input?.components.get(PlayerStateComponent);
            const barAvailable = this.data
                && (hasSpaceportService(this.data, "bar")
                    || (isArenaMode(playerState) && Boolean(this.data.inhabited)));
            if (!barAvailable) {
                return;
            }
            this.controls.unbind();
            await this.presentServiceMissionOffers(
                MissionOfferLocation.Bar, this.bar.container);
            this.setActiveDialog(this.bar.container);
            try {
                await this.bar.show(this.input);
            } catch (error) {
                reportDialogFailure('bar', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };
        const showTradeCenter = async () => {
            if (this.combatBusy) return;
            const playerState = this.input?.components.get(PlayerStateComponent);
            if (!this.data || !this.tradeCenterAvailable || isArenaMode(playerState)) {
                return;
            }
            this.controls.unbind();
            await this.presentServiceMissionOffers(
                MissionOfferLocation.Trading, this.tradeCenter.container);
            this.setActiveDialog(this.tradeCenter.container);
            try {
                await this.tradeCenter.show(this.input);
            } catch (error) {
                reportDialogFailure('trade center', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
                this.onUpdateShip?.(this.input);
            }
        };
        buttons.missionBBS.click.subscribe(showMissionBbs);
        buttons.bar.click.subscribe(showBar);
        buttons.hangar.click.subscribe(showHangar);
        buttons.fleet.click.subscribe(showFleet);
        buttons.tradeCenter.click.subscribe(showTradeCenter);
        this.addButtons(buttons);

        this.shipInfo = new ShipInfo(gameData, controlEvents);
        this.dialogContainers.add(this.shipInfo.container);
        const showShipInfo = async () => {
            if (this.combatBusy) return;
            this.controls.unbind();
            this.setActiveDialog(this.shipInfo.container);
            try {
                this.shipInfo.setSystemName(this.data?.name);
                await this.shipInfo.show(this.input);
            } catch (error) {
                reportDialogFailure('ship info', error);
            } finally {
                this.setActiveDialog();
                this.controls.bind();
            }
        };

        this.updateServiceButtons(this.authoritativePlanet as unknown as PlanetData);

        this.controls = new MenuControls(controlEvents, {
            properties: showShipInfo,
            outfitter: showOutfitter,
            shipyard: showShipyard,
            missionBBS: showMissionBbs,
            bar: showBar,
            tradeCenter: showTradeCenter,
            missions: () => showMissionInfo(),
            depart: this.done.bind(this),
        });
    }

    get resolvedPlanetData(): PlanetData | undefined {
        return this.data;
    }

    /**
     * Retail omits unavailable services independently in each metal strip, so
     * a missing button only closes the gap in its own column.
     */
    private updateServiceButtons(data: PlanetData) {
        const buttons = this.serviceButtons;
        if (!buttons) {
            return;
        }
        const playerState = this.input?.components.get(PlayerStateComponent);
        const available = SPACEPORT_ALL_SERVICES.filter(service =>
            isSpaceportServiceAvailable(
                service,
                data,
                playerState,
                this.tradeCenterAvailable,
            ));
        const availableSet = new Set(available);
        const stripOrder = isArenaMode(playerState)
            ? ARENA_SPACEPORT_SERVICE_COLUMNS
            : SPACEPORT_SERVICE_COLUMNS;
        const columns = {
            left: spaceportButtonColumn<SpaceportService>(
                stripOrder.left.filter(
                    service => availableSet.has(service))),
            right: spaceportButtonColumn<SpaceportService>(
                stripOrder.right.filter(
                    service => availableSet.has(service))),
        };
        this.updateRechargeState();
        for (const service of SPACEPORT_ALL_SERVICES) {
            const column = SERVICE_COLUMN[service];
            const y = columns[column].get(service);
            buttons[service].container.visible = y !== undefined;
            if (y !== undefined) {
                buttons[service].container.position.set(
                    SPACEPORT_LAYOUT.buttons[column].x, y);
            }
        }
    }

    private effectiveShipFuelCapacity(ship: Entity): number {
        const state = ship.components.get(PlayerStateComponent);
        const shipData = ship.components.get(ShipDataComponent);
        const shipPhysics = ship.components.get(ShipPhysicsComponent);
        const shipId = ship.components.get(ShipComponent)?.id ?? state?.shipId;
        if (shipPhysics) {
            return effectiveFuelCapacity(shipData, shipPhysics, shipId);
        }
        const outfits = ship.components.get(OutfitsStateComponent);
        if (shipData && outfits?.size) {
            const cachedOutfits: Array<readonly [FuelCapacityOutfit | undefined, number]> = [];
            for (const [id, entry] of outfits) {
                if (entry.count <= 0) continue;
                cachedOutfits.push([this.gameData.data.Outfit.getCached?.(id), entry.count]);
            }
            return computeOutfitFuelCapacity(shipData, cachedOutfits, { fallbackShipId: shipId });
        }
        return effectiveFuelCapacity(shipData, undefined, shipId);
    }

    private async resolveShipFuelCapacity(ship: Entity): Promise<number> {
        const state = ship.components.get(PlayerStateComponent);
        const shipData = ship.components.get(ShipDataComponent);
        const shipPhysics = ship.components.get(ShipPhysicsComponent);
        const shipId = ship.components.get(ShipComponent)?.id ?? state?.shipId;
        if (shipPhysics) {
            return effectiveFuelCapacity(shipData, shipPhysics, shipId);
        }
        const outfits = ship.components.get(OutfitsStateComponent);
        if (shipData && outfits?.size) {
            const entries = [...outfits.entries()].filter(([, entry]) => entry.count > 0);
            const loadedOutfits: Array<readonly [FuelCapacityOutfit | undefined, number]> =
                await Promise.all(entries.map(async ([id, entry]) => {
                    const cached = this.gameData.data.Outfit.getCached?.(id);
                    const outfit = cached ?? await this.gameData.data.Outfit.get(id).catch(() => undefined);
                    return [outfit, entry.count] as const;
                }));
            return computeOutfitFuelCapacity(shipData, loadedOutfits, { fallbackShipId: shipId });
        }
        return effectiveFuelCapacity(shipData, undefined, shipId);
    }

    /**
     * A pilot with a full tank, or without the price of a single jump, has
     * nothing to buy here. Greying the button is also the only confirmation
     * that a recharge succeeded while the status bar is hidden behind the
     * landing screen.
     */
    private updateRechargeState(ship?: Entity): void {
        const button = this.serviceButtons?.recharge;
        // build() runs before anyone has landed, so there is no ship to read.
        const landed = ship ?? this.input;
        if (!button || !landed) {
            return;
        }
        const state = landed.components.get(PlayerStateComponent);
        const capacity = this.effectiveShipFuelCapacity(landed);
        const affordable = (state?.credits ?? 0) >= FUEL_PRICE_PER_JUMP;
        const missing = capacity - (state?.fuel ?? 0) > FUEL_FULL_EPSILON;
        button.state = missing && affordable ? 'normal' : 'grey';
    }

    /**
     * The Auto-recharger buys the recharge for the pilot on landing.
     *
     * Retail prices it at 5,000 credits and the Bible lists it as ModType 19,
     * "auto-refueller", whose ModVal is "ignored". It saves the trip to the
     * button rather than making the fuel any cheaper.
     */
    private async autoRecharge(ship: Entity): Promise<void> {
        const outfits = ship.components.get(OutfitsStateComponent);
        if (!outfits?.size) {
            return;
        }
        for (const [id, entry] of outfits) {
            if (entry.count <= 0) continue;
            try {
                const outfit = await this.gameData.data.Outfit.get(id);
                if (outfit.isAutoRecharger) {
                    await this.recharge(ship, 'Auto-recharger');
                    return;
                }
            } catch {
                // An unknown outfit simply is not an auto-recharger.
            }
        }
    }

    /**
     * Buy fuel by the jump.
     *
     * The pilot leaves with as many whole jumps as their credits stretch to,
     * and a pilot who cannot afford one is simply left as they were.
     */
    private async recharge(ship: Entity = this.input, buyer = 'Recharged'): Promise<void> {
        if (this.combatBusy || this.destroyed || this.container.destroyed) return;
        const state = ship.components.get(PlayerStateComponent);
        if (!state || !this.data || !refuelsOnLanding(this.data)) {
            return;
        }
        this.combatBusy = true;
        try {
            const capacity = ship.components.has(ShipPhysicsComponent)
                ? this.effectiveShipFuelCapacity(ship)
                : await this.resolveShipFuelCapacity(ship);
            if (this.destroyed || this.container.destroyed || capacity <= 0) {
                return;
            }
            const spent = state.credits;
            const fuelBefore = state.fuel ?? 0;
            const result = buyFuel(fuelBefore, capacity, state.credits);
            if (result.purchased <= 0) {
                return;
            }
            if (state.combatResources) {
                try {
                    await combatShopTransaction(
                        state,
                        this.id,
                        'refuel',
                        undefined,
                        ship.components.get(OutfitsStateComponent),
                    );
                } catch (error) {
                    console.warn('Refuel rejected', error);
                    return;
                }
            } else {
                state.fuel = result.fuel;
                state.credits = result.credits;
            }
            if (this.destroyed || this.container.destroyed) {
                return;
            }
            this.onUpdateShip?.(ship);
            const fuelUnitsAdded = Math.max(0, (state.fuel ?? result.fuel) - fuelBefore);
            const creditsSpent = Math.max(0, spent - state.credits);
            if (fuelUnitsAdded > 0 && !this.rechargeNotice.destroyed) {
                const purchasedJumps = creditsSpent > 0
                    ? Math.max(1, Math.round(creditsSpent / FUEL_PRICE_PER_JUMP))
                    : result.purchased;
                this.rechargeNotice.text = formatSpaceportRechargeReceipt({
                    buyer,
                    purchasedJumps,
                    fuelUnitsAdded,
                    creditsSpent,
                    isFfaMega: this.isMegaSystem || isFfaMegaMode(state),
                });
            }
            this.updateRechargeState(ship);
        } finally {
            this.combatBusy = false;
        }
    }

    private async presentServiceMissionOffers(
        location: MissionOfferLocation,
        returnToDialog?: PIXI.Container,
    ): Promise<void> {
        const currentState = this.input?.components.get(PlayerStateComponent);
        if (isArenaMode(currentState)) {
            return;
        }
        try {
            const { offers, destinationOptions } = await getConcourseMissionOffers(
                this.gameData, this.input, this.id, location);
            if (!this.container.visible) return;
            const state = this.input.components.get(PlayerStateComponent);
            if (state && offers.length > 0) {
                this.controls.unbind();
                for (const offer of offers) {
                    if (!this.container.visible) break;
                    this.setActiveDialog(this.missionOfferDialog.container);
                    // Bible mïsn Flags 0x0004: "Can't refuse the mission."
                    // (0x0100 is the green map arrow, set on 267 retail missions.)
                    const canRefuse = (offer.mission.flags & 0x0004) === 0;
                    const prompt = await this.missionOfferDialog.show({
                        mission: offer.mission,
                        title: offer.title,
                        text: offer.displayText,
                        payText: offer.mission.payVal > 0
                            ? `${offer.mission.payVal.toLocaleString()} cr` : undefined,
                        cargoText: offer.mission.cargo ?? undefined,
                        acceptLabel: offer.mission.acceptButton || (canRefuse ? 'Accept' : 'OK'),
                        refuseLabel: canRefuse ? (offer.mission.refuseButton || 'Refuse') : undefined,
                        canRefuse,
                    });
                    const ncb = this.ncbRuntime.setContext(this.input, state);
                    if (prompt.accepted) {
                        acceptMission(state, offer.mission, {
                            ...destinationOptions(offer.resolved),
                            ncb,
                        });
                    } else {
                        // OnRefuse carries story branches too, e.g. the
                        // tutorial's "b9215 S758" and Polaris43a's S880 S881.
                        refuseMission(state, offer.mission, undefined, ncb);
                    }
                    await startPendingNcbMissions(this.gameData, state, {
                        ...destinationOptions(offer.resolved),
                        ncb,
                    });
                    if (ncb.outfits) {
                        this.input.components.set(OutfitsStateComponent, ncb.outfits);
                    }
                    this.input.components.set(PlayerStateComponent, { ...state });
                    this.onUpdateShip?.(this.input);
                }
                this.setActiveDialog(returnToDialog);
                if (returnToDialog === undefined) {
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
            }
        } catch (error) {
            reportDialogFailure(`service mission offers (${location})`, error);
        }
    }

    private setActiveDialog(active?: PIXI.Container) {
        this.activeDialogOpen = active !== undefined;
        const isModal = active === this.missionOfferDialog.container
            || active === this.landingNoticeDialog.container;

        this.modalDimmer.visible = isModal;
        if (isModal) {
            this.modalOpenedAt = Date.now();
        }
        const baseFrame = this.container.children[0];
        const landscape = this.container.children[1];

        for (const child of this.container.children) {
            if (child === this.modalDimmer) {
                continue;
            }
            if (child === this.repairNotice) {
                child.visible = active === undefined && Boolean(this.lastRepairText);
                continue;
            }
            if (child === baseFrame || child === landscape) {
                child.visible = isModal || active === undefined;
            } else if (this.dialogContainers.has(child as PIXI.Container)) {
                child.visible = child === active;
            } else {
                child.visible = active === undefined;
            }
        }
        if (active === undefined) {
            const planetData = this.data ?? (this.authoritativePlanet as unknown as PlanetData);
            if (planetData) {
                this.updateServiceButtons(planetData);
            }
        }
    }

    override async build() {
        await super.build();
        await Promise.all([
            this.missionBbs.buildPromise,
            this.bar.buildPromise,
            this.hangar.buildPromise,
            this.tradeCenter.buildPromise,
            this.missionInfo.buildPromise,
            this.shipInfo.buildPromise,
            this.landingNoticeDialog.buildPromise,
        ]);
        const rawLocalData = await this.gameData.data.Planet.get(this.id);
        if (this.destroyed || this.container.destroyed) return;
        let localData = rawLocalData;
        if (this.isMegaSystem) {
            const ids = await this.gameData.ids?.catch?.(() => undefined);
            if (this.destroyed || this.container.destroyed) return;
            localData = applyMegaHubPlanetOverrides(rawLocalData, {
                availablePictIds: ids?.PictImage ? new Set(ids.PictImage) : undefined,
                availableSpriteIds: ids?.SpriteSheet ? new Set(ids.SpriteSheet) : undefined,
            });
        }
        const data = resolveSpaceportPlanetData(
            localData, this.authoritativePlanet);
        this.data = data;
        this.outfitter.setPlanetData(data);
        this.shipyard.setPlanetData(data);
        this.hangar.setPlanetData(data);
        // Eleven retail jünk routes run through stellars that never set the
        // commodity flag, so the exchange has to open for them too.
        this.tradeCenterAvailable =
            hasSpaceportService(data, "commodity")
            || await this.tradeCenter.hasJunkTradeLocation();
        if (this.destroyed || this.container.destroyed) return;
        this.updateServiceButtons(data);
        const title = new PIXI.Text({ text: data.name, style: this.font.title });
        title.position.x = -24;
        title.position.y = 39;
        this.container.addChild(title);

        const megaHub = this.isMegaSystem ? getMegaHubSpec(data.id) : undefined;
        if (megaHub) {
            const subtitle = new PIXI.Text({
                text: megaHub.subtitle,
                style: {
                    fontFamily: "Geneva",
                    fontSize: 9.5,
                    fontWeight: "bold",
                    fill: 0xe8df7a,
                    align: "left",
                    wordWrap: true,
                    wordWrapWidth: 301,
                },
            });
            subtitle.position.x = -149;
            subtitle.position.y = 66;
            this.container.addChild(subtitle);
        }

        const desc = new PIXI.Text({ text: data.landingDesc, style: this.font.desc });
        desc.position.x = -149;
        desc.position.y = megaHub ? 82 : 70;
        this.container.addChild(desc);

        let spaceportLandscape: PIXI.Container | PIXI.Sprite;
        if (data.hasCustomLandingPict) {
            spaceportLandscape = this.gameData.spriteFromPict(data.landingPict);
        }
        else {
            const standardLandscape = new PIXI.Container();
            const background = new PIXI.Graphics();
            background.rect(0, 0, LANDSCAPE_WIDTH, LANDSCAPE_HEIGHT).fill(0x000000);
            standardLandscape.addChild(background);

            try {
                const planetGraphic = new AnimationGraphic({
                    gameData: this.gameData,
                    animation: data.animation,
                });
                await planetGraphic.buildPromise;
                if (this.destroyed || this.container.destroyed) {
                    planetGraphic.dispose();
                    return;
                }
                planetGraphic.progress = 0;
                const graphicWidth = planetGraphic.size.x || 100;
                const graphicHeight = planetGraphic.size.y || 100;
                const scale = Math.min(
                    LANDSCAPE_WIDTH * 0.85 / graphicWidth,
                    LANDSCAPE_HEIGHT * 0.85 / graphicHeight,
                    3,
                );
                planetGraphic.container.position.set(
                    LANDSCAPE_WIDTH / 2, LANDSCAPE_HEIGHT / 2);
                planetGraphic.container.scale.set(Number.isFinite(scale) && scale > 0 ? scale : 1);
                standardLandscape.addChild(planetGraphic.container);
            } catch (error) {
                console.warn('Failed to load standard landscape planet graphic', error);
            }
            spaceportLandscape = standardLandscape;
        }
        spaceportLandscape.position.x = LANDSCAPE_X;
        spaceportLandscape.position.y = LANDSCAPE_Y;
        // The landing landscape is an opaque 612x285 retail PICT. Keep it
        // immediately above the Spaceport frame and below every control.
        this.container.addChildAt(spaceportLandscape, 1);
        this.container.addChild(this.outfitter.container);
        this.container.addChild(this.shipyard.container);
        this.container.addChild(this.missionBbs.container);
        this.container.addChild(this.bar.container);
        this.container.addChild(this.hangar.container);
        this.container.addChild(this.fleet.container);
        this.container.addChild(this.tradeCenter.container);
        this.container.addChild(this.missionInfo.container);
        this.container.addChild(this.shipInfo.container);
        this.modalDimmer.rect(-309, -258.5, 618, 517).fill({ color: 0x000000, alpha: 0.5 });
        this.modalDimmer.visible = false;
        this.modalDimmer.eventMode = 'static';
        this.modalDimmer.cursor = 'default';
        this.modalDimmer.on('click', () => {
            if (Date.now() - this.modalOpenedAt < 500) {
                return;
            }
            if (this.landingNoticeDialog.container.visible) {
                this.landingNoticeDialog.getButton('ok')?.click.next(undefined);
            }
        });
        this.container.addChild(this.modalDimmer);
        this.container.addChild(this.landingNoticeDialog.container);
        this.container.addChild(this.missionOfferDialog.container);
        this.missionNotice.position.set(
            SPACEPORT_NOTICE_LAYOUT.missionNotice.x,
            SPACEPORT_NOTICE_LAYOUT.missionNotice.y,
        );
        this.container.addChild(this.missionNotice);
        this.rechargeNotice.position.set(
            SPACEPORT_NOTICE_LAYOUT.rechargeNotice.x,
            SPACEPORT_NOTICE_LAYOUT.rechargeNotice.y,
        );
        this.container.addChild(this.rechargeNotice);
        this.repairNotice.label = 'RepairNotice';
        this.repairNotice.position.set(
            SPACEPORT_NOTICE_LAYOUT.repairNotice.x,
            SPACEPORT_NOTICE_LAYOUT.repairNotice.y,
        );
        this.repairNotice.visible = false;
        this.container.addChild(this.repairNotice);
    }

    private setRepairBannerText(text: string, fill = 0xe8df7a): void {
        if (!this.repairNotice || this.repairNotice.destroyed) {
            this.lastRepairText = '';
            return;
        }
        if (fill !== this.lastRepairFill) {
            this.lastRepairFill = fill;
            this.repairNotice.style.fill = fill;
        }
        if (text !== this.lastRepairText) {
            this.lastRepairText = text;
            this.repairNotice.text = text;
        }
        this.repairNotice.visible = Boolean(text) && !this.activeDialogOpen;
    }

    private reconcileRepairAfterOutfitter(previousShipId: string | undefined): void {
        if (!this.input) return;
        const playerState = this.input.components.get(PlayerStateComponent);
        const nextShipId = playerState?.shipId
            ?? this.input.components.get(ShipComponent)?.id
            ?? this.input.components.get(ShipDataComponent)?.id;
        if (previousShipId && nextShipId && nextShipId !== previousShipId) {
            // An outfit NCB grant swapped the hull; restore full health and stop prior repair ticker.
            this.stopLandedRepairTicker();
            const shield = this.input.components.get(ShieldComponent);
            if (shield) shield.current = shield.max;
            const armor = this.input.components.get(ArmorComponent);
            if (armor) armor.current = armor.max;
            const ionization = this.input.components.get(IonizationComponent);
            if (ionization) ionization.current = 0;
            return;
        }
        if (!this.data || !isInhabitedStellar(this.data)) {
            this.stopLandedRepairTicker();
            this.landedRepairOpenedAt = undefined;
            return;
        }
        if (this.isShipDamaged(this.input)) {
            if (this.repairInterval === undefined) {
                this.startLandedRepairTicker(this.input, Date.now());
            } else {
                this.setRepairBannerText(this.formatRepairStatus(this.input), 0xe8df7a);
            }
        } else {
            this.stopLandedRepairTicker();
        }
    }

    private isShipDamaged(ship: Entity | undefined): boolean {
        if (!ship) return false;
        const shield = ship.components.get(ShieldComponent);
        const armor = ship.components.get(ArmorComponent);
        const ionization = ship.components.get(IonizationComponent);
        return Boolean(
            (shield && shield.max > 0 && shield.current < shield.max - 1e-6)
            || (armor && armor.max > 0 && armor.current < armor.max - 1e-6)
            || (ionization && ionization.current > 1e-6),
        );
    }

    private applyServerRepairedHealth(ship: Entity, health: RepairedHealth): void {
        const shield = ship.components.get(ShieldComponent);
        const armor = ship.components.get(ArmorComponent);
        const ionization = ship.components.get(IonizationComponent);
        if (health.complete) {
            if (shield) shield.current = shield.max;
            if (armor) armor.current = armor.max;
            if (ionization) ionization.current = 0;
            return;
        }
        if (shield && health.shield !== undefined && Number.isFinite(health.shield)) {
            shield.current = Math.min(shield.max, Math.max(0, health.shield));
        }
        if (armor && health.armor !== undefined && Number.isFinite(health.armor)) {
            armor.current = Math.min(armor.max, Math.max(0, health.armor));
        }
        if (ionization && health.ionization !== undefined && Number.isFinite(health.ionization)) {
            ionization.current = Math.min(ionization.max, Math.max(0, health.ionization));
        }
    }

    private formatRepairStatus(ship: Entity): string {
        const shield = ship.components.get(ShieldComponent);
        const armor = ship.components.get(ArmorComponent);
        const parts: string[] = [];
        if (shield && shield.max > 0) {
            const pct = Math.min(100, Math.max(0, Math.round((shield.current / shield.max) * 100)));
            parts.push(`Shields ${pct}%`);
        }
        if (armor && armor.max > 0) {
            const pct = Math.min(100, Math.max(0, Math.round((armor.current / armor.max) * 100)));
            parts.push(`Armor ${pct}%`);
        }
        return parts.length > 0
            ? `Repairing ship... (${parts.join(' · ')})`
            : 'Repairing ship...';
    }

    private stepLandedRepair(ship: Entity | undefined, now = Date.now()): boolean {
        if (!ship) return true;
        const shield = ship.components.get(ShieldComponent);
        const armor = ship.components.get(ArmorComponent);
        const ionization = ship.components.get(IonizationComponent);
        const elapsedSec = this.lastRepairTickAt > 0
            ? Math.max(0, (now - this.lastRepairTickAt) / 1000)
            : 0;
        this.lastRepairTickAt = now;
        const repaired = computeLandedRepairedHealth({
            shield: shield ? shield.current : 0,
            maxShield: shield ? shield.max : 0,
            armor: armor ? armor.current : 0,
            maxArmor: armor ? armor.max : 0,
            ionization: ionization ? ionization.current : 0,
            maxIonization: ionization ? ionization.max : 0,
            elapsedSec,
        });
        if (shield) {
            shield.current = repaired.shield;
        }
        if (armor) {
            armor.current = repaired.armor;
        }
        if (ionization) {
            ionization.current = repaired.ionization;
        }
        this.onUpdateShip?.(ship);
        if (repaired.complete) {
            this.setRepairBannerText('Repairs complete.', 0xe6e8ec);
        } else {
            this.setRepairBannerText(this.formatRepairStatus(ship), 0xe8df7a);
        }
        return repaired.complete;
    }

    private startLandedRepairTicker(ship: Entity, initialTickAt?: number): void {
        this.stopLandedRepairTicker();
        if (!this.data || !isInhabitedStellar(this.data) || !this.isShipDamaged(ship)) {
            this.landedRepairOpenedAt = undefined;
            return;
        }
        this.lastRepairTickAt = initialTickAt ?? this.landedRepairOpenedAt ?? Date.now();
        this.landedRepairOpenedAt = undefined;
        const doneImmediately = this.stepLandedRepair(ship);
        if (doneImmediately) {
            this.scheduleRepairCompleteClear();
            return;
        }
        this.repairInterval = setInterval(() => {
            if (!this.container?.visible || this.container.destroyed) {
                this.stopLandedRepairTicker();
                return;
            }
            const complete = this.stepLandedRepair(this.input);
            if (complete) {
                if (this.repairInterval !== undefined) {
                    clearInterval(this.repairInterval);
                    this.repairInterval = undefined;
                }
                this.scheduleRepairCompleteClear();
            }
        }, 50);
    }

    private scheduleRepairCompleteClear(): void {
        if (this.repairCompleteTimer !== undefined) {
            clearTimeout(this.repairCompleteTimer);
        }
        this.repairCompleteTimer = setTimeout(() => {
            this.setRepairBannerText('');
            this.repairCompleteTimer = undefined;
        }, 1_500);
    }

    private stopLandedRepairTicker(clearNotice = true): void {
        if (this.repairInterval !== undefined) {
            clearInterval(this.repairInterval);
            this.repairInterval = undefined;
        }
        if (this.repairCompleteTimer !== undefined) {
            clearTimeout(this.repairCompleteTimer);
            this.repairCompleteTimer = undefined;
        }
        if (clearNotice) {
            this.setRepairBannerText('');
        }
    }

    override destroy(): void {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        this.cancelLandingPresentation();
        this.onUpdateShip = undefined;
        this.stopAmbientSound();
        for (const dialog of [
            this.outfitter,
            this.shipyard,
            this.missionBbs,
            this.bar,
            this.hangar,
            this.fleet,
            this.tradeCenter,
            this.missionInfo,
            this.shipInfo,
            this.landingNoticeDialog,
            this.missionOfferDialog,
        ]) {
            dialog?.destroy();
        }
        this.dialogContainers.clear();
        super.destroy();
    }

    async authorizeLanding(input: Entity): Promise<void> {
        this.pendingAutoSellReport = undefined;
        this.pendingContractCompletions = undefined;
        this.landedRepairOpenedAt = undefined;
        const combatState = input.components.get(PlayerStateComponent);
        if (combatState) {
            const planetData = this.data ?? await this.gameData.data.Planet?.get(this.id);
            if (planetData && planetData.government !== undefined && !isArenaMode(combatState)) {
                const govtKey = String(planetData.government);
                const standing = combatState.legalRecords?.[govtKey] ?? 0;
                if (standing < 0) {
                    const cloak = input.components.get(CloakStateComponent);
                    const isCloaked = Boolean(cloak?.cloaked);
                    if (isCloaked) {
                        this.rechargeNotice.text = 'Cloaked: bypassed orbital customs scan.';
                    } else {
                        const fine = Math.min(combatState.credits, Math.abs(standing) * 1000 + 1500);
                        if (combatState.credits >= fine) {
                            combatState.credits -= fine;
                            if (combatState.legalRecords) {
                                combatState.legalRecords[govtKey] = 0;
                            }
                            this.rechargeNotice.text = `Docked after settling ${formatCredits(fine)} cr port security fine.`;
                        } else {
                            throw new Error(`Docking clearance denied: outstanding criminal bounty (${Math.abs(standing)}) and insufficient funds to settle fine.`);
                        }
                    }
                }
            }

            const outfits = input.components.get(OutfitsStateComponent);
            const receipt = await combatShopTransaction(
                combatState,
                this.id,
                'open',
                undefined,
                outfits,
            );
            this.landedRepairOpenedAt = Date.now();
            this.pendingAutoSellReport = receipt.autoSellReport;
            this.pendingContractCompletions = receipt.contractCompletions;
            for (const [id, count] of Object.entries(receipt.balance.ammo)) {
                if (count === 0) outfits?.delete(id);
                else outfits?.set(id, { count });
            }
            if (receipt.repairedHealth) {
                this.applyServerRepairedHealth(input, receipt.repairedHealth);
            }
            this.onUpdateShip?.(input);
        }
    }

    onResize(width: number, height: number): void {
        const cx = width / 2;
        const cy = height / 2;
        if (this.container && !this.container.destroyed) {
            this.container.position.x = cx;
            this.container.position.y = cy;
        }
        this.bar.repositionChatInput(cx, cy);
    }

    cancelLandingPresentation(): void {
        this.clearPendingDone();
        this.stopLandedRepairTicker();
        this.bar.closeSession();
        this.landedRepairOpenedAt = undefined;
        this.pendingAutoSellReport = undefined;
        this.pendingContractCompletions = undefined;
        if (this.container && !this.container.destroyed) {
            this.container.visible = false;
            this.unmountFromStage();
        }
        this.suspendControls();
        for (const dialog of [this.outfitter, this.shipyard, this.missionBbs, this.bar, this.hangar,
            this.tradeCenter, this.missionInfo, this.shipInfo, this.landingNoticeDialog, this.missionOfferDialog]) {
            dialog?.suspendControls();
        }
    }

    override async show(
        input: Entity,
        landingNotices: readonly MissionNotice[] = [],
        authorized = false,
    ): Promise<Entity> {
        if (!authorized) await this.authorizeLanding(input);
        await this.buildPromise;
        // Everything below (auto-recharge, concourse offers, service buttons)
        // reads this.input; Menu.show() would only set it at the very end.
        this.setInput(input);
        if (this.data) {
            this.updateServiceButtons(this.data);
            this.hangar.setPlanetData(this.data);
        }
        this.clearPendingDone();
        this.mountToStage();
        this.container.visible = true;

        try {
            this.rechargeNotice.text = '';
            // Retail's Auto-recharger buys the recharge on landing, so this
            // belongs to a landing and not to building the screen: build() runs
            // when the planet loads, when there is no ship to refuel.
            if (!input.components.has(ShipPhysicsComponent)) {
                await this.resolveShipFuelCapacity(input);
            }
            await this.autoRecharge(input);
            this.updateRechargeState(input);
            this.onUpdateShip?.(input);
            // A dialog left active by a previous landing would keep the landing
            // artwork and buttons hidden, which reads as a black screen on
            // reload. Start every landing on the landing screen itself.
            this.setActiveDialog();
            this.controls.bind();
            this.missionNotice.text = '';
            this.startLandedRepairTicker(input);

            const allLandingNotices: LandingNoticeInput[] = [...landingNotices];
            const autoSellReport = this.pendingAutoSellReport;
            const serverContracts = this.pendingContractCompletions ?? [];
            this.pendingAutoSellReport = undefined;
            this.pendingContractCompletions = undefined;

            const landedState = input.components.get(PlayerStateComponent);
            if (landedState && isArenaMode(landedState)) {
                const storedItems = autoSellReport?.storedHangarItems ?? [];
                const hasStoredHangar = storedItems.length > 0;
                if (
                    autoSellReport
                    && (autoSellReport.soldItems.length > 0
                        || hasStoredHangar
                        || autoSellReport.heldOriginItems.length > 0)
                ) {
                    const hasSoldItems = autoSellReport.soldItems.length > 0;
                    const hasExportBonus = (autoSellReport.totalExportBonusCredits ?? 0) > 0;
                    const allLocalOversupply = hasSoldItems
                        && !hasStoredHangar
                        && autoSellReport.soldItems.every(item => item.provenanceTier === 'local_oversupply');
                    const noticeTitle = hasSoldItems && hasStoredHangar
                        ? 'CARGO SOLD & STORED'
                        : allLocalOversupply
                            ? 'LOCAL OVERSUPPLY (-90%)'
                            : hasSoldItems
                                ? 'CARGO SOLD'
                                : hasStoredHangar && hasExportBonus
                                    ? 'RARE STORED + EXPORT BONUS'
                                    : hasStoredHangar
                                        ? 'RARE CARGO STORED'
                                        : 'CARGO HELD';
                    const collectibleIcons: LandingNoticeCollectibleIcon[] = [];
                    for (const item of storedItems) {
                        const profile = getRareMaterialProfile(item.commodity);
                        if (profile) {
                            collectibleIcons.push({
                                commodity: item.commodity,
                                iconId: profile.iconId,
                                tons: item.tons,
                            });
                        }
                    }
                    let sellAllCompleted = false;
                    const planetIdForSale = this.data?.id ?? this.id;
                    allLandingNotices.unshift({
                        missionId: 'conquest:auto-sell',
                        kind: allLocalOversupply
                            ? 'failure'
                            : ((autoSellReport.totalCredits > 0 || hasStoredHangar) ? 'success' : 'failure'),
                        title: noticeTitle,
                        text: formatConquestAutoSellReceipt(autoSellReport, this.data?.name),
                        ...(collectibleIcons.length > 0 ? { collectibleIcons } : {}),
                        ...(hasStoredHangar ? {
                            secondaryAction: {
                                label: 'Sell All Collected',
                                onAction: async () => {
                                    if (sellAllCompleted || this.combatBusy) return;
                                    this.combatBusy = true;
                                    sellAllCompleted = true;
                                    let totalEarned = 0;
                                    let totalTons = 0;
                                    let soldItemCount = 0;
                                    const stationBonusPct = conquestStationBonusPercent(isFfaMegaMode(landedState));
                                    const stationMult = isSpaceStationStellar(this.data)
                                        ? (1 + stationBonusPct / 100)
                                        : 1;
                                    try {
                                        for (const item of storedItems) {
                                            try {
                                                if (landedState.combatResources) {
                                                    const receipt = await combatSellHangarItem(
                                                        landedState,
                                                        planetIdForSale,
                                                        item.commodity,
                                                        item.tons,
                                                    );
                                                    totalEarned += receipt.soldHangarCredits ?? 0;
                                                    totalTons += item.tons;
                                                    soldItemCount++;
                                                } else if (landedState.planetHangar) {
                                                    const removed = removePlanetHangarTons(
                                                        landedState.planetHangar,
                                                        planetIdForSale,
                                                        item.commodity,
                                                        item.tons,
                                                    );
                                                    if (removed > 0) {
                                                        const unit = conquestCargoUnitPrice(item.commodity);
                                                        const credits = Math.round(removed * unit * stationMult);
                                                        landedState.credits += credits;
                                                        totalEarned += credits;
                                                        totalTons += removed;
                                                        soldItemCount++;
                                                    }
                                                }
                                            } catch (error) {
                                                reportDialogFailure('sell all collected hangar items', error);
                                                break;
                                            }
                                        }
                                    } finally {
                                        this.combatBusy = false;
                                    }
                                    if (this.container.destroyed || this.rechargeNotice.destroyed || !this.container.visible) {
                                        return;
                                    }
                                    const failedCount = storedItems.length - soldItemCount;
                                    if (totalEarned > 0 && failedCount === 0) {
                                        this.rechargeNotice.text = `Sold ${totalTons}t collected rare cargo (+${formatCredits(totalEarned)} cr).`;
                                        this.playOnce('nova:151');
                                        this.onUpdateShip?.(input);
                                    } else if (totalEarned > 0 && failedCount > 0) {
                                        this.rechargeNotice.text = `Sold ${totalTons}t (+${formatCredits(totalEarned)} cr); ${failedCount} item(s) could not be sold — open Hangar to retry.`;
                                        this.playOnce('nova:151');
                                        this.onUpdateShip?.(input);
                                    } else {
                                        this.rechargeNotice.text = 'Could not sell collected cargo — open Hangar to retry.';
                                    }
                                },
                            },
                        } : {}),
                    });
                }

                if (isConquestMode(landedState)) {
                    const { claimed, totalCredits, totalWarScore } = claimCompletedConquestContracts(landedState);
                    const allCompletedContracts = [...serverContracts, ...claimed];
                    if (allCompletedContracts.length > 0) {
                        const combinedCredits = totalCredits + serverContracts.reduce((sum, c) => sum + c.creditReward, 0);
                        const combinedWarScore = totalWarScore + serverContracts.reduce((sum, c) => sum + c.warScoreReward, 0);
                        this.onUpdateShip?.(input);
                        allLandingNotices.push({
                            missionId: allCompletedContracts[0]!.missionId,
                            kind: 'success',
                            title: 'WAR CONTRACT COMPLETE',
                            text: allCompletedContracts.map(c =>
                                `${c.title} complete — +${formatCredits(c.creditReward)} cr & +${c.warScoreReward} War Score`
                            ).join('\n') + `\n\nTotal payout: +${formatCredits(combinedCredits)} cr (+${combinedWarScore} War Score)`,
                        });
                    }
                }
                this.onUpdateShip?.(input);
            }

            if (allLandingNotices.length > 0) {
                this.controls.unbind();
                for (const notice of allLandingNotices) {
                    this.setActiveDialog(this.landingNoticeDialog.container);
                    try {
                        await this.landingNoticeDialog.show(notice);
                    } catch (error) {
                        reportDialogFailure('landing notice', error);
                    }
                }
                this.setActiveDialog();
                this.controls.bind();
            }

            // Check for concourse storyline offers (availLoc = 3) asynchronously so spaceport opens immediately
            void this.presentServiceMissionOffers(MissionOfferLocation.MainSpaceport);

            this.startAmbientSound();
            return await super.show(input);
        } catch (error) {
            this.clearPendingDone();
            this.container.visible = false;
            this.unmountFromStage();
            this.controls.unbind();
            throw error;
        } finally {
            this.unmountFromStage();
            this.stopLandedRepairTicker();
            this.landedRepairOpenedAt = undefined;
            this.stopAmbientSound();
        }
    }

    private ambientSound?: { stop(): void };
    private ambientGeneration = 0;
    private opened = false;

    private playOnce(id: string): void {
        playSpaceportSound(this.gameData, id);
    }

    /** Loop the stellar's CustSndID landscape sound while landed. */
    private startAmbientSound(): void {
        // Retail "Menu button start" (snd 602) as the spaceport opens.
        this.playOnce(SPACEPORT_OPEN_SOUND_ID);
        this.opened = true;
        const id = this.data?.ambientSound;
        const generation = ++this.ambientGeneration;
        if (!id) return;
        void this.gameData.data.Sound?.get(id).then(sound => {
            if (generation !== this.ambientGeneration) return;
            sound.play({ loop: true, volume: 0.5 * getMasterVolume() });
            this.ambientSound = sound;
        }).catch(() => undefined);
    }

    private stopAmbientSound(): void {
        this.ambientGeneration++;
        if (this.opened) {
            // Retail "Menu button end" (snd 603) on leaving the spaceport.
            this.playOnce(SPACEPORT_CLOSE_SOUND_ID);
            this.opened = false;
        }
        this.ambientSound?.stop();
        this.ambientSound = undefined;
    }

    protected override async done() {
        if (this.combatBusy) return;
        const state = this.input.components.get(PlayerStateComponent);
        if (!state?.combatResources && this.repairInterval !== undefined) {
            this.stepLandedRepair(this.input);
        }
        this.stopLandedRepairTicker();
        if (state?.combatResources) {
            this.combatBusy = true;
            try {
                const receipt = await combatShopTransaction(
                    state,
                    this.id,
                    'close',
                    undefined,
                    this.input.components.get(OutfitsStateComponent),
                );
                const currentShipId = this.input.components.get(ShipComponent)?.id
                    ?? this.input.components.get(ShipDataComponent)?.id;
                const hullChanged = Boolean(
                    receipt.roundReset
                    || (currentShipId && receipt.balance.shipId !== currentShipId),
                );
                if (hullChanged) {
                    const freshHull = await this.gameData.data.Ship.get(receipt.balance.shipId);
                    applyShipHullData(this.input, freshHull, {
                        restoreHealth: true,
                        setShipComponent: true,
                    });
                    this.input.components.delete(WeaponsStateComponent);
                    const outfits = this.input.components.get(OutfitsStateComponent);
                    if (outfits) {
                        for (const [id, count] of Object.entries(receipt.balance.ammo)) {
                            if (count === 0) outfits.delete(id);
                            else outfits.set(id, { count });
                        }
                    }
                    this.onUpdateShip?.(this.input);
                } else if (receipt.repairedHealth) {
                    this.applyServerRepairedHealth(this.input, receipt.repairedHealth);
                    this.onUpdateShip?.(this.input);
                }
            } catch (error) {
                console.warn('Departure rejected', error);
                if (this.container?.visible && this.isShipDamaged(this.input)) {
                    this.startLandedRepairTicker(this.input, Date.now());
                }
                return;
            } finally { this.combatBusy = false; }
        }
        this.landedRepairOpenedAt = undefined;
        const targetPosition = this.departurePosition ?? this.data?.position;
        if (targetPosition) {
            const movement = this.input.components.get(MovementStateComponent);
            if (movement) {
                movement.position = new Position(targetPosition[0], targetPosition[1]);
                movement.velocity = new Vector(0, 0);
            }
        }
        this.onUpdateShip?.(this.input);
        super.done();
    }
}
