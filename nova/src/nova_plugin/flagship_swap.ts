import { Entity } from 'nova_ecs/entity';
import { GetEntity } from 'nova_ecs/arg_types';
import { System } from 'nova_ecs/system';
import { Optional } from 'nova_ecs/optional';
import { Component } from 'nova_ecs/component';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import type { ShipData } from 'novadatainterface/ShipData';
import { EscortContract, PlayerState, PlayerStateComponent, setCargoCapacity } from './player_state';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { CombatAuthorityComponent, resetAmmoToHullDefaults } from './combat_resources';
import { isArenaMode } from './conquest_config';
import { isVellosPersistentLicenseId } from './vellos_disciplines';
import {
    cloneEscorts,
    computeFleetCargoCapacitySync,
    shipBaseCargoCapacity,
    trimExcessNonMissionCargo,
} from './escort_terms';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { PlatformResource } from './platform_plugin';
import { GameDataResource } from './game_data_resource';
import type { ServerReconciliationStore } from './server_reconciliation';

export interface FlagshipTransferResult {
    previousShipId: string;
    newShipId: string;
    newEscortContract: EscortContract;
}

interface FlagshipTransferOptions {
    newShipData?: ShipData;
    previousShipData?: ShipData;
    gameData?: GameDataInterface;
    reconciliation?: ServerReconciliationStore;
    ownerPeer?: string;
}

/**
 * Atomically transfers the player's flagship to a new vessel hull.
 * Reassigns the previous flagship into the player's escort fleet,
 * updates the ECS ShipComponent, persists the new PlayerState, and
 * commits the server CombatAuthority if present.
 */
export function transferFlagship(
    playerState: PlayerState,
    entity: Entity,
    newShipId: string,
    playerUuid: string,
    maxEscorts = 6,
    options?: FlagshipTransferOptions,
): FlagshipTransferResult {
    const previousShipId = playerState.shipId;
    playerState.shipId = newShipId;
    entity.components.set(ShipComponent, { id: newShipId });

    const newEscortContract: EscortContract = {
        id: `capture-${playerUuid}-${Date.now()}`,
        shipId: previousShipId,
        dailyPay: 10,
    };

    const currentEscorts = playerState.escorts ?? [];
    const addedEscort = currentEscorts.length < maxEscorts;
    if (addedEscort) {
        playerState.escorts = [...currentEscorts, newEscortContract];
    }

    const newHull = options?.newShipData
        ?? options?.gameData?.data.Ship.getCached?.(newShipId);
    const prevHull = options?.previousShipData
        ?? entity.components.get(ShipDataComponent)
        ?? options?.gameData?.data.Ship.getCached?.(previousShipId);
    let trimmedHolds = false;
    if (newHull) {
        const computed = computeFleetCargoCapacitySync(
            newHull,
            Object.entries(newHull.outfits),
            playerState.escorts,
            id => options?.gameData?.data.Outfit.getCached?.(id),
            id => {
                if (id === previousShipId && prevHull) return prevHull;
                if (id === newShipId) return newHull;
                return options?.gameData?.data.Ship.getCached?.(id);
            },
        );
        if (computed.complete) {
            setCargoCapacity(playerState, computed.total);
        } else {
            const delta = shipBaseCargoCapacity(newHull)
                - (addedEscort ? 0 : shipBaseCargoCapacity(prevHull));
            setCargoCapacity(playerState, Math.max(shipBaseCargoCapacity(newHull), playerState.cargoCapacity + delta));
        }
        const trimmed = trimExcessNonMissionCargo(playerState.holds, playerState.cargoCapacity);
        if (trimmed.trimmedTons > 0) {
            playerState.holds = trimmed.holds;
            trimmedHolds = true;
        }
    }

    entity.components.set(PlayerStateComponent, playerState);

    const auth = entity.components.get(CombatAuthorityComponent);
    if (auth && !auth.retired) {
        const carriedVellos = isArenaMode(auth.state)
            ? [...auth.installedOutfits.entries()].filter(
                ([id, count]) => isVellosPersistentLicenseId(id) && count > 0,
            )
            : [];
        auth.balance.shipId = newShipId;
        if (newHull) {
            auth.resetInstalledOutfits(newHull.outfits);
            for (const [id, count] of carriedVellos) {
                auth.installedOutfits.set(id, count);
            }
            resetAmmoToHullDefaults(auth.balance, newHull);
        }
        auth.bayResetEpoch++;
        auth.state.shipId = newShipId;
        auth.state.escorts = cloneEscorts(playerState.escorts);
        auth.state.cargoCapacity = playerState.cargoCapacity;
        if (trimmedHolds) {
            auth.state.holds = playerState.holds.map(h => ({ ...h }));
            auth.holdsRevision = auth.balance.revision + 1;
        }
        auth.escortsRevision = auth.balance.revision + 1;
        auth.commit();
        if (trimmedHolds && options?.ownerPeer && options.ownerPeer !== 'server') {
            options.reconciliation?.recordServerHolds(
                options.ownerPeer,
                auth,
                auth.state.holds,
                auth.balance.revision,
            );
        }
        auth.project(entity);
    }
    if (options?.ownerPeer && options.ownerPeer !== 'server') {
        options.reconciliation?.requestPlayerStateEcho(options.ownerPeer);
    }

    return {
        previousShipId,
        newShipId,
        newEscortContract,
    };
}

