import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { SystemData } from 'novadatainterface/SystemData';
import { GetWorld, UUID } from 'nova_ecs/arg_types';
import { Entity } from 'nova_ecs/entity';
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { ArmorComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import {
    LocalPilotIdResource,
    PilotDirectoryEntry,
    PlayerState,
    PlayerStateComponent,
} from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { isSystemVisible } from '../nova_plugin/system_variants';
import { areWingmates } from '../nova_plugin/wing';
import { pilotDirectoryUrl } from '../spaceport/player_directory_dialog';
import { shortestRoutes } from '../spaceport/route_planning';
import { domModalManager, isTextEntryTarget } from '../ui/dom_modal_manager';
import { isSpaceportOpen } from './spaceport_plugin';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { MegaSystemMapResource, StarmapResource } from './starmap_plugin';

/** Emitted to open the Galaxy Pilot Directory & Transponders dialog in flight. */
export const OpenPilotDirectoryEvent = new EcsEvent<void>('OpenPilotDirectoryEvent');

export const PILOT_ROSTER_KEY = 'F3';

export interface WingHudMember {
    id: string;
    pilotName: string;
    shipName: string;
    systemId: string;
    systemName: string;
    inSystem: boolean;
    entityUuid?: string;
    shieldRatio?: number;
    armorRatio?: number;
    isLeader: boolean;
    isOnline: boolean;
}

export interface WingHudSummary {
    wingId?: string;
    members: WingHudMember[];
    leaderSystemId?: string;
    leaderSystemName?: string;
    needsJumpToWing: boolean;
}

/**
 * Shared ECS resource carrying the latest Wing summary so the right-hand
 * Sidebar Auxiliary Tactical CRT can display live wingmates without any
 * floating top-left DOM card or solo `PILOTS / WING` pill cluttering space.
 */
export const WingHudSummaryResource =
    new Resource<WingHudSummary | undefined>('WingHudSummaryResource');

function ratioOf(stat: { current: number; max: number } | undefined): number | undefined {
    if (!stat || !Number.isFinite(stat.max) || stat.max <= 0) {
        return undefined;
    }
    return Math.max(0, Math.min(1, stat.current / stat.max));
}

function cachedSystemName(
    gameData: Pick<GameDataInterface, 'data'> | undefined,
    systemId: string,
): string {
    const name = gameData?.data?.System?.getCached?.(systemId)?.name;
    return name || systemId.replace(/^.*:/, '');
}

/**
 * Pure helper combining in-system ECS wingmates (with live shield/armor bars)
 * and out-of-system directory wingmates into a unified Wing HUD model.
 */
export function collectWingHudMembers(options: {
    myUuid: string;
    myPilotId?: string;
    myState: Pick<PlayerState, 'pilotName' | 'wingId' | 'currentSystem'>;
    currentSystemId: string;
    inSystemEntities: Iterable<readonly [string, Entity]>;
    directoryPilots?: readonly PilotDirectoryEntry[];
    gameData?: Pick<GameDataInterface, 'data'>;
}): WingHudSummary {
    const wingId = options.myState.wingId?.trim();
    if (!wingId) {
        return {
            wingId: undefined,
            members: [],
            needsJumpToWing: false,
        };
    }

    const members: WingHudMember[] = [];
    const seenPilotIds = new Set<string>();
    const inSystemByNameShip = new Map<string, number>();
    const inSystemByName = new Map<string, number>();
    const myNameKey = (options.myState.pilotName || '').trim().toLowerCase();

    // 1. Live in-system wingmates from ECS entities
    for (const [entityUuid, entity] of options.inSystemEntities) {
        if (entityUuid === options.myUuid) continue;
        const mp = entity.components.get(MultiplayerData);
        if (!mp || mp.owner === 'server') continue;
        const peerState = entity.components.get(PlayerStateComponent);
        if (!peerState || !areWingmates(options.myState, peerState)) continue;

        const shipData = entity.components.get(ShipDataComponent);
        const shield = entity.components.get(ShieldComponent);
        const armor = entity.components.get(ArmorComponent);
        const pilotName = peerState.pilotName || 'Wingmate';
        const nameKey = pilotName.trim().toLowerCase();
        const shipKey = (peerState.shipName || '').trim().toLowerCase();
        const nameShipKey = `${nameKey}\0${shipKey}`;
        inSystemByNameShip.set(nameShipKey, (inSystemByNameShip.get(nameShipKey) ?? 0) + 1);
        inSystemByName.set(nameKey, (inSystemByName.get(nameKey) ?? 0) + 1);
        const sysId = options.currentSystemId || peerState.currentSystem || 'nova:130';

        members.push({
            id: entityUuid,
            pilotName,
            shipName: shipData?.name || peerState.shipName || 'Ship',
            systemId: sysId,
            systemName: cachedSystemName(options.gameData, sysId),
            inSystem: true,
            entityUuid,
            shieldRatio: ratioOf(shield),
            armorRatio: ratioOf(armor),
            isLeader: false,
            isOnline: true,
        });
    }

    // 2. Out-of-system wingmates from the realm Pilot Directory
    for (const entry of options.directoryPilots ?? []) {
        if (entry.wingId !== wingId) continue;
        if (options.myPilotId) {
            if (entry.pilotId === options.myPilotId) {
                continue;
            }
        } else {
            const nameKey = (entry.pilotName || '').trim().toLowerCase();
            if (nameKey && nameKey === myNameKey) {
                continue;
            }
        }
        if (seenPilotIds.has(entry.pilotId)) {
            continue;
        }
        seenPilotIds.add(entry.pilotId);
        if (entry.isOnline && entry.currentSystem === options.currentSystemId) {
            const nameKey = (entry.pilotName || '').trim().toLowerCase();
            const shipKey = (entry.shipName || '').trim().toLowerCase();
            const nameShipKey = `${nameKey}\0${shipKey}`;
            const exactRemaining = inSystemByNameShip.get(nameShipKey) ?? 0;
            if (exactRemaining > 0) {
                inSystemByNameShip.set(nameShipKey, exactRemaining - 1);
                inSystemByName.set(nameKey, Math.max(0, (inSystemByName.get(nameKey) ?? 0) - 1));
                continue;
            }
            const nameRemaining = inSystemByName.get(nameKey) ?? 0;
            if (nameRemaining > 0) {
                inSystemByName.set(nameKey, nameRemaining - 1);
                continue;
            }
        }
        members.push({
            id: entry.pilotId,
            pilotName: entry.pilotName,
            shipName: entry.shipName,
            systemId: entry.currentSystem,
            systemName: cachedSystemName(options.gameData, entry.currentSystem),
            inSystem: entry.currentSystem === options.currentSystemId && entry.isOnline,
            isLeader: false,
            isOnline: entry.isOnline,
        });
    }

    members.sort((a, b) => {
        if (a.inSystem !== b.inSystem) return a.inSystem ? -1 : 1;
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return a.pilotName.localeCompare(b.pilotName);
    });
    if (members.length > 0) {
        members[0].isLeader = true;
    }

    const remoteMember = members.find(m => m.isOnline && !m.inSystem && m.systemId !== options.currentSystemId)
        ?? members.find(m => m.systemId !== options.currentSystemId);

    return {
        wingId,
        members,
        leaderSystemId: remoteMember?.systemId,
        leaderSystemName: remoteMember?.systemName,
        needsJumpToWing: Boolean(remoteMember),
    };
}

/**
 * Compute a shortest hyperlink jump route from `fromSystemId` to `toSystemId`
 * using visible systems from GameData so a pilot can jump straight to a
 * wingmate or directory pilot in one click.
 */
export async function plotJumpRouteToSystem(
    gameData: GameDataInterface,
    fromSystemId: string,
    toSystemId: string,
    playerState?: Pick<PlayerState, 'missionBits' | 'exploredSystems'>,
): Promise<string[]> {
    if (!fromSystemId || !toSystemId || fromSystemId === toSystemId) {
        return [];
    }
    const ids = (await gameData.ids).System;
    const loaded = await Promise.all(
        ids.map(id => gameData.data.System.get(id).catch(() => undefined)),
    );
    const allSystems = loaded.filter((s): s is SystemData => Boolean(s));
    const visible = allSystems.filter(s => isSystemVisible(s, playerState?.missionBits));
    const systemsToRoute = visible.length > 0 ? visible : allSystems;
    const routes = shortestRoutes(
        systemsToRoute,
        fromSystemId,
        undefined,
        allSystems,
    );
    return routes.get(toSystemId) ?? [];
}

export function shouldOpenPilotRosterKey(
    event: Pick<KeyboardEvent, 'key' | 'code' | 'repeat' | 'defaultPrevented' | 'ctrlKey' | 'altKey' | 'metaKey'>,
    activeElement: Element | null,
    blocked: boolean,
): boolean {
    if (
        (event.key !== PILOT_ROSTER_KEY && event.code !== PILOT_ROSTER_KEY)
        || event.repeat
        || event.defaultPrevented
        || event.ctrlKey
        || event.altKey
        || event.metaKey
        || blocked
    ) {
        return false;
    }
    return !isTextEntryTarget(activeElement);
}

interface WingHudState {
    directoryPilots: PilotDirectoryEntry[];
    lastDirectoryFetchAt: number;
    lastSyncAt: number;
    keydownHandler?: (event: KeyboardEvent) => void;
    cleanup: () => void;
}

const WingHudStateResource = new Resource<WingHudState>('WingHudStateResource');
const DIRECTORY_POLL_INTERVAL_MS = 10_000;
const WING_SYNC_INTERVAL_MS = 200;

function hasVisiblePixiDialogOnStage(world: World): boolean {
    const stage = world.resources.get(Stage);
    if (!stage) return false;
    for (const child of stage.children) {
        if (
            child.visible
            && !child.destroyed
            && (
                (child.zIndex >= STAGE_Z.RADIAL_MENU && child.zIndex <= STAGE_Z.MODALS)
                || child.label === 'PlayerDeathOverlay'
            )
        ) {
            return true;
        }
    }
    return false;
}

function createWingHudState(world: World): WingHudState {
    const state: WingHudState = {
        directoryPilots: [],
        lastDirectoryFetchAt: 0,
        lastSyncAt: 0,
        cleanup() {
            if (state.keydownHandler && typeof window !== 'undefined') {
                window.removeEventListener('keydown', state.keydownHandler);
                state.keydownHandler = undefined;
            }
        },
    };

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        state.keydownHandler = (event: KeyboardEvent) => {
            const blocked = isSpaceportOpen(world)
                || domModalManager.isBlockingFlightKeys()
                || Boolean(world.resources.get(StarmapResource)?.container.visible)
                || Boolean(world.resources.get(MegaSystemMapResource)?.visible)
                || hasVisiblePixiDialogOnStage(world);
            if (!shouldOpenPilotRosterKey(event, document.activeElement, blocked)) {
                return;
            }
            event.preventDefault();
            // Close any non-blocking HUD overlay (such as [F2] Standings or [F1] Controls)
            // cleanly before opening PlayerDirectoryDialog so it is never hidden behind DOM modals.
            for (let guard = 0; guard < 4 && domModalManager.hasOpenModal() && !domModalManager.isBlockingFlightKeys(); guard++) {
                const top = domModalManager.top();
                if (!top?.onEscape) break;
                top.onEscape();
            }
            if (domModalManager.hasOpenModal()) {
                return;
            }
            world.emitNow(OpenPilotDirectoryEvent, undefined);
        };
        window.addEventListener('keydown', state.keydownHandler);
    }

    return state;
}

