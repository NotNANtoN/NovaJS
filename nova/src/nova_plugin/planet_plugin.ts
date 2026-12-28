import * as t from 'io-ts';
import { PlanetData } from "novadatainterface/PlanetData";
import { Emit, EmitNow, Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { EcsEvent } from 'nova_ecs/events';
import { Plugin } from 'nova_ecs/plugin';
import { Optional } from 'nova_ecs/optional';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementState, MovementStateComponent, MovementSystem } from 'nova_ecs/plugins/movement_plugin';
import {
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Provide } from 'nova_ecs/provide';
import { ProvideAsync } from "nova_ecs/provide_async";
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { AnimationComponent } from './animation_plugin';
import {
    ArenaProtectionComponent,
    isPlanetHostileToStatus,
    portHostileRemainingSec,
} from './arena_protection_component';
import { BoardingNoticeComponent } from './boarding_notice';
import { ConquestBotComponent, getOrCreateConquestBotBrain, isArenaMode } from './conquest_config';
import { ControlStateEvent } from './control_state_event';
import { AppliedDamageEvent } from './damage_events';
import { DisabledComponent } from './disabled_plugin';
import { isVellosHullId } from './fuel';
import { GameDataResource } from './game_data_resource';
import { JumpStateComponent } from './jump_plugin';
import {
    BOT_LANDING_DAMAGE_BACKOFF_MS,
    BOT_LANDING_DESCENT_DURATION_MS,
    computeLandingVisuals,
    easeInOutCubic,
    easeInOutQuad,
    easeOutCubic,
    LANDING_ASCENT_DURATION_MS,
    LANDING_DESCENT_DURATION_MS,
    LANDING_MIN_ALPHA,
    LANDING_MIN_SCALE,
    LandingPhase,
    LandingPhaseCodec,
    LandingState,
    LandingStateCodec,
    LandingStateComponent,
    TAKEOFF_START_ALPHA,
    TAKEOFF_START_SCALE,
    VELLOS_LANDING_DESCENT_DURATION_MS,
} from './landing_state';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { ShipComponent } from './ship_plugin';
import { SELECT_STELLAR_SOUND_ID, SoundEvent } from './sound_event';
import { Target } from './target_component';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { ControlAction } from './controls';
import { SystemIdResource } from './system_id_resource';
import { PlayerStateComponent } from './player_state';
import { applyMegaHubPlanetOverrides } from './mega_system_hubs';
import { isFfaMegaRealmMode, RealmModeResource } from './realm';
import { isStellarTargetable, targetableStellars } from './stellar_visibility';
import { WeaponsStateComponent } from './weapons_state';

export {
    BOT_LANDING_DAMAGE_BACKOFF_MS,
    BOT_LANDING_DESCENT_DURATION_MS,
    computeLandingVisuals,
    easeInOutCubic,
    easeInOutQuad,
    easeOutCubic,
    LANDING_ASCENT_DURATION_MS,
    LANDING_DESCENT_DURATION_MS,
    LANDING_MIN_ALPHA,
    LANDING_MIN_SCALE,
    LandingPhaseCodec,
    LandingStateCodec,
    LandingStateComponent,
    TAKEOFF_START_ALPHA,
    TAKEOFF_START_SCALE,
    VELLOS_LANDING_DESCENT_DURATION_MS,
};
export type { LandingPhase, LandingState };

export const PlanetType = t.intersection([
    t.type({
        id: t.string, // Not a UUID. A nova id.
    }),
    // Optional for wire compatibility with older peers which only sent id.
    t.partial({
        name: t.string,
        flags: t.number,
        flags2: t.number,
        techLevel: t.number,
        specialTech: t.array(t.number),
        canLand: t.boolean,
        inhabited: t.boolean,
        /** spöb Strength; > 0 means planet-type weapons can destroy it. */
        strength: t.number,
        /** spöb DeadType; -1 hides the stellar once destroyed. */
        deadType: t.number,
    }),
]);
export type PlanetType = t.TypeOf<typeof PlanetType>;

export const PlanetComponent = new Component<PlanetType>('Planet');

export const PlanetDataComponent = new Component<PlanetData>('PlanetData');

