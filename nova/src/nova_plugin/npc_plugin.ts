import { ShipData } from "novadatainterface/ShipData";
import { OutfitData } from "novadatainterface/OutfitData";
import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { Emit, Entities, GetEntity, UUID } from "nova_ecs/arg_types";
import { Plugin } from "nova_ecs/plugin";
import { DeltaResource } from "nova_ecs/plugins/delta_plugin";
import { MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementSystem,
} from "nova_ecs/plugins/movement_plugin";
import { Optional } from "nova_ecs/optional";
import { PlatformResource } from "./platform_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { Query } from "nova_ecs/query";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { SingletonComponent } from "nova_ecs/world";
import { Angle } from "nova_ecs/datatypes/angle";
import { BoardingNoticeComponent } from "./boarding_notice";
import { CombatAuthorityComponent, noteServerHolds } from "./combat_resources";
import { ServerReconciliationResource } from "./server_reconciliation";
import { DisabledComponent, PlayerDeathComponent } from "./death_plugin";
import { wrappedDelta } from "./ai_steering";
import { ArmorComponent, ShieldComponent } from "./health_plugin";
import { DestructionStartedComponent } from "./destruction_state";
import { HiredEscortComponent, SourceComponent } from "./fleet_lineage";
import {
    GovernmentData,
    GovernmentFlags,
    GovernmentRelationResource,
    GovernmentRelationStore,
    canTargetPlayer,
} from "./govt_relations";
import { getShipAIProfile } from "./ship_ai_profile";
import { ShipDataComponent } from "./ship_plugin";
import { ShipComponent } from "./ship_plugin";
import { TargetComponent } from "./target_component";
import { WeaponsStateComponent } from "./weapons_state";
import { GameDataResource } from "./game_data_resource";
import {
    NpcHostilitySystems,
    ProvocationResource,
    createProvocationState,
    isPersonallyProvoked,
    isProvoked,
    recordPersonalProvocation,
    recordProvocation,
} from "./npc_hostility";
import { OutfitsState, OutfitsStateComponent } from "./outfit_plugin";
import {
    addNpcAIPhases,
    ChooseRandomTargetAIPhase,
    ChooseRandomTargetComponent,
    CommandedEscortComponent,
    GovtData as GovtDataCodec,
    GovtComponent,
    NpcAIComponent,
    NpcCombatRoleComponent,
    NpcDepartureComponent,
    NpcFleeComponent,
    NpcPurposeAIPhase,
    WanderComponent,
} from "./npc_components";
import type { GovtData, NpcFleeState } from "./npc_components";
import {
    DEFAULT_COMBAT_STANDOFF,
    DeathAISystem,
    FollowAI,
    ShootAllWeaponsAI,
    getMaximumWeaponRange,
} from "./npc_fighter_ai";
import { makeNpc } from "./make_npc";
import { createMinerSystems, MiningShipProvider } from "./miner_ai";
import { PlayerState, PlayerStateComponent, releaseCargo } from "./player_state";
import { applyCrime, isCriminal, recordFor } from "./legal_record";
import { approachTarget } from "./flight_controller";
import { PlanetComponent } from "./planet_plugin";
import {
    InitiateJumpEvent,
    JumpStateComponent,
} from "./jump_plugin";
import { SystemIdResource } from "./system_id_resource";
import { CloakStateComponent } from "./cloaking_plugin";
import { ConquestBotComponent, isArenaMode } from "./conquest_config";
import { isArenaRealmMode, RealmModeResource } from "./realm";
import { fnv1a32 } from "../common/hash";
import { resourceId } from "../common/resource_id";
export {
    ChooseRandomTargetAIPhase,
    ChooseRandomTargetComponent,
    DeathAIComponent,
    DeathAIPhase,
    FollowAIPhase,
    FollowComponent,
    GovtComponent,
    NpcAIComponent,
    NpcCombatRoleComponent,
    NpcDepartureComponent,
    NpcFleeComponent,
    NpcPurposeAIPhase,
    ShootAllWeaponsAIPhase,
    ShootAllWeaponsComponent,
    WanderComponent,
} from "./npc_components";
export type { GovtData, NpcFleeState, WanderState } from "./npc_components";
export {
    DEFAULT_COMBAT_STANDOFF,
    DeathAISystem,
    FollowAI,
    ShootAllWeaponsAI,
    calculateLeadAimAngle,
    classifyWeaponOrdnanceTier,
    evaluateTargetThreatForOrdnance,
    getCombatStandoff,
    getEffectiveWeaponRange,
    getMaximumWeaponRange,
    getPrimaryForwardWeapon,
    getShipCombatTactic,
    shouldNpcFireWeaponAtTarget,
} from "./npc_fighter_ai";
export type {
    CombatTactic,
    OrdnanceTier,
    TargetOrdnanceThreatAssessment,
    TargetOrdnanceThreatInput,
} from "./npc_fighter_ai";
export { makeNpc };

const TargetsQuery = new Query([
    UUID,
    MovementStateComponent,
    MultiplayerData,
    Optional(GovtComponent),
    Optional(PlayerDeathComponent),
    ShipComponent,
    Optional(ShipDataComponent),
    Optional(ShieldComponent),
    Optional(PlayerStateComponent),
    Optional(DestructionStartedComponent),
    Optional(JumpStateComponent),
    Optional(CloakStateComponent),
    Optional(DisabledComponent),
    Optional(ArmorComponent),
] as const);

type TargetCandidate = readonly [
    string,
    MovementState,
    { owner: string },
    GovtData | undefined,
    { respawnAt?: number, wreckPosition: [number, number] } | undefined,
    { id: string },
    ShipData | undefined,
    { current: number, max: number } | undefined,
    PlayerState | undefined,
    any | undefined,
    any | undefined,
    any | undefined,
    boolean | undefined,
    { current: number, max: number } | undefined,
];

/**
 * Interceptor AI is the Bible's "piracy police": it attacks a ship reported
 * for firing on or attempting to board another non-enemy ship while watching.
 * A world is one star system, so its live provocation reports are the
 * interceptor's current observation scope.
 */
