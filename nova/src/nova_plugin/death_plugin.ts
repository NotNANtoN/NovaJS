import * as t from 'io-ts';
import { WeaponDamage } from 'novadatainterface/WeaponData';
import { ExplosionData } from 'novadatainterface/ExplosionData';
import {
    Emit,
    EmitNow,
    Entities,
    GetWorld,
    RunQuery,
    UUID,
} from 'nova_ecs/arg_types';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MultiplayerData, MultiplayerPhase, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { MovementPhysicsComponent, MovementState, MovementStateComponent, MovementSystem, MovementType, RemoteMovementPresentationComponent } from 'nova_ecs/plugins/movement_plugin';
import { Time, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { v4 } from 'uuid';
import { System } from 'nova_ecs/system';
import {
    AsteroidComponent,
    AsteroidDataComponent,
    computeAsteroidMass,
    LastAsteroidImpactComponent,
} from './asteroid_physics';
import { BlastDamageComponent } from './blast_plugin';
import { CreateTime } from './create_time';
import { HitboxHullComponent } from './collisions_plugin';
import { ArmorComponent, IonizationColorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { ProjectileComponent, ProjectileDataComponent } from './projectile_data';
import { markShipOutfitsHull, ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { Position } from 'nova_ecs/datatypes/position';
import { Component } from 'nova_ecs/component';
import { EmitFunction, GetEntity } from 'nova_ecs/arg_types';
import { EntityMap } from 'nova_ecs/entity_map';
import { World } from 'nova_ecs/world';
import { ShipData } from 'novadatainterface/ShipData';
import { OutfitsState } from './outfit_plugin';
import { PlayerState } from './player_state';
import {
    PlayerStateComponent,
    PlayerStoreResource,
} from './player_state';
import { CombatAuthorityComponent, noteServerHolds } from './combat_resources';
import { CollisionVulnerabilityComponent } from './collision_interaction';
import { ServerReconciliationResource } from './server_reconciliation';
import { cancelJumpFlight, JumpStateComponent } from './jump_plugin';
import { variantIndexForCatalog } from './system_variants';
import { GameDataResource } from './game_data_resource';
import { framesToMilliseconds } from 'novaparse/src/parsers/Constants';
import { DestructionStartedComponent } from './destruction_state';
import { isVellosPersistentLicenseId, VELLOS_MATTER_SIEVE_ID } from './vellos_disciplines';
import {
    computeOutfitFuelCapacity,
    effectiveFuelCapacity,
} from './fuel';
import {
    BASIC_ESCAPE_POD_SHIP_ID,
    ESCAPE_POD_RETAIL_MESSAGE,
    findEscapePodOutfit,
    recoverPilotAfterEscapePod,
    resolveArenaEscapePodTierDropShipId,
} from './escape_pod';
import {
    computeFleetCargoCapacitySync,
} from './escort_terms';
import {
    EscortRetreatAuthoritiesResource,
    initiateEscortRetreatForOwner,
} from './escort_plugin';
import {
    applyOutfitPhysics,
    OutfitsStateComponent,
} from './outfit_plugin';
import { Platform, PlatformPlugin, PlatformResource } from './platform_plugin';
import { Stat } from './stat';
import { computeShipDeathShockwave, makeShipExplosionBlast } from './ship_death_blast';
import { authorExternalImpulse, ExternalImpulsePlugin } from './external_impulse';
import { authorServerTeleport, ServerTeleportPlugin } from './server_teleport';
import { OwnerComponent, SourceComponent } from './fire_weapon_plugin';
import { parseLoggedShotEntityId } from './fire_sync';
import {
    applyPortDefenseResponseToWorld,
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionStateResource,
    breakArenaProtection,
    clearEntityPortHostility,
    evaluatePortDefenseOnShipAttack,
    findInhabitedPortWithinRadius,
    isBlockedByArenaProtection,
    isBlockedBySafeOrbitProtection,
    isShipProtectedByEntity,
    markArenaShipSpawned,
    resolveAttackerShipEntity,
    resolveDirectShooterShipEntity,
    resolveEffectiveShipCombatTier,
} from './arena_protection_component';
import { BoardingNoticeComponent } from './boarding_notice';
import {
    ConquestBotComponent,
    conquestFactionFromGovt,
    estimateHullCombatTier,
    isArenaMode,
    isConquestMode,
    isFfaMegaMode,
    playerConquestFaction,
} from './conquest_config';
import { ConquestMatchControllerResource } from './conquest_match';
import { MEGA_STAR_KEEPOUT_RADIUS, megaSystemPlanetOrbitPosition } from './mega_system_layout';
import { RealmModeResource } from './realm';
import { SystemIdResource } from './system_id_resource';
import { CombatTelemetryResource, recordServerDamageTelemetry } from './combat_telemetry';
import { isNovaResourceId } from '../common/resource_id';
import { clearEntityHostility, ProvocationResource } from './npc_hostility';

import {
    DeathEvent,
    ZeroArmorEvent,
    DamagedEvent,
    AppliedDamageEvent,
    type PlayerDestructionComplete,
    PlayerDestructionCompleteEvent,
    LastAttackerComponent,
    DisabledComponent,
    DisableOnZeroArmorComponent,
    PlayerDeathStateCodec,
    type PlayerDeathState,
    PlayerDeathComponent,
} from './damage_events';
export {
    DeathEvent,
    ZeroArmorEvent,
    DamagedEvent,
    AppliedDamageEvent,
    type PlayerDestructionComplete,
    PlayerDestructionCompleteEvent,
    LastAttackerComponent,
    DisabledComponent,
    DisableOnZeroArmorComponent,
    type PlayerDeathState,
    PlayerDeathComponent,
};

/**
 * Shared unshielded-target (asteroid / projectile) armor damage formula used by
 * both authoritative server `DamageSystem` and browser `applyOptimisticClientHitDamage`
 * so client health-bar prediction and server damage stay 100% identical.
 */
export function computeUnshieldedTargetArmorDamage(
    rawDamage: WeaponDamage,
    options: {
        isProjectile: boolean;
        isShip: boolean;
        shooter?: Entity;
        asteroidMiner?: boolean;
    },
): number {
    const { isProjectile, isShip, shooter, asteroidMiner } = options;
    const isAsteroidLike = !isProjectile && !isShip;
    let asteroidBonus = 1;
    if (isAsteroidLike) {
        if (asteroidMiner) {
            asteroidBonus *= 10;
        }
        if (shooter) {
            const shooterOutfits = shooter.components.get(OutfitsStateComponent);
            const shooterPlayer = shooter.components.get(PlayerStateComponent);
            if (
                isArenaMode(shooterPlayer)
                || shooter.components.has(ConquestBotComponent)
            ) {
                asteroidBonus *= 1.5;
            }
            const drillCount = Math.min(
                3,
                (shooterOutfits?.get('conquest:seismic_drill')?.count ?? 0)
                    + (shooterOutfits?.get(VELLOS_MATTER_SIEVE_ID)?.count ?? 0),
            );
            if (drillCount > 0) {
                asteroidBonus *= (1 + 1.5 * drillCount);
            }
        }
    }
    const energyFactor = isAsteroidLike ? 0.65 : 0.5;
    return (rawDamage.armor + rawDamage.shield * energyFactor) * asteroidBonus;
}

function computeHitDirection(
    targetPosition: { readonly x: number; readonly y: number },
    damagerMovement: MovementState,
    isBlastOrExplosion: boolean,
    isDamagerProjectile: boolean,
): { x: number; y: number } | undefined {
    if (isBlastOrExplosion) {
        const ox = targetPosition.x - damagerMovement.position.x;
        const oy = targetPosition.y - damagerMovement.position.y;
        const lenSq = ox * ox + oy * oy;
        if (lenSq === 0 || !Number.isFinite(lenSq)) {
            return undefined;
        }
        const invLen = 1 / Math.sqrt(lenSq);
        return { x: ox * invLen, y: oy * invLen };
    }
    if (isDamagerProjectile) {
        const vx = damagerMovement.velocity.x;
        const vy = damagerMovement.velocity.y;
        const vLenSq = vx * vx + vy * vy;
        if (Number.isFinite(vLenSq) && vLenSq > 1) {
            const invLen = 1 / Math.sqrt(vLenSq);
            return { x: vx * invLen, y: vy * invLen };
        }
    }
    const theta = damagerMovement.rotation.angle;
    return { x: Math.sin(theta), y: -Math.cos(theta) };
}

/**
 * Optimistically updates a replicated target's local Shield / Armor values on
 * the browser when hit by the local player's own predicted projectile or beam.
 * Clamps armor above 0 (`0.5`) so the client never triggers local zero-armor
 * destruction before the authoritative server confirms it, while making
 * asteroid health bars and target HUD Shield/Armor % respond on the exact
 * frame of visual impact.
 */
export function applyOptimisticClientHitDamage(
    target: Entity,
    rawDamage: WeaponDamage,
    scale = 1,
    shooter?: Entity,
    asteroidMiner?: boolean,
): void {
    if (
        target.components.has(PlayerDeathComponent)
        || target.components.has(DestructionStartedComponent)
    ) {
        return;
    }
    const shield = target.components.get(ShieldComponent);
    const armor = target.components.get(ArmorComponent);
    const hasShield = Boolean(shield && shield.max > 0);
    const isShip = target.components.has(ShipComponent);
    const isProjectile = target.components.has(ProjectileComponent);

    let armorDamage = rawDamage.armor;
    if ((isProjectile || !isShip) && !hasShield) {
        armorDamage = computeUnshieldedTargetArmorDamage(rawDamage, {
            isProjectile,
            isShip,
            shooter,
            asteroidMiner,
        });
    }

    if (shield && !rawDamage.passThroughShield) {
        const nextShield = shield.current - rawDamage.shield * scale;
        shield.applyDelta({ current: nextShield });
        if (nextShield > 0) {
            return;
        }
    }
    if (armor && armor.current > 0) {
        const nextArmor = Math.max(0.5, armor.current - armorDamage * scale);
        armor.applyDelta({ current: nextArmor });
    }
}

// const DamageQuery = new Query([Optional(ShieldComponent), Optional(ArmorComponent),
// Optional(IonizationComponent), Optional(IonizationColorComponent),
// Optional(ProjectileComponent), TimeResource] as const);

export interface RespawnRelocation {
    cause: 'respawn';
    entity: Entity;
    uuid: string;
    from: string;
    to: string;
}
export const RespawnRelocationEvent =
    new EcsEvent<RespawnRelocation>('RespawnRelocationEvent');
replicationPolicies.register(DisabledComponent, {
    codec: t.boolean,
    authority: 'server',
});
replicationPolicies.register(DestructionStartedComponent, {
    codec: t.boolean,
    authority: 'server',
});
replicationPolicies.register(PlayerDeathComponent, {
    codec: PlayerDeathStateCodec,
    authority: 'server',
});
// Leave 2.5 seconds of visible message time even when multiplayer/event
// delivery makes the overlay appear a frame or two after completion.
export const PLAYER_DEATH_MESSAGE_HOLD_MS = 2_700;
export const PLAYER_DEATH_VISUAL_FALLBACK_GRACE_MS = 4_500;

export const ARENA_ESCAPE_POD_INSURED_MESSAGE =
    'Emergency stasis beacon locked. Sol Port Authority salvage tugs issued '
    + 'a one-tier-lower replacement vessel at your last docked port. (1 Escape Pod salvage contract expended.)';
export const ARENA_ESCAPE_POD_UNINSURED_MESSAGE =
    'Emergency ejection beacon recovered by Sol Port Authority patrol craft. '
    + 'Your uninsured hull was lost; a charter Shuttle awaits at your last docked port.';
export const CONQUEST_ESCAPE_POD_INSURED_MESSAGE =
    'Emergency stasis beacon locked. Port Authority salvage tugs issued '
    + 'a one-tier-lower replacement vessel at your last docked port. (1 Escape Pod salvage contract expended.)';
export const CONQUEST_ESCAPE_POD_UNINSURED_MESSAGE =
    'Emergency ejection beacon recovered by Port Authority patrol craft. '
    + 'Your uninsured hull was lost; a charter Shuttle awaits at your last docked port.';

export function arenaEscapePodMessage(insured: boolean, isMega: boolean): string {
    if (isMega) {
        return insured
            ? ARENA_ESCAPE_POD_INSURED_MESSAGE
            : ARENA_ESCAPE_POD_UNINSURED_MESSAGE;
    }
    return insured
        ? CONQUEST_ESCAPE_POD_INSURED_MESSAGE
        : CONQUEST_ESCAPE_POD_UNINSURED_MESSAGE;
}

export function recordPlayerDeath(
    state: PlayerState,
    outcome: NonNullable<PlayerDeathState['outcome']>,
    diedAt: number,
): void {
    if (outcome === 'killed') {
        state.diedAt = diedAt;
    }
}

export function shouldShowDeathOverlay(
    death: PlayerDeathState | undefined,
    time: number,
): boolean {
    return death?.outcome === 'escaped'
        && death.messageAt !== undefined
        && time >= death.messageAt;
}

export function explosionVisualDurationMs(
    explosion: ExplosionData | undefined,
): number {
    if (!explosion) {
        return 0;
    }
    const frameCount = Math.max(
        0,
        ...Object.values(explosion.animation.images)
            .map(image => image.frames.normal.length),
    );
    const safeRate = Number.isFinite(explosion.rate) && explosion.rate > 0
        ? explosion.rate : 1;
    return framesToMilliseconds(frameCount / safeRate);
}

export function completePlayerDestruction(
    death: PlayerDeathState,
    completedAt: number,
): void {
    if (death.messageAt !== undefined) {
        return;
    }
    death.messageAt = completedAt;
    if (death.outcome !== 'killed') {
        death.respawnAt = completedAt + PLAYER_DEATH_MESSAGE_HOLD_MS;
    }
}

const DamageSystem = new System({
    name: 'DamageSystem',
    events: [DamagedEvent],
    args: [Emit, EmitNow, DamagedEvent,
        Optional(ShieldComponent), Optional(ArmorComponent),
        Optional(IonizationComponent), Optional(IonizationColorComponent),
        Optional(ProjectileComponent), Optional(PlayerDeathComponent),
        TimeResource, UUID, PlatformResource,
        Optional(MultiplayerData), GetEntity, Entities,
        Optional(SystemIdResource), Optional(CombatTelemetryResource),
        Optional(ArenaProtectionStateResource), Optional(RealmModeResource)] as const,
    step(emit, emitNow, { damage, scale = 1, damager, fromExplosion, asteroidMiner },
        shield, armor, ionization, ionizationColor, isProjectile, playerDeath,
        time, uuid, platform, multiplayer, entity, entities, systemId, telemetry,
        protectionState, realmMode) {
        // A shot is not replicated: every world derives it from the same fire
        // event and flies its own copy, so the world holding one is the only
        // one that can resolve what happens to it. That is what lets point
        // defence still visibly swat a missile on a client. Replicated
        // entities, meaning ships, are the server's business alone.
        if (
            playerDeath
            || entity.components.has(ExplodingComponent)
            || (entity.components.has(DestructionStartedComponent) && !entity.components.has(DisableOnZeroArmorComponent))
            || (multiplayer && platform !== 'node')
        ) {
            return;
        }

        const hasShield = shield && shield.max > 0;
        const isShip = entity.components.has(ShipComponent);
        if (isShip && damager) {
            const directShooter = resolveDirectShooterShipEntity(
                damager,
                entities,
                SourceComponent,
                OwnerComponent,
            );
            const resolvedAttacker = resolveAttackerShipEntity(
                damager,
                entities,
                SourceComponent,
                OwnerComponent,
            );
            const damagerEnt = entities.get(damager);
            const shooterId = resolvedAttacker?.uuid
                ?? damagerEnt?.components.get(SourceComponent)
                ?? damagerEnt?.components.get(OwnerComponent)?.owner
                ?? parseLoggedShotEntityId(damager)?.source
                ?? damager;
            const shooterEnt = resolvedAttacker?.entity ?? (shooterId ? entities.get(shooterId) : undefined);
            const shooterIsShip = Boolean(shooterEnt && shooterEnt.components.has(ShipComponent));
            const shooterDead = Boolean(
                shooterEnt && (
                    shooterEnt.components.has(PlayerDeathComponent)
                    || shooterEnt.components.has(DestructionStartedComponent)
                ),
            );
            const directShooterDead = Boolean(
                directShooter?.entity && (
                    directShooter.entity.components.has(PlayerDeathComponent)
                    || directShooter.entity.components.has(DestructionStartedComponent)
                ),
            );
            if (
                platform === 'node'
                && protectionState
                && shooterId
                && shooterId !== uuid
                && shooterIsShip
                && !(fromExplosion && shooterDead)
            ) {
                const victimPlayer = entity.components.get(PlayerStateComponent);
                const victimBot = entity.components.get(ConquestBotComponent);
                const shooterPlayer = shooterEnt?.components.get(PlayerStateComponent);
                const shooterBot = shooterEnt?.components.get(ConquestBotComponent);
                const arenaCombat = isArenaMode(victimPlayer)
                    || isArenaMode(shooterPlayer)
                    || Boolean(victimBot)
                    || Boolean(shooterBot);
                if (arenaCombat) {
                    const shooterShipId = shooterEnt?.components.get(ShipComponent)?.id;
                    const shooterTier = resolveEffectiveShipCombatTier(
                        shooterEnt,
                        shooterShipId,
                        shooterBot?.tier,
                    );
                    const victimShipId = entity.components.get(ShipComponent)?.id;
                    const victimTier = resolveEffectiveShipCombatTier(
                        entity,
                        victimShipId,
                        victimBot?.tier,
                    );
                    const victimWasProtected = isShipProtectedByEntity(
                        protectionState,
                        entity,
                        uuid,
                        time.time,
                    );
                    // First-Shot Rule: attacking another ship drops attacker's own protection.
                    breakArenaProtection(protectionState, shooterId);

                    const victimMov = entity.components.get(MovementStateComponent);
                    const isConquestFactionWar = realmMode === 'conquest'
                        || Boolean(
                            (victimPlayer && isConquestMode(victimPlayer))
                            || (shooterPlayer && isConquestMode(shooterPlayer)),
                        );
                    const attackerGovt = shooterBot?.factionGovt
                        ?? (shooterPlayer ? playerConquestFaction(shooterPlayer, shooterShipId) : undefined);
                    const victimGovt = victimBot?.factionGovt
                        ?? (victimPlayer ? playerConquestFaction(victimPlayer, victimShipId) : undefined);
                    const damagerCreatedAt = damagerEnt?.components.get(CreateTime);
                    const factionOpts = {
                        isConquestFactionWar,
                        attackerGovt,
                        victimGovt,
                        ...(damagerCreatedAt !== undefined ? { damagerCreatedAt } : {}),
                    };

                    const victimPort = victimMov
                        ? findInhabitedPortWithinRadius(
                            protectionState.inhabitedPorts,
                            victimMov.position.x,
                            victimMov.position.y,
                            ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                        )
                        : undefined;
                    const safeOrbitShielded = isBlockedBySafeOrbitProtection({
                        state: protectionState,
                        attackerUuid: shooterId,
                        victimUuid: uuid,
                        victimPort,
                        victimWasProtected,
                        victimTier,
                        nowMs: time.time,
                        victimIsHuman: Boolean(victimPlayer),
                        opts: factionOpts,
                    });
                    const damageBlocked = safeOrbitShielded
                        || isBlockedByArenaProtection(shooterTier, victimWasProtected);

                    // Always evaluate & fire port defense BEFORE blocking damage (unless attacker
                    // is already dying, so we never shoot corpses or overwrite kill attribution!).
                    let portDefenseNoticeEmitted = false;
                    if (victimMov) {
                        const applyDefenseAgainst = (
                            offenderUuid: string,
                            offenderEnt: Entity | undefined,
                            pairAttackerUuid?: string,
                        ): boolean => {
                            if (!offenderEnt) return false;
                            const outcome = evaluatePortDefenseOnShipAttack(
                                protectionState,
                                offenderUuid,
                                uuid,
                                victimMov.position.x,
                                victimMov.position.y,
                                victimWasProtected || safeOrbitShielded,
                                time.time,
                                protectionState.inhabitedPorts,
                                pairAttackerUuid
                                    ? { ...factionOpts, pairAttackerUuid }
                                    : factionOpts,
                            );
                            const offenderMov = offenderEnt.components.get(MovementStateComponent);
                            applyPortDefenseResponseToWorld(
                                protectionState,
                                outcome,
                                offenderUuid,
                                offenderEnt,
                                time.time,
                                offenderMov?.position,
                                {
                                    onZeroArmor: ({ offenderUuid: hitUuid, planetId }) => {
                                        offenderEnt.components.set(LastAttackerComponent, `port:${planetId}`);
                                        emit(ZeroArmorEvent, time, [hitUuid]);
                                    },
                                    onAppliedDamage: ({ offenderUuid: hitUuid, planetId, shield: sDmg, armor: aDmg }) => {
                                        emitNow(AppliedDamageEvent, {
                                            shield: sDmg,
                                            armor: aDmg,
                                            damager: `port:${planetId}`,
                                            fromExplosion: false,
                                        }, [hitUuid]);
                                    },
                                },
                                offenderEnt.components.get(CombatAuthorityComponent),
                            );
                            return outcome.kind !== 'none';
                        };

                        const directAttackerPairUuid = directShooter && directShooter.uuid !== shooterId
                            ? directShooter.uuid
                            : undefined;
                        if (!shooterDead) {
                            portDefenseNoticeEmitted = applyDefenseAgainst(
                                shooterId,
                                shooterEnt,
                                directAttackerPairUuid,
                            );
                        }
                        // When a hired escort or bay fighter fires inside a planet's
                        // no-fighting zone, EMP-jam and return defense fire directly at
                        // the offending escort/fighter itself as well as its owner.
                        if (
                            directShooter
                            && directShooter.uuid !== shooterId
                            && directShooter.uuid !== uuid
                            && !directShooterDead
                        ) {
                            applyDefenseAgainst(directShooter.uuid, directShooter.entity, shooterId);
                        }
                    }
                    if (damageBlocked) {
                        if (shooterPlayer && shooterEnt && !portDefenseNoticeEmitted) {
                            const noticeText = safeOrbitShielded
                                ? 'SAFE ORBIT: Protected starter ship cannot be damaged in port orbit.'
                                : 'NEWBIE PROTECTION: Cannot damage protected starter Shuttle.';
                            const prevNotice = shooterEnt.components.get(BoardingNoticeComponent)?.text;
                            if (prevNotice !== noticeText) {
                                shooterEnt.components.set(BoardingNoticeComponent, { text: noticeText });
                            }
                        }
                        return;
                    }
                }
            }
            const alreadyLethalWithAttacker = Boolean(
                armor
                && armor.current <= 0
                && !entity.components.has(DisableOnZeroArmorComponent)
                && entity.components.has(LastAttackerComponent),
            );
            if (shooterId && shooterId !== uuid && !(fromExplosion && shooterDead) && !alreadyLethalWithAttacker) {
                entity.components.set(LastAttackerComponent, shooterId);
            }
        }
        if ((isProjectile || !isShip) && !hasShield) {
            // Unshielded targets (projectiles and asteroids) absorb part of the
            // weapon's shield energy into armor damage so energy blasters
            // can mine rocks as well as swat missiles.
            let shooterEnt: Entity | undefined;
            let effectiveAsteroidMiner = Boolean(asteroidMiner);
            if (!isProjectile && !isShip && damager) {
                const damagerEnt = entities.get(damager);
                if (!effectiveAsteroidMiner) {
                    effectiveAsteroidMiner = Boolean(
                        damagerEnt?.components.get(ProjectileDataComponent)?.asteroidMiner,
                    );
                }
                const shooterId = damagerEnt?.components.get(SourceComponent)
                    ?? damagerEnt?.components.get(OwnerComponent)?.owner
                    ?? parseLoggedShotEntityId(damager)?.source
                    ?? damager;
                shooterEnt = entities.get(shooterId);
            }
            damage = {
                ...damage,
                armor: computeUnshieldedTargetArmorDamage(damage, {
                    isProjectile: Boolean(isProjectile),
                    isShip,
                    shooter: shooterEnt,
                    asteroidMiner: effectiveAsteroidMiner,
                }),
            };
        }

        if (damage.ionization !== 0 && ionization) {
            ionization.current += damage.ionization * scale;
            if (ionizationColor) {
                ionizationColor.color = damage.ionizationColor;
            }
        }

        let appliedShield = 0;
        let appliedArmor = 0;
        let armorScale = scale;
        const scaledKnockback = damage.knockback * scale;
        if (shield && !damage.passThroughShield) {
            const previousShield = Math.max(0, shield.current);
            const shieldDmg = damage.shield * scale;
            shield.current -= shieldDmg;
            appliedShield = previousShield - Math.max(0, shield.current);
            if (shield.current > 0) {
                if (platform === 'node') {
                    recordServerDamageTelemetry(
                        systemId,
                        isShip,
                        !isShip && !isProjectile,
                        appliedShield,
                        0,
                        telemetry,
                    );
                }
                emitNow(AppliedDamageEvent, {
                    shield: appliedShield,
                    armor: 0,
                    damager,
                    fromExplosion,
                    ...(scaledKnockback !== 0 ? { knockback: scaledKnockback } : {}),
                }, [uuid]);
                return;
            }
            if (fromExplosion && previousShield > 0 && shieldDmg > 0) {
                const overflowFraction = Math.min(
                    1,
                    Math.max(0, (shieldDmg - previousShield) / shieldDmg),
                );
                armorScale = scale * overflowFraction;
            }
        }
        if (
            platform === 'node'
            && entity.components.has(AsteroidComponent)
            && (!armor || armor.current > 0)
        ) {
            const damagerEnt = damager ? entities.get(damager) : undefined;
            const targetMov = entity.components.get(MovementStateComponent);
            const damagerMov = damagerEnt?.components.get(MovementStateComponent);
            const isBlast = Boolean(damagerEnt?.components.has(BlastDamageComponent));
            const isDamagerProjectile = Boolean(damagerEnt?.components.has(ProjectileComponent));
            const hitDir = targetMov && damagerMov
                ? computeHitDirection(
                    targetMov.position,
                    damagerMov,
                    Boolean(fromExplosion || isBlast),
                    isDamagerProjectile,
                )
                : undefined;
            entity.components.set(LastAsteroidImpactComponent, {
                impact: scaledKnockback,
                damage: Math.max(0, damage.armor * armorScale),
                dirX: hitDir?.x ?? 0,
                dirY: hitDir?.y ?? 0,
                fromExplosion: Boolean(fromExplosion || isBlast),
            });
        }
        if (armor) {
            const previousArmor = armor.current;
            armor.current = Math.max(0, armor.current - damage.armor * armorScale);
            appliedArmor = previousArmor - armor.current;
            if (armor.current === 0) {
                emit(ZeroArmorEvent, time, [uuid]);
            }
        }
        if (platform === 'node') {
            recordServerDamageTelemetry(
                systemId,
                isShip,
                !isShip && !isProjectile,
                appliedShield,
                appliedArmor,
                telemetry,
            );
        }
        emitNow(AppliedDamageEvent, {
            shield: appliedShield,
            armor: appliedArmor,
            damager,
            fromExplosion,
            ...(scaledKnockback !== 0 ? { knockback: scaledKnockback } : {}),
        }, [uuid]);
    }
});

export const ExplodingComponent =
    new Component<number>('ShipExplodingComponent');
replicationPolicies.register(ExplodingComponent, {
    codec: t.number,
    authority: 'server',
});
const ShipZeroArmorSystem = new System({
    name: 'ShipZeroArmorSystem',
    args: [ShipDataComponent, ZeroArmorEvent, GetEntity,
        Optional(DisableOnZeroArmorComponent),
        PlatformResource] as const,
    events: [ZeroArmorEvent],
    step(ship, zeroArmorTime, {components}, disableInstead, platform) {
        if (platform !== 'node') {
            return;
        }
        components.set(DestructionStartedComponent, true);
        if (disableInstead) {
            components.set(DisabledComponent, true);
            return;
        }
        if (components.has(ExplodingComponent)) {
            return;
        }
        // TODO: Normalize all times to ms
        const deathTime = ship.deathDelay * 1000 + zeroArmorTime.time;
        components.set(ExplodingComponent, deathTime);
    }
});

const ExplodingFinishedSystem = new System({
    name: 'ExplodingFinishedSystem',
    args: [TimeResource, ExplodingComponent, GetEntity, UUID, Emit,
        PlatformResource] as const,
    step(time, endExplosionTime, entity, uuid, emit, platform) {
        if (platform !== 'node') {
            return;
        }
        if (endExplosionTime < time.time) {
            entity.components.delete(ExplodingComponent);
            emit(DeathEvent, time, [uuid]);
        }
    }
});

/**
 * A heavy ship's death blast has to be authored where damage is resolved. It
 * used to be created by the display plugin, which meant it existed only in the
 * browser and, now that damage is server-authoritative, would have hurt nobody.
 */
const ShipDeathBlastSystem = new System({
    name: 'ShipDeathBlastSystem',
    events: [DeathEvent],
    args: [ShipDataComponent, MovementStateComponent, Entities, UUID,
        PlatformResource, EmitNow] as const,
    step(ship, movement, entities, uuid, platform, emitNow) {
        if (platform !== 'node') {
            return;
        }
        // Apply radial shockwave damage to nearby Player and NPC ships, scaled
        // by the exploding ship's mass and armor (e.g. Leviathan/Carrier vs fighter).
        const shockwave = isNovaResourceId(ship.id) && (ship.physics?.armor ?? 0) > 0
            ? computeShipDeathShockwave(ship)
            : undefined;
        if (shockwave) {
            for (const [otherUuid, otherEntity] of entities) {
                if (
                    otherUuid === uuid
                    || !otherEntity.components.has(ShipComponent)
                    || otherEntity.components.has(DestructionStartedComponent)
                    || otherEntity.components.has(PlayerDeathComponent)
                ) {
                    continue;
                }
                const vulnerability = otherEntity.components.get(CollisionVulnerabilityComponent);
                if (vulnerability && !vulnerability.vulnerableTo.has('normal')) {
                    continue;
                }
                if (otherEntity.components.get(JumpStateComponent)?.phase === 'departing') {
                    continue;
                }
                const otherMov = otherEntity.components.get(MovementStateComponent);
                if (!otherMov) {
                    continue;
                }
                const dx = otherMov.position.x - movement.position.x;
                const dy = otherMov.position.y - movement.position.y;
                const maxRange = shockwave.radius + 24;
                const distSq = dx * dx + dy * dy;
                if (distSq > maxRange * maxRange) {
                    continue;
                }
                const effectiveDist = Math.max(0, Math.sqrt(distSq) - 24);
                const falloff = Math.max(
                    0.25,
                    1 - 0.75 * (effectiveDist / shockwave.radius),
                );
                emitNow(DamagedEvent, {
                    damage: {
                        shield: Math.round(shockwave.shieldDamage * falloff),
                        armor: Math.round(shockwave.armorDamage * falloff),
                        ionization: 0,
                        ionizationColor: 0,
                        passThroughShield: 0,
                        knockback: Math.round(shockwave.knockback * falloff),
                    },
                    damager: uuid,
                    fromExplosion: true,
                }, [otherUuid]);
            }
            return;
        }
        // Fallback for non-nova / synthetic ships without a calibrated shockwave.
        const blast = makeShipExplosionBlast(ship, movement.position, uuid);
        if (blast) {
            entities.set(v4(), blast);
        }
    }
});

const MovementQuery = new Query([
    MovementStateComponent,
    Optional(BlastDamageComponent),
    Optional(ProjectileComponent),
] as const);
function authorsMovementState(
    platform: Platform,
    owner: string | undefined,
    isRemotePresentation: boolean,
): boolean {
    if (isRemotePresentation) {
        return false;
    }
    if (owner === undefined) {
        return true;
    }
    if (platform === 'node') {
        return owner === 'server';
    }
    // Owning clients keep knockback. Observer copies are skipped above.
    return owner !== 'server';
}

const KnockbackSystem = new System({
    name: 'KnockbackSystem',
    events: [AppliedDamageEvent],
    args: [AppliedDamageEvent, MovementStateComponent, MovementPhysicsComponent,
        Optional(ShipPhysicsComponent), RunQuery,
        Optional(MultiplayerData), PlatformResource,
        Optional(RemoteMovementPresentationComponent),
        Optional(TimeResource), GetEntity,
        Optional(AsteroidComponent), Optional(AsteroidDataComponent),
        Optional(HitboxHullComponent)] as const,
    step({ knockback, damager, fromExplosion }, movementState, _movementPhysics,
        shipPhysics, runQuery, multiplayer, platform, presentation, time, entity,
        asteroid, asteroidData, hitboxHull) {
        if (!knockback) {
            return;
        }
        if (
            entity.components.has(PlayerDeathComponent)
            || entity.components.has(DestructionStartedComponent)
        ) {
            return;
        }
        const serverForPlayer = platform === 'node' && multiplayer !== undefined
            && multiplayer.owner !== 'server' && presentation === undefined;
        if (!serverForPlayer && !authorsMovementState(
            platform, multiplayer?.owner, presentation !== undefined)) {
            return;
        }
        const val = runQuery(MovementQuery, damager);
        if (!val[0]) {
            return;
        }
        const [otherMovement, isBlast, otherProjectile] = val[0];

        let targetMass = 1;
        let maxDeltaV = Infinity;
        if (asteroid) {
            targetMass = computeAsteroidMass(asteroid, asteroidData, hitboxHull);
            maxDeltaV = asteroid.isComet ? 10 : asteroid.isSwarm ? 18 : 26;
        } else if (shipPhysics) {
            targetMass = shipPhysics.mass || 1;
        }

        let magnitude = knockback / targetMass * 5;
        if (!Number.isFinite(magnitude) || magnitude === 0) {
            return;
        }
        if (Number.isFinite(maxDeltaV) && Math.abs(magnitude) > maxDeltaV) {
            magnitude = Math.sign(magnitude) * maxDeltaV;
        }
        const hitDir = computeHitDirection(
            movementState.position,
            otherMovement,
            Boolean(isBlast || fromExplosion),
            Boolean(otherProjectile),
        );
        if (!hitDir) {
            return;
        }
        const impX = hitDir.x * magnitude;
        const impY = hitDir.y * magnitude;
        if (!Number.isFinite(impX) || !Number.isFinite(impY)
            || (impX === 0 && impY === 0)) {
            return;
        }
        if (platform === 'node' && multiplayer && multiplayer.owner !== 'server'
            && entity && time) {
            // Hits on player ships are resolved only here. Deliver the
            // knockback through the owner-reconciled impulse channel, since
            // the owner authors its own movement.
            authorExternalImpulse(entity, movementState, multiplayer.owner,
                time.time, impX, impY);
            return;
        }
        movementState.velocity = new Vector(
            movementState.velocity.x + impX,
            movementState.velocity.y + impY,
        );
    }
});

// TODO: Put statuses of ship all in the same variable and make it
// easy to reset?
function resolvePlayerDeath(
    movement: MovementState,
    time: number,
    entity: Entity,
    entityUuid: string,
    ship: ShipData | undefined,
    outfits: OutfitsState | undefined,
    playerState: PlayerState | undefined,
    world: World,
    platform: 'node' | 'browser',
): void {
    {
        if (platform !== 'node'
            || entity.components.has(PlayerDeathComponent)) {
            return;
        }
        movement.velocity = new Vector(0, 0);
        movement.accelerating = 0;
        movement.turning = 0;
        movement.turnTo = null;
        cancelJumpFlight(entity, movement);

        const explosion = ship?.finalExplosion
            ? world.resources.get(GameDataResource)
                ?.data.Explosion.getCached(ship.finalExplosion)
            : undefined;
        const visualDuration = explosionVisualDurationMs(explosion);
        const gameData = world.resources.get(GameDataResource);
        const conquest = isArenaMode(playerState);
        const authority = entity.components.get(CombatAuthorityComponent);
        const escapePodSource = conquest && authority
            ? (authority.retired
                ? undefined
                : new Map(
                    [...authority.installedOutfits.entries()]
                        .map(([id, count]) => [id, { count }] as const),
                ))
            : outfits;
        const escapePodOutfitId = escapePodSource && gameData
            ? findEscapePodOutfit(
                escapePodSource,
                id => gameData.data.Outfit.getCached(id),
            )
            : undefined;
        const outcome = conquest
            ? 'escaped' as const
            : outfits
                ? escapePodOutfitId ? 'escaped' as const : 'killed' as const
                : undefined;
        if (escapePodOutfitId || conquest) {
            // Start fetching the replacement hull (1-tier downgrade when insured in Arena,
            // basic Shuttle otherwise) and its stock outfits during the explosion so the
            // synchronous respawn step never stalls on an uncached outfit.
            const recoveryHullIds = new Set<string>([BASIC_ESCAPE_POD_SHIP_ID]);
            if (conquest && escapePodOutfitId) {
                recoveryHullIds.add(
                    resolveArenaEscapePodTierDropShipId(ship?.id ?? playerState?.shipId),
                );
            }
            for (const hullId of recoveryHullIds) {
                void gameData?.data.Ship.get(hullId)
                    .then(recoveryHull => Promise.all(
                        Object.keys(recoveryHull?.outfits ?? {}).map(outfitId =>
                            gameData.data.Outfit.get(outfitId).catch(() => undefined),
                        ),
                    ))
                    .catch(error => console.warn(
                        'Could not load the escape-pod recovery hull', error));
            }
        }
        const escapeMessage = outcome === 'escaped'
            ? (conquest
                ? arenaEscapePodMessage(Boolean(escapePodOutfitId), isFfaMegaMode(playerState))
                : ESCAPE_POD_RETAIL_MESSAGE)
            : undefined;
        const deathState: PlayerDeathState = {
            wreckPosition: [movement.position.x, movement.position.y],
            visualFallbackAt: time + visualDuration
                + PLAYER_DEATH_VISUAL_FALLBACK_GRACE_MS,
            // Old snapshots and lightweight test entities can predate outfit
            // inventory. Preserve their former respawn behavior; a real
            // player ship always has an explicit (possibly empty) inventory.
            ...(outcome ? { outcome } : {}),
            ...(escapeMessage ? { message: escapeMessage } : {}),
            ...(escapePodOutfitId ? { escapePodOutfitId } : {}),
        };
        if (playerState && outcome) {
            recordPlayerDeath(playerState, outcome, Date.now());
        }
        // Authoritative worlds do not install the Pixi completion system, so
        // derive stable message and respawn timing from the same visual data.
        completePlayerDestruction(deathState, time + visualDuration);
        entity.components.set(PlayerDeathComponent, deathState);
        // Surviving hired/owned escorts immediately break off combat and burn
        // for the nearest safe hub — if enemies destroy them on the way, they're gone.
        initiateEscortRetreatForOwner(
            entityUuid,
            entity,
            world.entities,
            world.resources.get(ArenaProtectionStateResource),
            world.resources.get(EscortRetreatAuthoritiesResource),
            time,
        );
        const deathProtState = world.resources.get(ArenaProtectionStateResource);
        clearEntityPortHostility(deathProtState, entityUuid);
        if (entity.uuid !== entityUuid) {
            clearEntityPortHostility(deathProtState, entity.uuid);
        }
        if (authority && !authority.retired) {
            authority.clearPortHostility();
        }
        clearEntityHostility(
            world.entities,
            world.resources.get(ProvocationResource),
            entityUuid,
        );
    }
}

export const PlayerDeathSystem = new System({
    name: 'PlayerDeathSystem',
    args: [MovementStateComponent, DeathEvent, GetEntity, UUID,
           Optional(PlayerStateComponent),
           Optional(ShipDataComponent), Optional(OutfitsStateComponent),
           GetWorld, PlatformResource] as const,
    events: [DeathEvent],
    step(movement, { time }, entity, uuid, playerState,
        ship, outfits, world, platform) {
        if (!entity.components.has(PlayerShipSelector) && playerState === undefined) {
            return;
        }
        resolvePlayerDeath(movement, time, entity, uuid, ship, outfits, playerState,
            world, platform);
    }
});

const PlayerDestructionCompleteSystem = new System({
    name: 'PlayerDestructionCompleteSystem',
    events: [PlayerDestructionCompleteEvent],
    args: [PlayerDestructionCompleteEvent, PlayerDeathComponent,
        PlatformResource] as const,
    step({ time }, death, platform) {
        if (platform !== 'node') {
            return;
        }
        completePlayerDestruction(death, time);
    },
});

const PlayerDestructionFallbackSystem = new System({
    name: 'PlayerDestructionFallbackSystem',
    args: [TimeResource, PlayerDeathComponent,
        PlatformResource] as const,
    step(time, death, platform) {
        if (platform !== 'node') {
            return;
        }
        if (death.messageAt === undefined
            && time.time >= death.visualFallbackAt) {
            completePlayerDestruction(death, time.time);
        }
    },
});

function resolvePlayerRespawn(
    time: Time,
    death: PlayerDeathState,
    shield: Stat | undefined,
    armor: Stat | undefined,
    ionization: Stat | undefined,
    playerState: PlayerState | undefined,
    movement: MovementState,
    entity: Entity,
    entities: EntityMap,
    uuid: string,
    emit: EmitFunction,
    shipType: { id: string } | undefined,
    world: World,
    platform: 'node' | 'browser',
): void {
    {
        if (platform !== 'node') {
            return;
        }
        if (death.respawnAt === undefined || time.time < death.respawnAt) {
            movement.position = new Position(...death.wreckPosition);
            movement.velocity = new Vector(0, 0);
            return;
        }
        if (death.outcome === 'escaped') {
            const conquest = isArenaMode(playerState);
            const currentOutfits = entity.components.get(OutfitsStateComponent);
            const authority = entity.components.get(CombatAuthorityComponent);
            const gameData = world.resources.get(GameDataResource);
            // In Arena modes, an installed Escape Pod consumes 1 pod and drops
            // the pilot 1 hull tier down their faction line (stock outfits,
            // credits & permanent Vell-os licenses preserved) instead of wiping
            // all the way back to a Tier 0 Shuttle.
            const insuredTierDrop = Boolean(
                conquest
                && death.escapePodOutfitId
                && (currentOutfits || (authority && !authority.retired)),
            );
            const targetHullId = insuredTierDrop
                ? resolveArenaEscapePodTierDropShipId(shipType?.id ?? playerState?.shipId)
                : BASIC_ESCAPE_POD_SHIP_ID;
            let recoveryHull = gameData?.data.Ship.getCached(targetHullId);
            if (!recoveryHull && targetHullId !== BASIC_ESCAPE_POD_SHIP_ID) {
                if (time.time >= death.respawnAt + 1_500) {
                    recoveryHull = gameData?.data.Ship.getCached(BASIC_ESCAPE_POD_SHIP_ID);
                } else {
                    void gameData?.data.Ship.get(targetHullId).catch(() => {});
                }
            }
            if (!gameData || !recoveryHull || !playerState || !shipType) {
                if (gameData && !recoveryHull) {
                    void gameData.data.Ship.get(targetHullId).catch(() => {});
                }
                movement.position = new Position(...death.wreckPosition);
                movement.velocity = new Vector(0, 0);
                return;
            }
            const missingOutfitIds: string[] = [];
            const defaultOutfits = Object.entries(recoveryHull.outfits)
                .map(([id, count]) => {
                    const outfit = gameData.data.Outfit.getCached(id);
                    if (!outfit) {
                        missingOutfitIds.push(id);
                        return undefined;
                    }
                    return [outfit, count] as const;
                });
            if (missingOutfitIds.length > 0) {
                for (const missingId of missingOutfitIds) {
                    void gameData.data.Outfit.get(missingId).catch(() => {});
                }
                movement.position = new Position(...death.wreckPosition);
                movement.velocity = new Vector(0, 0);
                return;
            }

            const carriedLicenses: Array<[string, { count: number }]> = conquest
                ? (authority
                    ? (authority.retired
                        ? []
                        : [...authority.installedOutfits.entries()]
                            .filter(([id, count]) => isVellosPersistentLicenseId(id) && count > 0)
                            .map(([id, count]) => [id, { count }] as [string, { count: number }]))
                    : (currentOutfits
                        ? [...currentOutfits.entries()]
                            .filter(([id, val]) => isVellosPersistentLicenseId(id) && val.count > 0)
                        : []))
                : [];
            const resolvedDefaultOutfits = defaultOutfits as Array<NonNullable<
                (typeof defaultOutfits)[number]
            >>;
            const physics = applyOutfitPhysics(
                recoveryHull.physics,
                resolvedDefaultOutfits,
            );
            const recoveryFuelCap = Math.max(
                effectiveFuelCapacity(recoveryHull, physics, recoveryHull.id),
                computeOutfitFuelCapacity(recoveryHull, resolvedDefaultOutfits, {
                    fallbackShipId: recoveryHull.id,
                }),
            );
            const recovery = recoverPilotAfterEscapePod(
                playerState, recoveryHull);
            recovery.playerState.fuel = recoveryFuelCap;
            const fleetCap = computeFleetCargoCapacitySync(
                recoveryHull,
                Object.entries(recoveryHull.outfits),
                playerState.escorts,
                id => gameData.data.Outfit.getCached?.(id),
                id => {
                    const cached = gameData.data.Ship.getCached?.(id);
                    if (!cached) {
                        void gameData.data.Ship.get(id).catch(() => {});
                    }
                    return cached;
                },
            );
            recovery.playerState.cargoCapacity = fleetCap.total;
            for (const [id, val] of carriedLicenses) {
                recovery.outfits.set(id, { count: val.count });
            }
            playerState.shipId = recovery.playerState.shipId;
            playerState.cargoCapacity =
                recovery.playerState.cargoCapacity;
            playerState.holds = recovery.playerState.holds;
            playerState.fuel = recovery.playerState.fuel;
            playerState.activeMissions =
                recovery.playerState.activeMissions;
            if (authority && !authority.retired) {
                authority.replaceHull(recoveryHull, recovery.playerState, recoveryFuelCap);
            }
            const owner = entity.components.get(MultiplayerData)?.owner;
            if (owner && owner !== 'server') {
                noteServerHolds(
                    owner,
                    playerState.holds,
                    world.resources.get(ServerReconciliationResource),
                    authority,
                );
            }

            markShipOutfitsHull(entity, recovery.playerState.shipId);
            entity.components.set(ShipComponent, {
                id: recovery.playerState.shipId,
            });
            entity.components.set(ShipDataComponent, recoveryHull);
            entity.components.set(
                OutfitsStateComponent, recovery.outfits);
            entity.components.set(ShipPhysicsComponent, physics);
            entity.components.set(ShieldComponent, new Stat({
                current: physics.shield,
                max: physics.shield,
                min: 0,
                recharge: physics.shieldRecharge,
            }));
            entity.components.set(ArmorComponent, new Stat({
                current: physics.armor,
                max: physics.armor,
                min: 0,
                recharge: physics.armorRecharge,
            }));
            entity.components.set(IonizationComponent, new Stat({
                current: 0,
                max: physics.ionization,
                min: 0,
                recharge: -physics.deionize,
            }));
        }
        let position: [number, number] =
            playerState?.lastLandedPosition ?? [0, 0];
        if (
            isFfaMegaMode(playerState)
            && Math.hypot(position[0], position[1]) < MEGA_STAR_KEEPOUT_RADIUS
        ) {
            position = megaSystemPlanetOrbitPosition(0);
        }
        const from = playerState?.currentSystem;
        let to = playerState?.lastLandedSystem;
        // The stellar may have been landed on in a copy of the system that
        // the story has since replaced; respawn in the copy that exists now.
        const variants = variantIndexForCatalog(
            world.resources.get(GameDataResource)?.data.System);
        if (to && playerState && variants) {
            to = variants.visibleVariant(to, playerState.missionBits);
            playerState.lastLandedSystem = to;
        }
        if (playerState && to) {
            playerState.currentSystem = to;
        }
        const relocating = Boolean(from && to && from !== to);
        cancelJumpFlight(entity, movement);
        if (relocating) {
            movement.position = new Position(...position);
            movement.velocity = new Vector(0, 0);
            movement.accelerating = 0;
            movement.turning = 0;
            movement.turnBack = false;
            movement.turnTo = null;
            delete movement.targetSpeed;
        } else {
            const owner = entity.components.get(MultiplayerData)?.owner;
            authorServerTeleport(
                entity,
                movement,
                owner,
                time.time,
                position[0],
                position[1],
            );
        }
        if (shield) {
            shield.current = shield.max;
        }
        if (armor) {
            armor.current = armor.max;
        }
        if (ionization) {
            ionization.current = 0;
        }
        const respawnAuthority = entity.components.get(CombatAuthorityComponent);
        if (respawnAuthority && !respawnAuthority.retired) {
            respawnAuthority.clearLandingState();
            respawnAuthority.clearPortHostility();
            respawnAuthority.clearPendingHealthProjection();
            respawnAuthority.bayResetEpoch++;
            const liveShield = entity.components.get(ShieldComponent);
            const liveArmor = entity.components.get(ArmorComponent);
            const liveIon = entity.components.get(IonizationComponent);
            if (liveShield) {
                respawnAuthority.shield = liveShield.max;
                respawnAuthority.maxShield = liveShield.max;
            } else {
                delete respawnAuthority.shield;
                respawnAuthority.maxShield = undefined;
            }
            if (liveArmor) {
                respawnAuthority.armor = liveArmor.max;
                respawnAuthority.maxArmor = liveArmor.max;
            } else {
                delete respawnAuthority.armor;
                respawnAuthority.maxArmor = undefined;
            }
            respawnAuthority.ionization = 0;
            if (liveIon) {
                respawnAuthority.maxIonization = liveIon.max;
            } else {
                respawnAuthority.maxIonization = undefined;
            }
        }
        entity.components.delete(DisabledComponent);
        entity.components.delete(DestructionStartedComponent);
        entity.components.delete(PlayerDeathComponent);
        entity.components.delete(LastAttackerComponent);
        if (isArenaMode(playerState)) {
            markArenaShipSpawned(
                world.resources.get(ArenaProtectionStateResource),
                uuid,
                time.time,
                respawnAuthority && !respawnAuthority.retired
                    ? respawnAuthority.portHostilityResetEpoch
                    : undefined,
            );
            if (playerState?.legalRecords) {
                for (const key of ['nova:128', '128', 'nova:129', '129']) {
                    if ((playerState.legalRecords[key] ?? 0) < 0) {
                        playerState.legalRecords[key] = 0;
                    }
                }
            }
            const matchController = world.resources.get(ConquestMatchControllerResource);
            if (matchController && playerState) {
                const owner = entity.components.get(MultiplayerData)?.owner;
                const playerStore = world.resources.get(PlayerStoreResource);
                const token = owner && owner !== 'server'
                    ? playerStore?.getTokenForPeer(owner)
                    : undefined;
                const pilotId = (token && playerStore?.getPublicPilotId?.(token))
                    || (owner && owner !== 'server' ? owner : uuid);
                const respawnShipId = entity.components.get(ShipComponent)?.id ?? playerState.shipId;
                const faction = isConquestMode(playerState)
                    ? conquestFactionFromGovt(playerConquestFaction(playerState, respawnShipId))
                    : 'federation';
                matchController.syncPilotShip({
                    id: pilotId,
                    name: playerState.pilotName || 'Captain',
                    faction,
                    tier: estimateHullCombatTier(respawnShipId),
                    shipId: respawnShipId,
                    systemId: playerState.currentSystem ?? world.resources.get(SystemIdResource) ?? 'nova:130',
                    isBot: false,
                    now: time.time,
                });
            }
        }
        clearEntityHostility(
            entities,
            world.resources.get(ProvocationResource),
            uuid,
        );
        if (relocating && from && to) {
            entities.delete(uuid);
            emit(RespawnRelocationEvent, {
                cause: 'respawn' as const,
                entity,
                uuid,
                from,
                to,
            });
        }
    }
}

const RESPAWN_ARGS = [
    TimeResource,
    PlayerDeathComponent,
    Optional(ShieldComponent),
    Optional(ArmorComponent),
    Optional(IonizationComponent),
    Optional(PlayerStateComponent),
    MovementStateComponent,
    GetEntity,
    Entities,
    UUID,
    Emit,
] as const;

const PlayerRespawnSystem = new System({
    name: 'PlayerRespawnSystem',
    after: [MovementSystem],
    before: [MultiplayerPhase],
    args: [...RESPAWN_ARGS, Optional(ShipComponent),
        GetWorld, PlatformResource] as const,
    step(time, death, shield, armor, ionization, playerState, movement,
        entity, entities, uuid, emit, shipType, world, platform) {
        if (!entity.components.has(PlayerShipSelector) && playerState === undefined) {
            return;
        }
        resolvePlayerRespawn(time, death, shield, armor, ionization, playerState,
            movement, entity, entities, uuid, emit, shipType, world, platform);
    },
});

export const DeathPlugin: Plugin = {
    name: 'DeathPlugin',
    build(world) {
        if (!world.resources.has(PlatformResource)) {
            world.addPlugin(PlatformPlugin);
        }
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(DisabledComponent);
        world.addComponent(DestructionStartedComponent);
        deltaMaker.addComponent(DisabledComponent, {
            componentType: t.boolean,
        });
        deltaMaker.addComponent(DestructionStartedComponent, {
            componentType: t.boolean,
        });
        // A replication policy alone does not make a component serialisable.
        // Without this the receiving world logged "Missing component
        // ShipExplodingComponent" and dropped every update about it.
        world.addComponent(ExplodingComponent);
        deltaMaker.addComponent(ExplodingComponent, {
            componentType: t.number,
        });
        world.addComponent(PlayerDeathComponent);
        deltaMaker.addComponent(PlayerDeathComponent, {
            componentType: PlayerDeathStateCodec,
        });
        // Knockback and same-system respawn teleports on player ships travel
        // through server-authored movement channels.
        world.addPlugin(ExternalImpulsePlugin);
        world.addPlugin(ServerTeleportPlugin);
        world.addSystem(DamageSystem);
        world.addSystem(KnockbackSystem);
        world.addSystem(PlayerDeathSystem);
        world.addSystem(PlayerDestructionCompleteSystem);
        world.addSystem(PlayerDestructionFallbackSystem);
        world.addSystem(ShipZeroArmorSystem);
        world.addSystem(ExplodingFinishedSystem);
        world.addSystem(ShipDeathBlastSystem);
        world.addSystem(PlayerRespawnSystem);
    },
    async remove(world) {
        world.removeSystem(DamageSystem);
        world.removeSystem(KnockbackSystem);
        world.removeSystem(PlayerDeathSystem);
        world.removeSystem(PlayerDestructionCompleteSystem);
        world.removeSystem(PlayerDestructionFallbackSystem);
        world.removeSystem(ShipZeroArmorSystem);
        world.removeSystem(ExplodingFinishedSystem);
        world.removeSystem(ShipDeathBlastSystem);
        world.removeSystem(PlayerRespawnSystem);
        await world.removePlugin(ServerTeleportPlugin);
    }
}
