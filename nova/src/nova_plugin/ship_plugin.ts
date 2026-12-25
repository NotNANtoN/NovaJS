import * as t from 'io-ts';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { ShipData, ShipPhysics } from "novadatainterface/ShipData";
import { GetEntity } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { StepEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementPhysics, MovementPhysicsComponent, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { ChangeEvents, Provide } from 'nova_ecs/provide';
import { ProvideAsync } from "nova_ecs/provide_async";
import { AnimationComponent } from './animation_plugin';
import { CollisionVulnerabilityComponent } from './collision_interaction';
import { WeaponsComponent } from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, IonizationColorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { applyOutfitPhysics, loadOutfitWeapons, OutfitsState, OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { Stat } from './stat';
import { TargetComponent } from './target_component';
import { WeaponsStateComponent } from './weapons_state';
import { System } from 'nova_ecs/system';
import { PLANET_BUSTER, shipHitLayer } from './hit_types';

import { ShipComponent, ShipType } from './ship_component';
export { ShipComponent, ShipType };

export const ShipDataComponent = new Component<ShipData>('ShipData');

export const ShipDataProvider = ProvideAsync({
    name: "ShipDataProvider",
    provided: ShipDataComponent,
    args: [GameDataResource, ShipComponent] as const,
    update: [ShipComponent],
    factory: async (gameData, ship) => {
        const shipData = await gameData.data.Ship.get(ship.id);
        // Death systems are synchronous. Warm both explosion records while the
        // ship is loading so a first-ever destruction cannot silently skip its
        // initial or final visual.
        await Promise.all(
            [shipData.initialExplosion, shipData.finalExplosion]
                .filter((id): id is string => Boolean(id))
                .map(id => gameData.data.Explosion.get(id)),
        );
        return shipData;
    }
});

const ShipOutfitsHullComponent = new Component<string>('ShipOutfitsHull');

/**
 * Records the hull ID whose outfits have already been applied to `entity` so
 * `ShipOutfitsProvider` does not clobber synchronously-applied custom/Conquest
 * outfits when `ShipComponent` or `ShipDataComponent` updates.
 */
export function markShipOutfitsHull(entity: Entity, shipId: string): void {
    entity.components.set(ShipOutfitsHullComponent, shipId);
}

export const ShipOutfitsProvider = new System({
    name: "ShipOutfitsProvider",
    events: [StepEvent, ChangeEvents.get(ShipComponent), ChangeEvents.get(ShipDataComponent)],
    args: [
        Optional(OutfitsStateComponent),
        Optional(ShipOutfitsHullComponent),
        GetEntity,
        ShipComponent,
        ShipDataComponent,
    ] as const,
    // Only reset outfits to stock when OutfitsStateComponent is missing or
    // ShipComponent.id actually changes to a different hull (once matching
    // ShipDataComponent is loaded). Re-applying an identical ShipComponent
    // during network sync must never overwrite player-modified outfits.
    step(outfitsState, recordedHull, entity, ship, shipData) {
        if (shipData.id && shipData.id !== 'default' && shipData.id !== ship.id) {
            return;
        }
        if (outfitsState !== undefined) {
            if (recordedHull === undefined) {
                entity.components.set(ShipOutfitsHullComponent, ship.id);
                return;
            }
            if (recordedHull === ship.id) {
                return;
            }
        }
        entity.components.set(ShipOutfitsHullComponent, ship.id);
        entity.components.set(
            OutfitsStateComponent,
            outfitsStateFromRecord(shipData.outfits),
        );
    },
});
ShipOutfitsProvider.query.stepExcludeComponent = ShipOutfitsHullComponent;

export const ShipPhysicsComponent = new Component<ShipPhysics>('ShipPhysicsComponent');

export interface ShipStatFloor {
    shield?: number;
    armor?: number;
    shieldRecharge?: number;
    armorRecharge?: number;
}

/**
 * Optional minimum stat floors (e.g. boss-tier Alien Boundary Guardians)
 * preserved whenever `ShipPhysicsProvider` or `rebuildShipOutfitComponents`
 * recomputes derived shield/armor stats from raw hull + outfit data.
 */
export const ShipStatFloorComponent =
    new Component<ShipStatFloor>('ShipStatFloorComponent');

function applyShipStatFloors(
    physics: ShipPhysics,
    floors: ShipStatFloor | undefined,
): ShipPhysics {
    if (!floors) {
        return physics;
    }
    if (floors.shield !== undefined) {
        physics.shield = Math.max(physics.shield, floors.shield);
    }
    if (floors.armor !== undefined) {
        physics.armor = Math.max(physics.armor, floors.armor);
    }
    if (floors.shieldRecharge !== undefined) {
        physics.shieldRecharge = Math.max(physics.shieldRecharge, floors.shieldRecharge);
    }
    if (floors.armorRecharge !== undefined) {
        physics.armorRecharge = Math.max(physics.armorRecharge, floors.armorRecharge);
    }
    return physics;
}

export const ShipPhysicsProvider = ProvideAsync({
    name: "ShipPhysicsProvider",
    provided: ShipPhysicsComponent,
    args: [
        ShipDataComponent,
        GameDataResource,
        OutfitsStateComponent,
        Optional(ShipStatFloorComponent),
    ] as const,
    update: [ShipDataComponent, OutfitsStateComponent, ShipStatFloorComponent],
    async factory(shipData, gameData, outfitsState, statFloors) {
        const physics = { ...shipData.physics };
        const outfits = await Promise.all(
            [...outfitsState].map(async ([id, { count }]) =>
                [await gameData.data.Outfit.get(id), count] as const
            ));
        return applyShipStatFloors(applyOutfitPhysics(physics, outfits), statFloors);
    }
});

function buildShieldStat(physics: ShipPhysics, shield?: Stat): Stat {
    return new Stat({
        current: shield ? Math.min(physics.shield, Math.max(0, shield.current)) : physics.shield,
        max: physics.shield,
        min: 0,
        recharge: physics.shieldRecharge,
    });
}

function buildArmorStat(physics: ShipPhysics, armor?: Stat): Stat {
    return new Stat({
        current: armor ? Math.min(physics.armor, Math.max(0, armor.current)) : physics.armor,
        max: physics.armor,
        min: 0,
        recharge: physics.armorRecharge,
    });
}

function buildIonizationStat(physics: ShipPhysics, ionization?: Stat): Stat {
    return new Stat({
        current: ionization ? Math.min(physics.ionization, Math.max(0, ionization.current)) : 0,
        max: physics.ionization,
        min: 0,
        recharge: -physics.deionize,
    });
}

/**
 * Rebuilds outfit-derived components (`WeaponsStateComponent`,
 * `ShipPhysicsComponent`, `MovementPhysicsComponent`, `ShieldComponent`,
 * `ArmorComponent`, `IonizationComponent`) directly on a docked ship entity
 * so that taking off immediately has warmed weapon data and up-to-date
 * weapons, physics, and stat caps on Tick 0 instead of bypassing provider
 * change events or leaving the ship unarmed while async providers catch up.
 */
export async function rebuildShipOutfitComponents(
    ship: Entity,
    outfits: OutfitsState,
    gameData: GameDataInterface,
): Promise<void> {
    try {
        const weaponsState = await loadOutfitWeapons(outfits, gameData);
        ship.components.set(WeaponsStateComponent, weaponsState);
        const weaponsLocal = ship.components.get(WeaponsComponent);
        if (weaponsLocal) {
            for (const id of [...weaponsLocal.keys()]) {
                if (!weaponsState.has(id)) {
                    weaponsLocal.delete(id);
                }
            }
        }
    } catch {
        ship.components.delete(WeaponsStateComponent);
    }

    const shipData = ship.components.get(ShipDataComponent);
    if (!shipData) {
        ship.components.delete(ShipPhysicsComponent);
        return;
    }
    try {
        const loadedOutfits = await Promise.all(
            [...outfits].map(async ([id, { count }]) =>
                [await gameData.data.Outfit.get(id), count] as const
            ),
        );
        const nextPhysics = applyShipStatFloors(
            applyOutfitPhysics({ ...shipData.physics }, loadedOutfits),
            ship.components.get(ShipStatFloorComponent),
        );
        ship.components.set(ShipPhysicsComponent, nextPhysics);
        ship.components.set(
            MovementPhysicsComponent,
            getShipMovementPhysics(nextPhysics, ship.components.has(PlayerShipSelector)),
        );
        ship.components.set(
            ShieldComponent,
            buildShieldStat(nextPhysics, ship.components.get(ShieldComponent)),
        );
        ship.components.set(
            ArmorComponent,
            buildArmorStat(nextPhysics, ship.components.get(ArmorComponent)),
        );
        ship.components.set(
            IonizationComponent,
            buildIonizationStat(nextPhysics, ship.components.get(IonizationComponent)),
        );
    } catch {
        ship.components.delete(ShipPhysicsComponent);
    }
}

/**
 * Nova gives the player ship a hidden 25% acceleration and turn-rate bonus
 * outside strict mode. NovaJS currently has no strict-mode setting, so the
 * documented default is applied whenever PlayerShipSelector is present.
 */
export const PLAYER_PHYSICS_MULTIPLIER = 1.25;

export function getShipMovementPhysics(physics: ShipPhysics,
    isPlayer = false): MovementPhysics {
    const playerMultiplier = isPlayer ? PLAYER_PHYSICS_MULTIPLIER : 1;
    return {
        acceleration: physics.acceleration * playerMultiplier,
        maxVelocity: physics.speed,
        movementType: physics.inertialess
            ? MovementType.INERTIALESS : MovementType.INERTIAL,
        turnRate: physics.turnRate * playerMultiplier,
    };
}

export const ShipMovementPhysicsProvider = Provide({
    name: "ShipMovementPhysicsProvider",
    provided: MovementPhysicsComponent,
    update: [ShipPhysicsComponent, PlayerShipSelector],
    args: [ShipPhysicsComponent, Optional(PlayerShipSelector)] as const,
    factory: (physics, player) =>
        getShipMovementPhysics(physics, player !== undefined),
});

const ShipAnimationProvider = Provide({
    name: "ShipAnimationProvider",
    provided: AnimationComponent,
    update: [ShipDataComponent],
    args: [ShipDataComponent],
    factory: shipData => shipData.animation,
});

const ShipCollisionInteractionProvider = Provide({
    name: "ShipCollisionInteractionProvider",
    provided: CollisionVulnerabilityComponent,
    args: [ShipComponent] as const,
    factory: () => ({
        vulnerableTo: new Set(['normal']),
    }),
});

/**
 * Planet-type ships (shïp Flags2 0x0400) are only hit by planet-type
 * weapons. ShipData loads asynchronously, so swap the layer once it is known
 * (and again after a hull change), keeping extra tags such as bay recalls.
 */
const ShipHitLayerSystem = new System({
    name: 'ShipHitLayerSystem',
    args: [ShipDataComponent, CollisionVulnerabilityComponent] as const,
    step(shipData, vulnerability) {
        const layer = shipHitLayer(shipData);
        if (vulnerability.vulnerableTo.has(layer)) {
            return;
        }
        vulnerability.vulnerableTo.delete(layer === PLANET_BUSTER ? 'normal' : PLANET_BUSTER);
        vulnerability.vulnerableTo.add(layer);
    },
});

const ShipShieldProvider = Provide({
    name: "ShipShieldProvider",
    provided: ShieldComponent,
    update: [ShipPhysicsComponent],
    args: [ShipPhysicsComponent, Optional(ShieldComponent)] as const,
    factory: buildShieldStat,
});

const ShipArmorProvider = Provide({
    name: "ShipArmorProvider",
    provided: ArmorComponent,
    update: [ShipPhysicsComponent],
    args: [ShipPhysicsComponent, Optional(ArmorComponent)] as const,
    factory: buildArmorStat,
});

const ShipIonizationProvider = Provide({
    name: "ShipIonizationProvider",
    provided: IonizationComponent,
    update: [ShipPhysicsComponent],
    args: [ShipPhysicsComponent, Optional(IonizationComponent)] as const,
    factory: buildIonizationStat,
});

const ShipIonizationColorProvider = Provide({
    name: "ShipIonizationColorProvider",
    provided: IonizationColorComponent,
    args: [ShipComponent] as const,
    factory() {
        return { color: 0x888888 };
    }
});

const ShipMovementStateProvider = Provide({
    name: "ShipMovementStateProvider",
    provided: MovementStateComponent,
    args: [ShipComponent],
    factory() {
        return {
            accelerating: 0,
            position: new Position(600 * (Math.random() - 0.5),
                (600 * (Math.random() - 0.5))),
            rotation: new Angle(Math.random() * 2 * Math.PI),
            turnBack: false,
            turning: 0,
            velocity: new Vector(0, 0),
        }
    }
});

const ShipTargetComponentProvider = Provide({
    name: "ShipTaretComponentProvider",
    provided: TargetComponent,
    args: [ShipComponent],
    factory() {
        return { target: undefined };
    }
});

export const ShipPlugin: Plugin = {
    name: "ShipPlugin",
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(ShipComponent);
        world.addComponent(ShipDataComponent);

        world.addSystem(ShipCollisionInteractionProvider);
        world.addSystem(ShipHitLayerSystem);
        world.addSystem(ShipDataProvider);
        world.addSystem(ShipAnimationProvider);
        world.addSystem(ShipOutfitsProvider);
        world.addSystem(ShipPhysicsProvider);
        world.addSystem(ShipMovementPhysicsProvider);
        world.addSystem(ShipShieldProvider);
        world.addSystem(ShipArmorProvider);
        world.addSystem(ShipIonizationProvider);
        world.addSystem(ShipIonizationColorProvider);
        world.addSystem(ShipMovementStateProvider);
        world.addSystem(ShipTargetComponentProvider);

        deltaMaker.addComponent(ShipComponent, {
            componentType: ShipType,
            snapshotValue: d => ({ id: d.id }),
            isSnapshotDirty: (a, b) => a.id !== b.id,
            getDelta: (a, b) => (
                a.id !== b.id
                    ? [{ op: 'replace' as const, path: ['id'], value: b.id }]
                    : undefined
            ),
        });
    }
}