export const PlanetDataProvider = ProvideAsync({
    name: "PlanetDataProvider",
    provided: PlanetDataComponent,
    args: [GameDataResource, PlanetComponent, Optional(RealmModeResource)] as const,
    factory: async (gameData, planet, realmMode) => {
        const data = await gameData.data.Planet.get(planet.id);
        // Stellar destruction explosions are placed synchronously; warm them.
        await Promise.all([data.explosion, data.secondaryExplosion]
            .filter((id): id is string => Boolean(id))
            .map(id => gameData.data.Explosion.get(id).catch(() => undefined)));
        if (isFfaMegaRealmMode(realmMode)) {
            const ids = await gameData.ids?.catch?.(() => undefined);
            const availablePictIds = ids?.PictImage ? new Set(ids.PictImage) : undefined;
            const availableSpriteIds = ids?.SpriteSheet ? new Set(ids.SpriteSheet) : undefined;
            const overridden = applyMegaHubPlanetOverrides(data, {
                availablePictIds,
                availableSpriteIds,
            });
            // Always return a distinct object in ffa_mega so MegaSystemPlanetLayoutSystem
            // never mutates the shared GameData planet cache used by Story/Conquest realms.
            return overridden === data ? { ...data } : overridden;
        }
        return data;
    }
});

export const PlanetTargetComponent = new Component<Target>('PlanetTargetComponent');

const LandingInputComponent = new Component<{
    held: boolean;
    watchStartedAt?: number;
    lastObservedHp?: number;
}>('LandingInputComponent');
replicationPolicies.register(PlanetTargetComponent, {
    codec: Target,
    authority: 'local-only',
});
replicationPolicies.register(LandingInputComponent, {
    codec: t.intersection([
        t.type({ held: t.boolean }),
        t.partial({ watchStartedAt: t.number, lastObservedHp: t.number }),
    ]),
    authority: 'local-only',
});

const PlanetTargetProvider = Provide({
    name: "PlanetTargetProvider",
    provided: PlanetTargetComponent,
    args: [ShipComponent] as const,
    factory: () => ({ target: undefined }),
});

const LandingInputProvider = Provide({
    name: "LandingInputProvider",
    provided: LandingInputComponent,
    args: [ShipComponent] as const,
    factory: () => ({ held: false }),
});

export const LandEvent = new EcsEvent<{ id: string, uuid: string }>('LandEvent');

export type LandingRejectionReason =
    | 'no-planet'
    | 'too-far'
    | 'too-fast'
    | 'cannot-land'
    | 'uninhabited'
    | 'metadata-unavailable'
    | 'destroyed'
    | 'spaceport-unavailable'
    | 'hostile-port'
    | 'aborted'
    | 'damaged';

export type LandingResult =
    | { outcome: 'selected', planetName: string }
    | { outcome: 'descending', planetName: string }
    | { outcome: 'landed', planetName: string }
    | {
        outcome: 'rejected',
        reason: LandingRejectionReason,
        planetName?: string,
        remainingSec?: number,
    };
export const LandingResultEvent =
    new EcsEvent<LandingResult>('LandingResultEvent');

// Retail permits landing while visibly near a stellar; requiring the ship's
// center to overlap the body's center made ordinary approach impractical.
export const LANDING_RANGE = 500;
export const LANDING_RANGE_SQUARED = LANDING_RANGE ** 2;
export const LANDING_MAX_SPEED_SQUARED = 3_000;

export interface LandingCandidate {
    uuid: string;
    id: string;
    name: string;
    distanceSquared: number;
    canLand: boolean | undefined;
    inhabited: boolean | undefined;
    position?: { x: number; y: number };
}

export interface LandingMetadata {
    flags?: number;
    canLand?: boolean;
    inhabited?: boolean;
}

export function landingCapabilities(
    planet: LandingMetadata,
): Pick<LandingCandidate, 'canLand' | 'inhabited'> {
    const flags = typeof planet.flags === 'number'
        && Number.isFinite(planet.flags)
        ? planet.flags : undefined;
    return {
        canLand: typeof planet.canLand === 'boolean'
            ? planet.canLand
            : flags === undefined ? undefined : (flags & 0x1) !== 0,
        inhabited: typeof planet.inhabited === 'boolean'
            ? planet.inhabited
            : flags === undefined ? undefined : (flags & 0x20) === 0,
    };
}

