import { Plugin } from 'nova_ecs/plugin';
import { Component } from "nova_ecs/component";
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { NewOwnedEntityEvent } from 'nova_ecs/plugins/multiplayer_plugin';
import { Entities } from 'nova_ecs/arg_types';
import { Entity } from 'nova_ecs/entity';
import { HiredEscortComponent, OwnerComponent, SourceComponent } from './fleet_lineage';
import { FollowComponent, NpcAIComponent } from './npc_components';


// Used to mark the single ship that's under control.
export const PlayerShipSelector = new Component<undefined>('ShipControl');

export function isEligibleControlledShip(uuid: string, entity: Entity | undefined): boolean {
    if (!entity) {
        return false;
    }
    if (
        entity.components.has(HiredEscortComponent)
        || entity.components.has(SourceComponent)
        || entity.components.has(NpcAIComponent)
        || entity.components.has(FollowComponent)
    ) {
        return false;
    }
    const owner = entity.components.get(OwnerComponent)?.owner;
    if (owner !== undefined && owner !== uuid) {
        return false;
    }
    return true;
}

const SetControlledShip = new System({
    name: 'SetControlledShip',
    events: [NewOwnedEntityEvent],
    args: [NewOwnedEntityEvent, Entities, SingletonComponent] as const,
    step: (newEntity, entities) => {
        const entity = entities.get(newEntity);
        if (!isEligibleControlledShip(newEntity, entity)) {
            return;
        }
        for (const candidate of entities.values()) {
            candidate.components.delete(PlayerShipSelector);
        }
        entity!.components.set(PlayerShipSelector, undefined);

        // For convenience
        if (typeof window !== 'undefined') {
            (window as any).myShip = entity;
        }
    }
});

export const PlayerShipPlugin: Plugin = {
    name: 'PlayerShipPlugin',
    build(world) {
        world.addSystem(SetControlledShip);
    }
};