export function isInterceptorPiracyTarget(
    provocations: ReturnType<typeof createProvocationState>,
    selfGovernmentId: number,
    targetId: string,
    relationFor: (
        actorGovernment: number,
        victimGovernment: number,
    ) => "ally" | "neutral" | "enemy" | undefined,
): boolean {
    for (const [victimGovernment, reports] of
        provocations.threatReportsByGovernment) {
        if (!reports.has(targetId)) {
            continue;
        }
        if (victimGovernment === selfGovernmentId) {
            return true;
        }
        const relation = relationFor(selfGovernmentId, victimGovernment);
        if (relation === "ally" || relation === "neutral") {
            return true;
        }
    }
    return false;
}

function getValidTargets(
    targets: readonly TargetCandidate[],
    selfUuid: string,
    selfGovernmentId: number,
    selfGovernment: GovernmentData,
    relationStore: GovernmentRelationStore,
    provocations: ReturnType<typeof createProvocationState>,
    canAssistGovernment: boolean,
    initiatesCombat = true,
    policesPiracy = false,
): string[] {
    return targets
        .filter(([
            targetId,
            _movement,
            multiplayer,
            targetGovernment,
            playerDeath,
            _ship,
            _shipData,
            _shield,
            playerState,
            destructionStarted,
            jumpState,
            cloakState,
            disabled,
        ]) => {
            if (targetId === selfUuid) {
                return false;
            }
            if (
                playerDeath
                || destructionStarted
                || disabled === true
                || jumpState?.phase === 'departing'
                || jumpState?.phase === 'arriving'
                || (cloakState?.cloaked && cloakState.alpha < 0.5)
            ) {
                return false;
            }
            const personal = isPersonallyProvoked(
                provocations, selfUuid, targetId);
            const policeTarget = policesPiracy
                && isInterceptorPiracyTarget(
                    provocations,
                    selfGovernmentId,
                    targetId,
                    (actor, victim) => relationStore.relation(actor, victim),
                );

            if (multiplayer.owner !== "server") {
                // A record past this government's tolerance makes the player
                // a standing target, unlike a provocation which fades.
                const record = recordFor(
                    playerState?.legalRecords,
                    selfGovernment.id,
                    selfGovernment,
                );
                const hunted = isCriminal(
                    record, selfGovernment.crimeTolerance ?? 0);
                return canTargetPlayer(
                    selfGovernment,
                    personal || hunted || policeTarget
                    || canAssistGovernment && isProvoked(
                        provocations,
                        selfGovernmentId,
                        targetId,
                        (actor, victim) => relationStore.relation(actor, victim),
                    ),
                );
            }

            if (!targetGovernment) {
                return false;
            }
            if (targetGovernment.id === selfGovernmentId) {
                return false;
            }

            const relation = relationStore.relation(
                selfGovernmentId,
                targetGovernment.id,
            );
            if (relation === "ally") {
                return false;
            }
            // A trader hull shares its government's enemies but not its
            // appetite for a fight: it shoots back, and helps when its own
            // side is already fighting, yet never opens fire itself.
            return relation === "enemy" && initiatesCombat || personal
                || policeTarget
                || canAssistGovernment && isProvoked(
                provocations,
                selfGovernmentId,
                targetId,
                (actor, victim) => relationStore.relation(actor, victim),
            );
        })
        .map(([uuid]) => uuid);
}

export const MIN_SHIELD_STRENGTH_FRACTION = 0.3;
export const RETREAT_SHIELD_FRACTION = 0.25;

export interface CombatStrengthInput {
    strength: number;
    shield?: { current: number, max: number };
}

/**
 * Bible, gövt/MaxOdds: a ship's Strength is "modified from between 30% and
 * 100% of that value depending on the ship's present shield stat".
 */
export function shieldScaledStrength(
    combatant: CombatStrengthInput,
): number {
    const strength = Number.isFinite(combatant.strength)
        ? Math.max(0, combatant.strength) : 0;
    const shieldFraction = combatant.shield && combatant.shield.max > 0
        ? Math.max(0, Math.min(
            1,
            combatant.shield.current / combatant.shield.max,
        ))
        : 0;
    return strength * (
        MIN_SHIELD_STRENGTH_FRACTION
        + (1 - MIN_SHIELD_STRENGTH_FRACTION) * shieldFraction
    );
}

/**
 * Bible, gövt/MaxOdds: 100 is one-to-one, 200 is two-to-one, and a ship
 * engages only when enemy strength is within that multiple of friendly
 * strength.
 */
export function combatOddsAreFavorable(
    friends: readonly CombatStrengthInput[],
    enemies: readonly CombatStrengthInput[],
    maxOdds: number,
): boolean {
    const friendlyStrength = friends.reduce(
        (total, ship) => total + shieldScaledStrength(ship), 0);
    const enemyStrength = enemies.reduce(
        (total, ship) => total + shieldScaledStrength(ship), 0);
    if (enemyStrength <= 0) {
        return true;
    }
    const odds = Number.isFinite(maxOdds) ? Math.max(0, maxOdds) : 0;
    return friendlyStrength > 0
        && enemyStrength * 100 <= friendlyStrength * odds;
}

export function shouldWarshipRetreat(
    profile: ReturnType<typeof getShipAIProfile>,
    government: Pick<GovernmentData, 'flags'>,
    shield: { current: number, max: number } | undefined,
    isAlreadyRetreating = false,
): boolean {
    if (profile.role !== "warship"
        || !((government.flags ?? 0) & GovernmentFlags.warshipsRetreat)) {
        return false;
    }
    if (!shield || !(shield.max > 0)) {
        return false;
    }
    const shieldFraction = shield.current / shield.max;
    // Hysteresis: once retreating, stay retreating until shields recover to at least 65%
    if (isAlreadyRetreating) {
        return shieldFraction < 0.65;
    }
    return shieldFraction < RETREAT_SHIELD_FRACTION;
}

