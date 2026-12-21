import 'jasmine';
import * as SAT from 'sat';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { BlastDamageComponent, BlastPlugin } from './blast_plugin';
import { CollisionVulnerabilityComponent } from './collision_interaction';
import { CollisionsPlugin, CompositeHull, HitboxHullComponent } from './collisions_plugin';
import { AppliedDamageEvent, DeathEvent, DeathPlugin } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { PlatformResource } from './platform_plugin';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import {
    computeShipDeathShockwave,
    shipExplosionBlastRadius,
    shipExplosionBlastStrength,
} from './ship_death_blast';

function makeShipEntity(
    name: string,
    id: string,
    x: number,
    y: number,
    shield: number,
    maxShield: number,
    armor: number,
    maxArmor: number,
    mass = 20,
    largeExplosion = false,
): Entity {
    const data = {
        ...getDefaultShipData(),
        id,
        name,
        largeExplosion,
        physics: {
            ...getDefaultShipData().physics,
            mass,
            shield: maxShield,
            armor: maxArmor,
        },
    };
    return new Entity(name)
        .addComponent(ShipComponent, { id })
        .addComponent(ShipDataComponent, data)
        .addComponent(ShieldComponent, new Stat({ current: shield, max: maxShield, recharge: 0 }))
        .addComponent(ArmorComponent, new Stat({ current: armor, max: maxArmor, recharge: 0 }))
        .addComponent(MovementStateComponent, {
            position: new Position(x, y),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        })
        .addComponent(HitboxHullComponent, new CompositeHull([
            new SAT.Circle(new SAT.Vector(0, 0), 12),
        ]))
        .addComponent(CollisionVulnerabilityComponent, {
            vulnerableTo: new Set(['normal']),
        });
}

