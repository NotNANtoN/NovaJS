import * as t from 'io-ts';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Gettable } from 'novadatainterface/Gettable';
import { OutfitData, OutfitPhysics } from 'novadatainterface/OutfitData';
import { ShipPhysics } from 'novadatainterface/ShipData';
import { Component } from 'nova_ecs/component';
import { map } from 'nova_ecs/datatypes/map';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementPhysics, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { Optional } from 'nova_ecs/optional';
import { ProvideAsync } from "nova_ecs/provide_async";
import { DefaultMap } from '../common/DefaultMap';
import { WeaponEntries, WeaponEntry } from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { Stat } from './stat';
import { WeaponsStateComponent, WeaponState } from './weapons_state';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { mergeCombatOutfits } from './combat_resources';

const OutfitState = t.type({
    count: t.number,
});
export type OutfitState = t.TypeOf<typeof OutfitState>;

const OutfitsState = map(t.string /* Outfit id */, OutfitState);
export type OutfitsState = t.TypeOf<typeof OutfitsState>;

export const OutfitsStateComponent = new Component<OutfitsState>('OutfitsStateComponent');
export const AppliedOutfitsComponent = new Component<{}>('AppliedOutfitsComponent');

/** Build an OutfitsState map from a ShipData/serialized `{ [outfitId]: count }` record. */
export function outfitsStateFromRecord(
    outfits: Readonly<Record<string, number>> | undefined,
): OutfitsState {
    const state: OutfitsState = new Map();
    if (!outfits) {
        return state;
    }
    for (const [id, count] of Object.entries(outfits)) {
        state.set(id, { count });
    }
    return state;
}

export function applyOutfitPhysics(basePhysics: ShipPhysics,
    outfits: Iterable<readonly [OutfitData, number /* count */]>) {
    const physics: ShipPhysics = { ...basePhysics };
    const baseMass = Math.max(1, basePhysics.mass ?? 1);
    const heavyThrusterScale = baseMass > 400
        ? Math.max(0.25, Math.min(1, 400 / baseMass))
        : 1;
    let addedSpeed = 0;
    let addedAccel = 0;
    let addedTurnRate = 0;

    for (const [outfit, rawCount] of outfits) {
        const count = (outfit.id?.startsWith('conquest:') && outfit.max > 0)
            ? Math.min(rawCount, outfit.max)
            : rawCount;
        if (count <= 0) continue;
        for (const [uncast, val] of Object.entries(outfit.physics)) {
            const key = uncast as keyof OutfitPhysics;
            if (typeof val === 'number') {
                if (key === 'freeMass') {
                    physics.freeMass = (physics.freeMass ?? 0) - val * count;
                    physics.mass = (physics.mass ?? 0) + val * count;
                } else if (key === 'freeCargo') {
                    physics.freeCargo = (physics.freeCargo ?? 0) + val * count;
                } else if (key === 'speed' && val > 0) {
                    addedSpeed += val * count * heavyThrusterScale;
                } else if (key === 'acceleration' && val > 0) {
                    addedAccel += val * count * heavyThrusterScale;
                } else if (key === 'turnRate' && val > 0) {
                    addedTurnRate += val * count * heavyThrusterScale;
                } else if (Object.prototype.hasOwnProperty.call(physics, key)) {
                    (physics[key] as number) += val * count;
                }
            }
        }
    }

    if (addedSpeed > 0) {
        const maxHeavyAddedSpeed = baseMass > 400 && basePhysics.speed > 0
            ? basePhysics.speed * 0.35
            : Infinity;
        physics.speed += Math.min(addedSpeed, maxHeavyAddedSpeed);
    }
    if (addedAccel > 0) {
        const maxHeavyAddedAccel = baseMass > 400 && basePhysics.acceleration > 0
            ? basePhysics.acceleration * 0.55
            : Infinity;
        physics.acceleration += Math.min(addedAccel, maxHeavyAddedAccel);
    }
    if (addedTurnRate > 0) {
        const maxHeavyAddedTurn = baseMass > 400 && basePhysics.turnRate > 0
            ? basePhysics.turnRate * 0.5
            : Infinity;
        physics.turnRate += Math.min(addedTurnRate, maxHeavyAddedTurn);
    }

    if (physics.shieldRecharge !== undefined) {
        physics.shieldRecharge = Math.max(0, physics.shieldRecharge);
    }
    if (physics.armorRecharge !== undefined) {
        physics.armorRecharge = Math.max(0, physics.armorRecharge);
    }
    if (physics.energyRecharge !== undefined) {
        physics.energyRecharge = Math.max(0, physics.energyRecharge);
    }
    if (physics.deionize !== undefined) {
        physics.deionize = Math.max(0, physics.deionize);
    }
    return physics;
}

