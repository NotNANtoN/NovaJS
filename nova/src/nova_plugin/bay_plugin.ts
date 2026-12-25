import { BayWeaponData, WeaponData } from 'novadatainterface/WeaponData';
import { Entities, GetEntity, RunQueryFunction, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeleteEvent } from 'nova_ecs/events';
import { Plugin } from 'nova_ecs/plugin';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { CommunicatorResource, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { v4 } from 'uuid';
import { wrappedDelta } from './ai_steering';
import { HitboxHullComponent, HurtboxHullComponent } from './collisions_plugin';
import { CollisionEvent, CollisionHitterComponent, CollisionVulnerabilityComponent } from './collision_interaction';
import { ExitPointData } from './exit_point';
import { OwnerComponent, ShotCreation, ShotSeedComponent, SourceComponent, WeaponEntries, WeaponEntry, registerWeaponConstructor } from './fire_weapon_plugin';
import { areSameFleet, resolveFleetRootUuid } from './fleet_lineage';
import { approachTarget } from './flight_controller';
import { DeathAIComponent, FollowComponent, GovtComponent, NpcAIComponent, NpcCombatRoleComponent, ShootAllWeaponsComponent } from './npc_components';
import { reserveEntity } from './entity_budget';
import { applyFlightCommand } from './ship_actions';
import { ShipComponent } from './ship_plugin';
import { TargetComponent } from './target_component';
import { TargetRemovedEvent } from './target_plugin';
import { WeaponsStateComponent } from './weapons_state';
import { DestructionStartedComponent } from './destruction_state';
import { DisabledComponent, LastAttackerComponent, PlayerDeathComponent } from './death_plugin';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
    ArenaProtectionState,
    ArenaProtectionStateResource,
    findInhabitedPortWithinRadius,
    isArenaShipPairInOutsideCombat,
    isBlockedByArenaProtection,
    isHomePortDefenseExemption,
    resolveConquestEntityFaction,
    resolveEffectiveAttackerTier,
} from './arena_protection_component';
import { CloakStateComponent } from './cloak_state';
import { ConquestBotComponent, isArenaMode, isBotRogue, isConquestMode, playerConquestFaction } from './conquest_config';
import { PlayerStateComponent } from './player_state';
import { isArenaRealmMode, RealmGameMode, RealmModeResource } from './realm';
import {
    BayAmmoComponent,
    BayWeaponIdComponent,
    getBayMaxCapacity,
    getNpcBayMaxCapacity,
    NpcWeaponAmmoComponent,
} from './weapon_plugin';
import { PlatformResource } from './platform_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Optional } from 'nova_ecs/optional';

export { BayWeaponIdComponent };

const CollectableEscortComponent = new Component<undefined>('CollectableEscort');
export const ReturnComponent = new Component<undefined>('ReturnComponent');
const ReturnWhenTargetRemovedComponent = new Component<undefined>('ReturnWhenTargetRemoved');

const BayFireContextQuery = new Query([
    Optional(PlatformResource),
    Optional(MultiplayerData),
    Optional(CommunicatorResource),
    Optional(ArenaProtectionStateResource),
    Optional(TimeResource),
    Optional(RealmModeResource),
] as const, 'BayFireContextQuery');

function refundBayFighterAmmo(carrier: Entity | undefined, weaponId: string | undefined): void {
    if (!carrier || !weaponId) {
        return;
    }
    const npcAmmo = carrier.components.get(NpcWeaponAmmoComponent);
    if (npcAmmo) {
        const maxCap = getNpcBayMaxCapacity(carrier, weaponId);
        const current = npcAmmo.get(weaponId) ?? 0;
        if (current < maxCap) {
            npcAmmo.set(weaponId, current + 1);
        }
    }
    const bayAmmo = carrier.components.get(BayAmmoComponent);
    if (bayAmmo && Object.prototype.hasOwnProperty.call(bayAmmo, weaponId)) {
        const maxCap = getBayMaxCapacity(carrier, weaponId);
        const current = bayAmmo[weaponId] ?? 0;
        if (current < maxCap) {
            carrier.components.set(BayAmmoComponent, {
                ...bayAmmo,
                [weaponId]: current + 1,
            });
        }
    }
}

class BayWeaponEntry extends WeaponEntry {
    declare data: BayWeaponData;
    protected pointDefenseRangeSquared;
    override readonly syncAsFireEvent = false;
    //    private factoryQueue: FactoryQueue<Entity>;