export function resolveLandingCapabilities(
    authoritative: LandingMetadata,
    local?: LandingMetadata,
): Pick<LandingCandidate, 'canLand' | 'inhabited'> {
    const server = landingCapabilities(authoritative);
    const fallback = local ? landingCapabilities(local) : {
        canLand: undefined,
        inhabited: undefined,
    };
    return {
        canLand: server.canLand ?? fallback.canLand,
        inhabited: server.inhabited ?? fallback.inhabited,
    };
}

export type LandingDecision =
    | { action: 'none', reason: 'no-planet' }
    | { action: 'select' }
    | { action: 'land' }
    | { action: 'refuse', reason: LandingRejectionReason };

export function chooseLandingCandidate(
    candidates: readonly LandingCandidate[],
): LandingCandidate | undefined {
    return candidates
        .reduce<LandingCandidate | undefined>((closest, candidate) =>
            !closest || candidate.distanceSquared < closest.distanceSquared
                ? candidate
                : closest, undefined);
}

/**
 * Whether approaching this stellar requires a traffic-control clearance press
 * before landing. Per retail EV Nova (upstream bbb49a5 / uninhab), uninhabited
 * stellars (`spöb` Flags 0x0020) have no traffic control: the first press of
 * `L` answers immediately (too far / too fast / lands).
 */
export function stellarUsesClearance(
    candidate: Pick<LandingCandidate, 'inhabited'>,
): boolean {
    return candidate.inhabited !== false;
}

export function landingDecision(
    currentTarget: string | undefined,
    candidate: LandingCandidate,
    velocitySquared: number,
    options?: { allowUninhabited?: boolean; hostilePort?: boolean; ignoreSpeedLimit?: boolean },
): LandingDecision {
    const allowUninhabited = options?.allowUninhabited ?? true;
    const needsClearance = !allowUninhabited || stellarUsesClearance(candidate);
    if (needsClearance && currentTarget !== candidate.uuid) {
        return { action: 'select' };
    }
    if (candidate.canLand === false) {
        return { action: 'refuse', reason: 'cannot-land' };
    }
    if (!allowUninhabited && candidate.inhabited === false) {
        return { action: 'refuse', reason: 'uninhabited' };
    }
    if (candidate.canLand === undefined
        || candidate.inhabited === undefined) {
        return { action: 'refuse', reason: 'metadata-unavailable' };
    }
    if (options?.hostilePort) {
        return { action: 'refuse', reason: 'hostile-port' };
    }
    if (candidate.distanceSquared > LANDING_RANGE_SQUARED) {
        return { action: 'refuse', reason: 'too-far' };
    }
    if (!options?.ignoreSpeedLimit && velocitySquared > LANDING_MAX_SPEED_SQUARED) {
        return { action: 'refuse', reason: 'too-fast' };
    }
    return { action: 'land' };
}

export function canInitiateLanding(
    candidate: LandingCandidate,
    velocitySquared: number,
): boolean {
    return landingDecision(candidate.uuid, candidate, velocitySquared).action
        === 'land';
}

export function landingAction(
    currentTarget: string | undefined,
    candidate: LandingCandidate | undefined,
    velocitySquared: number,
): 'none' | 'select' | 'land' | 'refuse' {
    if (!candidate) {
        return 'none';
    }
    return landingDecision(
        currentTarget, candidate, velocitySquared).action;
}

export function landingResultMessage(result: LandingResult): string {
    if (result.outcome === 'selected') {
        return `${result.planetName} targeted — press L again to land.`;
    }
    if (result.outcome === 'descending') {
        return `Landing on ${result.planetName}...`;
    }
    if (result.outcome === 'landed') {
        return '';
    }
    const name = result.planetName ?? 'This stellar';
    switch (result.reason) {
        case 'no-planet':
            return 'No stellar is available for landing.';
        case 'too-far':
            return `${name} is too far away to land.`;
        case 'too-fast':
            return `Slow down before landing on ${name}.`;
        case 'cannot-land':
            return `Landing is not permitted on ${name}.`;
        case 'uninhabited':
            return `${name} has no usable spaceport.`;
        case 'metadata-unavailable':
            return `Landing data for ${name} is unavailable.`;
        case 'destroyed':
            return `${name} has been destroyed.`;
        case 'spaceport-unavailable':
            return `${name}'s spaceport is unavailable.`;
        case 'hostile-port':
            return result.remainingSec !== undefined && result.remainingSec > 0
                ? `${name} Port Control denies landing — security hostile (${Math.ceil(result.remainingSec)}s)!`
                : `${name} Port Control denies landing — security hostile!`;
        case 'aborted':
            return 'Landing aborted.';
        case 'damaged':
            return 'Landing aborted — under fire!';
    }
}