export async function loadOutfitWeapons(
    outfits: OutfitsState,
    gameData: GameDataInterface,
    previous?: Map<string, WeaponState>,
    weaponEntries?: Gettable<WeaponEntry | undefined>,
) {
        // Counts and firing intent must survive catalog awaits independently of
        // the component drafts, especially when ammunition changes every shot.
        const counts = [...outfits].map(([id, state]) => [id, state.count] as const);
        const firingIntent = new Map([...previous ?? []].map(([id, state]) => [id, state.firing]));
        const targetIntent = new Map([...previous ?? []].map(([id, state]) => [id, state.target]));
        const weaponsState = new DefaultMap<string, WeaponState>(() => ({
            count: 0,
            firing: false,
        }));

        for (const [id, installedCount] of counts) {
            const outfit = await gameData.data.Outfit.get(id);
            if (!outfit) {
                continue;
            }

            if (outfit.weapons) {
                for (const [weaponId, count] of Object.entries(outfit.weapons)) {
                    weaponsState.get(weaponId).count += count * installedCount;
                }
            }
        }

        // Pre-warm Weapon metadata and constructed WeaponEntries before
        // publishing WeaponsStateComponent so ControlPlayerWeapons and
        // WeaponsSystem can fire newly purchased/equipped weapons on the very
        // first keypress instead of waiting for a cold async catalog fetch.
        const weaponIds = [...weaponsState.keys()];
        if (weaponIds.length > 0) {
            await Promise.all(weaponIds.map(async (weaponId) => {
                try {
                    const weapon = await gameData.data.Weapon?.get(weaponId);
                    if (weapon && weaponEntries) {
                        await weaponEntries.get(weaponId);
                    }
                } catch {
                    // Leave individual missing/invalid weapon records to fire-time handling.
                }
            }));
        }

        // Outfit changes recompute how many copies of a weapon are installed.
        // They say nothing about whether the trigger is currently held, so a
        // recompute must not release the player's (or an NPC's) weapons.
        if (firingIntent.size || targetIntent.size) {
            for (const [weaponId, state] of weaponsState) {
                const firing = firingIntent.get(weaponId);
                if (firing !== undefined) {
                    state.firing = firing;
                }
                const target = targetIntent.get(weaponId);
                if (target !== undefined) {
                    state.target = target;
                }
            }
        }
        return weaponsState;
}

const OutfitWeaponProvider = ProvideAsync({
    name: "OutfitWeaponProvider",
    provided: WeaponsStateComponent,
    update: [OutfitsStateComponent],
    args: [OutfitsStateComponent, GameDataResource,
        Optional(WeaponsStateComponent), Optional(WeaponEntries)] as const,
    factory: loadOutfitWeapons,
});

export const OutfitPlugin: Plugin = {
    name: "OutfitPlugin",
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }

        world.addComponent(OutfitsStateComponent);
        replicationPolicies.register(OutfitsStateComponent, {
            codec: OutfitsState,
            authority: 'entity-owner',
            allowOwnerRemoval: false,
            preserveOwnerLocalDelta: true,
            merge: mergeCombatOutfits,
        });
        world.addComponent(AppliedOutfitsComponent);

        deltaMaker.addComponent(OutfitsStateComponent, {
            componentType: OutfitsState,
            isSnapshotDirty: (baseline, current) => {
                if (baseline === current) {
                    return false;
                }
                if (baseline.size !== current.size) {
                    return true;
                }
                for (const [id, entry] of current) {
                    const prev = baseline.get(id);
                    if (!prev || prev.count !== entry.count) {
                        return true;
                    }
                }
                return false;
            },
        });
        deltaMaker.addComponent(AppliedOutfitsComponent, {
            componentType: t.type({}),
            isSnapshotDirty: () => false,
        });

        world.addSystem(OutfitWeaponProvider);
    }
};