export function shouldFleeFromAttacker(
    profile: ReturnType<typeof getShipAIProfile>,
    personallyProvoked: boolean,
    attackerDistance: number,
    weaponRange: number,
    shield?: { current: number, max: number },
    isAlreadyFleeing = false,
): boolean {
    if (!personallyProvoked) {
        return false;
    }
    // An unarmed ship cannot defend itself and must flee.
    if (!(weaponRange > 0)) {
        return true;
    }
    const shieldFraction = shield && shield.max > 0
        ? shield.current / shield.max
        : undefined;
    // Wimpy traders defend themselves while shields hold, but retreat when shields drop low.
    // Hysteresis: once fleeing, continue fleeing until shields recover to 75%
    if (profile.fleesWhenAttacked) {
        if (isAlreadyFleeing) {
            return shieldFraction !== undefined ? shieldFraction < 0.75 : true;
        }
        return shieldFraction !== undefined
            ? shieldFraction < 0.5
            : true;
    }
    // Brave traders fight back until shields are critical or attacker is well out of range.
    if (profile.breaksOffOutOfRange) {
        if (isAlreadyFleeing) {
            return (shieldFraction !== undefined && shieldFraction < 0.5)
                || attackerDistance > Math.max(DEFAULT_COMBAT_STANDOFF, weaponRange * 1.5);
        }
        return (shieldFraction !== undefined && shieldFraction < 0.25)
            || attackerDistance > Math.max(DEFAULT_COMBAT_STANDOFF, weaponRange * 1.5);
    }
    return false;
}

function combatStrengthOf(
    candidate: TargetCandidate,
): CombatStrengthInput | undefined {
    const ship = candidate[6];
    return ship ? {
        strength: ship.strength,
        shield: candidate[7],
    } : undefined;
}

function hasUnresolvedTargetGovernment(
    targets: readonly TargetCandidate[],
    selfUuid: string,
    selfGovernmentId: number,
    governments: GovernmentRelationStore,
): boolean {
    return targets.some(candidate => {
        const government = candidate[3];
        return candidate[0] !== selfUuid
            && government !== undefined
            && government.id !== selfGovernmentId
            && governments.getCached(government.id) === undefined;
    });
}

const IDLE_TARGET_RECHECK_MS = 500;

interface NpcTargetLookupCache {
    frame: number;
    time: number;
    count: number;
    byUuid: Map<string, TargetCandidate>;
    provocationVersionByNpc: Map<string, number>;
}

const NpcTargetLookupCacheResource =
    new Resource<NpcTargetLookupCache>("NpcTargetLookupCache");

function createNpcTargetLookupCache(): NpcTargetLookupCache {
    return {
        frame: -1,
        time: NaN,
        count: -1,
        byUuid: new Map(),
        provocationVersionByNpc: new Map(),
    };
}

function getCandidateLookupMap(
    cache: NpcTargetLookupCache | undefined,
    targets: readonly TargetCandidate[],
    frame: number,
    time: number,
): Map<string, TargetCandidate> {
    if (cache) {
        if (cache.frame === frame && cache.time === time && cache.count === targets.length) {
            return cache.byUuid;
        }
        cache.byUuid.clear();
        for (let i = 0; i < targets.length; i++) {
            const cand = targets[i]!;
            cache.byUuid.set(cand[0], cand);
        }
        if (cache.provocationVersionByNpc.size > Math.max(64, targets.length * 2)) {
            for (const npcId of cache.provocationVersionByNpc.keys()) {
                if (!cache.byUuid.has(npcId)) {
                    cache.provocationVersionByNpc.delete(npcId);
                }
            }
        }
        cache.frame = frame;
        cache.time = time;
        cache.count = targets.length;
        return cache.byUuid;
    }
    const map = new Map<string, TargetCandidate>();
    for (let i = 0; i < targets.length; i++) {
        const cand = targets[i]!;
        map.set(cand[0], cand);
    }
    return map;
}