export function updateLandingInput(
    held: boolean,
    state: false | 'start' | 'repeat' | true | undefined,
): { held: boolean, begin: boolean } {
    if (!state) {
        return { held: false, begin: false };
    }
    return {
        held: true,
        begin: state === 'start' && !held,
    };
}

const LANDING_WORLD_PERIOD = BOUNDARY * 2;
function wrappedCoordDelta(from: number, to: number): number {
    let d = to - from;
    if (d >= BOUNDARY) d -= LANDING_WORLD_PERIOD;
    else if (d < -BOUNDARY) d += LANDING_WORLD_PERIOD;
    return d;
}

function applyLandingDescentMotion(
    landing: LandingState,
    movement: MovementState,
    dtSec: number,
): number {
    const progress = Math.max(0, Math.min(1, landing.elapsedMs / Math.max(1, landing.durationMs)));
    const posEase = easeInOutCubic(progress);
    const dx = wrappedCoordDelta(landing.startX, landing.planetX);
    const dy = wrappedCoordDelta(landing.startY, landing.planetY);
    movement.position = new Position(
        landing.startX + dx * posEase,
        landing.startY + dy * posEase,
    );
    const damp = dtSec > 0 ? Math.pow(0.04, Math.min(0.2, dtSec)) : 1;
    movement.velocity = movement.velocity.scale(damp);
    movement.accelerating = 0;
    movement.turning = 0;
    movement.turnBack = false;
    movement.turnTo = null;
    if (movement.targetSpeed !== undefined) {
        movement.targetSpeed = 0;
    }
    if (dx * dx + dy * dy > 400 && dtSec > 0) {
        const targetAngle = Math.atan2(dx, -dy);
        let diff = targetAngle - movement.rotation.angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        const stepRate = Math.min(1, dtSec * 6);
        movement.rotation = new Angle(movement.rotation.angle + diff * stepRate);
    }
    return progress;
}

const LANDING_ABORT_CONTROLS: readonly ControlAction[] = [
    'accelerate',
    'turnLeft',
    'turnRight',
    'reverse',
    'firePrimary',
    'fireSecondary',
];

