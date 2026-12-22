import { GetEntity } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { CombatAuthorityComponent } from './combat_resources';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import { PlayerStateComponent } from './player_state';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';

import { ShipData } from 'novadatainterface/ShipData';
import { Stat } from './stat';

export const VELLOS_FUEL_REGEN_PER_SEC: Readonly<Record<string, number>> = {
    'nova:173': 10,
    'nova:381': 10,
    'nova:174': 20,
    'nova:382': 20,
    'nova:175': 42,
    'nova:383': 42,
};

export function isVellosHullId(shipId: string | undefined): boolean {
    return shipId !== undefined
        && Object.prototype.hasOwnProperty.call(VELLOS_FUEL_REGEN_PER_SEC, shipId);
}

/**
 * Retail EV Nova Vell-os ships are pure psychic shield constructs with 0 or 1
 * armor (1 HP only so the engine does not instant-kill on spawn). Hide the HUD
 * armor bar for armorless / unarmored Vell-os hulls unless armor-adding outfits
 * raise `armor.max` above 1.
 */
export function shouldHideArmorBar(
    shipData: Pick<ShipData, 'id' | 'physics'> | undefined,
    armor: Pick<Stat, 'max'> | undefined,
): boolean {
    if (armor !== undefined && armor.max <= 1) {
        return true;
    }
    return isVellosHullId(shipData?.id)
        && (shipData?.physics.armor ?? 0) <= 1
        && (armor === undefined || armor.max <= 1);
}

/**
 * Server-authoritatively regenerates jump/weapon energy (`playerState.fuel`)
 * for Vell-os psychic ships and ships with positive `energyRecharge` so
 * fuel-powered psychic beams and hyperspace jumps work continuously in flight
 * across both Story Co-op and Galactic Conquest. Server-authored
 * `PlayerStateComponent` deltas replicate the updated fuel back to the owning
 * client.
 */
export const VellosFuelRegenSystem = new System({
    name: 'VellosFuelRegen',
    args: [
        PlayerStateComponent,
        ShipComponent,
        Optional(ShipDataComponent),
        Optional(ShipPhysicsComponent),
        TimeResource,
        PlatformResource,
        GetEntity,
    ] as const,
    step(playerState, ship, shipData, shipPhysics, time, platform, entity) {
        if (platform !== 'node') {
            return;
        }
        const vellosRegen = VELLOS_FUEL_REGEN_PER_SEC[ship.id];
        const rawEnergyRecharge = shipPhysics?.energyRecharge ?? 0;
        const finiteEnergyRecharge = Number.isFinite(rawEnergyRecharge)
            ? Math.max(0, rawEnergyRecharge)
            : 0;
        const rawBaseHullRecharge = shipData?.physics.energyRecharge ?? 0;
        const baseHullRecharge = Number.isFinite(rawBaseHullRecharge)
            ? Math.max(0, rawBaseHullRecharge)
            : 0;
        const outfitRechargeBonus = Math.max(0, finiteEnergyRecharge - baseHullRecharge);
        const regenPerSec = vellosRegen !== undefined
            ? vellosRegen + outfitRechargeBonus
            : finiteEnergyRecharge;
        if (regenPerSec <= 0) {
            return;
        }
        const capacityFromShip = Math.max(
            shipData?.fuelCapacity ?? 0,
            shipPhysics?.energy ?? 0,
        );
        const maxFuel = capacityFromShip > 0
            ? capacityFromShip
            : (vellosRegen !== undefined ? 500 : 0);
        const authority = entity.components.get(CombatAuthorityComponent);
        const currentFuel = (authority && !authority.retired)
            ? authority.balance.fuel
            : (playerState.combatResources?.fuel ?? playerState.fuel ?? 0);
        if (currentFuel >= maxFuel) {
            return;
        }
        const nextFuel = Math.min(
            maxFuel,
            currentFuel + regenPerSec * (time.delta_s || 0.016),
        );
        playerState.fuel = nextFuel;
        if (authority && !authority.retired) {
            authority.regenFuel(nextFuel, nextFuel >= maxFuel);
            if (playerState.combatResources) {
                playerState.combatResources.revision = authority.balance.revision;
                playerState.combatResources.fuel = authority.balance.fuel;
            }
        } else if (playerState.combatResources) {
            playerState.combatResources.fuel = nextFuel;
        }
    },
});

export const FuelRegenPlugin: Plugin = {
    name: 'FuelRegenPlugin',
    build(world) {
        if (!world.resources.has(PlatformResource)) {
            world.addPlugin(PlatformPlugin);
        }
        world.addSystem(VellosFuelRegenSystem);
    },
    remove(world) {
        world.removeSystem(VellosFuelRegenSystem);
    },
};
