import { GetEntity } from 'nova_ecs/arg_types';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { CloakStateComponent } from './cloak_state';
import { CombatAuthorityComponent } from './combat_resources';
import {
    effectiveFuelCapacity,
    isVellosHullId,
    shouldHideArmorBar,
    VELLOS_FUEL_REGEN_PER_SEC,
} from './fuel';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import { PlayerStateComponent } from './player_state';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';

export {
    effectiveFuelCapacity,
    isVellosHullId,
    shouldHideArmorBar,
    VELLOS_FUEL_REGEN_PER_SEC,
};

/** Minimum regenerated fuel delta before publishing an ECS PlayerState update. */
export const FUEL_REGEN_SYNC_MIN_DELTA = 4;
/** Maximum interval between replicated fuel regen updates while recharging. */
export const FUEL_REGEN_SYNC_INTERVAL_MS = 200;

interface FuelRegenSyncState {
    lastSyncFuel: number;
    lastSyncAt: number;
}

const fuelRegenSyncByEntity = new WeakMap<Entity, FuelRegenSyncState>();

/**
 * Server-authoritatively regenerates jump/weapon energy (`playerState.fuel`)
 * for Vell-os psychic ships and ships with positive `energyRecharge` so
 * fuel-powered psychic beams and hyperspace jumps work continuously in flight
 * across both Story Co-op and Galactic Conquest.
 *
 * `CombatAuthority.balance.fuel` updates continuously every tick for exact
 * `canPay` checks, while `PlayerStateComponent` writes are throttled
 * (`>= 4` fuel units, `>= 200ms`, or reaching full tank) and tracked via
 * `fuelRevision` without ever incrementing transactional `balance.revision`.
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
        const authority = entity.components.get(CombatAuthorityComponent);
        if (authority?.landed) {
            return;
        }
        // Cloaking fields divert reactor/solar output; fuel tanks cannot net-recharge while cloaked.
        if (entity.components.get(CloakStateComponent)?.cloaked) {
            return;
        }
        const vellosRegen = VELLOS_FUEL_REGEN_PER_SEC[ship.id];
        const rawEnergyRecharge = shipPhysics?.energyRecharge;
        const finiteEnergyRecharge = rawEnergyRecharge !== undefined && Number.isFinite(rawEnergyRecharge)
            ? Math.max(0, rawEnergyRecharge)
            : undefined;
        const rawBaseHullRecharge = shipData?.physics.energyRecharge ?? 0;
        const baseHullRecharge = Number.isFinite(rawBaseHullRecharge)
            ? Math.max(0, rawBaseHullRecharge)
            : 0;
        // Outfits can add (reactors/solar panels) OR subtract (Summer Bloom
        // Fuel scoop -40, Winter Tempest -20) from hull energyRecharge.
        const outfitRechargeDelta = finiteEnergyRecharge !== undefined
            ? finiteEnergyRecharge - baseHullRecharge
            : 0;
        const regenPerSec = vellosRegen !== undefined
            ? Math.max(0, vellosRegen + outfitRechargeDelta)
            : (finiteEnergyRecharge ?? baseHullRecharge);
        if (regenPerSec <= 0) {
            return;
        }
        const maxFuel = effectiveFuelCapacity(shipData, shipPhysics, ship.id);
        if (maxFuel <= 0) {
            return;
        }
        const activeAuthority = authority && !authority.retired ? authority : undefined;
        const currentFuel = activeAuthority
            ? activeAuthority.balance.fuel
            : (playerState.combatResources?.fuel ?? playerState.fuel ?? 0);
        if (currentFuel >= maxFuel) {
            return;
        }
        const nextFuel = Math.min(
            maxFuel,
            currentFuel + regenPerSec * (time.delta_s || 0.016),
        );

        if (!activeAuthority) {
            playerState.fuel = nextFuel;
            if (playerState.combatResources) {
                playerState.combatResources.fuel = nextFuel;
            }
            return;
        }

        let prevSync = fuelRegenSyncByEntity.get(entity);
        if (!prevSync) {
            prevSync = {
                lastSyncFuel: activeAuthority.publishedFuel,
                lastSyncAt: time.time,
            };
            fuelRegenSyncByEntity.set(entity, prevSync);
        } else if (currentFuel < prevSync.lastSyncFuel) {
            prevSync.lastSyncFuel = currentFuel;
        }
        const hitMax = nextFuel >= maxFuel;
        const gainedEnough = (nextFuel - prevSync.lastSyncFuel) >= FUEL_REGEN_SYNC_MIN_DELTA;
        const intervalElapsed = time.time < prevSync.lastSyncAt
            || (time.time - prevSync.lastSyncAt) >= FUEL_REGEN_SYNC_INTERVAL_MS;
        const shouldPublish = hitMax || gainedEnough || intervalElapsed;

        const published = activeAuthority.regenFuel(nextFuel, shouldPublish);
        if (published) {
            playerState.fuel = activeAuthority.publishedFuel;
            if (playerState.combatResources) {
                playerState.combatResources.fuel = activeAuthority.publishedFuel;
                if (activeAuthority.balance.fuelRevision !== undefined) {
                    playerState.combatResources.fuelRevision = activeAuthority.balance.fuelRevision;
                }
            }
            prevSync.lastSyncFuel = activeAuthority.publishedFuel;
            prevSync.lastSyncAt = time.time;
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
