import { Plugin } from "nova_ecs/plugin";
import { DeltaResource } from "nova_ecs/plugins/delta_plugin";
import { ConquestBotComponent, ConquestBotStateCodec } from "./conquest_config";
import { ConquestWorldStateCodec, ConquestWorldStateComponent } from "./conquest_match";
import { DerelictComponent, DerelictData } from "./derelict_component";
import { FleetMemberComponent, FleetMemberDataCodec } from "./fleet_component";
import { GameDataResource } from "./game_data_resource";
import {
    GovernmentRelationResource,
    GovernmentRelationStore,
} from "./govt_relations";
import { GovtComponent, GovtData } from "./npc_components";
import { BayFighterAIPlugin } from "./bay_fighter_ai";
import { createProvocationState, ProvocationResource } from "./npc_hostility";
import {
    PersComponent,
    PersInstanceCodec,
    PersLinkAcceptedRequest,
    PersLinkAcceptedRequestComponent,
    PersLinkSequenceComponent,
} from "./pers_components";
import {
    addSystemPlugins,
    SHARED_CORE_SYSTEM_PLUGINS,
    SHARED_INTERACTION_SYSTEM_PLUGINS,
} from "./shared_system_plugins";
import {
    NpcWeaponFuelRechargeSystem,
    ServerFireIntentSystem,
} from "./weapon_plugin";

/**
 * Browser-trimmed counterpart to `SystemPlugin`.
 *
 * Registers every client-side gameplay plugin (including lightweight
 * `BayFighterAIPlugin` for player-launched bay fighters) AND the replicated
 * component codecs and shared resources (`GovernmentRelationResource`,
 * `ProvocationResource`) needed by client gameplay/display systems and to
 * deserialize server-authored entities (`GovtComponent`, `ConquestBotComponent`,
 * `ConquestWorldStateComponent`, `FleetMemberComponent`, `DerelictComponent`,
 * `PersComponent`, `PersLinkAcceptedRequestComponent`), while keeping
 * server-only AI, spawning, conquest bot simulation, traffic, patrol, and
 * ambient chatter systems out of `browser_bundle.js`.
 */
export const ClientSystemPlugin: Plugin = {
    name: "ClientSystemPlugin",
    build(world) {
        const gameData = world.resources.get(GameDataResource);
        if (gameData && !world.resources.has(GovernmentRelationResource)) {
            world.resources.set(
                GovernmentRelationResource,
                new GovernmentRelationStore(gameData),
            );
        }
        if (!world.resources.has(ProvocationResource)) {
            world.resources.set(ProvocationResource, createProvocationState());
        }

        addSystemPlugins(world, SHARED_CORE_SYSTEM_PLUGINS);
        // Strip server-authoritative weapon systems from browser worlds so
        // clients never iterate all replicated entities for no-op platform guards.
        world.removeSystem(ServerFireIntentSystem);
        world.removeSystem(NpcWeaponFuelRechargeSystem);
        world.addPlugin(BayFighterAIPlugin);
        addSystemPlugins(world, SHARED_INTERACTION_SYSTEM_PLUGINS);

        // Register replicated components owned by server-only plugins so the
        // browser serializer/delta decoder handles them cleanly without
        // bundling server AI/spawn modules.
        const deltaMaker = world.resources.get(DeltaResource);
        world.addComponent(GovtComponent);
        world.addComponent(ConquestBotComponent);
        world.addComponent(ConquestWorldStateComponent);
        world.addComponent(FleetMemberComponent);
        world.addComponent(DerelictComponent);
        world.addComponent(PersComponent);
        world.addComponent(PersLinkAcceptedRequestComponent);
        world.addComponent(PersLinkSequenceComponent);
        if (deltaMaker) {
            deltaMaker.addComponent(GovtComponent, {
                componentType: GovtData,
            });
            deltaMaker.addComponent(ConquestBotComponent, {
                componentType: ConquestBotStateCodec,
            });
            deltaMaker.addComponent(ConquestWorldStateComponent, {
                componentType: ConquestWorldStateCodec,
            });
            deltaMaker.addComponent(FleetMemberComponent, {
                componentType: FleetMemberDataCodec,
            });
            deltaMaker.addComponent(DerelictComponent, {
                componentType: DerelictData,
            });
            deltaMaker.addComponent(PersComponent, {
                componentType: PersInstanceCodec,
            });
            deltaMaker.addComponent(PersLinkAcceptedRequestComponent, {
                componentType: PersLinkAcceptedRequest,
            });
        }
    },
};