const AttemptLandingSystem = new System({
    name: 'AttemptLandingSystem',
    events: [ControlStateEvent] as const,
    args: [new Query([
        UUID,
        MovementStateComponent,
        PlanetComponent,
        Optional(PlanetDataComponent),
    ] as const),
        MovementStateComponent, PlanetTargetComponent, LandingInputComponent,
        ControlStateEvent, Emit, GetEntity,
        Optional(DestructionStartedComponent), Optional(ArmorComponent),
        Optional(ShieldComponent), Optional(DisabledComponent),
        Optional(JumpStateComponent), Optional(LandingStateComponent),
        Optional(WeaponsStateComponent), Optional(TimeResource),
        PlayerShipSelector, Optional(PlayerStateComponent),
        Optional(ArenaProtectionComponent), Optional(ShipComponent)] as const,
    step(allPlanets, movement, planetTarget, landingInput,
        controls, emit, entity, destructionStarted, armor, shield, disabled,
        jumpState, landingState, weaponsState, time, _player, playerState,
        arenaProtection, ship) {
        const { position, velocity } = movement;
        // Stellars this pilot destroyed are gone for them (not for others).
        const planets = targetableStellars(allPlanets, row => row[2].id, playerState);
        const input = updateLandingInput(
            landingInput.held,
            controls.get('land'),
        );
        landingInput.held = input.held;
        if (
            !input.begin
            || destructionStarted
            || disabled
            || (armor && armor.current <= 0)
            || jumpState
        ) {
            return;
        }
        // Ignore accidental repeated L taps while already descending.
        if (landingState?.phase === 'descending') {
            return;
        }

        const candidate = chooseLandingCandidate(planets.map(([
            uuid,
            { position: planetPosition },
            planet,
            planetData,
        ]) => {
            const capabilities =
                resolveLandingCapabilities(planet, planetData);
            return {
                uuid,
                id: planet.id,
                name: planet.name ?? planetData?.name ?? planet.id,
                distanceSquared:
                    planetPosition.subtract(position).lengthSquared,
                position: { x: planetPosition.x, y: planetPosition.y },
                ...capabilities,
            };
        }));
        if (!candidate) {
            planetTarget.target = undefined;
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'no-planet',
            });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }

        const isVellos = isVellosHullId(ship?.id ?? playerState?.shipId);
        const decision = landingDecision(
            planetTarget.target,
            candidate,
            velocity.lengthSquared,
            {
                allowUninhabited: !isArenaMode(playerState),
                hostilePort: isPlanetHostileToStatus(arenaProtection, candidate.id),
                ignoreSpeedLimit: isVellos,
            },
        );
        if (decision.action === 'land') {
            if (weaponsState) {
                for (const weapon of weaponsState.values()) {
                    weapon.firing = false;
                }
            }
            if (isVellos) {
                movement.velocity = new Vector(0, 0);
                movement.accelerating = 0;
                movement.turning = 0;
                movement.turnBack = false;
                movement.turnTo = null;
                movement.targetSpeed = 0;
            }
            const startedAt = time?.time ?? 0;
            if (shield || armor) {
                landingInput.watchStartedAt = startedAt;
                landingInput.lastObservedHp = (shield?.current ?? 0) + (armor?.current ?? 0);
            } else {
                landingInput.watchStartedAt = undefined;
                landingInput.lastObservedHp = undefined;
            }
            const px = candidate.position?.x ?? position.x;
            const py = candidate.position?.y ?? position.y;
            entity.components.set(LandingStateComponent, {
                phase: 'descending' as const,
                planetId: candidate.id,
                planetUuid: candidate.uuid,
                planetX: px,
                planetY: py,
                startX: position.x,
                startY: position.y,
                startedAt,
                elapsedMs: 0,
                durationMs: isVellos ? VELLOS_LANDING_DESCENT_DURATION_MS : LANDING_DESCENT_DURATION_MS,
            });
            emit(LandingResultEvent, {
                outcome: 'descending',
                planetName: candidate.name,
            });
        } else if (decision.action === 'refuse') {
            const perPortHostileSec = decision.reason === 'hostile-port'
                ? portHostileRemainingSec(arenaProtection, candidate.id)
                : 0;
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: decision.reason,
                planetName: candidate.name,
                ...(perPortHostileSec > 0
                    ? { remainingSec: perPortHostileSec }
                    : {}),
            });
            emit(SoundEvent, { id: 'nova:153' });
        } else {
            emit(LandingResultEvent, {
                outcome: 'selected',
                planetName: candidate.name,
            });
        }
        planetTarget.target = candidate.uuid;
    }
});

export const LandingControlAbortSystem = new System({
    name: 'LandingControlAbortSystem',
    events: [ControlStateEvent] as const,
    before: [AttemptLandingSystem],
    args: [
        ControlStateEvent,
        LandingStateComponent,
        GetEntity,
        Emit,
        PlayerShipSelector,
        Optional(LandingInputComponent),
    ] as const,
    step(controls, landingState, entity, emit, _player, landingInput) {
        if (landingState.phase !== 'descending') {
            return;
        }
        const pilotAborted = LANDING_ABORT_CONTROLS.some(action => {
            const state = controls.get(action);
            return state === 'start' || state === 'repeat';
        });
        if (!pilotAborted) {
            return;
        }
        entity.components.delete(LandingStateComponent);
        if (landingInput) {
            landingInput.watchStartedAt = undefined;
            landingInput.lastObservedHp = undefined;
        }
        emit(LandingResultEvent, {
            outcome: 'rejected',
            reason: 'aborted',
        });
    },
});