    constructor(data: WeaponData, runQuery: RunQueryFunction) {
        if (data.type !== 'BayWeaponData') {
            throw new Error('Data type must be BayWeaponData');
        }

        super(data, runQuery);
        
        this.pointDefenseRangeSquared = 0;
    }

    private makeShip() {
        const ship = new Entity();
        ship.components.set(ShipComponent, {
            id: this.data.shipID,
        }).set(MovementStateComponent, {
            accelerating: 0,
            position: new Position(0, 0),
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(0, 0),
        }).set(DeathAIComponent, undefined)
            .set(NpcAIComponent, undefined)
            .set(NpcCombatRoleComponent, 'military')
            .set(ShootAllWeaponsComponent, undefined)
            .set(FollowComponent, undefined)
            .set(ReturnWhenTargetRemovedComponent, undefined)
            .set(BayWeaponIdComponent, this.data.id)
        return ship;
    }

    fire(position: Position, angle: Angle, owner: string, target = undefined,
        source: string, sourceVelocity?: Vector,
        _exitPointData?: ExitPointData, shot?: ShotCreation): Entity | undefined {
        if (!shot) {
            throw new Error('Bay launches require deterministic creation data');
        }
        const ctx = this.runQuery(BayFireContextQuery, source)[0];
        const platform = ctx?.[0];
        const communicator = ctx?.[2];
        const protectionState = ctx?.[3];
        const time = ctx?.[4];
        const realmMode = ctx?.[5];

        // Player bay launches in multiplayer browser worlds go through FireIntent
        // so the server spawns authoritative server-owned fighters.
        if (platform === 'browser' && communicator !== undefined) {
            return undefined;
        }

        const multiplayerOwner = 'server';
        if (target === undefined || target === source || target === owner) {
            return undefined;
        }
        const sourceEnt = this.entities.get(source);
        const targetEnt = this.entities.get(target);
        if (!targetEnt || !targetEnt.components.has(ShipComponent)) {
            return undefined;
        }
        const sourceRootOwner = resolveFleetRootUuid(source, this.entities, sourceEnt) || owner;
        const targetRootOwner = resolveFleetRootUuid(target, this.entities, targetEnt);
        if (
            target === sourceRootOwner
            || targetRootOwner === owner
            || targetRootOwner === source
            || targetRootOwner === sourceRootOwner
        ) {
            return undefined;
        }
        if (!isLiveCombatTarget(
            this.entities,
            target,
            '',
            source,
            sourceEnt,
            protectionState,
            time?.time ?? 0,
            realmMode,
        )) {
            return undefined;
        }

        let velocity = new Vector(0, 0);
        if (sourceVelocity) {
            velocity = velocity.add(sourceVelocity);
        }
        const launchSpeed = this.data.shotSpeed > 0
            ? Math.min(this.data.shotSpeed, 400)
            : 10;
        velocity = velocity.add(angle.getUnitVector().scale(launchSpeed));

        const ship = this.makeShip();
        if (!reserveEntity(this.budget, ship, 'ship')) {
            return undefined;
        }
        const parentGovt = sourceEnt?.components.get(GovtComponent);
        if (parentGovt) {
            ship.components.set(GovtComponent, { id: parentGovt.id });
        } else {
            const carrierPlayer = sourceEnt?.components.get(PlayerStateComponent);
            if (carrierPlayer && (realmMode === 'conquest' || isConquestMode(carrierPlayer))) {
                ship.components.set(GovtComponent, {
                    id: playerConquestFaction(carrierPlayer, sourceEnt?.components.get(ShipComponent)?.id),
                });
            }
        }
        ship.components.set(OwnerComponent, {owner});
        ship.components.set(SourceComponent, source);
        ship.components.set(ShotSeedComponent, { seed: shot.seed });
        ship.components.set(TargetComponent, { target });
        ship.components.set(MovementStateComponent, {
            accelerating: 0,
            position: Position.fromVectorLike(position),
            velocity: Vector.fromVectorLike(velocity),
            rotation: Angle.fromAngleLike(angle),
            turnBack: false,
            turning: 0,
        });
        ship.components.set(MultiplayerData, {owner: multiplayerOwner});

        this.entities.set(v4(), ship);
        const ownerVuln = this.entities.get(source)?.components
            .get(CollisionVulnerabilityComponent);
        ownerVuln?.vulnerableTo.add(`return_escorts`);

        return ship;
    }
}