export const ChooseRandomTargetAI = new System({
    name: 'ChooseRandomTarget',
    during: [ChooseRandomTargetAIPhase],
    args: [TargetComponent, TargetsQuery, ChooseRandomTargetComponent,
        TimeResource, UUID, MovementStateComponent, Entities, GovernmentRelationResource,
        ProvocationResource, MultiplayerData, PlatformResource,
        GovtComponent, NpcAIComponent, NpcCombatRoleComponent,
        Optional(ShipDataComponent),
        Optional(DestructionStartedComponent),
        Optional(ArmorComponent),
        Optional(NpcTargetLookupCacheResource)] as const,
    step(target, targets, randomTargetData, time, uuid, movementState, entities,
        relationStore, provocations, multiplayer, platform, government,
        _npcAI, combatRole, shipData, destructionStarted, armor, lookupCache) {
        if (platform !== "node" || multiplayer.owner !== "server") {
            return;
        }
        if (destructionStarted || armor && armor.current <= 0) {
            target.target = undefined;
            return;
        }

        const candidateByUuid = getCandidateLookupMap(lookupCache, targets, time.frame, time.time);
        const currentCandidate = target.target
            ? candidateByUuid.get(target.target)
            : undefined;
        let invalidatedCurrentTarget = false;
        if (target.target && (
            target.target === uuid
            || !currentCandidate
            || currentCandidate[4] !== undefined
            || currentCandidate[9] !== undefined
            || currentCandidate[12] === true
            || currentCandidate[10]?.phase === 'departing'
            || currentCandidate[10]?.phase === 'arriving'
            || (currentCandidate[11]?.cloaked && (currentCandidate[11]?.alpha ?? 1) < 0.5)
            || currentCandidate[3]?.id === government.id
            || currentCandidate[3] !== undefined
            && relationStore.relation(
                government.id,
                currentCandidate[3].id,
            ) === "ally"
        )) {
            target.target = undefined;
            invalidatedCurrentTarget = true;
        }

        const lastProvVersion = lookupCache?.provocationVersionByNpc.get(uuid);
        const provocationChanged = lastProvVersion !== provocations.version
            && (lastProvVersion !== undefined || provocations.version > 0);
        if (
            !invalidatedCurrentTarget
            && !provocationChanged
            && (randomTargetData.nextTime ?? 0) > time.time
            && (target.target ? entities.has(target.target) : true)
        ) {
            return;
        }

        const retryDelayMs = randomTargetData.interval > 0 ? 100 : 0;
        const selfGovernment = relationStore.getCached(government.id);
        if (!selfGovernment) {
            // Government data is asynchronous. Retry promptly once it has
            // arrived instead of waiting for the normal target interval.
            randomTargetData.nextTime = time.time + retryDelayMs;
            target.target = undefined;
            return;
        }

        lookupCache?.provocationVersionByNpc.set(uuid, provocations.version);
        const idleInterval = randomTargetData.interval > 0
            ? Math.min(randomTargetData.interval, IDLE_TARGET_RECHECK_MS)
            : 0;
        randomTargetData.nextTime = time.time + randomTargetData.interval;
        const profile = shipData ? getShipAIProfile(shipData) : undefined;
        const validTargets = getValidTargets(
            targets,
            uuid,
            government.id,
            selfGovernment,
            relationStore,
            provocations,
            combatRole === "military",
            profile?.initiatesCombat ?? true,
            profile?.policesPiracy ?? false,
        );
        if (hasUnresolvedTargetGovernment(
            targets,
            uuid,
            government.id,
            relationStore,
        )) {
            // Incomplete government JSON must not dump a live lock. Retry
            // picking a *new* target shortly; keep whoever we already have.
            randomTargetData.nextTime = time.time + retryDelayMs;
            return;
        }

        const defending = Boolean(target.target
            && isPersonallyProvoked(provocations, uuid, target.target)
            && entities.has(target.target));
        const returningFire = validTargets.some(id =>
            isPersonallyProvoked(provocations, uuid, id));
        if (defending) {
            // MaxOdds is for opening a fight, not for dropping one you are
            // already in. A freighter that just got shot would otherwise
            // decide the player is too strong and wander off.
            randomTargetData.nextTime = time.time + randomTargetData.interval;
            return;
        }

        if (!returningFire && shipData && selfGovernment.maxOdds !== undefined
            && validTargets.length > 0) {
            const targetIds = new Set(validTargets);
            const friendCandidates = targets.filter(candidate => {
                const candidateGovernment = candidate[3];
                return candidate[0] === uuid
                    || candidateGovernment !== undefined
                    && (
                        candidateGovernment.id === government.id
                        || relationStore.relation(
                            government.id,
                            candidateGovernment.id,
                        ) === "ally"
                    );
            });
            const enemyCandidates = targets
                .filter(candidate => targetIds.has(candidate[0]));
            if ([...friendCandidates, ...enemyCandidates]
                .some(candidate => combatStrengthOf(candidate) === undefined)) {
                randomTargetData.nextTime = time.time + retryDelayMs;
                return;
            }
            const friends = friendCandidates
                .map(combatStrengthOf) as CombatStrengthInput[];
            const enemies = enemyCandidates
                .map(combatStrengthOf) as CombatStrengthInput[];
            if (!combatOddsAreFavorable(
                friends,
                enemies,
                selfGovernment.maxOdds,
            )) {
                target.target = undefined;
                randomTargetData.nextTime = time.time + idleInterval;
                return;
            }
        }
        let bestTargetUuid: string | undefined;
        let bestScore = -Infinity;
        for (const targetId of validTargets) {
            const cand = candidateByUuid.get(targetId);
            if (!cand) continue;
            const dx = wrappedDelta(movementState.position.x, cand[1].position.x);
            const dy = wrappedDelta(movementState.position.y, cand[1].position.y);
            const dist = Math.hypot(dx, dy);
            const proximityScore = 1_000 / (dist + 180);
            const provokedBonus = isPersonallyProvoked(provocations, uuid, targetId) ? 3.0 : 0;
            const hysteresisBonus = targetId === target.target ? 1.2 : 0;
            const candShipData = cand[6];
            const threatBonus = candShipData && candShipData.strength > 0
                ? Math.min(1.6, candShipData.strength / 60)
                : 0;
            const candShield = cand[7];
            const candArmor = cand[13];
            const maxHp = (candShield?.max ?? 0) + (candArmor?.max ?? 0);
            const curHp = (candShield?.current ?? 0) + (candArmor?.current ?? 0);
            const hpRatio = maxHp > 0 ? Math.max(0, Math.min(1, curHp / maxHp)) : 1;
            const lowHpFinishBonus = (1 - hpRatio) * 2.0;
            const score = proximityScore
                + provokedBonus
                + hysteresisBonus
                + threatBonus
                + lowHpFinishBonus;
            if (
                score > bestScore + 1e-6
                || (Math.abs(score - bestScore) <= 1e-6
                    && bestTargetUuid !== undefined
                    && targetId.localeCompare(bestTargetUuid) < 0)
            ) {
                bestScore = score;
                bestTargetUuid = targetId;
            }
        }

        target.target = bestTargetUuid;
        if (!bestTargetUuid) {
            randomTargetData.nextTime = time.time + idleInterval;
        }
    }
});

export const WARSHIP_SEARCH_DURATION_MS = 30_000;

function departureSystem(
    gameData: GameDataInterface,
    systemId: string,
    currentHeading?: number,
): string | undefined {
    const current = gameData.data.System.getCached(systemId);
    const links = current?.links ?? [];
    const available = links.filter(
        link => gameData.data.System.getCached(link) !== undefined,
    );
    if (available.length === 0) {
        return undefined;
    }
    if (currentHeading === undefined || !current?.position || available.length === 1) {
        return available[0];
    }
    const headingX = Math.sin(currentHeading);
    const headingY = -Math.cos(currentHeading);
    let bestLink = available[0];
    let bestAlignment = -Infinity;
    for (const link of available) {
        const neighbour = gameData.data.System.getCached(link);
        if (!neighbour?.position) {
            continue;
        }
        const dx = neighbour.position[0] - current.position[0];
        const dy = neighbour.position[1] - current.position[1];
        const len = Math.hypot(dx, dy);
        if (len <= 1e-5) {
            continue;
        }
        const alignment = (dx / len) * headingX + (dy / len) * headingY;
        if (alignment > bestAlignment) {
            bestAlignment = alignment;
            bestLink = link;
        }
    }
    return bestLink;
}