export const LandingLifecycleSystem = new System({
    name: 'LandingLifecycleSystem',
    after: [MovementSystem],
    args: [
        LandingStateComponent,
        MovementStateComponent,
        UUID,
        GetEntity,
        Emit,
        EmitNow,
        Entities,
        Optional(TimeResource),
        Optional(PlatformResource),
        Optional(MultiplayerData),
        Optional(LandingInputComponent),
        Optional(ShieldComponent),
        Optional(ArmorComponent),
        Optional(DestructionStartedComponent),
        Optional(DisabledComponent),
        Optional(JumpStateComponent),
        Optional(ConquestBotComponent),
        Optional(ArenaProtectionComponent),
    ] as const,
    step(
        landing,
        movement,
        selfUuid,
        entity,
        emit,
        emitNow,
        entities,
        time,
        platform,
        multiplayer,
        landingInput,
        shield,
        armor,
        destructionStarted,
        disabled,
        jumpState,
        conquestBot,
        arenaProtection,
    ) {
        const dtMs = time ? Math.max(0, time.delta_ms) : 1000 / 60;
        const dtSec = dtMs / 1_000;
        const isLocalPlayer = entity.components.has(PlayerShipSelector);
        const isServerOwned = platform === 'node'
            ? (!multiplayer || multiplayer.owner === 'server')
            : (!isLocalPlayer && platform === undefined && multiplayer?.owner === 'server');
        const isServerObservingPlayer = platform === 'node'
            && !isLocalPlayer
            && Boolean(multiplayer && multiplayer.owner !== 'server');
        const isRemoteObserver = !isLocalPlayer && !isServerOwned && !isServerObservingPlayer;

        // Remote client observing another player or a server bot: advance local elapsedMs
        // for smooth clock-skew-safe visual interpolation without touching MovementState.
        if (isRemoteObserver) {
            landing.elapsedMs = Math.min(landing.durationMs, landing.elapsedMs + dtMs);
            return;
        }

        // Server observing a client-owned player ship: only clean up on fatal/invalid state
        // (authoritative combat damage interruption is handled by CancelLandingOnDamageSystem).
        if (isServerObservingPlayer) {
            if (
                landing.phase === 'descending'
                && (
                    destructionStarted
                    || disabled
                    || (armor && armor.current <= 0)
                    || jumpState
                    || isPlanetHostileToStatus(arenaProtection, landing.planetId)
                )
            ) {
                entity.components.delete(LandingStateComponent);
            }
            return;
        }

        // Ascending (takeoff): preserve full immediate flight control; clear component once done.
        if (landing.phase === 'ascending') {
            landing.elapsedMs += dtMs;
            if (landing.elapsedMs >= landing.durationMs) {
                entity.components.delete(LandingStateComponent);
            }
            return;
        }

        // Descending (local player or server-owned bot/NPC):
        if (destructionStarted || disabled || (armor && armor.current <= 0) || jumpState) {
            entity.components.delete(LandingStateComponent);
            if (landingInput) {
                landingInput.watchStartedAt = undefined;
                landingInput.lastObservedHp = undefined;
            }
            return;
        }

        if (isPlanetHostileToStatus(arenaProtection, landing.planetId)) {
            entity.components.delete(LandingStateComponent);
            if (landingInput) {
                landingInput.watchStartedAt = undefined;
                landingInput.lastObservedHp = undefined;
            }
            if (isLocalPlayer) {
                const planetEntity = entities.get(landing.planetUuid);
                const planetName = planetEntity?.components.get(PlanetComponent)?.name
                    ?? planetEntity?.components.get(PlanetDataComponent)?.name
                    ?? landing.planetId;
                emit(LandingResultEvent, {
                    outcome: 'rejected',
                    reason: 'hostile-port',
                    planetName,
                });
                emit(SoundEvent, { id: 'nova:153' });
            }
            return;
        }

        // Client-side damage detection from server-replicated health deltas.
        if (isLocalPlayer && landingInput && (shield || armor)) {
            const currentHp = (shield?.current ?? 0) + (armor?.current ?? 0);
            if (
                landingInput.watchStartedAt === landing.startedAt
                && landingInput.lastObservedHp !== undefined
                && currentHp < landingInput.lastObservedHp - 0.01
            ) {
                entity.components.delete(LandingStateComponent);
                landingInput.watchStartedAt = undefined;
                landingInput.lastObservedHp = undefined;
                emit(LandingResultEvent, {
                    outcome: 'rejected',
                    reason: 'damaged',
                });
                emit(SoundEvent, { id: 'nova:153' });
                return;
            }
            landingInput.watchStartedAt = landing.startedAt;
            landingInput.lastObservedHp = currentHp;
        }

        landing.elapsedMs += dtMs;
        const progress = applyLandingDescentMotion(landing, movement, dtSec);
        if (progress < 1) {
            return;
        }

        movement.position = new Position(landing.planetX, landing.planetY);
        movement.velocity = new Vector(0, 0);
        if (movement.targetSpeed !== undefined) {
            movement.targetSpeed = 0;
        }

        if (isLocalPlayer) {
            const planetEntity = entities.get(landing.planetUuid);
            const planetName = planetEntity?.components.get(PlanetComponent)?.name
                ?? planetEntity?.components.get(PlanetDataComponent)?.name
                ?? landing.planetId;
            if (landingInput) {
                landingInput.watchStartedAt = undefined;
                landingInput.lastObservedHp = undefined;
            }
            landing.elapsedMs = landing.durationMs;
            const landPayload = { id: landing.planetId, uuid: landing.planetUuid };
            // Emit synchronously so LandSystem detaches the ship in the exact same tick
            // before LandingEffectSystem and OutboundMultiplayer run (zero 1-frame pop-back flash).
            emitNow(LandEvent, landPayload);
            const detached = !entities.has(selfUuid);
            if (entity.components.has(LandingStateComponent)) {
                // No LandSystem installed (e.g. headless test) — clean up locally.
                entity.components.delete(LandingStateComponent);
                emit(LandingResultEvent, {
                    outcome: 'landed',
                    planetName,
                });
            } else if (detached) {
                emit(LandingResultEvent, {
                    outcome: 'landed',
                    planetName,
                });
            }
            return;
        }

        // Conquest bots finalize docking in tactical_ai.ts once elapsedMs >= durationMs;
        // any other server-owned ship simply clears LandingStateComponent.
        if (!conquestBot) {
            entity.components.delete(LandingStateComponent);
        }
    },
});