const CollectableEscortAI = new System({
    name: 'CollectableEscortAI',
    events: [CollisionEvent],
    args: [CollisionEvent, SourceComponent, Entities, UUID, CollectableEscortComponent,
        Optional(BayWeaponIdComponent)] as const,
    step(collision, source, entities, uuid, _collectable, bayWeaponId) {
        if (collision.other === source && entities.has(uuid)) {
            refundBayFighterAmmo(entities.get(source), bayWeaponId);
            entities.delete(uuid);
        }
    },
});

const ReturnWhenTargetRemovedAI = new System({
    name: 'ReturnWhenTargetRemovedAI',
    events: [TargetRemovedEvent],
    args: [GetEntity, WeaponsStateComponent,
        ReturnWhenTargetRemovedComponent] as const,
    step(entity, weapons) {
        entity.components.delete(ShootAllWeaponsComponent);
        entity.components.delete(FollowComponent);
        for (const [, weapon] of weapons) {
            weapon.firing = false;
        }
        entity.components.set(ReturnComponent, undefined);
        entity.components.set(CollectableEscortComponent, undefined);
        entity.components.set(CollisionHitterComponent, {
            hitTypes: new Set([`return_escorts`]),
        });
        const hitbox = entity.components.get(HitboxHullComponent);
        if (hitbox) {
            entity.components.set(HurtboxHullComponent, hitbox);
        }
    }
});

const ReturnAI = new System({
    name: 'ReturnToBase',
    args: [OwnerComponent, MovementStateComponent, ReturnComponent,
        Optional(SourceComponent), Entities, Optional(MovementPhysicsComponent)] as const,
    step(owner, movementState, _return, source, entities, physics) {
        const carrierUuid = (source && entities.has(source)) ? source : owner.owner;
        const carrierMov = entities.get(carrierUuid)?.components.get(MovementStateComponent);
        if (carrierMov && physics) {
            const command = approachTarget(movementState, carrierMov, physics, {
                standoff: 0,
                tolerance: 25,
            });
            applyFlightCommand(movementState, command, { stopTurnWhenIdle: true });
            return;
        }
        movementState.turnTo = carrierUuid;
        movementState.accelerating = 1;
    }
});

export function isLiveCombatTarget(
    entities: Map<string, Entity>,
    targetUuid: string | undefined,
    selfUuid: string,
    carrierUuid: string,
    carrierEntity?: Entity,
    protectionState?: ArenaProtectionState,
    nowMs = 0,
    realmMode?: RealmGameMode,
): boolean {
    if (!targetUuid || targetUuid === selfUuid || targetUuid === carrierUuid) {
        return false;
    }
    const ent = entities.get(targetUuid);
    if (!ent) {
        return false;
    }
    const carrierEnt = carrierEntity ?? entities.get(carrierUuid);
    const fleetRoot = resolveFleetRootUuid(carrierUuid, entities, carrierEnt);
    const targetRoot = resolveFleetRootUuid(targetUuid, entities, ent);
    // Never target sibling bay fighters, hired escorts, or the flagship of the same fleet!
    if (
        targetRoot === carrierUuid
        || targetRoot === fleetRoot
        || areSameFleet(selfUuid, targetUuid, entities)
    ) {
        return false;
    }
    if (
        ent.components.has(DestructionStartedComponent)
        || ent.components.has(PlayerDeathComponent)
        || ent.components.get(DisabledComponent) === true
    ) {
        return false;
    }
    const targetCloak = ent.components.get(CloakStateComponent);
    if (targetCloak?.cloaked && (targetCloak.alpha ?? 1) < 0.5) {
        return false;
    }
    const prot = ent.components.get(ArenaProtectionComponent);
    if (prot?.spawnProtected) {
        if (prot.safeOrbit) {
            return false;
        }
        const selfEnt = entities.get(selfUuid);
        const effectiveTier = Math.max(
            carrierEnt ? resolveEffectiveAttackerTier(entities, carrierEnt) : 0,
            selfEnt ? resolveEffectiveAttackerTier(entities, selfEnt) : 0,
        );
        if (isBlockedByArenaProtection(effectiveTier, true)) {
            return false;
        }
    }
    // Hold fire against peaceful ships inside an inhabited planet's safe orbit in Arena
    // realms unless finishing an outside-orbit duel or defending our Team Conquest home port.
    // Story Co-op Carriers & NPCs must continue engaging targets freely near inhabited planets.
    const rootEnt = entities.get(fleetRoot) ?? carrierEnt;
    const targetRootEnt = entities.get(targetRoot) ?? ent;
    const carrierBot = rootEnt?.components.get(ConquestBotComponent);
    const carrierPlayer = rootEnt?.components.get(PlayerStateComponent);
    const targetBot = targetRootEnt.components.get(ConquestBotComponent) ?? ent.components.get(ConquestBotComponent);
    const targetPlayer = targetRootEnt.components.get(PlayerStateComponent) ?? ent.components.get(PlayerStateComponent);
    const isConquestFactionWar = realmMode === 'conquest'
        || Boolean(
            (carrierPlayer && isConquestMode(carrierPlayer))
            || (targetPlayer && isConquestMode(targetPlayer)),
        );
    const attackerGovt = resolveConquestEntityFaction(rootEnt, entities);
    const victimGovt = resolveConquestEntityFaction(targetRootEnt, entities);
    if (
        isConquestFactionWar
        && attackerGovt !== undefined
        && victimGovt !== undefined
        && attackerGovt === victimGovt
        && !isBotRogue(targetBot, nowMs)
    ) {
        return false;
    }
    const inArenaContext = isArenaRealmMode(realmMode)
        || isArenaMode(carrierPlayer)
        || isArenaMode(targetPlayer)
        || Boolean(carrierBot)
        || Boolean(targetBot)
        || Boolean(prot);
    if (inArenaContext) {
        const targetMov = ent.components.get(MovementStateComponent);
        const targetPort = protectionState && targetMov
            ? findInhabitedPortWithinRadius(
                protectionState.inhabitedPorts,
                targetMov.position.x,
                targetMov.position.y,
                ARENA_PORT_DEFENSE_ORBIT_RADIUS,
            )
            : undefined;
        if (prot?.safeOrbit || targetPort) {
            const homeDefense = isHomePortDefenseExemption(targetPort, {
                isConquestFactionWar,
                attackerGovt,
                victimGovt,
            });
            const inOutsideCombat = isArenaShipPairInOutsideCombat(protectionState, fleetRoot, targetUuid, nowMs)
                || isArenaShipPairInOutsideCombat(protectionState, carrierUuid, targetUuid, nowMs)
                || isArenaShipPairInOutsideCombat(protectionState, selfUuid, targetUuid, nowMs);
            if (!homeDefense && !inOutsideCombat) {
                return false;
            }
        }
    }
    return true;
}