export const NpcPurposeAI = new System({
    name: "NpcPurposeAI",
    during: [NpcPurposeAIPhase],
    after: [ChooseRandomTargetAI],
    args: [
        TargetComponent,
        UUID,
        GetEntity,
        Entities,
        TargetsQuery,
        MovementStateComponent,
        Optional(WeaponsStateComponent),
        GameDataResource,
        ShipDataComponent,
        GovtComponent,
        GovernmentRelationResource,
        ProvocationResource,
        Optional(ShieldComponent),
        Optional(NpcFleeComponent),
        Optional(NpcDepartureComponent),
        Optional(JumpStateComponent),
        // A world without a system id, such as a focused test harness, simply
        // has nowhere to jump to; that must not stop NpcPlugin from loading.
        Optional(SystemIdResource),
        Emit,
        MultiplayerData,
        PlatformResource,
        NpcAIComponent,
        Optional(DestructionStartedComponent),
        Optional(ArmorComponent),
        TimeResource,
        Optional(WanderComponent),
        Optional(CommandedEscortComponent),
    ] as const,
    step(target, uuid, entity, entities, targets, movement, weapons, gameData,
        shipData, governmentRef, governments, provocations, shield, fleeing,
        departing, jumpState, systemId, emit, multiplayer, platform, _npc,
        destructionStarted, armor, time, wander, commandedEscort) {
        if (platform !== "node" || multiplayer.owner !== "server"
            || destructionStarted || armor && armor.current <= 0
            || commandedEscort !== undefined
            || entity.components.has(SourceComponent)
            || entity.components.has(ConquestBotComponent)) {
            entity.components.delete(NpcFleeComponent);
            return;
        }

        const profile = getShipAIProfile(shipData);
        const government = governments.getCached(governmentRef.id);
        if (!government) {
            return;
        }

        const targetId = target.target;
        if (targetId && !entities.has(targetId)) {
            target.target = undefined;
        }
        const activeTargetId = target.target;
        const targetEntity = activeTargetId ? entities.get(activeTargetId) : undefined;
        const targetCloak = targetEntity?.components.get(CloakStateComponent);
        if (targetCloak?.cloaked && targetCloak.alpha < 0.5) {
            target.target = undefined;
        }
        const targetMovement = targetEntity?.components
            .get(MovementStateComponent);
        const targetDistance = targetMovement
            ? targetMovement.position.subtract(movement.position).length
            : 0;
        const personallyProvoked = Boolean(activeTargetId
            && isPersonallyProvoked(provocations, uuid, activeTargetId));
        const weaponRange = getMaximumWeaponRange(weapons, gameData);
        const isAlreadyFleeing = Boolean(fleeing && fleeing.threat === activeTargetId);
        const governmentRetreat = shouldWarshipRetreat(
            profile, government, shield, isAlreadyFleeing);
        const fleeFromAttacker = Boolean(activeTargetId && targetMovement
            && shouldFleeFromAttacker(
                profile,
                personallyProvoked,
                targetDistance,
                weaponRange,
                shield,
                isAlreadyFleeing,
            ));

        if (activeTargetId && targetMovement
            && (governmentRetreat || fleeFromAttacker)) {
            const reason = governmentRetreat
                ? "retreat"
                : profile.fleesWhenAttacked ? "attacked" : "out-of-range";
            // The Bible specifies when running starts but not a manoeuvring
            // distance. Receding by the existing fallback combat standoff each
            // controller step keeps the ship running until the threat breaks.
            const state: NpcFleeState = {
                threat: activeTargetId,
                distance: targetDistance + DEFAULT_COMBAT_STANDOFF,
                reason,
            };
            if (fleeing) {
                Object.assign(fleeing, state);
            } else {
                entity.components.set(NpcFleeComponent, state);
            }
        } else {
            entity.components.delete(NpcFleeComponent);
        }

        const searchElapsed = wander?.enteredAt !== undefined
            && time.time - wander.enteredAt >= WARSHIP_SEARCH_DURATION_MS;
        const shouldLeave = governmentRetreat
            || profile.jumpsWithoutEnemies && !target.target && searchElapsed
            && !hasUnresolvedTargetGovernment(
                targets,
                uuid,
                governmentRef.id,
                governments,
            );
        if (!shouldLeave || departing || jumpState || !systemId) {
            return;
        }
        const destination = departureSystem(
            gameData,
            systemId,
            movement.rotation.angle,
        );
        if (!destination) {
            return;
        }
        entity.components.set(NpcDepartureComponent, undefined);
        emit(InitiateJumpEvent, { to: destination }, [uuid]);
    },
});

const ParkingPlanetsQuery = new Query([
    MovementStateComponent,
    PlanetComponent,
] as const, "NpcParkingPlanets");