export const CancelLandingOnDamageSystem = new System({
    name: 'CancelLandingOnDamageSystem',
    events: [AppliedDamageEvent] as const,
    args: [
        AppliedDamageEvent,
        LandingStateComponent,
        GetEntity,
        Emit,
        Optional(PlatformResource),
        Optional(PlayerStateComponent),
        Optional(ConquestBotComponent),
        Optional(TimeResource),
        Optional(LandingInputComponent),
    ] as const,
    step(
        damage,
        landingState,
        entity,
        emit,
        platform,
        playerState,
        conquestBot,
        time,
        landingInput,
    ) {
        if (damage.shield + damage.armor <= 0) {
            return;
        }
        if (landingState.phase !== 'descending') {
            return;
        }
        entity.components.delete(LandingStateComponent);
        if (landingInput) {
            landingInput.watchStartedAt = undefined;
            landingInput.lastObservedHp = undefined;
        }
        if (conquestBot) {
            const brain = getOrCreateConquestBotBrain(entity);
            brain.landingRetryAfter = (time?.time ?? 0) + BOT_LANDING_DAMAGE_BACKOFF_MS;
            delete brain.pendingDockReason;
        }
        if (entity.components.has(PlayerShipSelector)) {
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'damaged',
            });
            emit(SoundEvent, { id: 'nova:153' });
        } else if (platform === 'node' && playerState) {
            entity.components.set(BoardingNoticeComponent, {
                text: 'Landing aborted — under fire!',
            });
        }
    },
});

