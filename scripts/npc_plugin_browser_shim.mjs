import { Component } from "../nova_ecs/component";
export {
    ChooseRandomTargetComponent,
    CommandedEscortComponent,
    GovtComponent,
    GovtData,
    NpcAIComponent,
    NpcCombatRoleComponent,
    NpcDepartureComponent,
} from "../nova/src/nova_plugin/npc_components";

// Inert browser-only component tokens for server-authoritative NPC AI systems
// referenced behind `platform === 'node'` guards in shared plugins.
export const FollowComponent = new Component("FollowComponent");
export const DeathAIComponent = new Component("DeathAIComponent");
export const ShootAllWeaponsComponent = new Component("ShootAllWeaponsComponent");
export const WanderComponent = new Component("WanderComponent");
export const NpcFleeComponent = new Component("NpcFleeComponent");
export const NpcPurposeComponent = new Component("NpcPurposeComponent");

const noop = () => undefined;
export const FollowAI = noop;
export const ShootAllWeaponsAI = noop;
export const ChooseRandomTargetAI = noop;
export const DeathAISystem = noop;
export const NpcPurposeAI = noop;
export const makeNpc = () => {
    throw new Error("makeNpc is server-only");
};
