import { Entities } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { FollowAI, ShootAllWeaponsAI } from './npc_plugin';
import { ProvocationResource } from './npc_hostility';
import { PlatformResource } from './platform_plugin';
import { SystemIdResource } from './system_id_resource';
import { isArenaRealmMode, RealmModeResource } from './realm';
import {
    ConquestBotComponent,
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
    ConquestRuntimeState,
    ConquestSystemPlanet,
    ConquestTelemetryHook,
    ConquestTelemetryHookResource,
    createConquestRuntimeState,
    garrisonTiersForGovt,
    hullTiersForGovt,
    resetConquestRuntimeState,
    resolveConquestSystemPlanetPositions,
    resolveConquestSystemPlanets,
} from './conquest/runtime';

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

        const sectorOwner = stepConquestBotSpawning({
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
        });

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
            });
            deltaMaker.addComponent(ConquestWorldStateComponent, {
                componentType: ConquestWorldStateCodec,
            });
        }
        world.addComponent(ConquestBotComponent);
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