const WingHudSyncSystem = new System({
    name: 'WingHudSyncSystem',
    args: [
        PlayerShipSelector,
        PlayerStateComponent,
        UUID,
        GetWorld,
        GameDataResource,
        Optional(SystemIdResource),
        Optional(WingHudStateResource),
    ] as const,
    step(_selector, playerState, playerUuid, world, gameData, systemId, state) {
        if (!state) return;

        const now = Date.now();
        if (!playerState.wingId) {
            if (world.resources.get(WingHudSummaryResource) !== undefined) {
                world.resources.set(WingHudSummaryResource, undefined);
            }
            return;
        }
        if (now - state.lastSyncAt < WING_SYNC_INTERVAL_MS && world.resources.get(WingHudSummaryResource)) {
            return;
        }
        state.lastSyncAt = now;

        if (typeof fetch === 'function' && now - state.lastDirectoryFetchAt > DIRECTORY_POLL_INTERVAL_MS) {
            state.lastDirectoryFetchAt = now;
            const mode = playerState.gameMode ?? 'story';
            void fetch(pilotDirectoryUrl(mode))
                .then(res => (res.ok ? res.json() : []))
                .then((pilots: PilotDirectoryEntry[]) => {
                    if (Array.isArray(pilots)) {
                        state.directoryPilots = pilots;
                    }
                })
                .catch(() => {});
        }

        const summary = collectWingHudMembers({
            myUuid: playerUuid,
            myPilotId: world.resources.get(LocalPilotIdResource),
            myState: playerState,
            currentSystemId: systemId ?? playerState.currentSystem ?? 'nova:130',
            inSystemEntities: world.entities.entries(),
            directoryPilots: state.directoryPilots,
            gameData,
        });
        world.resources.set(WingHudSummaryResource, summary);
    },
});

export const WingHudPlugin: Plugin = {
    name: 'WingHudPlugin',
    build(world) {
        world.resources.set(WingHudSummaryResource, undefined);
        world.resources.set(WingHudStateResource, createWingHudState(world));
        world.addSystem(WingHudSyncSystem);
    },
    remove(world) {
        world.removeSystem(WingHudSyncSystem);
        world.resources.get(WingHudStateResource)?.cleanup();
        world.resources.delete(WingHudStateResource);
        world.resources.delete(WingHudSummaryResource);
    },
};