const BayFighterSupervisorSystem = new System({
    name: 'BayFighterSupervisor',
    args: [
        SourceComponent,
        TargetComponent,
        MovementStateComponent,
        GetEntity,
        UUID,
        Entities,
        ReturnWhenTargetRemovedComponent,
        Optional(WeaponsStateComponent),
        Optional(BayWeaponIdComponent),
        Optional(PlatformResource),
        Optional(ArenaProtectionStateResource),
        Optional(TimeResource),
        Optional(RealmModeResource),
    ] as const,
    step(
        source,
        target,
        movement,
        entity,
        uuid,
        entities,
        _marker,
        weapons,
        bayWeaponId,
        platform,
        protectionState,
        time,
        realmMode,
    ) {
        if (platform && platform !== 'node') {
            return;
        }
        const now = time?.time ?? 0;
        const carrier = entities.get(source);
        const ownTargetValid = isLiveCombatTarget(
            entities, target.target, uuid, source, carrier, protectionState, now, realmMode,
        );
        if (!carrier || carrier.components.has(DestructionStartedComponent)) {
            if (!ownTargetValid) {
                entities.delete(uuid);
            }
            return;
        }

        const isNpcCarrier = carrier.components.has(NpcAIComponent)
            || carrier.components.has(ConquestBotComponent);
        const carrierTarget = isNpcCarrier
            ? carrier.components.get(TargetComponent)?.target
            : (carrier.components.get(TargetComponent)?.target
                ?? carrier.components.get(LastAttackerComponent));
        const carrierTargetValid = isLiveCombatTarget(
            entities, carrierTarget, uuid, source, carrier, protectionState, now, realmMode,
        );

        if (!ownTargetValid && carrierTargetValid) {
            // Re-engage the parent Carrier's active target!
            target.target = carrierTarget;
            if (entity.components.has(ReturnComponent)) {
                entity.components.delete(ReturnComponent);
                entity.components.delete(CollectableEscortComponent);
                entity.components.set(FollowComponent, undefined);
                entity.components.set(ShootAllWeaponsComponent, undefined);
            }
            return;
        }

        if (!ownTargetValid && !carrierTargetValid) {
            target.target = undefined;
            if (!entity.components.has(ReturnComponent)) {
                entity.components.delete(ShootAllWeaponsComponent);
                entity.components.delete(FollowComponent);
                if (weapons) {
                    for (const [, weapon] of weapons) {
                        weapon.firing = false;
                    }
                }
                entity.components.set(ReturnComponent, undefined);
                entity.components.set(CollectableEscortComponent, undefined);
                entity.components.set(CollisionHitterComponent, {
                    hitTypes: new Set([`return_escorts`]),
                });
                const hitbox = entity.components.get(HitboxHullComponent);
                if (hitbox) {
                    entity.components.set(HurtboxHullComponent, hitbox);
                }
            }
        }

        if (entity.components.has(ReturnComponent) && entities.has(uuid)) {
            const carrierMov = carrier.components.get(MovementStateComponent);
            if (carrierMov) {
                const dx = wrappedDelta(movement.position.x, carrierMov.position.x);
                const dy = wrappedDelta(movement.position.y, carrierMov.position.y);
                if (dx * dx + dy * dy <= 60 * 60) {
                    refundBayFighterAmmo(carrier, bayWeaponId);
                    entities.delete(uuid);
                }
            }
        }
    },
});

