import { Plugin } from "nova_ecs/plugin";
import { ConquestModePlugin } from "./conquest_mode";
import { RlEscortAiPlugin } from "./conquest/rl_escort_ai";
import { DerelictPlugin } from "./derelict_plugin";
import { FleetPlugin } from "./fleet_plugin";
import { FuelRegenPlugin } from "./fuel_regen_plugin";
import { StorylineNpcDepartureRecorderResource } from "./jump_plugin";
import { NpcInteractionPlugin } from "./npc_interaction_plugin";
import { NpcPlugin } from "./npc_plugin";
import { NpcTrafficPlugin } from "./npc_traffic_plugin";
import { PatrolPlugin } from "./patrol_plugin";
import { PersPlugin } from "./pers_plugin";
import {
    addSystemPlugins,
    SHARED_CORE_SYSTEM_PLUGINS,
    SHARED_INTERACTION_SYSTEM_PLUGINS,
} from "./shared_system_plugins";
import { recordStorylineNpcJumpDeparture } from "./system_state_tracker";

// Users must add the multiplayer plugin and a display plugin.
// Users must also add the NovaData resource.
export const SystemPlugin: Plugin = {
    name: 'SystemPlugin',
    build(world) {
        if (!world.resources.has(StorylineNpcDepartureRecorderResource)) {
            world.resources.set(
                StorylineNpcDepartureRecorderResource,
                recordStorylineNpcJumpDeparture,
            );
        }
        addSystemPlugins(world, SHARED_CORE_SYSTEM_PLUGINS);
        world.addPlugin(FuelRegenPlugin);
        world.addPlugin(NpcPlugin);
        world.addPlugin(PersPlugin);
        world.addPlugin(FleetPlugin);
        world.addPlugin(PatrolPlugin);
        world.addPlugin(NpcTrafficPlugin);
        addSystemPlugins(world, SHARED_INTERACTION_SYSTEM_PLUGINS);
        world.addPlugin(DerelictPlugin);
        world.addPlugin(NpcInteractionPlugin);
        world.addPlugin(ConquestModePlugin);
        world.addPlugin(RlEscortAiPlugin);
    },
};
