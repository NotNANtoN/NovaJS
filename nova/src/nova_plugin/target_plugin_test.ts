import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { World } from 'nova_ecs/world';
import { AsteroidComponent, makeAsteroid, makeOre } from './asteroid_plugin';
import { CloakStateComponent } from './cloaking_plugin';
import { ControlStateEvent } from './control_state_event';
import { OwnerComponent } from './fire_weapon_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { ShipComponent } from './ship_plugin';
import { TargetComponent } from './target_component';
import { TargetPlugin } from './target_plugin';

function makeMovement(x: number, y: number) {
    return {
        position: new Position(x, y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        turning: 0,
        turnBack: false,
        accelerating: 0,
    };
}

function makeShipEntity(name: string, x: number, y: number): Entity {
    return new Entity(name)
        .addComponent(ShipComponent, { id: 'nova:128' })
        .addComponent(MovementStateComponent, makeMovement(x, y))
        .addComponent(TargetComponent, { target: undefined });
}

describe('TargetPlugin ship-only target cycling', () => {
    async function createWorld(): Promise<{ world: World; player: Entity }> {
        const world = new World('target-plugin-test');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TargetPlugin);

        const player = makeShipEntity('player', 0, 0)
            .addComponent(PlayerShipSelector, undefined);
        world.entities.set('player', player);
        world.step(); // run TargetIndexProvider
        return { world, player };
    }

    function press(world: World, action: 'nextTarget' | 'nearestTarget'): void {
        world.emitNow(ControlStateEvent, new Map([[action, 'start']]), ['player']);
    }

    it('cycles Tab (nextTarget) exclusively across valid ships, skipping asteroids, ore, own fighters, and cloaked ships', async () => {
        const { world, player } = await createWorld();

        const shipA = makeShipEntity('ship-a', 200, 0);
        const shipB = makeShipEntity('ship-b', 400, 0);
        const ownFighter = makeShipEntity('own-fighter', 50, 0)
            .addComponent(OwnerComponent, { owner: 'player' });
        const cloakedShip = makeShipEntity('cloaked', 60, 0)
            .addComponent(CloakStateComponent, {
                cloaked: true,
                transitionStartedAt: 0,
                alpha: 0.12,
            });
        const fadingCloakedShip = makeShipEntity('fading-visible', 500, 0)
            .addComponent(CloakStateComponent, {
                cloaked: true,
                transitionStartedAt: 0,
                alpha: 0.75,
            });
        const asteroid = makeAsteroid('nova:130', new Position(30, 0), new Vector(0, 0));
        const ore = makeOre('nova:130', 'Metal', 2, new Position(20, 0), new Vector(0, 0));

        world.entities.set('asteroid-1', asteroid);
        world.entities.set('ore-1', ore);
        world.entities.set('own-fighter', ownFighter);
        world.entities.set('cloaked-ship', cloakedShip);
        world.entities.set('ship-a', shipA);
        world.entities.set('ship-b', shipB);
        world.entities.set('fading-visible', fadingCloakedShip);
        world.step();

        const seen: (string | undefined)[] = [];
        for (let i = 0; i < 5; i++) {
            press(world, 'nextTarget');
            seen.push(player.components.get(TargetComponent)?.target);
        }

        expect(seen).toEqual(['ship-a', 'ship-b', 'fading-visible', undefined, 'ship-a']);
        expect(seen).not.toContain('asteroid-1');
        expect(seen).not.toContain('ore-1');
        expect(seen).not.toContain('own-fighter');
        expect(seen).not.toContain('cloaked-ship');
        expect(seen).not.toContain('player');
    });

    it('jumps from a mouse-clicked asteroid target cleanly to the first valid ship on Tab (or clears when no ships exist)', async () => {
        const { world, player } = await createWorld();

        const asteroid = makeAsteroid('nova:130', new Position(30, 0), new Vector(0, 0));
        expect(asteroid.components.has(AsteroidComponent)).toBeTrue();
        world.entities.set('asteroid-1', asteroid);
        world.step();

        // Simulate clicking an asteroid directly via FlightCursorPlugin
        player.components.get(TargetComponent)!.target = 'asteroid-1';
        press(world, 'nextTarget');
        expect(player.components.get(TargetComponent)?.target).toBeUndefined();

        const shipA = makeShipEntity('ship-a', 300, 0);
        world.entities.set('ship-a', shipA);
        world.step();

        player.components.get(TargetComponent)!.target = 'asteroid-1';
        press(world, 'nextTarget');
        expect(player.components.get(TargetComponent)?.target).toBe('ship-a');
    });

    it('targets exclusively the nearest valid ship on R (nearestTarget) and never falls back to asteroids or ore', async () => {
        const { world, player } = await createWorld();

        const nearAsteroid = makeAsteroid('nova:130', new Position(20, 0), new Vector(0, 0));
        const nearOre = makeOre('nova:130', 'Salvage Core', 3, new Position(10, 0), new Vector(0, 0));
        const cloakedNear = makeShipEntity('cloaked-near', 25, 0)
            .addComponent(CloakStateComponent, {
                cloaked: true,
                transitionStartedAt: 0,
                alpha: 0.2,
            });
        world.entities.set('asteroid-near', nearAsteroid);
        world.entities.set('ore-near', nearOre);
        world.entities.set('cloaked-near', cloakedNear);
        world.step();

        // With zero valid ships, R must NOT fall back to asteroids or ore!
        press(world, 'nearestTarget');
        expect(player.components.get(TargetComponent)?.target).toBeUndefined();

        // Add two valid ships farther away than the asteroid/ore: R picks the nearest ship.
        const farShip = makeShipEntity('far-ship', 600, 0);
        const midShip = makeShipEntity('mid-ship', 250, 0);
        world.entities.set('far-ship', farShip);
        world.entities.set('mid-ship', midShip);
        world.step();

        press(world, 'nearestTarget');
        expect(player.components.get(TargetComponent)?.target).toBe('mid-ship');
    });
});
