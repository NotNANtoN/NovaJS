import { ShipData } from "novadatainterface/ShipData";
import { WeaponDamage } from "novadatainterface/WeaponData";
import { Angle } from "nova_ecs/datatypes/angle";
import { Position } from "nova_ecs/datatypes/position";
import { Vector } from "nova_ecs/datatypes/vector";
import { Entity } from "nova_ecs/entity";
import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import * as SAT from "sat";
import { BlastDamageComponent, BlastIgnoreComponent } from "./blast_plugin";
import { CollisionHitterComponent } from "./collision_interaction";
import { CompositeHull, HurtboxHullComponent } from "./collisions_plugin";

// Retail says a heavy ship's death blast scales with its mass but gives no
// coefficient, so these are calibrated against the ship table: the heaviest
// hull in the game is mass 10,000 while even a carrier carries only a couple
// of thousand points of shield and armor. A shared coefficient for reach and
// damage would make one Leviathan death sterilise everything on screen, so
// reach is capped at a few hull lengths.
const SHIP_EXPLOSION_DAMAGE_PER_MASS = 0.02;
const SHIP_EXPLOSION_RADIUS_PER_MASS = 0.02;
const SHIP_EXPLOSION_MAX_RADIUS = 200;

export function shipExplosionBlastStrength(mass: number): number {
    return Number.isFinite(mass) && mass > 0
        ? mass * SHIP_EXPLOSION_DAMAGE_PER_MASS
        : 0;
}

export function shipExplosionBlastRadius(mass: number): number {
    return Number.isFinite(mass) && mass > 0
        ? Math.min(mass * SHIP_EXPLOSION_RADIUS_PER_MASS,
            SHIP_EXPLOSION_MAX_RADIUS)
        : 0;
}

export interface ShipDeathShockwave {
    radius: number;
    shieldDamage: number;
    armorDamage: number;
    knockback: number;
}

/**
 * Computes the radial explosion shockwave for any real ship (`armor > 0`) when
 * it explodes. Small fighters produce a compact blast (`~100px`, `~18` dmg for
 * a Shuttle) that bruises nearby craft without one-shotting another light ship,
 * while heavy hulls like a Leviathan, Destroyer, or Carrier unleash a wider
 * shockwave (`~240-310px`, `~120-180` dmg) that deals meaningful splash damage.
 */
export function computeShipDeathShockwave(ship: ShipData): ShipDeathShockwave | undefined {
    const rawArmor = ship.physics?.armor ?? 0;
    const rawMass = ship.physics?.mass ?? 0;
    if (!(rawArmor > 0) && !(rawMass > 0)) {
        return undefined;
    }
    const mass = Math.max(10, rawMass || 25);
    const armor = Math.max(20, rawArmor || 50);
    const isHeavy = Boolean(ship.largeExplosion || mass >= 300 || armor >= 400);

    const radius = isHeavy
        ? Math.min(310, Math.round(140 + Math.sqrt(mass) * 6))
        : Math.min(165, Math.round(75 + Math.sqrt(mass) * 5.5));

    const peakDamage = isHeavy
        ? Math.min(180, Math.round(45 + mass * 0.12 + armor * 0.08))
        : Math.min(60, Math.round(12 + mass * 0.20 + armor * 0.05));

    return {
        radius,
        shieldDamage: peakDamage,
        armorDamage: Math.round(peakDamage * 0.75),
        knockback: Math.round(peakDamage * (isHeavy ? 1.4 : 1.8)),
    };
}

export function makeShipExplosionBlast(
    ship: ShipData,
    position: Position,
    sourceUuid: string,
): Entity | undefined {
    if (!ship.largeExplosion) {
        return undefined;
    }
    const strength = shipExplosionBlastStrength(ship.physics.mass);
    if (strength <= 0) {
        return undefined;
    }
    const damage: WeaponDamage = {
        shield: strength,
        armor: strength,
        ionization: 0,
        ionizationColor: 0,
        passThroughShield: 0,
        knockback: strength,
    };
    return new Entity(`${ship.id} Explosion Blast`)
        .addComponent(BlastDamageComponent, damage)
        .addComponent(BlastIgnoreComponent, new Set([sourceUuid]))
        .addComponent(HurtboxHullComponent, new CompositeHull([
            new SAT.Circle(new SAT.Vector(0, 0),
                shipExplosionBlastRadius(ship.physics.mass)),
        ]))
        .addComponent(CollisionHitterComponent, {
            hitTypes: new Set(['normal']),
        })
        .addComponent(MovementStateComponent, {
            position: Position.fromVectorLike(position),
            accelerating: 0,
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(0, 0),
        });
}
