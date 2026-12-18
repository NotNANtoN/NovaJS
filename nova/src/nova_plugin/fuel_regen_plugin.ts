import { GetEntity } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { CombatAuthorityComponent } from './combat_resources';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import { PlayerStateComponent } from './player_state';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';

export const VELLOS_FUEL_REGEN_PER_SEC: Readonly<Record<string, number>> = {
    'nova:173': 90,
    'nova:381': 90,
    'nova:174': 180,
    'nova:382': 180,
    'nova:175': 800,
    'nova:383': 800,
};

export function isVellosHullId(shipId: string | undefined): boolean {
    return shipId !== undefined
        && Object.prototype.hasOwnProperty.call(VELLOS_FUEL_REGEN_PER_SEC, shipId);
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
        const finiteEnergyRecharge = Number.isFinite(rawEnergyRecharge) ? rawEnergyRecharge : 0;
        const regenPerSec = vellosRegen !== undefined
            ? Math.max(vellosRegen, finiteEnergyRecharge)
            : finiteEnergyRecharge;
        if (regenPerSec <= 0) {
            return;
        }
        const maxFuel = Math.max(
            shipData?.fuelCapacity ?? 0,
            shipPhysics?.energy ?? 0,
            vellosRegen !== undefined ? 1_000 : 0,
        );
        const currentFuel = playerState.fuel ?? 0;
        if (currentFuel >= maxFuel) {
            return;
        }
        const nextFuel = Math.min(
            maxFuel,
            currentFuel + regenPerSec * (time.delta_s || 0.016),
        );
        playerState.fuel = nextFuel;
        if (playerState.combatResources) {
            playerState.combatResources.fuel = nextFuel;
        }
        const authority = entity.components.get(CombatAuthorityComponent);
        if (authority && !authority.retired) {
            authority.regenFuel(nextFuel);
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
