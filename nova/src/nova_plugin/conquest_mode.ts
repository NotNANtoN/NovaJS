import { Entities } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import type { Patch } from 'nova_ecs/patch';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { FollowAI, ShootAllWeaponsAI } from './npc_plugin';
import { ProvocationResource } from './npc_hostility';
import { PlanetaryVeinReserveResource } from './planetary_harvest_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerStoreResource } from './player_state';
import { SystemIdResource } from './system_id_resource';
import { isArenaRealmMode, RealmModeResource } from './realm';
import {
    ConquestBotBrainComponent,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotStateCodec,
    ConquestBotTransferQueue,
    ConquestBotTransferQueueResource,
    isArenaMode,
    isConquestPocketSystem,
} from './conquest_config';
import {
    ConquestMatchController,
    ConquestMatchControllerResource,
    ConquestWorldStateCodec,
    ConquestWorldStateComponent,
} from './conquest_match';
import {
    ConquestAsteroidsQuery,
    ConquestBotsQuery,
    ConquestOresQuery,
    ConquestPlanetsQuery,
    ConquestPlayersQuery,
    ConquestProjectilesQuery,
    ConquestRuntimeResource,
    ConquestShipsQuery,
    ConquestTelemetryHookResource,
    createConquestRuntimeState,
    resetConquestRuntimeState,
    resolveConquestSystemPlanets,
    warmConquestHulls,
} from './conquest/runtime';
import { stepConquestBotSpawning } from './conquest/bot_spawning';
import { stepConquestTacticalAI } from './conquest/tactical_ai';
import { ConquestMatchSystem } from './conquest/match_loop';
import {
    ConquestBotDamageTelemetrySystem,
    ConquestBotRuntimeCleanupSystem,
    ConquestFriendlyFireSystem,
    ConquestSalvageDropSystem,
} from './conquest/salvage';

export * from './conquest_config';
export * from './conquest_cargo';
export * from './conquest_match';
export * from './conquest_contracts';
export {
    ConquestRuntimeResource,
    type ConquestRuntimeState,
    type ConquestSystemPlanet,
    type ConquestTelemetryHook,
    ConquestTelemetryHookResource,
    createConquestRuntimeState,
    garrisonTiersForGovt,
    hullTiersForGovt,
    resetConquestRuntimeState,
    resolveConquestSystemPlanetPositions,
    resolveConquestSystemPlanets,
} from './conquest/runtime';

function snapshotConquestBotWireFields(data: ConquestBotState): ConquestBotState {
    // Store ONLY the 8 client-visible fields in the delta baseline so mutations
    // to server-only fields (gatheredCredits, carriedCargo, ownedOutfits, etc.)
    // never trigger dirty checks or emit WebSocket deltas!
    return {
        callsign: data.callsign,
        mode: data.mode,
        factionGovt: data.factionGovt,
        homeSystem: data.homeSystem,
        tier: data.tier,
        gatheredCredits: 0,
        lastModeSwitchAt: 0,
        upgradePending: false,
        garrison: data.garrison,
        squadId: data.squadId,
        personality: data.personality,
        rogueUntil: data.rogueUntil,
    };
}

function isConquestBotWireDirty(base: ConquestBotState, cur: ConquestBotState): boolean {
    return base.callsign !== cur.callsign
        || base.mode !== cur.mode
        || base.factionGovt !== cur.factionGovt
        || base.tier !== cur.tier
        || base.garrison !== cur.garrison
        || base.squadId !== cur.squadId
        || base.personality !== cur.personality
        || base.rogueUntil !== cur.rogueUntil;
}

function getConquestBotWirePatches(
    base: ConquestBotState,
    cur: ConquestBotState,
): Patch[] | undefined {
    let patches: Patch[] | undefined;
    const pushField = (key: string, prevVal: unknown, nextVal: unknown) => {
        if (prevVal === nextVal) return;
        const arr = (patches ??= []);
        if (nextVal === undefined) {
            arr.push({ op: 'remove', path: [key] });
        } else {
            arr.push({ op: prevVal === undefined ? 'add' : 'replace', path: [key], value: nextVal });
        }
    };
    pushField('callsign', base.callsign, cur.callsign);
    pushField('mode', base.mode, cur.mode);
    pushField('factionGovt', base.factionGovt, cur.factionGovt);
    pushField('tier', base.tier, cur.tier);
    pushField('garrison', base.garrison, cur.garrison);
    pushField('squadId', base.squadId, cur.squadId);
    pushField('personality', base.personality, cur.personality);
    pushField('rogueUntil', base.rogueUntil, cur.rogueUntil);
    return patches;
}

