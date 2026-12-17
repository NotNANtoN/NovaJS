import { MissionOfferLocation } from 'novadatainterface/MissionData';
import { PlanetData } from 'novadatainterface/PlanetData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { World } from 'nova_ecs/world';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { getMasterVolume } from '../display/music';
import { ClientSystemPlugin } from '../nova_plugin/client_system_plugin';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import { combatShopTransaction } from '../nova_plugin/combat_resources';
import { isConquestMode } from '../nova_plugin/conquest_config';
import { claimCompletedConquestContracts } from '../nova_plugin/conquest_contracts';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from '../nova_plugin/fire_sync';
import {
    buyFuel,
    FUEL_PRICE_PER_JUMP,
    refuelsOnLanding,
} from '../nova_plugin/fuel';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { ArmorComponent, IonizationComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import {
    acceptMission,
    MissionNotice,
    refuseMission,
    startPendingNcbMissions,
} from '../nova_plugin/mission_plugin';
import { NcbRuntime } from '../nova_plugin/ncb_runtime';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import type { PlanetType } from '../nova_plugin/planet_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import {
    ShipDataComponent,
    ShipPhysicsComponent,
} from '../nova_plugin/ship_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { WeaponsStateComponent } from '../nova_plugin/weapons_state';
import { DomModal, el, makeArtImage, makeUiButton, setElementVisible } from '../ui/dom_ui';
import { deImmerify } from '../util/deimmerify';
import {
    hasSpaceportService,
    resolveSpaceportPlanetData,
} from './availability';
import { Bar } from './bar';
import { LandingNoticeDialog } from './landing_notice_dialog';
import { MenuControls } from './menu_controls';
import { getConcourseMissionOffers, MissionBbs, MissionBoard, MissionInfo } from './mission_bbs';
import { MissionOfferDialog } from './mission_offer_dialog';
import { Outfitter } from './outfitter';
import { ShipInfo } from './ship_info';
import { Shipyard } from './shipyard';
import { TradeCenter } from './trade_center';

const SPACEPORT_SERVICES = [
    'shipyard', 'outfitter', 'tradeCenter', 'bar', 'missionBBS', 'recharge',
] as const;

type SpaceportService = typeof SPACEPORT_SERVICES[number];

const SERVICE_FLAG = {
    shipyard: 'shipyard',
    outfitter: 'outfitter',
    tradeCenter: 'commodity',
    bar: 'bar',
    missionBBS: 'bar',
    recharge: 'commodity',
} as const;

const SPACEPORT_OPEN_SOUND_ID = 'nova:602';
const SPACEPORT_CLOSE_SOUND_ID = 'nova:603';

function reportDialogFailure(dialog: string, error: unknown) {
    console.error(`Spaceport ${dialog} failed to open`, error);
}