export const ParkInterceptorAI = new System({
    name: "ParkInterceptorAI",
    after: [NpcPurposeAI],
    args: [
        MovementStateComponent,
        MovementPhysicsComponent,
        TargetComponent,
        ParkingPlanetsQuery,
        ShipDataComponent,
        MultiplayerData,
        PlatformResource,
        NpcAIComponent,
        Optional(NpcFleeComponent),
        Optional(JumpStateComponent),
        Optional(DestructionStartedComponent),
        Optional(ArmorComponent),
        Optional(CommandedEscortComponent),
        Optional(ConquestBotComponent),
        Optional(SourceComponent),
    ] as const,
    step(movement, physics, target, planets, shipData, multiplayer, platform,
        _npc, fleeing, jumpState, destructionStarted, armor, commandedEscort, conquestBot, source) {
        const profile = getShipAIProfile(shipData);
        if (platform !== "node" || multiplayer.owner !== "server"
            || commandedEscort !== undefined
            || conquestBot !== undefined
            || source !== undefined
            || target.target || !profile.parksWithoutEnemies || fleeing
            || jumpState || destructionStarted || armor && armor.current <= 0) {
            return;
        }
        const planet = planets
            .map(([candidate]) => candidate)
            .sort((a, b) => {
                const distanceA =
                    a.position.subtract(movement.position).lengthSquared;
                const distanceB =
                    b.position.subtract(movement.position).lengthSquared;
                return distanceA - distanceB;
            })[0];
        if (!planet) {
            return;
        }
        // "Parks in orbit" has no radius in the Bible. The existing fallback
        // combat standoff gives a stable nearby station without overlapping
        // the stellar.
        const command = approachTarget(movement, planet, physics, {
            standoff: DEFAULT_COMBAT_STANDOFF,
        });
        movement.turnTo = command.turnTo instanceof Angle
            ? new Angle(command.turnTo.angle)
            : command.turnTo;
        movement.accelerating = command.accelerating;
        movement.turnBack = command.turnBack;
        if (command.turnTo === null && !command.turnBack) {
            movement.turning = 0;
        }
    },
});


function getWanderHeadingDrift(uuid: string, time: number): number {
    const slot = Math.floor(time / 18_000);
    const mixed = (fnv1a32(uuid) + Math.imul(slot, 0x9e3779b9)) >>> 0;
    const normalized = mixed / 0x1_0000_0000;
    return (normalized - 0.5) * 0.32;
}

const WanderAI = new System({
    name: "NpcWanderAI",
    args: [MovementStateComponent, TargetComponent, WanderComponent,
        TimeResource, UUID, MultiplayerData, PlatformResource,
        NpcAIComponent, Optional(DestructionStartedComponent),
        Optional(ArmorComponent), Optional(JumpStateComponent),
        Optional(ConquestBotComponent)] as const,
    step(movementState, target, wander, time, uuid, multiplayer, platform,
        _npcAI, destructionStarted, armor, jumpState, conquestBot) {
        if (platform !== "node" || multiplayer.owner !== "server"
            || target.target || conquestBot !== undefined) {
            return;
        }
        if (destructionStarted || armor && armor.current <= 0) {
            movementState.turnTo = null;
            movementState.accelerating = 0;
            return;
        }
        if (jumpState) {
            return;
        }
        if (wander.enteredAt === undefined) {
            wander.enteredAt = time.time;
        }
        if (wander.heading === undefined) {
            wander.heading = movementState.rotation.angle;
            wander.nextTurnAt = time.time + 18_000;
        } else if (time.time >= wander.nextTurnAt) {
            const distFromOrigin = Math.hypot(
                movementState.position.x,
                movementState.position.y,
            );
            if (distFromOrigin > 3_200) {
                wander.heading = Math.atan2(
                    -movementState.position.x,
                    movementState.position.y,
                ) + getWanderHeadingDrift(uuid, time.time);
            } else {
                wander.heading += getWanderHeadingDrift(uuid, time.time);
            }
            wander.nextTurnAt = time.time + 18_000;
        }
        movementState.turnTo = new Angle(wander.heading);
        movementState.accelerating = 1;
    },
});


export const CUSTOMS_SCAN_DISTANCE = 350;
export const CUSTOMS_SCAN_COOLDOWN_MS = 30_000;
const CUSTOMS_SCAN_TICK_INTERVAL_MS = 500;

interface CustomsScanState {
    lastTickAt?: number;
    readonly lastScanByPair: Map<string, number>;
}

const CustomsScanStateResource =
    new Resource<CustomsScanState>("NpcCustomsScanState");

function createCustomsScanState(): CustomsScanState {
    return {
        lastTickAt: undefined,
        lastScanByPair: new Map(),
    };
}

export interface ContrabandDetectionResult {
    hasContraband: boolean;
    illegalHolds: Array<{
        commodity: string;
        tons: number;
        originPlanetId?: string | null;
    }>;
    illegalMissionCargo: boolean;
    illegalOutfits: string[];
}

function scanMaskMatches(itemMask: number | undefined, govtMask: number): boolean {
    if (!itemMask || !govtMask) {
        return false;
    }
    return (itemMask & govtMask) !== 0;
}

/**
 * Inspect a player's cargo holds and installed outfits against a patrolling
 * government's `scanMask` (EV Nova gövt/ScanMask + ScanFine enforcement).
 */
export function detectPlayerContraband(
    playerState: PlayerState,
    outfits: OutfitsState | undefined,
    govt: GovernmentData,
    gameData: GameDataInterface,
): ContrabandDetectionResult {
    const govtScanMask = (govt as GovernmentData & { scanMask?: number }).scanMask ?? 0;
    const illegalHolds: ContrabandDetectionResult['illegalHolds'] = [];
    let illegalMissionCargo = false;
    const illegalOutfits: string[] = [];

    const junkTable = gameData.data.Junk;
    for (let i = 0; i < playerState.holds.length; i++) {
        const hold = playerState.holds[i]!;
        if (!(hold.tons > 0)) {
            continue;
        }
        if (hold.isMissionCargo) {
            for (let m = 0; m < playerState.activeMissions.length; m++) {
                const active = playerState.activeMissions[m]!;
                if (active.state !== 'active') continue;
                const missionMask = (active.missionData as { scanMask?: number } | undefined)?.scanMask;
                if (scanMaskMatches(missionMask, govtScanMask)) {
                    illegalMissionCargo = true;
                    break;
                }
            }
            continue;
        }
        let junk: { id: string; name: string; lcName?: string; scanMask: number } | undefined =
            junkTable?.getCached?.(hold.commodity);
        if (junk && junk.id === 'default' && hold.commodity !== 'default') {
            junk = undefined;
        }
        if (!junk && junkTable) {
            const needle = hold.commodity.toLowerCase();
            const mapValues = (junkTable as unknown as {
                map?: Map<string, { id: string; name: string; lcName?: string; scanMask: number }>;
            }).map?.values();
            const candidates = junkTable.gotten && Object.keys(junkTable.gotten).length > 0
                ? Object.values(junkTable.gotten)
                : (mapValues ? [...mapValues] : []);
            for (const candidate of candidates) {
                if (
                    candidate
                    && (candidate.name.toLowerCase() === needle
                        || candidate.lcName?.toLowerCase() === needle
                        || candidate.id === hold.commodity)
                ) {
                    junk = candidate;
                    break;
                }
            }
        }
        if (junk && scanMaskMatches(junk.scanMask, govtScanMask)) {
            illegalHolds.push({
                commodity: hold.commodity,
                tons: hold.tons,
                originPlanetId: hold.originPlanetId ?? null,
            });
        }
    }

    if (outfits && outfits.size > 0) {
        for (const [outfitId, { count }] of outfits) {
            if (count <= 0) continue;
            const outfit = gameData.data.Outfit?.getCached?.(outfitId) as
                (OutfitData & { scanMask?: number }) | undefined;
            if (!outfit) continue;
            const illegalByMask = scanMaskMatches(outfit.scanMask, govtScanMask);
            if (illegalByMask) {
                illegalOutfits.push(outfit.name || outfitId);
            }
        }
    }

    return {
        hasContraband: illegalHolds.length > 0 || illegalMissionCargo || illegalOutfits.length > 0,
        illegalHolds,
        illegalMissionCargo,
        illegalOutfits,
    };
}