const HullRefreshComponent = new Component<{ id: string }>('HullRefresh');

/**
 * The server can hand a pilot a new hull mid-flight (commandeering a boarded
 * ship). Replicated component deltas are applied silently, so the providers
 * keyed on `Ship` (hull data, sprite, physics, outfits) would keep the old
 * hull until the entity is rebuilt on landing. Re-set the component once,
 * non-silently, whenever the loaded hull data no longer matches it.
 */
export const RefreshChangedHullSystem = new System({
    name: 'RefreshChangedHullSystem',
    args: [ShipComponent, Optional(ShipDataComponent),
        Optional(HullRefreshComponent), GetEntity] as const,
    step(ship, shipData, refreshed, entity) {
        if (!shipData || shipData.id === ship.id) {
            if (refreshed) entity.components.delete(HullRefreshComponent);
            return;
        }
        if (refreshed?.id === ship.id) return;
        entity.components.set(HullRefreshComponent, { id: ship.id });
        entity.components.set(ShipComponent, { id: ship.id });
    },
});

/**
 * The owner adopts a hull the server assigned through its PlayerState, and
 * keeps the pilot's fleet cargo capacity (hull + outfits + escorts) in step
 * in Story Co-op while leaving Arena capacity strictly server-authoritative.
 */
export const AdoptServerHullSystem = new System({
    name: 'AdoptServerHullSystem',
    args: [PlayerShipSelector, PlayerStateComponent, ShipComponent,
        Optional(ShipDataComponent), Optional(OutfitsStateComponent),
        PlatformResource, GameDataResource,
        GetEntity] as const,
    step(_player, state, ship, shipData, outfits, platform, gameData, entity) {
        if (platform !== 'browser' || !state.shipId) return;
        if (ship.id !== state.shipId) {
            entity.components.set(ShipComponent, { id: state.shipId });
            return;
        }
        if (isArenaMode(state)) return;
        // Wait until ShipDataComponent has loaded for the active hull so we never
        // pair a newly swapped hull with the previous hull's OutfitsStateComponent.
        if (!shipData || shipData.id !== state.shipId) return;
        const outfitEntries = outfits
            ? [...outfits.entries()].map(([id, val]) => [id, val.count] as const)
            : Object.entries(shipData.outfits);
        const computed = computeFleetCargoCapacitySync(
            shipData,
            outfitEntries,
            state.escorts,
            id => {
                const cached = gameData.data.Outfit.getCached?.(id);
                if (!cached) {
                    void gameData.data.Outfit.get(id).catch(() => {});
                }
                return cached;
            },
            id => {
                const cached = gameData.data.Ship.getCached?.(id);
                if (!cached) {
                    void gameData.data.Ship.get(id).catch(() => {});
                }
                return cached;
            },
        );
        if (computed.complete && state.cargoCapacity !== computed.total) {
            setCargoCapacity(state, computed.total);
        }
    },
});
