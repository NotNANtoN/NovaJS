import * as t from 'io-ts';
import { STANDARD_COMMODITIES } from 'novadatainterface/CommodityData';
import { Emit, EmitFunction, EmitNow, Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Entity } from 'nova_ecs/entity';
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementPhysicsComponent, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Time, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { ProvideAsync } from 'nova_ecs/provide_async';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { consumeRequest } from 'nova_ecs/transient_request';
import { assert, assertNever } from '../common/assert';
import type { BoardingDialog } from '../spaceport/boarding_dialog';
import { BoardingNoticeComponent } from './boarding_notice';
import { CombatAuthorityComponent } from './combat_resources';
import { ConquestBotComponent, isArenaMode } from './conquest_config';
import { HiredEscortComponent } from './fleet_lineage';
import { AlienGuardianComponent } from './alien_guardian_component';
import {
    cloneEscorts,
    computeFleetCargoCapacitySync,
    shipBaseCargoCapacity,
} from './escort_terms';
import { ServerReconciliationResource } from './server_reconciliation';
import { ControlStateEvent } from './control_state_event';
import { DisabledComponent, DisableOnZeroArmorComponent, ExplodingComponent, ZeroArmorEvent } from './death_plugin';
import { disableArmorFraction, DisabledLifecycleComponent } from './disabled_plugin';
import { DerelictComponent } from './derelict_component';
import { DestructionStartedComponent } from './destruction_state';
import { AdoptServerHullSystem, RefreshChangedHullSystem, transferFlagship } from './flagship_swap';
import { approachTarget, hasArrived, inTransferRange } from './flight_controller';
import { GameDataResource } from './game_data_resource';
import { GovernmentData, GovernmentFlags, GovernmentRelationResource, GovernmentRelationStore, relation } from './govt_relations';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { ION_FACTOR, IsIonizedComponent } from './ionization_plugin';
import { JumpStateComponent } from './jump_plugin';
import { executeSetOperations, parseSetExpression } from './ncb';
import {
    addNpcAIPhases,
    ChooseRandomTargetAIPhase,
    CommandedEscortComponent,
    FollowAIPhase,
    GovtComponent,
    MissionShipComponent,
    NpcAIComponent,
    ShootAllWeaponsAIPhase,
} from './npc_components';
import { ProvocationResource, ProvocationState } from './npc_hostility';
import { OutfitsStateComponent } from './outfit_plugin';
import { PersComponent } from './pers_components';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { CargoHold, PlayerState, PlayerStateComponent, releaseCargo } from './player_state';
import { getShipMovementPhysics, ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import { CAPTURE_SOUND_ID, SoundEvent } from './sound_event';
import { TargetComponent } from './target_component';
import { WeaponsStateComponent } from './weapons_state';

export { BoardingNoticeComponent };

export const BOARDING_STANDOFF = 80;
export const BOARDING_TOLERANCE = 20;
export const BOARDING_TRANSFER_RANGE = 110;
export const BOARDING_MAX_RELATIVE_SPEED = 10;
export const BOARDING_CREDIT_FRACTION = 0.25;
export const DUDE_BOOTY_MONEY = 0x0040;
const MAX_BOARDING_ESCORTS = 6;

export const PlunderEvent = new EcsEvent<{ boarder: string }>('PlunderEvent');
export const NpcHulkCapturedEvent = new EcsEvent<{ captor: string; govtId: number }>('NpcHulkCapturedEvent');

const BoardingActionCodec = t.union([
    t.literal('plunder'), t.literal('capture'), t.literal('commandeer'), t.literal('leave'),
]);
export type BoardingAction = t.TypeOf<typeof BoardingActionCodec>;

const BoardingRequest = t.intersection([
    t.type({ target: t.string, sequence: t.number }),
    t.partial({ action: BoardingActionCodec }),
]);
export type BoardingRequest = t.TypeOf<typeof BoardingRequest>;

export const BoardingDialogResource = new Resource<BoardingDialog>('BoardingDialogResource');
export const BoardingRequestComponent = new Component<BoardingRequest>('BoardingRequestComponent');

const BoardingOutcome = t.intersection([
    t.type({ target: t.string, sequence: t.number, cargo: t.number, credits: t.number }),
    t.partial({
        capturedShip: t.string, resisted: t.boolean, fleetFull: t.boolean,
        selfDestruct: t.boolean, commandeered: t.boolean,
    }),
]);
export type BoardingOutcome = t.TypeOf<typeof BoardingOutcome>;
export const BoardingOutcomeComponent = new Component<BoardingOutcome>('BoardingOutcomeComponent');
export const BoardingOutcomeEvent = new EcsEvent<BoardingOutcome & { boarder: string }>('BoardingOutcomeEvent');

const BoardingNoticeCodec = t.type({ text: t.string });

const DudeSource = t.type({ id: t.string });
export type DudeSource = t.TypeOf<typeof DudeSource>;
/** Spawn provenance for ambient ships (`npc_spawn_plugin.ts` attaches only for düde entries). */
export const DudeSourceComponent = new Component<DudeSource>('DudeSourceComponent');

const DudeBooty = t.type({ flags: t.number });
export type DudeBooty = t.TypeOf<typeof DudeBooty>;
export const DudeBootyComponent = new Component<DudeBooty>('DudeBootyComponent');

const BoardingInventory = t.type({
    cargoCapacity: t.number, credits: t.number, holds: t.array(CargoHold),
});
export type BoardingInventory = t.TypeOf<typeof BoardingInventory>;
export const BoardingInventoryComponent = new Component<BoardingInventory>('BoardingInventoryComponent');

const PirateBoarder = t.type({ enabled: t.boolean });
export type PirateBoarder = t.TypeOf<typeof PirateBoarder>;
export const PirateBoarderComponent = new Component<PirateBoarder>('PirateBoarderComponent');

const BoardingState = t.type({ boarded: t.array(t.string) });
export type BoardingState = t.TypeOf<typeof BoardingState>;
export const BoardingStateComponent = new Component<BoardingState>('BoardingStateComponent');

replicationPolicies.register(BoardingNoticeComponent, { codec: BoardingNoticeCodec, authority: 'server' });
replicationPolicies.register(DudeSourceComponent, { codec: DudeSource, authority: 'server' });
replicationPolicies.register(DudeBootyComponent, { codec: DudeBooty, authority: 'server' });
// Input crosses multiplayer as an intent; validation and transfer stay server-authoritative.
replicationPolicies.register(BoardingRequestComponent, { codec: BoardingRequest, authority: 'owning-client' });
replicationPolicies.register(BoardingOutcomeComponent, { codec: BoardingOutcome, authority: 'server' });
replicationPolicies.register(BoardingInventoryComponent, { codec: BoardingInventory, authority: 'server' });
replicationPolicies.register(PirateBoarderComponent, { codec: PirateBoarder, authority: 'server' });
replicationPolicies.register(BoardingStateComponent, { codec: BoardingState, authority: 'server' });

/** Retail marks governments that board disabled ships via gövt flag 0x1000. */
export function plundersDisabledShips(government: Pick<GovernmentData, 'flags'>): boolean {
    return ((government.flags ?? 0) & GovernmentFlags.warshipsPlunder) !== 0;
}

export function bootyCommodities(flags: number): string[] {
    // EV Nova Bible, düde/Flags: bits 0x0001..0x0020 map to STANDARD_COMMODITIES.
    return STANDARD_COMMODITIES.filter((_commodity, index) => (flags & (1 << index)) !== 0);
}

export function initialNpcInventory(ship: { cargoCapacity: number; cost: number }, bootyFlags: number): BoardingInventory {
    const cargoCapacity = Math.max(0, Math.floor(ship.cargoCapacity));
    const commodities = bootyCommodities(bootyFlags);
    const cargoTons = Math.floor(cargoCapacity / 2);
    const baseTons = commodities.length > 0 ? Math.floor(cargoTons / commodities.length) : 0;
    let remainder = commodities.length > 0 ? cargoTons % commodities.length : 0;
    return {
        cargoCapacity,
        credits: (bootyFlags & DUDE_BOOTY_MONEY) !== 0 ? Math.max(0, Math.floor(ship.cost * 0.001)) : 0,
        holds: commodities.flatMap(commodity => {
            const tons = baseTons + (remainder-- > 0 ? 1 : 0);
            return tons > 0 ? [{ commodity, tons, isMissionCargo: false }] : [];
        }),
    };
}

export const DudeBootyProvider = ProvideAsync({
    name: 'DudeBootyProvider',
    provided: DudeBootyComponent,
    update: [DudeSourceComponent],
    args: [DudeSourceComponent, GameDataResource] as const,
    async factory(source, gameData) {
        const dudes = gameData.data.Dude;
        return dudes ? { flags: (await dudes.get(source.id)).flags } : { flags: 0 };
    },
});

export const BoardingSetupSystem = new System({
    name: 'BoardingSetupSystem',
    args: [
        UUID, NpcAIComponent, GovtComponent, ShipDataComponent, GetEntity,
        Optional(BoardingInventoryComponent), Optional(PirateBoarderComponent),
        Optional(BoardingStateComponent), Optional(DudeSourceComponent),
        Optional(DudeBootyComponent), GovernmentRelationResource, MultiplayerData, PlatformResource,
    ] as const,
    step(_uuid, _npc, governmentRef, ship, entity, inventory, pirate, boarding,
        dudeSource, dudeBooty, governments, multiplayer, platform) {
        if (platform !== 'node' || multiplayer.owner !== 'server') return;
        if (!inventory) {
            if (dudeSource && !dudeBooty) return;
            entity.components.set(BoardingInventoryComponent, initialNpcInventory(ship, dudeBooty?.flags ?? 0));
        }
        if (pirate && boarding) return;
        const government = governments.getCached(governmentRef.id);
        if (!government) return;
        entity.components.set(PirateBoarderComponent, { enabled: plundersDisabledShips(government) });
        entity.components.set(BoardingStateComponent, { boarded: [] });
    },
});

export function heldCargo(inventory: Pick<BoardingInventory, 'holds'>): number {
    return inventory.holds.reduce((total, hold) => total + Math.max(0, Math.floor(hold.tons)), 0);
}

function addCargo(inventory: BoardingInventory, commodity: string, tons: number): void {
    const existing = inventory.holds.find(hold => !hold.isMissionCargo && hold.commodity === commodity);
    if (existing) existing.tons += tons;
    else inventory.holds.push({ commodity, tons, isMissionCargo: false });
}

function releaseNpcCargo(inventory: BoardingInventory, commodity: string, tons: number): number {
    let remaining = tons;
    let removed = 0;
    for (let index = inventory.holds.length - 1; index >= 0 && remaining > 0; index--) {
        const hold = inventory.holds[index];
        if (hold.isMissionCargo || hold.commodity !== commodity) continue;
        const amount = Math.min(remaining, hold.tons);
        hold.tons -= amount;
        remaining -= amount;
        removed += amount;
        if (hold.tons <= 0) inventory.holds.splice(index, 1);
    }
    return removed;
}

export interface PlunderResult { cargo: number; credits: number; }

export function plunderShip(boarder: BoardingInventory,
    victimPlayer: PlayerState | undefined, victimNpc: BoardingInventory | undefined): PlunderResult {
    const victim = victimPlayer ?? victimNpc;
    if (!victim) return { cargo: 0, credits: 0 };

    let freeSpace = Math.max(0, Math.floor(boarder.cargoCapacity - heldCargo(boarder)));
    let cargo = 0;
    const cargoSnapshot = victim.holds
        .filter(hold => !hold.isMissionCargo && hold.tons > 0)
        .map(hold => ({ commodity: hold.commodity, tons: hold.tons }));
    for (const hold of cargoSnapshot) {
        const requested = Math.min(freeSpace, Math.floor(hold.tons));
        if (requested <= 0) break;
        const removed = victimPlayer
            ? releaseCargo(victimPlayer, hold.commodity, requested)
            : releaseNpcCargo(victimNpc!, hold.commodity, requested);
        addCargo(boarder, hold.commodity, removed);
        freeSpace -= removed;
        cargo += removed;
    }

    const credits = Math.min(
        Math.max(0, Math.floor(victim.credits)),
        Math.max(0, Math.floor(victim.credits * BOARDING_CREDIT_FRACTION)),
    );
    victim.credits -= credits;
    boarder.credits += credits;
    return { cargo, credits };
}

/**
 * EV Nova Bible, shïp OnCapture: set expression run when the player captures
 * a ship of this type. Runs on the server's PlayerState draft.
 */
export function applyCaptureBits(player: Pick<PlayerState, 'missionBits'>, onCapture: string | undefined): void {
    if (!onCapture?.trim()) return;
    try {
        executeSetOperations(parseSetExpression(onCapture), player.missionBits);
    } catch (error) {
        console.warn(`Could not run OnCapture '${onCapture}'`, error);
    }
}

export function computeBoardingCaptureChance(options: {
    playerCrew: number;
    marinePlatoons: number;
    playerKills: number;
    victimCrew: number;
    isDerelict: boolean;
}): number {
    if (options.isDerelict) return 0.65;
    const attackerPower = Math.max(1, options.playerCrew)
        + Math.max(0, options.marinePlatoons) * 15
        + Math.min(8, Math.floor(options.playerKills / 5));
    const defenderPower = Math.max(3, options.victimCrew * 1.6 + 4);
    return Math.min(0.85, Math.max(0.08, attackerPower / (attackerPower + defenderPower)));
}

export function isBoardingTransferReady(
    boarder: Parameters<typeof hasArrived>[0], target: Parameters<typeof hasArrived>[1],
): boolean {
    return hasArrived(boarder, target, {
        standoff: BOARDING_STANDOFF, tolerance: BOARDING_TOLERANCE, maxSpeed: BOARDING_MAX_RELATIVE_SPEED,
    }) && inTransferRange(boarder, target, BOARDING_TRANSFER_RANGE);
}

export const DisabledBoardingTargets = new Query([
    UUID, DisabledComponent, MovementStateComponent, Optional(PlayerStateComponent),
    Optional(BoardingInventoryComponent), Optional(DestructionStartedComponent),
    Optional(ArmorComponent), Optional(ShipDataComponent), Optional(ShipComponent), Optional(DerelictComponent),
] as const, 'DisabledBoardingTargets');

type BoardingResolution =
    | { kind: 'plundered'; cargo: number; credits: number; explicitPlunder: boolean }
    | { kind: 'captured'; shipName: string; commandeered: boolean }
    | { kind: 'fleet-full' }
    | { kind: 'self-destruct' }
    | { kind: 'resisted'; action: 'capture' | 'commandeer' };

function triggerVictimSelfDestruct(
    victimEntity: Entity | undefined, targetUuid: string, time: Time | undefined, emitNow: EmitFunction,
): void {
    if (!victimEntity) return;
    const nowTime: Time = time ?? { time: Date.now(), delta_s: 0, delta_ms: 0, frame: 0 };
    victimEntity.components.delete(DisableOnZeroArmorComponent);
    victimEntity.components.set(DestructionStartedComponent, true);
    victimEntity.components.set(ExplodingComponent, nowTime.time + 1500);
    emitNow(ZeroArmorEvent, nowTime, [targetUuid]);
    emitNow(SoundEvent, { id: 'nova:153' });
}

function buildOutcomeAndNotice(target: string, sequence: number, resolution: BoardingResolution): {
    outcome: BoardingOutcome; notice?: string;
} {
    const base = { target, sequence, cargo: 0, credits: 0 };
    switch (resolution.kind) {
        case 'plundered':
            return {
                outcome: { ...base, cargo: resolution.cargo, credits: resolution.credits },
                notice: resolution.cargo > 0 || resolution.credits > 0
                    ? `Plundered ${resolution.cargo} tons cargo and ${resolution.credits} cr!`
                    : resolution.explicitPlunder ? 'Plunder complete: Vessel holds were empty.' : undefined,
            };
        case 'captured':
            return {
                outcome: {
                    ...base, capturedShip: resolution.shipName,
                    ...(resolution.commandeered ? { commandeered: true } : {}),
                },
                notice: resolution.commandeered
                    ? `Took over ${resolution.shipName} as new flagship! Previous vessel reassigned to escort fleet.`
                    : `Captured ${resolution.shipName} into escort fleet!`,
            };
        case 'fleet-full':
            return {
                outcome: { ...base, fleetFull: true },
                notice: `Capture failed: Escort fleet is full (${MAX_BOARDING_ESCORTS} max).`,
            };
        case 'self-destruct':
            return {
                outcome: { ...base, selfDestruct: true },
                notice: 'Derelict salvage failed: Core breach and self-destruct triggered!',
            };
        case 'resisted':
            return {
                outcome: { ...base, resisted: true },
                notice: resolution.action === 'commandeer'
                    ? 'Takeover failed: Boarding party was repelled!'
                    : 'Capture failed: Boarding party was repelled!',
            };
        default:
            return assertNever(resolution, 'Unknown boarding resolution');
    }
}

export const PlayerBoardingInputSystem = new System({
    name: 'PlayerBoardingInput',
    events: [ControlStateEvent],
    args: [
        ControlStateEvent, TargetComponent, MovementStateComponent,
        Optional(BoardingRequestComponent), Optional(BoardingStateComponent),
        DisabledBoardingTargets, PlatformResource, GetEntity, PlayerShipSelector,
        Emit, Optional(BoardingDialogResource),
    ] as const,
    step(controlState, target, movement, request, boarding, disabledTargets,
        platform, entity, _player, emit, boardingDialog) {
        if (platform !== 'browser' || controlState.get('board') !== 'start' || boardingDialog) return;
        const targetUuid = target.target;
        if (!targetUuid || boarding?.boarded.includes(targetUuid)) return;
        const victim = disabledTargets.find(
            ([candidateUuid, disabled, , , , destroying]) => candidateUuid === targetUuid && disabled && !destroying);
        if (!victim) {
            entity.components.set(BoardingNoticeComponent, { text: 'That ship cannot be boarded.' });
            return;
        }
        // Only raise boarding intent from boarding range so a stale request never fires later.
        if (!isBoardingTransferReady(movement, victim[2])) {
            entity.components.set(BoardingNoticeComponent, { text: 'Too far away to board.' });
            return;
        }
        emit(SoundEvent, { id: 'nova:390' });
        entity.components.set(BoardingRequestComponent, { target: targetUuid, sequence: (request?.sequence ?? 0) + 1 });
    },
});

export const PlayerBoardingSystem = new System({
    name: 'PlayerBoarding',
    args: [
        BoardingRequestComponent, PlayerStateComponent, MovementStateComponent,
        MultiplayerData, DisabledBoardingTargets, PlatformResource,
        Optional(BoardingStateComponent), Optional(DestructionStartedComponent),
        Optional(ArmorComponent), UUID, GetEntity, EmitNow, Entities, Optional(TimeResource),
        Optional(GameDataResource), Optional(ServerReconciliationResource),
    ] as const,
    step(request, player, movement, multiplayer, disabledTargets, platform,
        boarding, destructionStarted, armor, uuid, entity, emitNow, entities, time,
        gameData, reconciliation) {
        if (platform !== 'node' || multiplayer.owner === 'server'
            || destructionStarted || (armor && armor.current <= 0)) return;
        consumeRequest(entity, BoardingRequestComponent);

        const action: BoardingAction = request.action ?? 'plunder';
        if (action === 'leave') return;
        if (boarding?.boarded.includes(request.target) && action !== 'capture') {
            entity.components.set(BoardingNoticeComponent, { text: 'Vessel has already been boarded.' });
            return;
        }
        const victim = disabledTargets.find(
            ([victimUuid, disabled, , , , destroying, victimArmor]) =>
                victimUuid === request.target && victimUuid !== uuid && disabled
                && !destroying && (!victimArmor || victimArmor.current > 0));
        if (!victim) {
            entity.components.set(BoardingNoticeComponent, { text: 'Target vessel is no longer boardable.' });
            return;
        }
        const [, , victimMovement, victimPlayer, victimNpc, , , victimShipData, victimShip, victimDerelict] = victim;
        if (!isBoardingTransferReady(movement, victimMovement)) {
            entity.components.set(BoardingNoticeComponent, { text: 'Boarding failed: Target drifted out of range.' });
            return;
        }

        const resolveAction = (): BoardingResolution => {
            switch (action) {
                case 'plunder': {
                    const loot = plunderShip(player, victimPlayer, victimNpc);
                    return {
                        kind: 'plundered', cargo: loot.cargo, credits: loot.credits,
                        explicitPlunder: request.action === 'plunder',
                    };
                }
                case 'capture':
                case 'commandeer': {
                    const isDerelict = Boolean(victimDerelict);
                    const victimEntity = entities.get(request.target);
                    if (
                        isArenaMode(player)
                        || victimEntity?.components.has(ConquestBotComponent)
                        || victimEntity?.components.has(AlienGuardianComponent)
                        || victimEntity?.components.has(HiredEscortComponent)
                    ) {
                        return { kind: 'resisted', action };
                    }
                    if (victimPlayer || (!victimShip && !victimShipData)) {
                        if (isDerelict) {
                            triggerVictimSelfDestruct(victimEntity, request.target, time, emitNow);
                            return { kind: 'self-destruct' };
                        }
                        return { kind: 'resisted', action };
                    }
                    const currentEscorts = player.escorts ?? [];
                    if (action === 'capture' && currentEscorts.length >= MAX_BOARDING_ESCORTS) {
                        return { kind: 'fleet-full' };
                    }
                    const captureChance = computeBoardingCaptureChance({
                        playerCrew: entity.components.get(ShipDataComponent)?.crew ?? 2,
                        marinePlatoons: entity.components.get(OutfitsStateComponent)?.get('nova:227')?.count ?? 0,
                        playerKills: player.kills ?? 0,
                        victimCrew: isDerelict ? 0 : (victimShipData?.crew ?? 5),
                        isDerelict,
                    });
                    if (Math.random() >= captureChance) {
                        triggerVictimSelfDestruct(entities.get(request.target), request.target, time, emitNow);
                        return isDerelict ? { kind: 'self-destruct' } : { kind: 'resisted', action };
                    }
                    const victimShipId = victimShip?.id ?? victimShipData!.id;
                    const rawName = victimShipData?.name ?? 'Ship';
                    const shipName = isDerelict ? `Derelict ${rawName}` : rawName;
                    if (action === 'commandeer') {
                        transferFlagship(player, entity, victimShipId, uuid, MAX_BOARDING_ESCORTS, {
                            newShipData: victimShipData,
                            previousShipData: entity.components.get(ShipDataComponent),
                            gameData,
                            reconciliation,
                            ownerPeer: multiplayer.owner,
                        });
                    } else {
                        const dailyPay = isDerelict ? 10 : Math.max(10, Math.floor((victimShipData?.cost ?? 50000) * 0.001));
                        player.escorts = [...currentEscorts, {
                            id: `capture-${uuid}-${Date.now()}`, shipId: victimShipId, dailyPay,
                        }];
                        const auth = entity.components.get(CombatAuthorityComponent);
                        const ownerHull = entity.components.get(ShipDataComponent)
                            ?? gameData?.data.Ship.getCached?.(player.shipId);
                        const ownerOutfits = entity.components.get(OutfitsStateComponent);
                        if (ownerHull) {
                            const outfitEntries = (auth && !auth.retired && isArenaMode(auth.state))
                                ? auth.authoritativeOutfitEntries()
                                : (ownerOutfits
                                    ? [...ownerOutfits.entries()].map(([id, v]) => [id, v.count] as const)
                                    : Object.entries(ownerHull.outfits));
                            const computed = computeFleetCargoCapacitySync(
                                ownerHull,
                                outfitEntries,
                                player.escorts,
                                id => {
                                    const cached = gameData?.data.Outfit.getCached?.(id);
                                    if (!cached && gameData) {
                                        void gameData.data.Outfit.get(id).catch(() => {});
                                    }
                                    return cached;
                                },
                                id => {
                                    if (id === victimShipId && victimShipData) return victimShipData;
                                    const cached = gameData?.data.Ship.getCached?.(id);
                                    if (!cached && gameData) {
                                        void gameData.data.Ship.get(id).catch(() => {});
                                    }
                                    return cached;
                                },
                            );
                            player.cargoCapacity = computed.complete
                                ? computed.total
                                : Math.max(0, Math.floor(player.cargoCapacity) + shipBaseCargoCapacity(victimShipData));
                        } else {
                            player.cargoCapacity = Math.max(
                                0,
                                Math.floor(player.cargoCapacity) + shipBaseCargoCapacity(victimShipData),
                            );
                        }
                        entity.components.set(PlayerStateComponent, player);
                        if (auth && !auth.retired) {
                            auth.state.escorts = cloneEscorts(player.escorts);
                            auth.state.cargoCapacity = player.cargoCapacity;
                            auth.escortsRevision = auth.balance.revision + 1;
                            auth.commit();
                            auth.project(entity);
                        }
                        if (multiplayer.owner && multiplayer.owner !== 'server') {
                            reconciliation?.requestPlayerStateEcho(multiplayer.owner);
                        }
                    }
                    applyCaptureBits(player, victimShipData?.onCapture);
                    entities.delete(request.target);
                    emitNow(SoundEvent, { id: CAPTURE_SOUND_ID });
                    return { kind: 'captured', shipName, commandeered: action === 'commandeer' };
                }
                default:
                    return assertNever(action, 'Unknown boarding action');
            }
        };

        const resolution = resolveAction();
        const priorBoarded = boarding?.boarded ?? [];
        entity.components.set(BoardingStateComponent, {
            boarded: priorBoarded.includes(request.target) ? priorBoarded : [...priorBoarded, request.target],
        });
        const { outcome, notice } = buildOutcomeAndNotice(request.target, request.sequence, resolution);
        entity.components.set(BoardingOutcomeComponent, outcome);
        emitNow(BoardingOutcomeEvent, { ...outcome, boarder: uuid }, [uuid]);
        if (notice) entity.components.set(BoardingNoticeComponent, { text: notice });
        if (outcome.cargo > 0 || outcome.credits > 0) emitNow(PlunderEvent, { boarder: uuid }, [request.target]);
    },
});

function ceaseFire(weapons: Map<string, { count: number; firing: boolean; target?: string }> | undefined): void {
    for (const weapon of weapons?.values() ?? []) {
        weapon.firing = false;
        weapon.target = undefined;
    }
}

function departFrom(
    movement: { accelerating: number; position: { x: number; y: number }; turnBack: boolean; turning: number; turnTo?: string | Angle | null },
    victim: { position: { x: number; y: number } },
): void {
    movement.turnTo = new Angle(Math.atan2(movement.position.x - victim.position.x, -(movement.position.y - victim.position.y)));
    movement.accelerating = 1;
    movement.turning = 0;
    movement.turnBack = false;
}

/**
 * Whether an `0x1000` warship may attempt to capture a disabled NPC hulk
 * (upstream 95a6269 / npcboard2). Only natural (non-mission, non-derelict,
 * non-escort, non-pers, non-Conquest-bot) trader-type (`inherentAI` 1 or 2)
 * NPCs of another government are eligible.
 */
export function isNpcCaptureTarget(
    victimEntity: Entity | undefined,
    victimPlayer: PlayerState | undefined,
    victimShipData: { inherentAI?: number; crew?: number } | undefined,
    victimDerelict: unknown,
    boarderGovtId: number | undefined,
    boarderShipData: { crew?: number } | undefined,
): boolean {
    if (!victimEntity || victimPlayer || victimDerelict) return false;
    if (boarderGovtId === undefined || (boarderShipData?.crew ?? 0) <= 0) return false;
    if (!victimEntity.components.has(NpcAIComponent)) return false;
    if (victimEntity.components.has(CommandedEscortComponent)) return false;
    if (victimEntity.components.has(HiredEscortComponent)) return false;
    if (victimEntity.components.has(MissionShipComponent)) return false;
    if (victimEntity.components.has(ConquestBotComponent)) return false;
    if (victimEntity.components.has(AlienGuardianComponent)) return false;
    if (victimEntity.components.has(PersComponent)) return false;
    if (victimEntity.components.get(GovtComponent)?.id === boarderGovtId) return false;
    const ai = victimShipData?.inherentAI;
    return ai === 1 || ai === 2;
}

function clearHostilityTowardPrize(
    prizeUuid: string,
    captorUuid: string,
    captorGovtId: number,
    entities: Map<string, Entity>,
    provocations: ProvocationState | undefined,
    governments: GovernmentRelationStore | undefined,
): void {
    const captorGovtData = governments?.getCached(captorGovtId);
    const captorSideIds = new Set<string>([captorUuid]);
    const ids = [...entities.keys()].sort();
    for (const id of ids) {
        const other = entities.get(id);
        if (!other) continue;
        // Never mutate player-owned entities, commanded escorts, or Conquest bots.
        if (!other.components.has(NpcAIComponent)) continue;
        if (other.components.get(MultiplayerData)?.owner !== 'server') continue;
        if (other.components.has(CommandedEscortComponent)) continue;
        if (other.components.has(ConquestBotComponent)) continue;
        const otherGovtId = other.components.get(GovtComponent)?.id;
        const isSameGovt = otherGovtId === captorGovtId;
        const isCaptorSide = id === captorUuid || isSameGovt;
        if (isCaptorSide) {
            captorSideIds.add(id);
        }
        let isAlly = false;
        if (!isCaptorSide && captorGovtData && otherGovtId !== undefined && governments) {
            const otherGovtData = governments.getCached(otherGovtId);
            isAlly = otherGovtData !== undefined
                && relation(otherGovtData, captorGovtData) === 'ally';
        }
        if (isAlly) {
            captorSideIds.add(id);
        }
        if (!isCaptorSide && !isAlly) continue;
        const otherTarget = other.components.get(TargetComponent);
        if (otherTarget?.target === prizeUuid) {
            otherTarget.target = undefined;
            ceaseFire(other.components.get(WeaponsStateComponent));
        }
    }
    if (provocations) {
        const prizeAttackers = provocations.personalAttackersByVictim.get(prizeUuid);
        if (prizeAttackers) {
            for (const attackerId of captorSideIds) {
                prizeAttackers.delete(attackerId);
            }
            if (prizeAttackers.size === 0) {
                provocations.personalAttackersByVictim.delete(prizeUuid);
            }
        }
        for (const sideId of captorSideIds) {
            const sideAttackers = provocations.personalAttackersByVictim.get(sideId);
            if (sideAttackers) {
                sideAttackers.delete(prizeUuid);
                if (sideAttackers.size === 0) {
                    provocations.personalAttackersByVictim.delete(sideId);
                }
            }
        }
    }
}

export const PirateBoardingSystem = new System({
    name: 'PirateBoardingSystem',
    after: [ChooseRandomTargetAIPhase, FollowAIPhase, ShootAllWeaponsAIPhase],
    args: [
        PirateBoarderComponent, BoardingStateComponent, BoardingInventoryComponent, TargetComponent,
        MovementStateComponent, MovementPhysicsComponent, Optional(WeaponsStateComponent),
        DisabledBoardingTargets, Entities, MultiplayerData, PlatformResource, NpcAIComponent,
        Optional(GovtComponent), Optional(ShipDataComponent),
        Optional(DisabledComponent), Optional(DestructionStartedComponent), Optional(ArmorComponent),
        Optional(JumpStateComponent), Optional(ProvocationResource), Optional(GovernmentRelationResource),
        UUID, EmitNow,
    ] as const,
    step(pirate, boarding, inventory, target, movement, physics, weapons, disabledTargets, entities,
        multiplayer, platform, _npc, boarderGovt, boarderShipData, disabled, destructionStarted,
        armor, jumpState, provocations, governments, uuid, emitNow) {
        if (!pirate.enabled || platform !== 'node' || multiplayer.owner !== 'server'
            || disabled || destructionStarted || (armor && armor.current <= 0) || jumpState) return;
        const targetUuid = target.target;
        if (!targetUuid) return;
        if (boarding.boarded.includes(targetUuid)) {
            const boarded = disabledTargets.find(([candidateUuid]) => candidateUuid === targetUuid);
            if (boarded?.[3]) {
                // Disengage after boarding the player instead of parking on them.
                target.target = undefined;
                departFrom(movement, boarded[2]);
                ceaseFire(weapons);
            }
            return;
        }
        const victim = disabledTargets.find(
            ([victimUuid, isDisabled, , , , destroying, victimArmor]) =>
                victimUuid === targetUuid && isDisabled && !destroying
                && (!victimArmor || victimArmor.current > 0));
        if (!victim || !entities.has(targetUuid)) return;

        ceaseFire(weapons);
        const [, , victimMovement, victimPlayer, victimNpc, , victimArmor, victimShipData, , victimDerelict] = victim;
        if (isBoardingTransferReady(movement, victimMovement)) {
            const victimEntity = entities.get(targetUuid);
            if (isNpcCaptureTarget(
                victimEntity, victimPlayer, victimShipData, victimDerelict,
                boarderGovt?.id, boarderShipData,
            )) {
                boarding.boarded.push(targetUuid);
                const captureChance = computeBoardingCaptureChance({
                    playerCrew: boarderShipData!.crew ?? 0,
                    marinePlatoons: 0,
                    playerKills: 0,
                    victimCrew: victimShipData?.crew ?? 0,
                    isDerelict: false,
                });
                if (Math.random() < captureChance && victimEntity) {
                    victimEntity.components.set(GovtComponent, { id: boarderGovt!.id });
                    victimEntity.components.delete(DisabledComponent);
                    victimEntity.components.delete(DisabledLifecycleComponent);
                    // Restore MovementPhysicsComponent zeroed by DisabledSuppressionSystem.
                    const restorePhysics = victimEntity.components.get(ShipPhysicsComponent)
                        ?? victimShipData?.physics;
                    if (restorePhysics) {
                        const restoredMovement = getShipMovementPhysics(restorePhysics, false);
                        if (victimEntity.components.get(IsIonizedComponent)) {
                            restoredMovement.maxVelocity *= ION_FACTOR;
                            restoredMovement.acceleration *= ION_FACTOR;
                            restoredMovement.turnRate *= ION_FACTOR;
                        }
                        victimEntity.components.set(MovementPhysicsComponent, restoredMovement);
                    }
                    if (victimArmor) {
                        victimArmor.current = Math.min(
                            victimArmor.max,
                            Math.ceil(victimArmor.max * disableArmorFraction(victimShipData)) + 1,
                        );
                    }
                    const victimShield = victimEntity.components.get(ShieldComponent);
                    if (victimShield) {
                        victimShield.current = 0;
                    }
                    const victimTarget = victimEntity.components.get(TargetComponent);
                    if (victimTarget) {
                        victimTarget.target = undefined;
                    }
                    ceaseFire(victimEntity.components.get(WeaponsStateComponent));
                    clearHostilityTowardPrize(
                        targetUuid, uuid, boarderGovt!.id, entities, provocations, governments,
                    );
                    target.target = undefined;
                    departFrom(movement, victimMovement);
                    emitNow(NpcHulkCapturedEvent, { captor: uuid, govtId: boarderGovt!.id }, [targetUuid]);
                }
                return;
            }
            const result = plunderShip(inventory, victimPlayer, victimNpc);
            boarding.boarded.push(targetUuid);
            if (result.cargo > 0 || result.credits > 0) emitNow(PlunderEvent, { boarder: uuid }, [targetUuid]);
            if (victimPlayer) {
                target.target = undefined;
                departFrom(movement, victimMovement);
            }
            return;
        }
        const command = approachTarget(movement, victimMovement, {
            acceleration: physics.acceleration, maxVelocity: physics.maxVelocity, turnRate: physics.turnRate,
        }, { standoff: BOARDING_STANDOFF, tolerance: BOARDING_TOLERANCE });
        movement.turnTo = command.turnTo;
        movement.accelerating = command.accelerating;
        movement.turnBack = command.turnBack;
    },
});

export const BoardingPlugin: Plugin = {
    name: 'BoardingPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        assert(deltaMaker, 'Expected delta maker resource to exist');

        world.addComponent(BoardingInventoryComponent);
        deltaMaker.addComponent(BoardingInventoryComponent, { componentType: BoardingInventory });
        world.addComponent(BoardingNoticeComponent);
        deltaMaker.addComponent(BoardingNoticeComponent, { componentType: BoardingNoticeCodec });
        world.addComponent(BoardingRequestComponent);
        deltaMaker.addComponent(BoardingRequestComponent, { componentType: BoardingRequest });
        world.addComponent(BoardingOutcomeComponent);
        deltaMaker.addComponent(BoardingOutcomeComponent, { componentType: BoardingOutcome });
        world.addComponent(PirateBoarderComponent);
        deltaMaker.addComponent(PirateBoarderComponent, { componentType: PirateBoarder });
        world.addComponent(BoardingStateComponent);
        deltaMaker.addComponent(BoardingStateComponent, { componentType: BoardingState });
        // Provenance and booty stay on the server so cargo isn't leaked before boarding.
        world.addComponent(DudeSourceComponent);
        world.addComponent(DudeBootyComponent);

        addNpcAIPhases(world);
        if (world.resources.get(GameDataResource)) world.addSystem(DudeBootyProvider);
        world.addSystem(BoardingSetupSystem);
        world.addSystem(PlayerBoardingInputSystem);
        world.addSystem(PlayerBoardingSystem);
        world.addSystem(PirateBoardingSystem);
        world.addSystem(AdoptServerHullSystem);
        world.addSystem(RefreshChangedHullSystem);
    },
    remove(world) {
        world.removeSystem(DudeBootyProvider);
        world.removeSystem(BoardingSetupSystem);
        world.removeSystem(PlayerBoardingInputSystem);
        world.removeSystem(PlayerBoardingSystem);
        world.removeSystem(PirateBoardingSystem);
        world.removeSystem(AdoptServerHullSystem);
        world.removeSystem(RefreshChangedHullSystem);
    },
};