const CustomsPatrolsQuery = new Query([
    UUID,
    MovementStateComponent,
    GovtComponent,
    NpcAIComponent,
    NpcCombatRoleComponent,
    MultiplayerData,
    Optional(DisabledComponent),
    Optional(DestructionStartedComponent),
    Optional(ArmorComponent),
    Optional(JumpStateComponent),
    Optional(ConquestBotComponent),
    Optional(HiredEscortComponent),
] as const, "NpcCustomsPatrols");

const CustomsPlayersQuery = new Query([
    UUID,
    MovementStateComponent,
    PlayerStateComponent,
    MultiplayerData,
    Optional(OutfitsStateComponent),
    Optional(PlayerDeathComponent),
    Optional(DestructionStartedComponent),
    Optional(JumpStateComponent),
    Optional(CloakStateComponent),
] as const, "NpcCustomsPlayers");

/**
 * Story Co-op customs enforcement: military patrols belonging to a government
 * with `scanFine > 0` scan nearby human pilots for contraband cargo or illegal
 * outfits, issuing fines, confiscating non-mission contraband, updating legal
 * records, and turning hostile if the pilot cannot pay or becomes wanted.
 */
export const NpcCustomsScanSystem = new System({
    name: "NpcCustomsScanSystem",
    after: [MovementSystem],
    before: [ChooseRandomTargetAIPhase],
    args: [
        SingletonComponent,
        CustomsPatrolsQuery,
        CustomsPlayersQuery,
        Entities,
        GovernmentRelationResource,
        ProvocationResource,
        GameDataResource,
        TimeResource,
        PlatformResource,
        CustomsScanStateResource,
        Optional(RealmModeResource),
        Optional(ServerReconciliationResource),
    ] as const,
    step(
        _singleton,
        patrols,
        players,
        entities,
        relationStore,
        provocations,
        gameData,
        time,
        platform,
        scanState,
        realmMode,
        reconciliation,
    ) {
        if (
            platform !== "node"
            || isArenaRealmMode(realmMode)
            || patrols.length === 0
            || players.length === 0
        ) {
            return;
        }
        const now = time.time;
        if (
            scanState.lastTickAt !== undefined
            && now >= scanState.lastTickAt
            && now - scanState.lastTickAt < CUSTOMS_SCAN_TICK_INTERVAL_MS
        ) {
            return;
        }
        scanState.lastTickAt = now;

        if (scanState.lastScanByPair.size > 128) {
            for (const [key, scannedAt] of scanState.lastScanByPair) {
                if (now < scannedAt || now - scannedAt >= CUSTOMS_SCAN_COOLDOWN_MS) {
                    scanState.lastScanByPair.delete(key);
                }
            }
        }

        const scanRangeSq = CUSTOMS_SCAN_DISTANCE * CUSTOMS_SCAN_DISTANCE;
        for (let pIdx = 0; pIdx < players.length; pIdx++) {
            const [
                playerUuid,
                playerMov,
                playerState,
                playerMp,
                playerOutfits,
                playerDeath,
                playerDying,
                playerJump,
                playerCloak,
            ] = players[pIdx]!;
            if (
                playerMp.owner === "server"
                || isArenaMode(playerState)
                || playerDeath
                || playerDying
                || playerJump
                || (playerCloak?.cloaked && playerCloak.alpha < 0.5)
            ) {
                continue;
            }

            for (let nIdx = 0; nIdx < patrols.length; nIdx++) {
                const [
                    patrolUuid,
                    patrolMov,
                    govtRef,
                    _npcAI,
                    combatRole,
                    patrolMp,
                    patrolDisabled,
                    patrolDying,
                    patrolArmor,
                    patrolJump,
                    conquestBot,
                    hiredEscort,
                ] = patrols[nIdx]!;
                if (
                    patrolMp.owner !== "server"
                    || combatRole !== "military"
                    || conquestBot
                    || hiredEscort
                    || patrolDisabled === true
                    || patrolDying
                    || (patrolArmor && patrolArmor.current <= 0)
                    || patrolJump
                ) {
                    continue;
                }
                const govt = relationStore.getCached(govtRef.id);
                if (!govt || !(govt.scanFine && govt.scanFine > 0)) {
                    continue;
                }
                const dx = wrappedDelta(patrolMov.position.x, playerMov.position.x);
                const dy = wrappedDelta(patrolMov.position.y, playerMov.position.y);
                if (dx * dx + dy * dy > scanRangeSq) {
                    continue;
                }

                const pairKey = `${patrolUuid}:${playerUuid}`;
                const lastScan = scanState.lastScanByPair.get(pairKey);
                if (lastScan !== undefined && now >= lastScan && now - lastScan < CUSTOMS_SCAN_COOLDOWN_MS) {
                    continue;
                }
                scanState.lastScanByPair.set(pairKey, now);

                const detection = detectPlayerContraband(
                    playerState,
                    playerOutfits,
                    govt,
                    gameData,
                );
                if (!detection.hasContraband) {
                    continue;
                }

                const fine = Math.max(0, Math.floor(govt.scanFine));
                const currentCredits = Math.max(0, playerState.credits ?? 0);
                const paid = Math.min(currentCredits, fine);
                playerState.credits = currentCredits - paid;

                for (let h = 0; h < detection.illegalHolds.length; h++) {
                    const illegal = detection.illegalHolds[h]!;
                    releaseCargo(
                        playerState,
                        illegal.commodity,
                        illegal.tons,
                        false,
                        illegal.originPlanetId ?? null,
                    );
                }

                const govtKey = govt.id || resourceId(govtRef.id);
                if ((govt.penalties?.smuggling ?? 0) > 0) {
                    playerState.legalRecords = applyCrime(
                        playerState.legalRecords,
                        "smuggling",
                        {
                            victim: govtKey,
                            governments: new Map([[govtKey, govt]]),
                        },
                    );
                }

                const playerEnt = entities.get(playerUuid);
                const authority = playerEnt?.components.get(CombatAuthorityComponent);
                if (authority && !authority.retired && playerEnt) {
                    authority.state.credits = playerState.credits;
                    authority.state.legalRecords = { ...playerState.legalRecords };
                    if (detection.illegalHolds.length > 0) {
                        noteServerHolds(
                            playerMp.owner,
                            playerState.holds,
                            reconciliation,
                            authority,
                        );
                    }
                    authority.commit();
                    authority.project(playerEnt);
                    reconciliation?.requestPlayerStateEcho(playerMp.owner);
                }

                const updatedRecord = recordFor(playerState.legalRecords, govtKey, govt);
                const unpaid = paid < fine;
                const wanted = isCriminal(updatedRecord, govt.crimeTolerance ?? 0);
                if (unpaid || wanted) {
                    recordPersonalProvocation(provocations, patrolUuid, playerUuid, now);
                    recordProvocation(
                        provocations,
                        govtRef.id,
                        playerUuid,
                        now,
                        patrolUuid,
                        "deliberate-targeting",
                    );
                }

                const foundLabels: string[] = [];
                if (detection.illegalHolds.length > 0) {
                    foundLabels.push(detection.illegalHolds.map(h => h.commodity).join(", "));
                }
                if (detection.illegalMissionCargo) {
                    foundLabels.push("illegal cargo");
                }
                if (detection.illegalOutfits.length > 0) {
                    foundLabels.push(detection.illegalOutfits.join(", "));
                }
                const foundSummary = foundLabels.join("; ") || "contraband";
                const statusSuffix = unpaid
                    ? " (insufficient credits - arrest warrant issued)"
                    : (wanted ? " (criminal status reached)" : "");
                playerEnt?.components.set(BoardingNoticeComponent, {
                    text: `CUSTOMS SCAN (${govt.name}): Detected ${foundSummary}. Fined ${paid.toLocaleString()} cr${statusSuffix}.`,
                });
            }
        }
    },
});