export class Spaceport extends DomModal<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    private outfitter: Outfitter;
    private shipyard: Shipyard;
    private missionBbs: MissionBbs;
    private bar: Bar;
    private tradeCenter: TradeCenter;
    private tradeCenterAvailable = false;
    private missionInfo: MissionInfo;
    private shipInfo: ShipInfo;
    private landingNoticeDialog: LandingNoticeDialog;
    private missionOfferDialog: MissionOfferDialog;
    private readonly ncbRuntime: NcbRuntime;
    private data?: PlanetData;
    private combatBusy = false;
    private readyToDepart = false;
    private subDialogOpen = false;
    private missionInfoOpen = false;
    private readonly id: string;

    private landscapeSlotEl?: HTMLDivElement;
    private descEl?: HTMLPreElement;
    private serviceButtons?: Record<SpaceportService, HTMLButtonElement | undefined>;
    private leaveBtn?: HTMLButtonElement;
    private rechargeNoticeText = '';

    constructor(
        gameData: GameData,
        private readonly authoritativePlanet: PlanetType,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: authoritativePlanet.name || 'Spaceport',
            size: 'xl',
            testId: 'spaceport',
        });
        this.id = authoritativePlanet.id;
        this.container.label = 'Spaceport';

        this.ncbRuntime = new NcbRuntime(gameData);
        this.outfitter = new Outfitter(gameData, controlEvents);
        this.shipyard = new Shipyard(gameData, controlEvents);
        this.landingNoticeDialog = new LandingNoticeDialog(gameData, controlEvents);
        this.missionOfferDialog = new MissionOfferDialog(gameData, controlEvents);
        this.shipInfo = new ShipInfo(gameData, controlEvents);
        this.missionInfo = new MissionInfo(gameData, controlEvents);
        this.missionInfo.onUpdateShip = (ship) => this.onUpdateShip?.(ship);

        const showMissionInfo = async (from?: MissionBoard) => {
            if (this.combatBusy || !this.readyToDepart || this.missionInfoOpen || (!from && this.subDialogOpen)) return;
            this.missionInfoOpen = true;
            if (!from) this.subDialogOpen = true;
            this.controls.unbind();
            from?.suspendControls();
            try {
                await this.missionInfo.show(this.input);
            } catch (error) {
                reportDialogFailure('mission log', error);
            } finally {
                this.missionInfoOpen = false;
                if (!from) this.subDialogOpen = false;
                if (this.container.visible) {
                    if (from) {
                        from.resumeControls();
                    } else {
                        this.controls.bind();
                    }
                }
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        };

        this.missionBbs = new MissionBbs(
            gameData, this.id, controlEvents,
            () => showMissionInfo(this.missionBbs));
        this.missionBbs.onUpdateShip = (ship) => this.onUpdateShip?.(ship);

        this.bar = new Bar(
            gameData, this.id, controlEvents,
            () => showMissionInfo(this.bar));
        this.bar.onUpdateShip = (ship) => this.onUpdateShip?.(ship);

        this.tradeCenter = new TradeCenter(gameData, this.id, controlEvents);
        this.tradeCenter.onUpdateShip = (ship) => this.onUpdateShip?.(ship);

        const showOutfitter = async () => {
            if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
            if (!this.data || !hasSpaceportService(this.data, 'outfitter')) {
                return;
            }
            this.subDialogOpen = true;
            this.controls.unbind();
            try {
                await this.presentServiceMissionOffers(MissionOfferLocation.Outfit);
                if (!this.container.visible) return;
                const outfits = plainSnapshot(
                    this.input.components.get(OutfitsStateComponent)) ?? new Map();
                const playerState = plainSnapshot(
                    this.input.components.get(PlayerStateComponent));
                this.outfitter.setPlayerState(playerState);
                this.outfitter.setShipEntity(this.input);
                this.outfitter.setShipData(plainSnapshot(
                    this.input.components.get(ShipDataComponent)));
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
                    this.input.components.set(PlayerStateComponent, playerState);
                }
                this.input.components.delete(WeaponsStateComponent);
                this.input.components.delete(ShipPhysicsComponent);
            } catch (error) {
                reportDialogFailure('outfitter', error);
            } finally {
                this.outfitter.onUpdateOutfits = undefined;
                this.subDialogOpen = false;
                if (this.container.visible) {
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        };

        const showShipyard = async () => {
            if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
            if (!this.data || !hasSpaceportService(this.data, 'shipyard')) {
                return;
            }
            this.subDialogOpen = true;
            this.controls.unbind();
            try {
                await this.presentServiceMissionOffers(MissionOfferLocation.Shipyard);
                if (!this.container.visible) return;
                this.shipyard.setPlayerState(plainSnapshot(
                    this.input.components.get(PlayerStateComponent)));
                const previousInput = this.input;
                const previousFireSync = getFireSyncLocalState(
                    previousInput,
                    previousInput.components.get(FireIntentComponent),
                    previousInput.components.get(FireLogComponent),
                );
                const newInput = await this.shipyard.show(this.input);
                if (newInput !== this.input) {
                    const shipBuildWorld = new World('outfit builder');
                    shipBuildWorld.resources.set(GameDataResource, gameData);
                    shipBuildWorld.resources.set(SystemIdResource, 'nova:128');
                    await shipBuildWorld.addPlugin(ClientSystemPlugin);
                    const preservedOutfits = plainSnapshot(
                        newInput.components.get(OutfitsStateComponent));
                    shipBuildWorld.entities.set('ship', newInput);
                    shipBuildWorld.step();
                    await shipBuildWorld.resources.get(AsyncSystemResource)?.done;
                    shipBuildWorld.step();
                    await shipBuildWorld.resources.get(AsyncSystemResource)?.done;
                    shipBuildWorld.step();
                    await shipBuildWorld.resources.get(AsyncSystemResource)?.done;
                    shipBuildWorld.step();
                    shipBuildWorld.entities.delete('ship');
                    deImmerify(newInput);
                    newInput.components.set(FireSyncLocalStateComponent, previousFireSync);
                    newInput.components.delete(FireIntentComponent);
                    if (preservedOutfits && preservedOutfits.size > 0) {
                        const currentOutfits = newInput.components.get(OutfitsStateComponent)
                            ?? new Map<string, { count: number }>();
                        for (const [id, val] of preservedOutfits) {
                            if (id.startsWith('conquest:vellos_')) {
                                currentOutfits.set(id, { count: val.count });
                            }
                        }
                        newInput.components.set(OutfitsStateComponent, currentOutfits);
                    }
                }
                this.input = newInput;
                const updatedState = newInput.components.get(PlayerStateComponent);
                const origState = previousInput?.components.get(PlayerStateComponent);
                if (updatedState && origState && updatedState !== origState) {
                    Object.assign(origState, plainSnapshot(updatedState));
                }
            } catch (error) {
                reportDialogFailure('shipyard', error);
            } finally {
                this.subDialogOpen = false;
                if (this.container.visible) {
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        };

        const showMissionBbs = async () => {
            if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
            this.subDialogOpen = true;
            this.controls.unbind();
            try {
                await this.missionBbs.show(this.input);
            } catch (error) {
                reportDialogFailure('mission BBS', error);
            } finally {
                this.subDialogOpen = false;
                if (this.container.visible) {
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        };

        const showBar = async () => {
            if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
            if (!this.data || !hasSpaceportService(this.data, 'bar')) {
                return;
            }
            this.subDialogOpen = true;
            this.controls.unbind();
            try {
                await this.presentServiceMissionOffers(MissionOfferLocation.Bar);
                if (!this.container.visible) return;
                await this.bar.show(this.input);
            } catch (error) {
                reportDialogFailure('bar', error);
            } finally {
                this.subDialogOpen = false;
                if (this.container.visible) {
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        };

        const showTradeCenter = async () => {
            if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
            if (!this.data || !this.tradeCenterAvailable) {
                return;
            }
            this.subDialogOpen = true;
            this.controls.unbind();
            try {
                await this.presentServiceMissionOffers(MissionOfferLocation.Trading);
                if (!this.container.visible) return;
                await this.tradeCenter.show(this.input);
            } catch (error) {
                reportDialogFailure('trade center', error);
            } finally {
                this.subDialogOpen = false;
                if (this.container.visible) {
                    this.controls.bind();
                }
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        };

        const showShipInfo = async () => {
            if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
            this.subDialogOpen = true;
            this.controls.unbind();
            try {
                this.shipInfo.setSystemName(this.data?.name);
                await this.shipInfo.show(this.input);
            } catch (error) {
                reportDialogFailure('ship info', error);
            } finally {
                this.subDialogOpen = false;
                if (this.container.visible) {
                    this.controls.bind();
                }
            }
        };

        this.buildSpaceportDom({
            showBar,
            showMissionBbs,
            showTradeCenter,
            showShipyard,
            showOutfitter,
            showShipInfo,
            showMissionInfo: () => showMissionInfo(),
        });

        this.updateServiceButtons(this.authoritativePlanet as unknown as PlanetData);

        this.controls = new MenuControls(controlEvents, {
            properties: showShipInfo,
            outfitter: showOutfitter,
            shipyard: showShipyard,
            missionBBS: showMissionBbs,
            bar: showBar,
            tradeCenter: showTradeCenter,
            missions: () => showMissionInfo(),
            depart: () => void this.done(),
        });
    }

    private setReadyToDepart(ready: boolean): void {
        this.readyToDepart = ready;
        if (this.leaveBtn) {
            this.leaveBtn.disabled = !ready;
        }
    }

    private buildSpaceportDom(actions: {
        showBar: () => Promise<void>;
        showMissionBbs: () => Promise<void>;
        showTradeCenter: () => Promise<void>;
        showShipyard: () => Promise<void>;
        showOutfitter: () => Promise<void>;
        showShipInfo: () => Promise<void>;
        showMissionInfo: () => Promise<void>;
    }): void {
        if (!this.bodyEl || !this.footerEl) return;

        this.landscapeSlotEl = el('div');
        const barBtn = makeUiButton('Bar', {
            testId: 'spaceport-bar',
            onClick: () => void actions.showBar(),
        });
        const bbsBtn = makeUiButton('Mission BBS', {
            testId: 'spaceport-bbs',
            onClick: () => void actions.showMissionBbs(),
        });
        const tradeBtn = makeUiButton('Trade Center', {
            testId: 'spaceport-trade',
            onClick: () => void actions.showTradeCenter(),
        });
        const shipyardBtn = makeUiButton('Shipyard', {
            testId: 'spaceport-shipyard',
            onClick: () => void actions.showShipyard(),
        });
        const outfitterBtn = makeUiButton('Outfitter', {
            testId: 'spaceport-outfitter',
            onClick: () => void actions.showOutfitter(),
        });
        const rechargeBtn = makeUiButton('Recharge', {
            testId: 'spaceport-recharge',
            onClick: () => void this.recharge(),
        });
        this.serviceButtons = {
            bar: barBtn,
            missionBBS: bbsBtn,
            tradeCenter: tradeBtn,
            shipyard: shipyardBtn,
            outfitter: outfitterBtn,
            recharge: rechargeBtn,
        };

        this.descEl = el('pre', { className: 'nova-ui-field nova-ui-pre nova-ui-spaceport-desc nova-ui-scroll' });

        const leftCol = el('div', { className: 'nova-ui-service-col' },
            barBtn, bbsBtn, tradeBtn,
        );
        const rightCol = el('div', { className: 'nova-ui-service-col' },
            shipyardBtn, outfitterBtn, rechargeBtn,
        );
        const hubGrid = el('div', { className: 'nova-ui-spaceport-grid' },
            leftCol,
            this.descEl,
            rightCol,
        );
        this.bodyEl.append(this.landscapeSlotEl, hubGrid);

        const pilotBtn = makeUiButton('Pilot Status', {
            variant: 'secondary',
            testId: 'spaceport-pilot-info',
            onClick: () => void actions.showShipInfo(),
        });
        const logBtn = makeUiButton('Active Missions', {
            variant: 'secondary',
            testId: 'spaceport-mission-log',
            onClick: () => void actions.showMissionInfo(),
        });
        const leaveBtn = makeUiButton('Leave Spaceport', {
            testId: 'spaceport-leave',
            disabled: !this.readyToDepart,
            onClick: () => void this.done(),
        });
        leaveBtn.dataset.autofocus = 'true';
        this.leaveBtn = leaveBtn;

        this.footerEl.append(
            pilotBtn,
            logBtn,
            el('div', { className: 'nova-ui-footer-spacer' }),
            leaveBtn,
        );
    }

    get resolvedPlanetData(): PlanetData | undefined {
        return this.data;
    }

    private setRechargeNotice(text: string): void {
        this.rechargeNoticeText = text;
        this.setStatus(text);
    }

    private refreshHeaderAndRecharge(): void {
        const state = this.input?.components.get(PlayerStateComponent);
        if (state) {
            const cap = this.input?.components.get(ShipDataComponent)?.fuelCapacity ?? 0;
            const fuelStr = cap > 0 ? ` · Fuel ${Math.round(state.fuel ?? 0)}/${cap}` : '';
            this.setHeaderMeta(`${Math.floor(state.credits).toLocaleString()} cr${fuelStr}`);
        }
        this.updateRechargeState();
    }

    private updateServiceButtons(data: PlanetData) {
        const buttons = this.serviceButtons;
        if (!buttons) return;
        const available = SPACEPORT_SERVICES.filter(service => {
            if (service === 'missionBBS'
                && isConquestMode(this.input?.components.get(PlayerStateComponent))) {
                return false;
            }
            if (service === 'tradeCenter') {
                return this.tradeCenterAvailable;
            }
            if (service === 'recharge') {
                return refuelsOnLanding(data);
            }
            return hasSpaceportService(data, SERVICE_FLAG[service]);
        });
        const availableSet = new Set(available);
        for (const service of SPACEPORT_SERVICES) {
            setElementVisible(buttons[service], availableSet.has(service));
        }
        this.updateRechargeState();
    }

    private updateRechargeState(ship?: Entity): void {
        const button = this.serviceButtons?.recharge;
        const landed = ship ?? this.input;
        if (!button || !landed) return;
        const state = landed.components.get(PlayerStateComponent);
        const capacity = landed.components.get(ShipDataComponent)?.fuelCapacity ?? 0;
        const affordable = (state?.credits ?? 0) >= FUEL_PRICE_PER_JUMP;
        const missing = capacity - (state?.fuel ?? 0) > 0;
        button.disabled = !(missing && affordable);
    }

    private async autoRecharge(ship: Entity): Promise<void> {
        const outfits = ship.components.get(OutfitsStateComponent);
        if (!outfits?.size) return;
        for (const id of outfits.keys()) {
            try {
                const outfit = await this.gameData.data.Outfit.get(id);
                if (outfit.isAutoRecharger) {
                    await this.performRecharge(ship, 'Auto-recharger');
                    return;
                }
            } catch {
                // An unknown outfit simply is not an auto-recharger.
            }
        }
    }

    private async recharge(ship: Entity = this.input, buyer = 'Recharged'): Promise<void> {
        if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
        await this.performRecharge(ship, buyer);
    }

    private async performRecharge(ship: Entity, buyer: string): Promise<void> {
        if (this.combatBusy) return;
        const state = ship.components.get(PlayerStateComponent);
        const capacity = ship.components.get(ShipDataComponent)?.fuelCapacity ?? 0;
        if (!state || capacity <= 0 || !this.data || !refuelsOnLanding(this.data)) {
            return;
        }
        const spent = state.credits;
        const result = buyFuel(state.fuel ?? 0, capacity, state.credits);
        if (result.purchased <= 0) return;
        if (state.combatResources) {
            this.combatBusy = true;
            try {
                await combatShopTransaction(state, this.id, 'refuel');
            } catch (error) {
                console.warn('Refuel rejected', error);
                return;
            } finally { this.combatBusy = false; }
        } else {
            state.fuel = result.fuel;
            state.credits = result.credits;
        }
        this.onUpdateShip?.(ship);
        this.setRechargeNotice(
            `${buyer} ${result.purchased} jump${result.purchased === 1 ? '' : 's'} for ${(spent - result.credits).toLocaleString()} cr.`,
        );
        this.refreshHeaderAndRecharge();
    }

    private async presentServiceMissionOffers(
        location: MissionOfferLocation,
    ): Promise<void> {
        const currentState = this.input?.components.get(PlayerStateComponent);
        if (isConquestMode(currentState)) return;
        try {
            const { offers, destinationOptions } = await getConcourseMissionOffers(
                this.gameData, this.input, this.id, location);
            if (!this.container.visible) return;
            const rawState = this.input.components.get(PlayerStateComponent);
            const state = plainSnapshot(rawState);
            if (state && offers.length > 0) {
                this.controls.unbind();
                for (const offer of offers) {
                    if (!this.container.visible) break;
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
                this.onUpdateShip?.(this.input);
                this.refreshHeaderAndRecharge();
            }
        } catch (error) {
            reportDialogFailure(`service mission offers (${location})`, error);
        }
    }

    override async build() {
        await super.build();
        await Promise.all([
            this.missionBbs.buildPromise,
            this.bar.buildPromise,
            this.tradeCenter.buildPromise,
            this.missionInfo.buildPromise,
            this.shipInfo.buildPromise,
            this.landingNoticeDialog.buildPromise,
        ]);
        const localData = await this.gameData.data.Planet.get(this.id);
        const data = resolveSpaceportPlanetData(localData, this.authoritativePlanet);
        this.data = data;
        this.outfitter.setPlanetData(data);
        this.shipyard.setPlanetData(data);
        this.tradeCenterAvailable =
            hasSpaceportService(data, 'commodity')
            || await this.tradeCenter.hasJunkTradeLocation();
        this.updateServiceButtons(data);

        this.setTitle(data.name || 'Spaceport');
        if (this.descEl) {
            this.descEl.textContent = data.landingDesc || 'Spaceport docking bay.';
        }
        if (this.landscapeSlotEl) {
            this.landscapeSlotEl.replaceChildren();
            if (data.hasCustomLandingPict && data.landingPict) {
                const img = makeArtImage(data.landingPict, data.name, 'nova-ui-landscape');
                if (img) this.landscapeSlotEl.append(img);
            }
        }
    }

    async authorizeLanding(input: Entity): Promise<void> {
        const combatState = input.components.get(PlayerStateComponent);
        if (combatState) {
            const planetData = this.data ?? await this.gameData.data.Planet?.get(this.id);
            if (planetData && planetData.government !== undefined && !isConquestMode(combatState)) {
                const govtKey = String(planetData.government);
                const standing = combatState.legalRecords?.[govtKey] ?? 0;
                if (standing < 0) {
                    const cloak = input.components.get(CloakStateComponent);
                    const isCloaked = Boolean(cloak?.cloaked);
                    if (isCloaked) {
                        this.setRechargeNotice('Cloaked: bypassed orbital customs scan.');
                    } else {
                        const fine = Math.min(combatState.credits, Math.abs(standing) * 1000 + 1500);
                        if (combatState.credits >= fine) {
                            combatState.credits -= fine;
                            if (combatState.legalRecords) {
                                combatState.legalRecords[govtKey] = 0;
                            }
                            this.setRechargeNotice(`Docked after settling ${fine.toLocaleString()} cr port security fine.`);
                        } else {
                            throw new Error(`Docking clearance denied: outstanding criminal bounty (${Math.abs(standing)}) and insufficient funds to settle fine.`);
                        }
                    }
                }
            }

            const receipt = await combatShopTransaction(combatState, this.id, 'open');
            const outfits = input.components.get(OutfitsStateComponent);
            for (const [id, count] of Object.entries(receipt.balance.ammo)) {
                if (count === 0) outfits?.delete(id);
                else outfits?.set(id, { count });
            }
        }
    }

    cancelLandingPresentation(): void {
        this.setReadyToDepart(false);
        this.subDialogOpen = false;
        this.missionInfoOpen = false;
        this.container.visible = false;
        this.suspendControls();
        this.bar.cancelSubDialogs();
        this.shipyard.cancelSubDialogs();
        for (const dialog of [this.outfitter, this.shipyard, this.missionBbs, this.bar,
            this.tradeCenter, this.missionInfo, this.shipInfo, this.landingNoticeDialog, this.missionOfferDialog]) {
            dialog.container.visible = false;
            dialog.suspendControls();
        }
    }

    override async show(
        input: Entity,
        landingNotices: readonly MissionNotice[] = [],
        authorized = false,
    ): Promise<Entity> {
        if (!authorized) await this.authorizeLanding(input);
        await this.buildPromise;
        this.setInput(input);
        this.setReadyToDepart(false);
        this.container.visible = true;

        try {
            if (!this.rechargeNoticeText) {
                this.setRechargeNotice('');
            }
            if (this.data) {
                this.updateServiceButtons(this.data);
            }
            await this.autoRecharge(input);
            this.refreshHeaderAndRecharge();
            this.onUpdateShip?.(input);

            const allLandingNotices = [...landingNotices];
            const landedState = input.components.get(PlayerStateComponent);
            if (landedState && isConquestMode(landedState)) {
                const { claimed, totalCredits, totalWarScore } = claimCompletedConquestContracts(landedState);
                if (claimed.length > 0) {
                    this.onUpdateShip?.(input);
                    allLandingNotices.push({
                        missionId: claimed[0]!.missionId,
                        kind: 'success',
                        text: claimed.map(c =>
                            `🏆 ${c.title} complete — +${c.creditReward.toLocaleString()} cr & +${c.warScoreReward} War Score`
                        ).join('\n') + `\n\nTotal payout: +${totalCredits.toLocaleString()} cr (+${totalWarScore} War Score)`,
                    });
                }
            }

            if (allLandingNotices.length > 0) {
                this.controls.unbind();
                this.subDialogOpen = true;
                try {
                    for (const notice of allLandingNotices) {
                        if (!this.container.visible) break;
                        try {
                            await this.landingNoticeDialog.show(notice);
                        } catch (error) {
                            reportDialogFailure('landing notice', error);
                        }
                    }
                } finally {
                    this.subDialogOpen = false;
                }
            }

            if (!this.container.visible) {
                return input;
            }

            this.subDialogOpen = true;
            try {
                await this.presentServiceMissionOffers(MissionOfferLocation.MainSpaceport);
            } finally {
                this.subDialogOpen = false;
            }

            if (!this.container.visible) {
                return input;
            }

            this.startAmbientSound();
            this.setReadyToDepart(true);
            return await super.show(input);
        } catch (error) {
            this.container.visible = false;
            this.controls.unbind();
            throw error;
        } finally {
            this.setReadyToDepart(false);
            this.subDialogOpen = false;
            this.missionInfoOpen = false;
            this.rechargeNoticeText = '';
            this.stopAmbientSound();
        }
    }

    private ambientSound?: { stop(): void };
    private ambientGeneration = 0;
    private opened = false;

    private playOnce(id: string): void {
        void this.gameData.data.Sound?.get(id).then(sound => {
            sound.play({ volume: getMasterVolume() });
        }).catch(() => undefined);
    }

    private startAmbientSound(): void {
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
            this.playOnce(SPACEPORT_CLOSE_SOUND_ID);
            this.opened = false;
        }
        this.ambientSound?.stop();
        this.ambientSound = undefined;
    }

    protected override async done() {
        if (this.combatBusy || !this.readyToDepart || this.subDialogOpen) return;
        const state = this.input.components.get(PlayerStateComponent);
        if (state?.combatResources) {
            this.combatBusy = true;
            try {
                await combatShopTransaction(state, this.id, 'close');
            } catch (error) {
                console.warn('Departure rejected', error);
                return;
            } finally { this.combatBusy = false; }
        }
        if (this.data) {
            const movement = this.input.components.get(MovementStateComponent);
            if (movement) {
                movement.position = new Position(...this.data.position);
                movement.velocity = new Vector(0, 0);
            }
            const shield = this.input.components.get(ShieldComponent);
            if (shield) {
                shield.current = shield.max;
            }
            const armor = this.input.components.get(ArmorComponent);
            if (armor) {
                armor.current = armor.max;
            }
            const ionization = this.input.components.get(IonizationComponent);
            if (ionization) {
                ionization.current = 0;
            }
        }
        super.done();
    }

    override dispose(): void {
        for (const dialog of [this.outfitter, this.shipyard, this.missionBbs, this.bar,
            this.tradeCenter, this.missionInfo, this.shipInfo, this.landingNoticeDialog, this.missionOfferDialog]) {
            dialog.dispose();
        }
        super.dispose();
    }
}