const ConquestBotLifecycleSystem = new System({
    name: 'ConquestBotLifecycle',
    before: [FollowAI, ShootAllWeaponsAI],
    args: [
        SingletonComponent,
        GameDataResource,
        SystemIdResource,
        PlatformResource,
        TimeResource,
        Entities,
        EntityBudgetResource,
        ConquestPlayersQuery,
        ConquestBotsQuery,
        ConquestAsteroidsQuery,
        ConquestOresQuery,
        ConquestProjectilesQuery,
        ConquestShipsQuery,
        ConquestPlanetsQuery,
        Optional(ProvocationResource),
        Optional(RealmModeResource),
        ConquestRuntimeResource,
        Optional(ConquestMatchControllerResource),
        Optional(ConquestBotTransferQueueResource),
        Optional(ConquestTelemetryHookResource),
        Optional(PlayerStoreResource),
        Optional(PlanetaryVeinReserveResource),
    ] as const,
    step(
        _singleton,
        gameData,
        systemId,
        platform,
        time,
        entities,
        budget,
        players,
        bots,
        asteroids,
        ores,
        projectiles,
        ships,
        planets,
        provocations,
        systemGameMode,
        runtime,
        matchControllerResource,
        transferQueue,
        telemetry,
        playerStore,
        veinReserves,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        // Realm isolation: never touch Story rooms.
        if (systemGameMode !== undefined && !isArenaRealmMode(systemGameMode)) {
            return;
        }
        const isArenaRealm = isArenaRealmMode(systemGameMode);
        const hasArenaPlayer = players.some(([, state]) =>
            isArenaMode(state));
        // Always simulate dedicated Arena-realm pocket rooms (Conquest & FFA)
        // even when no player is currently in this specific system!
        if (!isArenaRealm && !hasArenaPlayer) {
            runtime.matchStartedAt = undefined;
            runtime.nextBotSpawnAt = undefined;
            runtime.nextRivalRaidWaveAt = undefined;
            return;
        }
        if (runtime.matchStartedAt === undefined || time.time < runtime.matchStartedAt) {
            runtime.matchStartedAt = time.time;
        }
        const matchStartedAt = runtime.matchStartedAt;
        const matchElapsedMs = Math.max(0, time.time - matchStartedAt);

        warmConquestHulls(gameData, systemId);
        const systemPlanets = resolveConquestSystemPlanets(gameData, systemId, planets);

        const { sectorOwner, resetPurged } = stepConquestBotSpawning({
            gameData,
            systemId,
            time,
            entities,
            budget,
            players,
            bots,
            ships,
            runtime,
            matchControllerResource,
            transferQueue,
            matchStartedAt,
            matchElapsedMs,
            systemPlanets,
            telemetry,
            veinReserves,
        });
        // Never run Tactical AI over stale pre-reset `bots` query rows on a reset tick!
        if (resetPurged) {
            return;
        }

        stepConquestTacticalAI({
            gameData,
            systemId,
            time,
            entities,
            bots,
            asteroids,
            ores,
            projectiles,
            ships,
            provocations,
            runtime,
            systemPlanets,
            sectorOwner,
            matchController: matchControllerResource,
            telemetry,
            playerStore,
            veinReserves,
        });
    },
});

export const ConquestModePlugin: Plugin = {
    name: 'ConquestModePlugin',
    build(world) {
        world.resources.set(ConquestRuntimeResource, createConquestRuntimeState());
        if (!world.resources.has(ConquestMatchControllerResource)) {
            world.resources.set(
                ConquestMatchControllerResource,
                new ConquestMatchController(),
            );
        }
        if (!world.resources.has(ConquestBotTransferQueueResource)) {
            world.resources.set(
                ConquestBotTransferQueueResource,
                new ConquestBotTransferQueue(),
            );
        }
        const deltaMaker = world.resources.get(DeltaResource);
        if (deltaMaker) {
            deltaMaker.addComponent(ConquestBotComponent, {
                componentType: ConquestBotStateCodec,
                snapshotValue: snapshotConquestBotWireFields,
                isSnapshotDirty: isConquestBotWireDirty,
                getDelta: getConquestBotWirePatches,
            });
            deltaMaker.addComponent(ConquestWorldStateComponent, {
                componentType: ConquestWorldStateCodec,
            });
        }
        world.addComponent(ConquestBotComponent);
        world.addComponent(ConquestBotBrainComponent);
        world.addComponent(ConquestWorldStateComponent);
        world.addSystem(ConquestBotLifecycleSystem);
        world.addSystem(ConquestMatchSystem);
        world.addSystem(ConquestBotRuntimeCleanupSystem);
        world.addSystem(ConquestBotDamageTelemetrySystem);
        world.addSystem(ConquestFriendlyFireSystem);
        world.addSystem(ConquestSalvageDropSystem);
    },
    remove(world) {
        resetConquestRuntimeState(world.resources.get(ConquestRuntimeResource));
        world.removeSystem(ConquestSalvageDropSystem);
        world.removeSystem(ConquestFriendlyFireSystem);
        world.removeSystem(ConquestBotDamageTelemetrySystem);
        world.removeSystem(ConquestBotRuntimeCleanupSystem);
        world.removeSystem(ConquestMatchSystem);
        world.removeSystem(ConquestBotLifecycleSystem);
        world.resources.delete(ConquestRuntimeResource);
    },
};
