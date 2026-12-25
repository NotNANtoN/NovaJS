import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { ShipComponent } from './ship_component';

export const SourceComponent = new Component<string>('Source');

export const OwnerComponentType = t.type({ owner: t.string });
export type OwnerComponentType = t.TypeOf<typeof OwnerComponentType>;
export const OwnerComponent = new Component<OwnerComponentType>('Owner');

export const HiredEscortData = t.type({
    ownerUuid: t.string,
    contractId: t.string,
    slot: t.number,
});
export type HiredEscortData = t.TypeOf<typeof HiredEscortData>;

export const HiredEscortComponent =
    new Component<HiredEscortData>('HiredEscortComponent');

const MAX_FLEET_LINEAGE_HOPS = 16;

function pickNextParentUuid(
    curUuid: string,
    curEnt: Entity,
    entities: ReadonlyMap<string, Entity>,
    visited: Set<string>,
): string | undefined {
    const sourceUuid = curEnt.components.get(SourceComponent);
    const ownerUuid = curEnt.components.get(OwnerComponent)?.owner;
    const escortOwnerUuid = curEnt.components.get(HiredEscortComponent)?.ownerUuid;

    // Prefer a living parent in SourceComponent -> OwnerComponent -> HiredEscortComponent order.
    // Checking living entities first handles submunitions whose SourceComponent points to an
    // expired parent projectile while OwnerComponent still points to the living shooter ship.
    for (const candidate of [sourceUuid, ownerUuid, escortOwnerUuid]) {
        if (candidate && candidate !== curUuid && !visited.has(candidate) && entities.has(candidate)) {
            return candidate;
        }
    }
    // If no parent entity is currently alive in the world (e.g. two sibling bay fighters whose
    // carrier was destroyed), fall back to OwnerComponent -> HiredEscortComponent -> SourceComponent
    // so siblings still resolve to the same fleet root UUID.
    for (const candidate of [ownerUuid, escortOwnerUuid, sourceUuid]) {
        if (candidate && candidate !== curUuid && !visited.has(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

/**
 * Cycle-safe resolution of an entity's top-level fleet root UUID by walking
 * `SourceComponent` -> `OwnerComponent` -> `HiredEscortComponent`.
 */
export function resolveFleetRootUuid(
    uuid: string,
    entities: ReadonlyMap<string, Entity>,
    entity?: Entity,
): string {
    let curUuid = uuid;
    let curEnt = entity ?? entities.get(uuid);
    const visited = new Set<string>([curUuid]);

    for (let hop = 0; hop < MAX_FLEET_LINEAGE_HOPS; hop++) {
        if (!curEnt) {
            break;
        }
        const nextUuid = pickNextParentUuid(curUuid, curEnt, entities, visited);
        if (!nextUuid) {
            break;
        }
        visited.add(nextUuid);
        curUuid = nextUuid;
        curEnt = entities.get(nextUuid);
    }
    return curUuid;
}

/**
 * Returns true when two entity UUIDs belong to the same fleet lineage
 * (same ship, parent carrier, bay fighters, hired escorts, or their projectiles).
 */
export function areSameFleet(
    uuidA: string | undefined,
    uuidB: string | undefined,
    entities: ReadonlyMap<string, Entity>,
): boolean {
    if (!uuidA || !uuidB) {
        return false;
    }
    if (uuidA === uuidB) {
        return true;
    }
    return resolveFleetRootUuid(uuidA, entities) === resolveFleetRootUuid(uuidB, entities);
}

/**
 * Walks fleet lineage upward from a starting ship entity and returns the
 * highest living ship entity in that fleet (cycle-safe), plus every living
 * ancestor ship encountered along the way if a visitor is provided.
 */
export function walkLivingFleetShips(
    startUuid: string,
    startEntity: Entity,
    entities: ReadonlyMap<string, Entity>,
    visit?: (uuid: string, entity: Entity) => void,
): { uuid: string; entity: Entity } {
    let topUuid = startUuid;
    let topEntity = startEntity;
    let curUuid = startUuid;
    let curEnt: Entity | undefined = startEntity;
    const visited = new Set<string>([startUuid]);
    visit?.(startUuid, startEntity);

    for (let hop = 0; hop < MAX_FLEET_LINEAGE_HOPS; hop++) {
        if (!curEnt) {
            break;
        }
        const nextUuid = pickNextParentUuid(curUuid, curEnt, entities, visited);
        if (!nextUuid) {
            break;
        }
        visited.add(nextUuid);
        curUuid = nextUuid;
        curEnt = entities.get(nextUuid);
        if (curEnt && curEnt.components.has(ShipComponent)) {
            topUuid = curUuid;
            topEntity = curEnt;
            visit?.(curUuid, curEnt);
        }
    }
    return { uuid: topUuid, entity: topEntity };
}