export const BayReplenishStateResource =
    new Resource<Map<string, number>>('BayReplenishStateResource');
const BAY_REPLENISH_INTERVAL_MS = 12_000;

const ActiveBayFightersQuery = new Query([
    SourceComponent,
    BayWeaponIdComponent,
] as const, 'ActiveBayFighters');

const BayCarrierReplenishSystem = new System({
    name: 'BayCarrierReplenish',
    args: [
        NpcWeaponAmmoComponent,
        WeaponsStateComponent,
        UUID,
        GetEntity,
        ActiveBayFightersQuery,
        BayReplenishStateResource,
        Optional(TimeResource),
        Optional(PlatformResource),
        Optional(WeaponEntries),
    ] as const,
    step(
        npcAmmo,
        weapons,
        carrierUuid,
        carrier,
        activeFighters,
        lastReplenishByCarrier,
        time,
        platform,
        weaponEntries,
    ) {
        if (platform && platform !== 'node') {
            return;
        }
        const now = time?.time ?? 0;
        const lastAt = lastReplenishByCarrier.get(carrierUuid);
        if (lastAt === undefined) {
            lastReplenishByCarrier.set(carrierUuid, now);
            return;
        }
        if (now - lastAt < BAY_REPLENISH_INTERVAL_MS) {
            return;
        }
        lastReplenishByCarrier.set(carrierUuid, now);

        for (const [weaponId, remaining] of npcAmmo) {
            if (!weapons.has(weaponId)) {
                continue;
            }
            const weaponData = weaponEntries?.getCached(weaponId)?.data;
            if (weaponData?.type !== 'BayWeaponData') {
                continue;
            }
            const maxCap = getNpcBayMaxCapacity(carrier, weaponId);
            let activeCount = 0;
            for (const [fSource, fWeaponId] of activeFighters) {
                if (fSource === carrierUuid && fWeaponId === weaponId) {
                    activeCount++;
                }
            }
            if (remaining + activeCount < maxCap) {
                npcAmmo.set(weaponId, remaining + 1);
            }
        }
    },
});

const BayCarrierCleanupSystem = new System({
    name: 'BayCarrierCleanup',
    events: [DeleteEvent],
    args: [NpcWeaponAmmoComponent, UUID, BayReplenishStateResource] as const,
    step(_npcAmmo, carrierUuid, lastReplenishByCarrier) {
        lastReplenishByCarrier.delete(carrierUuid);
    },
});

export const BayPlugin: Plugin = {
    name: 'BayPlugin',
    build(world) {
        registerWeaponConstructor(world, 'BayWeaponData', BayWeaponEntry);
        world.resources.set(BayReplenishStateResource, new Map());
        world.addSystem(ReturnAI);
        world.addSystem(ReturnWhenTargetRemovedAI);
        world.addSystem(CollectableEscortAI);
        world.addSystem(BayFighterSupervisorSystem);
        world.addSystem(BayCarrierReplenishSystem);
        world.addSystem(BayCarrierCleanupSystem);
    },
    remove(world) {
        world.removeSystem(BayCarrierCleanupSystem);
        world.removeSystem(BayCarrierReplenishSystem);
        world.removeSystem(BayFighterSupervisorSystem);
        world.removeSystem(CollectableEscortAI);
        world.removeSystem(ReturnWhenTargetRemovedAI);
        world.removeSystem(ReturnAI);
        world.resources.delete(BayReplenishStateResource);
    },
};
