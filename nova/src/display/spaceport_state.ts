import { Resource } from 'nova_ecs/resource';
import type { World } from 'nova_ecs/world';
import type { Spaceport } from '../spaceport/spaceport';

export const TrackedSpaceportsResource = new Resource<Set<Spaceport>>('TrackedSpaceports');

export function isSpaceportOpen(world: World): boolean {
    const tracked = world.resources.get(TrackedSpaceportsResource);
    if (!tracked) {
        return false;
    }
    for (const spaceport of tracked) {
        if (!spaceport.container.destroyed && spaceport.container.visible) {
            return true;
        }
    }
    return false;
}