/**
 * Built here rather than in miner_ai.ts so that module does not have to
 * import this one back, which would leave the ordering markers undefined.
 */
const MinerSystems = createMinerSystems({
    chooseTarget: ChooseRandomTargetAI,
    follow: FollowAI,
});

export const NpcPlugin: Plugin = {
    name: 'NpcPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        deltaMaker.addComponent(GovtComponent, {
            componentType: GovtDataCodec,
        });
        world.addComponent(GovtComponent);
        world.resources.set(
            GovernmentRelationResource,
            new GovernmentRelationStore(world.resources.get(GameDataResource)!),
        );
        world.resources.set(ProvocationResource, createProvocationState());
        world.resources.set(NpcTargetLookupCacheResource, createNpcTargetLookupCache());
        world.resources.set(CustomsScanStateResource, createCustomsScanState());
        addNpcAIPhases(world);
        world.addSystem(NpcHostilitySystems.provocation);
        world.addSystem(NpcHostilitySystems.cleanup);
        world.addSystem(NpcHostilitySystems.playerDeathCleanup);
        if (world.resources.get(PlatformResource) !== 'browser') {
            world.addSystem(NpcCustomsScanSystem);
        }
        world.addSystem(ChooseRandomTargetAI);
        world.addSystem(NpcPurposeAI);
        world.addSystem(MiningShipProvider);
        world.addSystem(MinerSystems.target);
        world.addSystem(MinerSystems.approach);
        world.addSystem(MinerSystems.scoop);
        world.addSystem(WanderAI);
        world.addSystem(ParkInterceptorAI);
        world.addSystem(FollowAI);
        world.addSystem(ShootAllWeaponsAI);
        world.addSystem(DeathAISystem);
    },
    remove(world) {
        world.removeSystem(NpcHostilitySystems.provocation);
        world.removeSystem(NpcHostilitySystems.cleanup);
        world.removeSystem(NpcHostilitySystems.playerDeathCleanup);
        world.removeSystem(NpcCustomsScanSystem);
        world.removeSystem(ChooseRandomTargetAI);
        world.removeSystem(NpcPurposeAI);
        world.removeSystem(MiningShipProvider);
        world.removeSystem(MinerSystems.target);
        world.removeSystem(MinerSystems.approach);
        world.removeSystem(MinerSystems.scoop);
        world.removeSystem(WanderAI);
        world.removeSystem(ParkInterceptorAI);
        world.removeSystem(FollowAI);
        world.removeSystem(ShootAllWeaponsAI);
        world.removeSystem(DeathAISystem);
        world.resources.delete(GovernmentRelationResource);
        world.resources.delete(ProvocationResource);
        world.resources.delete(NpcTargetLookupCacheResource);
        world.resources.delete(CustomsScanStateResource);
    }
}

