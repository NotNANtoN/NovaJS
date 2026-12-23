import * as t from "io-ts";
import { Component } from "nova_ecs/component";
import { Phase } from "nova_ecs/system";
import type { World } from "nova_ecs/world";

export const GovtData = t.type({
    id: t.number,
});
export type GovtData = t.TypeOf<typeof GovtData>;
export const GovtComponent = new Component<GovtData>('GovtComponent');

// This marker is intentionally not delta-serialized. It ensures that the AI
// systems run only for entities constructed by makeNpc on the authoritative
// server, never for replicated NPCs in a browser world.
export const NpcAIComponent =
    new Component<undefined>("NpcAIComponent");

export type NpcCombatRole = "civilian" | "military" | "personal";

/**
 * Spawn provenance matters for assistance: military/security düdes may defend
 * their government, while traders and unknown mission ships only keep their
 * own fights. This is authoritative server state and need not be replicated.
 */
export const NpcCombatRoleComponent =
    new Component<NpcCombatRole>("NpcCombatRoleComponent");

export const ChooseRandomTargetComponent = new Component<{
    interval: number,
    nextTime?: number,
}>('ChooseRandomTargetComponent');

export const FollowComponent = new Component<undefined>('FollowComponent');
export const ShootAllWeaponsComponent = new Component<undefined>('ShootAllWeaponsComponent');
export const DeathAIComponent = new Component<undefined>('DeathAIComponent');

export interface NpcFleeState {
    threat: string;
    distance: number;
    reason: "attacked" | "out-of-range" | "retreat";
}
export const NpcFleeComponent =
    new Component<NpcFleeState>("NpcFleeComponent");

export interface WanderState {
    heading?: number;
    nextTurnAt: number;
    enteredAt?: number;
}
export const WanderComponent =
    new Component<WanderState>('NpcWanderComponent');

/**
 * A player's escort: its movement and targeting follow the player's orders
 * (escort_plugin), so the autonomous NPC behaviours that would steer it away
 * (fleeing, leaving the system, parking at a planet, mining) must not run.
 */
export const CommandedEscortComponent =
    new Component<undefined>('CommandedEscortComponent');

export interface MissionShipData {
    missionUuid: string;
    isAux?: boolean;
}

export const MissionShipComponent = new Component<MissionShipData>(
    'MissionShipComponent');

export const NpcDepartureComponent =
    new Component<undefined>("NpcDepartureComponent");

/**
 * Ordering phases for server-authoritative NPC AI systems so shared gameplay
 * plugins (boarding, assistance, escorts, mission ships) can order relative
 * to NPC AI without importing server-only `npc_plugin.ts` into browser bundles.
 */
export const ChooseRandomTargetAIPhase = new Phase({
    name: 'ChooseRandomTargetAIPhase',
});
export const NpcPurposeAIPhase = new Phase({
    name: 'NpcPurposeAIPhase',
    after: [ChooseRandomTargetAIPhase],
});
export const FollowAIPhase = new Phase({
    name: 'FollowAIPhase',
    after: [NpcPurposeAIPhase],
});
export const ShootAllWeaponsAIPhase = new Phase({
    name: 'ShootAllWeaponsAIPhase',
    after: [FollowAIPhase],
});
export const DeathAIPhase = new Phase({
    name: 'DeathAIPhase',
});

export function addNpcAIPhases(world: World): void {
    world.addPhase(ChooseRandomTargetAIPhase);
    world.addPhase(NpcPurposeAIPhase);
    world.addPhase(FollowAIPhase);
    world.addPhase(ShootAllWeaponsAIPhase);
    world.addPhase(DeathAIPhase);
}