const StellarSelectionSystem = new System({
    name: 'StellarSelectionSystem',
    events: [ControlStateEvent] as const,
    args: [
        new Query([
            UUID,
            PlanetComponent,
            Optional(PlanetDataComponent),
            MovementStateComponent,
        ] as const),
        PlanetTargetComponent,
        ControlStateEvent,
        Emit,
        PlayerShipSelector,
        Optional(SystemIdResource),
        GameDataResource,
        Optional(PlayerStateComponent),
    ] as const,
    step(allPlanets, planetTarget, controls, emit, _playerShip, systemId, gameData,
        playerState) {
        const planets = targetableStellars(allPlanets, row => row[1].id, playerState);
        let requestedIndex: number | undefined;
        for (let i = 1; i <= 10; i++) {
            if (controls.get(`selectStellar${i}` as ControlAction) === 'start') {
                requestedIndex = i - 1;
                break;
            }
        }
        if (requestedIndex === undefined) {
            return;
        }

        let orderedPlanets = [...planets];
        const currentSystem = systemId ? gameData.data.System.getCached(systemId) : undefined;
        if (currentSystem?.planets && currentSystem.planets.length > 0) {
            const orderMap = new Map(currentSystem.planets.map((id, idx) => [id, idx]));
            orderedPlanets.sort((a, b) => {
                const idxA = orderMap.get(a[1].id) ?? 999;
                const idxB = orderMap.get(b[1].id) ?? 999;
                if (idxA !== idxB) return idxA - idxB;
                return a[1].id.localeCompare(b[1].id);
            });
        } else {
            orderedPlanets.sort((a, b) => a[1].id.localeCompare(b[1].id));
        }

        const candidate = orderedPlanets[requestedIndex];
        if (candidate) {
            planetTarget.target = candidate[0];
            emit(SoundEvent, { id: SELECT_STELLAR_SOUND_ID });
        }
    }
});

const PlanetAnimationProvider = Provide({
    name: "PlanetAnimationProvider",
    provided: AnimationComponent,
    update: [PlanetDataComponent],
    args: [PlanetDataComponent],
    factory: planetData => planetData.animation,
});

/**
 * Drop a nav target the local pilot can no longer see (they destroyed it).
 * Other pilots' targets are untouched; destruction is per pilot.
 */
const DestroyedStellarTargetSystem = new System({
    name: 'DestroyedStellarTargetSystem',
    args: [PlanetTargetComponent, PlayerStateComponent, PlayerShipSelector,
        new Query([UUID, PlanetComponent] as const)] as const,
    step(planetTarget, playerState, _player, planets) {
        const target = planetTarget.target;
        if (!target) return;
        const planet = planets.find(([uuid]) => uuid === target);
        if (planet && !isStellarTargetable(playerState, planet[1].id)) {
            planetTarget.target = undefined;
        }
    },
});

// TODO: Make planets multiplayer aware
export const PlanetPlugin: Plugin = {
    name: 'PlanetPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }

        world.addComponent(PlanetComponent);
        world.addComponent(PlanetDataComponent);
        world.addComponent(LandingStateComponent);
        deltaMaker.addComponent(PlanetComponent, {
            componentType: PlanetType,
        });
        deltaMaker.addComponent(LandingStateComponent, {
            componentType: LandingStateCodec,
            // Ignore per-tick elapsedMs advances so LandingStateComponent replicates
            // only on attach / phase transition / removal (zero 60 Hz delta spam).
            isSnapshotDirty: (a, b) =>
                a.phase !== b.phase
                || a.planetId !== b.planetId
                || a.planetUuid !== b.planetUuid
                || a.planetX !== b.planetX
                || a.planetY !== b.planetY
                || a.startX !== b.startX
                || a.startY !== b.startY
                || a.startedAt !== b.startedAt
                || a.durationMs !== b.durationMs,
        });
        // Planet navigation is local UI state. Replicating it lets the
        // authoritative server's always-undefined copy overwrite the browser
        // selection between the first and second distinct L presses.
        world.addSystem(PlanetTargetProvider);
        world.addSystem(LandingInputProvider);
        world.addSystem(PlanetAnimationProvider);
        world.addSystem(PlanetDataProvider);
        world.addSystem(LandingControlAbortSystem);
        world.addSystem(AttemptLandingSystem);
        world.addSystem(LandingLifecycleSystem);
        world.addSystem(CancelLandingOnDamageSystem);
        world.addSystem(StellarSelectionSystem);
        world.addSystem(DestroyedStellarTargetSystem);
    }
};