describe('ship death blast scale', () => {
    it('grows with mass', () => {
        expect(shipExplosionBlastStrength(500)).toBeCloseTo(10, 8);
        expect(shipExplosionBlastRadius(500)).toBeCloseTo(10, 8);
    });

    it('caps the reach of the heaviest hulls', () => {
        // The Leviathan is mass 10,000; an uncapped radius would reach
        // further than the visible screen.
        expect(shipExplosionBlastRadius(10_000)).toEqual(200);
    });

    it('ignores a missing or nonsense mass', () => {
        expect(shipExplosionBlastStrength(0)).toEqual(0);
        expect(shipExplosionBlastRadius(Number.NaN)).toEqual(0);
    });

    it('computes calibrated shockwave values for Shuttle and Heavy ships', () => {
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            largeExplosion: false,
            physics: { ...getDefaultShipData().physics, mass: 20, shield: 25, armor: 40 },
        };
        const shuttleWave = computeShipDeathShockwave(shuttle)!;
        expect(shuttleWave.shieldDamage).toBe(18);
        expect(shuttleWave.armorDamage).toBe(14);
        expect(shuttleWave.knockback).toBe(32);
        expect(shuttleWave.radius).toBe(100);

        const leviathan = {
            ...getDefaultShipData(),
            id: 'nova:131',
            largeExplosion: true,
            physics: { ...getDefaultShipData().physics, mass: 600, shield: 800, armor: 600 },
        };
        const leviathanWave = computeShipDeathShockwave(leviathan)!;
        expect(leviathanWave.shieldDamage).toBe(165);
        expect(leviathanWave.armorDamage).toBe(124);
        expect(leviathanWave.knockback).toBe(231);
        expect(leviathanWave.radius).toBe(287);

        const carrier = {
            ...getDefaultShipData(),
            id: 'nova:143',
            largeExplosion: true,
            physics: { ...getDefaultShipData().physics, mass: 2000, shield: 1500, armor: 1200 },
        };
        const carrierWave = computeShipDeathShockwave(carrier)!;
        expect(carrierWave.shieldDamage).toBe(180);
        expect(carrierWave.armorDamage).toBe(135);
        expect(carrierWave.radius).toBe(310);
    });

    it('leaves a full Shuttle at 7s/40a and an unshielded half-HP Shuttle alive at >=6a from a point-blank Shuttle explosion', async () => {
        const world = new World('shuttle-blast-balance');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(CollisionsPlugin);
        await world.addPlugin(BlastPlugin);
        await world.addPlugin(DeathPlugin);

        const dyingShuttle = makeShipEntity('Dying Shuttle', 'nova:128', 0, 0, 0, 25, 0, 40, 20, false);
        const fullShuttle = makeShipEntity('Full Shuttle', 'nova:128', 20, 0, 25, 25, 40, 40, 20, false);
        const halfArmorShuttle = makeShipEntity('Half Shuttle', 'nova:128', -20, 0, 0, 25, 20, 40, 20, false);
        const partialShieldShuttle = makeShipEntity('Partial Shield Shuttle', 'nova:128', 0, 20, 10, 25, 40, 40, 20, false);

        world.entities.set('dying', dyingShuttle);
        world.entities.set('full', fullShuttle);
        world.entities.set('half', halfArmorShuttle);
        world.entities.set('partial', partialShieldShuttle);

        const time = world.resources.get(TimeResource)!;
        world.emitNow(DeathEvent, time, ['dying']);
        world.step();

        // Point-blank (dist = 20 <= 24 => falloff 1.0): 18 shield dmg, 0 armor dmg -> 7s / 40a
        expect(fullShuttle.components.get(ShieldComponent)!.current).toBe(7);
        expect(fullShuttle.components.get(ArmorComponent)!.current).toBe(40);
        expect(fullShuttle.components.has(DestructionStartedComponent)).toBeFalse();

        // Unshielded half-HP Shuttle (0s / 20a) takes 14 armor dmg -> 6 armor alive (survives!)
        expect(halfArmorShuttle.components.get(ArmorComponent)!.current).toBe(6);
        expect(halfArmorShuttle.components.has(DestructionStartedComponent)).toBeFalse();

        // Shield-break overflow scaling: 10 shield absorbed out of 18 => overflow 8/18 * 14 = 6.222... armor dmg
        expect(partialShieldShuttle.components.get(ShieldComponent)!.current).toBeLessThanOrEqual(0);
        const expectedOverflowArmor = 40 - 14 * ((18 - 10) / 18);
        expect(partialShieldShuttle.components.get(ArmorComponent)!.current)
            .toBeCloseTo(expectedOverflowArmor, 4);
    });

    it('does not double-dip makeShipExplosionBlast on top of computeShipDeathShockwave for heavy nova ships', async () => {
        const world = new World('heavy-no-double-dip');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(CollisionsPlugin);
        await world.addPlugin(BlastPlugin);
        await world.addPlugin(DeathPlugin);

        const dyingLeviathan = makeShipEntity('Leviathan', 'nova:131', 0, 0, 0, 800, 0, 600, 600, true);
        const nearbyShip = makeShipEntity('Target', 'nova:144', 20, 0, 300, 300, 200, 200, 40, false);

        world.entities.set('leviathan', dyingLeviathan);
        world.entities.set('target', nearbyShip);

        const applied: Array<{ shield: number; armor: number }> = [];
        world.events.get(AppliedDamageEvent).subscribe(evt => {
            applied.push({ shield: evt.shield, armor: evt.armor });
        });

        const time = world.resources.get(TimeResource)!;
        world.emitNow(DeathEvent, time, ['leviathan']);
        world.step();

        // No secondary BlastDamageComponent entity should be spawned for a nova:* ship.
        const blastEntities = [...world.entities.values()].filter(e => e.components.has(BlastDamageComponent));
        expect(blastEntities.length).toBe(0);

        // Single calibrated shockwave hit: 165 shield dmg, 0 armor dmg -> 135 remaining shield.
        expect(applied.length).toBe(1);
        expect(applied[0]).toEqual({ shield: 165, armor: 0 });
        expect(nearbyShip.components.get(ShieldComponent)!.current).toBe(135);
    });

    it('applies radial falloff at mid-range, zero damage outside range, and skips PLANET_BUSTER-only or departing ships', async () => {
        const { JumpStateComponent } = await import('./jump_plugin');
        const world = new World('shockwave-range-and-immunity');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(CollisionsPlugin);
        await world.addPlugin(BlastPlugin);
        await world.addPlugin(DeathPlugin);

        // Shuttle: radius = 100, shieldDamage = 18.
        // At dist = 74 => effectiveDist = 50 (half radius) => falloff = 1 - 0.75 * 0.5 = 0.625 => round(18 * 0.625) = 11.
        // At dist = 125 (> radius + 24 = 124) => outside range => 0 dmg.
        const dyingShuttle = makeShipEntity('Dying Shuttle', 'nova:128', 0, 0, 0, 25, 0, 40, 20, false);
        const midRange = makeShipEntity('Mid Range', 'nova:128', 74, 0, 25, 25, 40, 40, 20, false);
        const outOfRange = makeShipEntity('Out Of Range', 'nova:128', 125, 0, 25, 25, 40, 40, 20, false);
        const planetShip = makeShipEntity('Planet Ship', 'nova:128', 10, 0, 25, 25, 40, 40, 20, false);
        planetShip.components.set(CollisionVulnerabilityComponent, {
            vulnerableTo: new Set(['planetBuster']),
        });
        const departingShip = makeShipEntity('Departing Ship', 'nova:128', -10, 0, 25, 25, 40, 40, 20, false);
        departingShip.components.set(JumpStateComponent, {
            phase: 'departing',
            from: 'nova:128',
            to: 'nova:129',
            phaseStartedAt: 0,
            transitionAt: 3_200,
            requiresAdjacency: true,
        });

        world.entities.set('dying', dyingShuttle);
        world.entities.set('mid', midRange);
        world.entities.set('far', outOfRange);
        world.entities.set('planetShip', planetShip);
        world.entities.set('departing', departingShip);

        const time = world.resources.get(TimeResource)!;
        world.emitNow(DeathEvent, time, ['dying']);
        world.step();

        expect(midRange.components.get(ShieldComponent)!.current).toBe(25 - 11);
        expect(outOfRange.components.get(ShieldComponent)!.current).toBe(25);
        expect(planetShip.components.get(ShieldComponent)!.current).toBe(25);
        expect(departingShip.components.get(ShieldComponent)!.current).toBe(25);
    });
});
