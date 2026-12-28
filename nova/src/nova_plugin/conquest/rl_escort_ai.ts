/**
 * Server-only Multi-Agent WASM SIMD128 RL Escort AI Plugin (`RlEscortAiPlugin`).
 *
 * Drives hired player escorts (`HiredEscortComponent`) with our trained Pure-BitNet
 * AttnRes + GRU squad combat policy (`escort_brain.ts`) at 20 Hz (50ms cadence):
 *   - `hold` (V): strictly hands off to `FollowEscortOwner` (zero fire, brake to stop).
 *   - `formation` (K): hands off to `FollowEscortOwner` for crisp naval formations.
 *   - `defend` (D): runs RL bodyguard/peeling policy whenever threats are within 950u
 *     of the flagship (or attacking it), and returns smoothly to formation when clear.
 *   - `attack` (F / right-click enemy): runs RL focus-fire & flanking policy, locking
 *     the ordered target into Slot 0 and avoiding friendly fire & safe-orbit sentries.
 *   - `move` (right-click empty space): flies selected escorts to `[wx, wy]` and holds.
 *
 * Automatically falls back cleanly to heuristic `FollowAI` / `FollowEscortOwner`
 * whenever trained escort weights are absent or disabled.
 *
 * Server-only module: never imported from browser/display/spaceport code (Invariant #7).
 */
import { Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { MovementPhysicsComponent, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { wrappedDelta } from '../ai_steering';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
    ArenaProtectionStateResource,
    findInhabitedPortWithinRadius,
    isArenaShipPairInOutsideCombat,
} from '../arena_protection_component';
import { CloakDeviceComponent, CloakStateComponent } from '../cloaking_plugin';
import { ConquestBotComponent, isArenaMode, isBotRogue, isConquestMode, playerConquestFaction } from '../conquest_config';
import { DisabledComponent, LastAttackerComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import {
    ESCORT_DEFEND_LEASH,
    EscortOrderComponent,
    EscortRetreatComponent,
    EscortRlControlledComponent,
    EscortRosterComponent,
    FollowEscortOwner,
    HiredEscortComponent,
    resolveEffectiveEscortOrder,
} from '../escort_plugin';
import { areSameFleet, SourceComponent } from '../fleet_lineage';
import { GameDataResource } from '../game_data_resource';
import { JumpStateComponent } from '../jump_plugin';
import {
    FollowAIPhase,
    GovtComponent,
    NpcAIComponent,
    ShootAllWeaponsAIPhase,
} from '../npc_components';
import { PlatformResource } from '../platform_plugin';
import { PlayerStateComponent } from '../player_state';
import { ProjectileComponent } from '../projectile_data';
import { isArenaRealmMode, RealmModeResource } from '../realm';
import { ShipComponent } from '../ship_plugin';
import { TargetComponent } from '../target_component';
import { WeaponsStateComponent } from '../weapons_state';
import {
    applyEscortPolicyControls,
    buildEscortObservation,
    ESCORT_ACT_DIM,
    ESCORT_OBS_DIM,
    ESCORT_TGT_DIM,
    EscortAllyCandidate,
    EscortBrainRuntime,
    EscortEnemyCandidate,
    EscortProjCandidate,
    EscortWeightsJson,
    evalEscortPolicy,
    inspectEscortWeaponProfile,
    loadEscortBrainWeights,
    readEntityShipVitals,
} from './escort_brain';
import rawEscortWeights from './escort_weights.json';

const ESCORT_RL_EVAL_INTERVAL_MS = 50; // 20 Hz (matches training dt=50ms)
const ESCORT_RL_DEFEND_ENGAGE_RADIUS = 950;
const ESCORT_RL_ATTACK_SCAN_RADIUS = 1_600;
const ESCORT_RL_RETREAT_THREAT_RADIUS = 1_100;
const ESCORT_RL_RETREAT_DOCK_RADIUS = 260;

interface EscortRlPerEntityState {
    hGru: Float32Array;
    lastEvalAt: number;
    lastAct: Float32Array;
    lastFireBlocked: boolean;
    lastTargetUuid?: string;
}

const RlEscortStateResource = new Resource<Map<string, EscortRlPerEntityState>>('RlEscortStateResource');

let activeEscortWeights: EscortBrainRuntime | undefined = loadEscortBrainWeights(
    rawEscortWeights as unknown as EscortWeightsJson,
);
let rlEscortsEnabled = true;

export function getEscortBrainWeights(): EscortBrainRuntime | undefined {
    return activeEscortWeights;
}

export function hasTrainedEscortWeights(): boolean {
    return Boolean(rlEscortsEnabled && activeEscortWeights?.trained);
}

export function setEscortBrainWeights(weights: EscortBrainRuntime | undefined): void {
    activeEscortWeights = weights;
}

export function setRlEscortsEnabled(enabled: boolean): void {
    rlEscortsEnabled = enabled;
}

// Pre-allocated zero-GC scratch buffers (single-threaded JS server loop)
const obsScratch = new Float32Array(ESCORT_OBS_DIM);
const flScratch = new Float32Array(ESCORT_ACT_DIM);
const tgtScratch = new Float32Array(ESCORT_TGT_DIM);

export const RlEscortAiSystem = new System({
    name: 'RlEscortAiSystem',
    after: [FollowAIPhase, ShootAllWeaponsAIPhase],
    before: [FollowEscortOwner],
    args: [
        HiredEscortComponent,
        MovementStateComponent,
        MovementPhysicsComponent,
        Entities,
        GetEntity,
        UUID,
        Optional(TargetComponent),
        Optional(JumpStateComponent),
        MultiplayerData,
        PlatformResource,
        GameDataResource,
        TimeResource,
        RlEscortStateResource,
        Optional(ArenaProtectionStateResource),
        Optional(RealmModeResource),
    ] as const,
    step(
        escort,
        movement,
        physics,
        entities,
        entity,
        escortUuid,
        targetComp,
        jumpState,
        multiplayer,
        platform,
        gameData,
        time,
        stateMap,
        protectionState,
        realmMode,
    ) {
        if (platform !== 'node' || multiplayer.owner !== 'server' || jumpState) {
            return;
        }
        const brain = rlEscortsEnabled ? activeEscortWeights : undefined;
        if (!brain || !brain.trained) {
            if (entity.components.has(EscortRlControlledComponent)) {
                entity.components.delete(EscortRlControlledComponent);
            }
            return;
        }
        const owner = entities.get(escort.ownerUuid);
        const retreat = entity.components.get(EscortRetreatComponent);
        let effectiveMode: 'defend' | 'attack' | 'move' | 'retreat';
        let effectiveTargetUuid: string | undefined;
        let effectiveWaypoint: readonly [number, number] | undefined;

        if (retreat) {
            // Hybrid smart fighting retreat: if already at dock radius, let FollowEscortOwner complete docking.
            const distToHub = Math.hypot(
                wrappedDelta(movement.position.x, retreat.targetX),
                wrappedDelta(movement.position.y, retreat.targetY),
            );
            if (distToHub <= ESCORT_RL_RETREAT_DOCK_RADIUS) {
                entity.components.delete(EscortRlControlledComponent);
                stateMap.delete(escortUuid);
                return;
            }
            effectiveMode = 'retreat';
            effectiveWaypoint = [retreat.targetX, retreat.targetY];
        } else {
            const ownerContracts = owner?.components.get(EscortRosterComponent)?.contracts
                ?? owner?.components.get(PlayerStateComponent)?.escorts;
            if (!owner || !ownerContracts?.some(c => c.id === escort.contractId)) {
                entity.components.delete(EscortRlControlledComponent);
                return;
            }
            const ownerOrder = owner.components.get(EscortOrderComponent);
            const effOrder = resolveEffectiveEscortOrder(ownerOrder, escort.contractId);

            // `hold` (V) and `formation` (K) stay deterministic inside FollowEscortOwner
            if (effOrder.mode === 'hold' || effOrder.mode === 'formation') {
                entity.components.delete(EscortRlControlledComponent);
                stateMap.delete(escortUuid);
                return;
            }
            effectiveMode = effOrder.mode;
            effectiveTargetUuid = effOrder.targetUuid;
            effectiveWaypoint = effOrder.waypoint;
        }

        const ownerPlayer = owner?.components.get(PlayerStateComponent);
        const ownerMov = owner?.components.get(MovementStateComponent);
        const ownerConquestFaction = ownerPlayer && isConquestMode(ownerPlayer)
            ? playerConquestFaction(ownerPlayer, owner?.components.get(ShipComponent)?.id)
            : undefined;
        const inArena = isArenaRealmMode(realmMode)
            || isArenaMode(ownerPlayer)
            || Boolean(entity.components.get(ArenaProtectionComponent));
        const now = time.time;

        const isOwnFleet = (candUuid: string): boolean =>
            candUuid === escort.ownerUuid
            || candUuid === escortUuid
            || (retreat !== undefined && candUuid === retreat.ownerUuid)
            || areSameFleet(escort.ownerUuid, candUuid, entities)
            || areSameFleet(escortUuid, candUuid, entities);

        const isSameConquestTeam = (candEnt: typeof entity): boolean => {
            if (ownerConquestFaction === undefined) return false;
            const bot = candEnt.components.get(ConquestBotComponent);
            if (bot && isBotRogue(bot, now)) return false;
            const bFac = bot?.factionGovt
                ?? (candEnt.components.get(PlayerStateComponent) && isConquestMode(candEnt.components.get(PlayerStateComponent))
                    ? playerConquestFaction(candEnt.components.get(PlayerStateComponent)!, candEnt.components.get(ShipComponent)?.id)
                    : candEnt.components.get(GovtComponent)?.id);
            return bFac !== undefined && bFac === ownerConquestFaction;
        };

        const isInSafeOrbit = (candUuid: string, candEnt: typeof entity): boolean => {
            const prot = candEnt.components.get(ArenaProtectionComponent);
            if (!inArena && !prot) return false;
            const mv = candEnt.components.get(MovementStateComponent);
            const port = protectionState && mv
                ? findInhabitedPortWithinRadius(
                    protectionState.inhabitedPorts,
                    mv.position.x,
                    mv.position.y,
                    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                )
                : undefined;
            if (!prot?.safeOrbit && !port) return false;
            if (
                isArenaShipPairInOutsideCombat(protectionState, escort.ownerUuid, candUuid, now)
                || isArenaShipPairInOutsideCombat(protectionState, escortUuid, candUuid, now)
            ) {
                return false;
            }
            return true;
        };

        const ownerLastAttacker = owner?.components.get(LastAttackerComponent);
        const selfLastAttacker = entity.components.get(LastAttackerComponent);
        const ownerX = ownerMov?.position.x ?? movement.position.x;
        const ownerY = ownerMov?.position.y ?? movement.position.y;

        // Collect nearby enemies & friendly wingmates
        const enemies: EscortEnemyCandidate[] = [];
        const allies: EscortAllyCandidate[] = [];
        const projectiles: Array<EscortProjCandidate & { ttc: number }> = [];

        const scanRadius = effectiveMode === 'attack'
            ? ESCORT_RL_ATTACK_SCAN_RADIUS
            : (effectiveMode === 'retreat' ? ESCORT_RL_RETREAT_THREAT_RADIUS : ESCORT_RL_DEFEND_ENGAGE_RADIUS);

        for (const [candUuid, candEnt] of entities) {
            if (candUuid === escortUuid) continue;
            if (candEnt.components.has(ProjectileComponent)) {
                const src = candEnt.components.get(SourceComponent);
                if (src && isOwnFleet(src)) continue;
                const pm = candEnt.components.get(MovementStateComponent);
                if (!pm) continue;
                const dx = wrappedDelta(movement.position.x, pm.position.x);
                const dy = wrappedDelta(movement.position.y, pm.position.y);
                if (dx * dx + dy * dy > 650 * 650) continue;
                const rvx = pm.velocity.x - movement.velocity.x;
                const rvy = pm.velocity.y - movement.velocity.y;
                const dot = dx * rvx + dy * rvy;
                if (dot >= 0) continue;
                const rvSq = rvx * rvx + rvy * rvy;
                const ttc = rvSq > 1 ? -dot / rvSq : 2.5;
                if (ttc <= 2.2) {
                    projectiles.push({ x: pm.position.x, y: pm.position.y, vx: pm.velocity.x, vy: pm.velocity.y, ttc });
                }
                continue;
            }
            if (
                candEnt.components.get(DisabledComponent) === true
                || candEnt.components.has(DestructionStartedComponent)
            ) {
                continue;
            }
            const mv = candEnt.components.get(MovementStateComponent);
            if (!mv) continue;

            if (isOwnFleet(candUuid)) {
                const vit = readEntityShipVitals(candEnt);
                allies.push({
                    uuid: candUuid,
                    x: mv.position.x,
                    y: mv.position.y,
                    vx: mv.velocity.x,
                    vy: mv.velocity.y,
                    hpRatio: vit.hpRatio,
                    isFlagship: candUuid === escort.ownerUuid,
                });
                continue;
            }

            if (
                !candEnt.components.has(ShipComponent)
                && !candEnt.components.has(NpcAIComponent)
                && !candEnt.components.has(PlayerStateComponent)
            ) {
                continue;
            }
            if (isSameConquestTeam(candEnt)) continue;

            const isOrdered = effectiveMode === 'attack' && effectiveTargetUuid === candUuid;
            const candTgt = candEnt.components.get(TargetComponent)?.target;
            const attackingFlagship = candTgt === escort.ownerUuid
                || ownerLastAttacker === candUuid
                || candTgt === escortUuid
                || selfLastAttacker === candUuid;

            const refX = effectiveMode === 'retreat' ? movement.position.x : ownerX;
            const refY = effectiveMode === 'retreat' ? movement.position.y : ownerY;
            const distToRef = Math.hypot(
                wrappedDelta(refX, mv.position.x),
                wrappedDelta(refY, mv.position.y),
            );
            if (!isOrdered && !attackingFlagship && distToRef > scanRadius) {
                continue;
            }
            // In defend mode, only engage actual attackers or Arena hostiles within leash
            if (effectiveMode === 'defend' && !attackingFlagship && !inArena) {
                continue;
            }
            const vit = readEntityShipVitals(candEnt);
            enemies.push({
                uuid: candUuid,
                x: mv.position.x,
                y: mv.position.y,
                vx: mv.velocity.x,
                vy: mv.velocity.y,
                angle: mv.rotation.angle,
                hpRatio: vit.hpRatio,
                combatPower: vit.combatPower,
                isOrderedTarget: isOrdered,
                isAttackingFlagship: attackingFlagship,
                inSafeOrbit: isInSafeOrbit(candUuid, candEnt),
            });
        }

        // In defend mode with no threats nearby, return cleanly to crisp FollowEscortOwner formation!
        const actionableEnemies = enemies.filter(e => !e.inSafeOrbit);
        const hasActionableEnemy = actionableEnemies.length > 0;
        if (effectiveMode === 'defend' && !hasActionableEnemy) {
            entity.components.delete(EscortRlControlledComponent);
            return;
        }
        // In retreat mode with NO pursuers and NO incoming hostile projectiles, let FollowEscortOwner
        // burn straight to the safe hub at full speed! Take over with RL as soon as chased/shot at.
        if (effectiveMode === 'retreat') {
            const hasPursuer = actionableEnemies.some(e =>
                Math.hypot(wrappedDelta(movement.position.x, e.x), wrappedDelta(movement.position.y, e.y))
                    <= ESCORT_RL_RETREAT_THREAT_RADIUS,
            );
            if (!hasPursuer && projectiles.length === 0) {
                entity.components.delete(EscortRlControlledComponent);
                return;
            }
        }
        // In move mode with no nearby combat threats (pure transit or parked at waypoint),
        // let FollowEscortOwner fly a crisp direct course and brake cleanly on arrival.
        if (effectiveMode === 'move' && effectiveWaypoint) {
            const hasNearbyThreat = actionableEnemies.some(e =>
                Math.hypot(wrappedDelta(movement.position.x, e.x), wrappedDelta(movement.position.y, e.y)) <= 900,
            );
            if (!hasNearbyThreat) {
                entity.components.delete(EscortRlControlledComponent);
                return;
            }
        }
        // In attack mode, hand off long-range pursuit (> 1,400u) to FollowAI so escorts
        // burn straight to intercept, then hand back to RL dogfighting inside 1,400u.
        if (effectiveMode === 'attack') {
            if (!hasActionableEnemy) {
                entity.components.delete(EscortRlControlledComponent);
                return;
            }
            const nearestActionableDist = Math.min(
                ...actionableEnemies.map(e =>
                    Math.hypot(wrappedDelta(movement.position.x, e.x), wrappedDelta(movement.position.y, e.y)),
                ),
            );
            if (nearestActionableDist > 1_400) {
                entity.components.delete(EscortRlControlledComponent);
                return;
            }
        }

        let st = stateMap.get(escortUuid);
        if (!st || st.hGru.length !== brain.gruDim) {
            if (stateMap.size >= 16) {
                for (const key of stateMap.keys()) {
                    if (!entities.has(key)) stateMap.delete(key);
                }
            }
            st = {
                hGru: new Float32Array(brain.gruDim),
                lastEvalAt: -1e9,
                lastAct: new Float32Array(ESCORT_ACT_DIM),
                lastFireBlocked: false,
            };
            stateMap.set(escortUuid, st);
        }

        // 20 Hz cadence (re-apply cached action smoothly on intermediate 60 Hz ticks)
        if (now - st.lastEvalAt >= ESCORT_RL_EVAL_INTERVAL_MS || st.lastEvalAt > now) {
            st.lastEvalAt = now;

            enemies.sort((a, b) => {
                if (a.isOrderedTarget !== b.isOrderedTarget) return a.isOrderedTarget ? -1 : 1;
                if (effectiveMode === 'defend' && a.isAttackingFlagship !== b.isAttackingFlagship) {
                    return a.isAttackingFlagship ? -1 : 1;
                }
                const da = Math.hypot(wrappedDelta(movement.position.x, a.x), wrappedDelta(movement.position.y, a.y));
                const db = Math.hypot(wrappedDelta(movement.position.x, b.x), wrappedDelta(movement.position.y, b.y));
                return da - db;
            });
            allies.sort((a, b) => {
                if (a.isFlagship !== b.isFlagship) return a.isFlagship ? -1 : 1;
                const da = Math.hypot(wrappedDelta(movement.position.x, a.x), wrappedDelta(movement.position.y, a.y));
                const db = Math.hypot(wrappedDelta(movement.position.x, b.x), wrappedDelta(movement.position.y, b.y));
                return da - db;
            });
            projectiles.sort((a, b) => a.ttc - b.ttc);

            const vitals = readEntityShipVitals(entity);
            const ownerVitals = owner ? readEntityShipVitals(owner) : { hpRatio: 0 };
            const wProf = inspectEscortWeaponProfile(entity.components.get(WeaponsStateComponent), gameData);
            const cloakDevice = entity.components.get(CloakDeviceComponent);
            const cloakState = entity.components.get(CloakStateComponent);

            const anchorX = (effectiveMode === 'move' || effectiveMode === 'retreat') && effectiveWaypoint
                ? effectiveWaypoint[0]
                : ownerX;
            const anchorY = (effectiveMode === 'move' || effectiveMode === 'retreat') && effectiveWaypoint
                ? effectiveWaypoint[1]
                : ownerY;
            const leashRadius = effectiveMode === 'defend'
                ? ESCORT_DEFEND_LEASH
                : (effectiveMode === 'retreat' ? 150 : (effectiveMode === 'move' ? 120 : 0));

            const obsMeta = buildEscortObservation({
                selfX: movement.position.x,
                selfY: movement.position.y,
                selfVx: movement.velocity.x,
                selfVy: movement.velocity.y,
                selfAngle: movement.rotation.angle,
                maxVel: physics.maxVelocity,
                turnRate: physics.turnRate,
                accel: physics.acceleration,
                shieldRatio: vitals.shieldRatio,
                armorRatio: vitals.armorRatio,
                ionRatio: vitals.ionRatio,
                fuelRatio: 1,
                maxHp: vitals.maxHp,
                combatPower: vitals.combatPower,
                priReady: wProf.priReady,
                secReady: wProf.secReady,
                hasSecAmmo: wProf.hasSecAmmo,
                priSpeed: wProf.priSpeed,
                priRange: wProf.priRange,
                secRange: wProf.secRange,
                hasTurret: wProf.hasTurret,
                hasBeam: wProf.hasBeam,
                hasGuided: wProf.hasGuided,
                hasBay: wProf.hasBay,
                hasCloak: Boolean(cloakDevice?.canCloak),
                isCloaked: Boolean(cloakState?.cloaked),
                orderMode: effectiveMode,
                anchorX,
                anchorY,
                leashRadius,
                flagshipVx: effectiveMode === 'retreat' ? 0 : (ownerMov?.velocity.x ?? 0),
                flagshipVy: effectiveMode === 'retreat' ? 0 : (ownerMov?.velocity.y ?? 0),
                flagshipHpRatio: effectiveMode === 'retreat' ? 0 : ownerVitals.hpRatio,
                flagshipUnderAttack: effectiveMode === 'retreat'
                    ? false
                    : Boolean(ownerLastAttacker && enemies.some(e => e.uuid === ownerLastAttacker)),
                enemies,
                allies,
                projectiles,
            }, obsScratch);

            evalEscortPolicy(obsScratch, flScratch, tgtScratch, brain, st.hGru);
            st.lastAct.set(flScratch);

            // Pick target: strictly lock ordered target in Slot 0 when valid; else argmax valid non-safeOrbit enemy
            let chosenIdx = -1;
            if (effectiveMode === 'attack' && effectiveTargetUuid && obsMeta.enemyUuids[0] === effectiveTargetUuid && !obsMeta.enemySafeOrbit[0]) {
                chosenIdx = 0;
            } else {
                let bestL = -1e30;
                for (let k = 0; k < ESCORT_TGT_DIM; k++) {
                    if (obsMeta.enemyUuids[k] && !obsMeta.enemySafeOrbit[k] && tgtScratch[k]! > bestL) {
                        bestL = tgtScratch[k]!;
                        chosenIdx = k;
                    }
                }
            }
            const selfNearPort = inArena && Boolean(protectionState && findInhabitedPortWithinRadius(
                protectionState.inhabitedPorts,
                movement.position.x,
                movement.position.y,
                ARENA_PORT_DEFENSE_ORBIT_RADIUS,
            ));
            st.lastTargetUuid = chosenIdx >= 0 ? obsMeta.enemyUuids[chosenIdx] : undefined;
            st.lastFireBlocked = chosenIdx < 0 || Boolean(obsMeta.enemySafeOrbit[chosenIdx]) || selfNearPort;
        }

        if (targetComp) {
            targetComp.target = st.lastTargetUuid;
        }
        entity.components.set(EscortRlControlledComponent, true);
        applyEscortPolicyControls(entity, movement, physics, st.lastAct, {
            fireBlocked: st.lastFireBlocked,
            allowCloak: true,
            gameData,
            targetUuid: st.lastTargetUuid,
            nowMs: now,
        });
    },
});

export const RlEscortAiPlugin: Plugin = {
    name: 'RlEscortAiPlugin',
    build(world) {
        if (!world.resources.has(RlEscortStateResource)) {
            world.resources.set(RlEscortStateResource, new Map());
        }
        world.addSystem(RlEscortAiSystem);
    },
};
