import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { SystemData } from 'novadatainterface/SystemData';
import { Entities, GetEntity, GetWorld, UUID } from 'nova_ecs/arg_types';
import { Entity } from 'nova_ecs/entity';
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { ArmorComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import { JumpRouteComponent } from '../nova_plugin/jump_plugin';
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
import { TargetComponent } from '../nova_plugin/target_component';
import { areWingmates } from '../nova_plugin/wing';
import { pilotDirectoryUrl } from '../spaceport/player_directory_dialog';
import { shortestRoutes } from '../spaceport/route_planning';
import { CLASSIC_HUD_CSS } from './classic_hud_theme';
import { isSpaceportOpen } from './spaceport_plugin';
import { MegaSystemMapResource, StarmapResource } from './starmap_plugin';

/** Emitted to open the Galaxy Pilot Directory & Transponders dialog in flight. */
export const OpenPilotDirectoryEvent = new EcsEvent<void>('OpenPilotDirectoryEvent');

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
        // Avoid duplicating an online wingmate already represented by a live
        // in-system ECS entity, without suppressing distinct wingmates who
        // happen to share a default name (e.g. "Captain") in other systems.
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

    // Deterministic leader selection: first online member alphabetically by id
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

interface WingHudController {
    root: HTMLDivElement;
    directoryPilots: PilotDirectoryEntry[];
    lastDirectoryFetchAt: number;
    lastRenderKey: string;
    collapsed: boolean;
    cleanup: () => void;
    update: (
        world: World,
        playerEntity: Entity,
        playerUuid: string,
        playerState: PlayerState,
        systemId: string,
        gameData: GameDataInterface,
    ) => void;
}

const WingHudControllerResource = new Resource<WingHudController>('WingHudControllerResource');
const DIRECTORY_POLL_INTERVAL_MS = 10_000;

function percentWidth(ratio: number | undefined): string {
    const pct = Math.round(Math.max(0, Math.min(1, ratio ?? 0)) * 100);
    return `${pct}%`;
}

function armorBarColor(ratio: number | undefined): string {
    const r = ratio ?? 1;
    if (r > 0.6) return '#4ade80';
    if (r > 0.3) return '#f59e0b';
    return '#ef4444';
}

function createWingHudController(): WingHudController | undefined {
    if (typeof document === 'undefined') {
        return undefined;
    }

    const root = document.createElement('div');
    root.id = 'nova-wing-hud';
    root.style.cssText = `
        position: fixed;
        top: 14px;
        left: 14px;
        z-index: 420;
        font-family: ${CLASSIC_HUD_CSS.fontFamily};
        color: ${CLASSIC_HUD_CSS.textPrimary};
        user-select: none;
        pointer-events: auto;
    `;
    document.body.appendChild(root);

    let activeWorld: World | undefined;
    let activePlayer: Entity | undefined;
    let activeGameData: GameDataInterface | undefined;
    let activeSystemId = '';
    let lastHudSyncAt = 0;
    let pointerPressedInside = false;

    const onRootPointerDown = (e: Event) => {
        if ((e as PointerEvent).button !== 0) {
            return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest?.('button')) {
            pointerPressedInside = true;
        }
    };
    const resetPointerPressed = () => {
        pointerPressedInside = false;
    };
    root.addEventListener('pointerdown', onRootPointerDown);
    root.addEventListener('click', resetPointerPressed, true);
    if (typeof window !== 'undefined') {
        window.addEventListener('pointerup', resetPointerPressed, true);
        window.addEventListener('pointercancel', resetPointerPressed, true);
        window.addEventListener('contextmenu', resetPointerPressed, true);
        window.addEventListener('blur', resetPointerPressed);
    }

    const controller: WingHudController = {
        root,
        directoryPilots: [],
        lastDirectoryFetchAt: 0,
        lastRenderKey: '',
        collapsed: false,
        cleanup() {
            pointerPressedInside = false;
            root.removeEventListener('pointerdown', onRootPointerDown);
            root.removeEventListener('click', resetPointerPressed, true);
            if (typeof window !== 'undefined') {
                window.removeEventListener('pointerup', resetPointerPressed, true);
                window.removeEventListener('pointercancel', resetPointerPressed, true);
                window.removeEventListener('contextmenu', resetPointerPressed, true);
                window.removeEventListener('blur', resetPointerPressed);
            }
            root.remove();
        },
        update(world, playerEntity, playerUuid, playerState, systemId, gameData) {
            activeWorld = world;
            activePlayer = playerEntity;
            activeGameData = gameData;
            activeSystemId = systemId;

            if (pointerPressedInside) {
                return;
            }

            const now = Date.now();
            if (!playerState.wingId && controller.lastRenderKey === 'solo') {
                return;
            }
            if (playerState.wingId
                && controller.lastRenderKey !== ''
                && now - lastHudSyncAt < 200) {
                return;
            }
            lastHudSyncAt = now;

            if (playerState.wingId && now - controller.lastDirectoryFetchAt > DIRECTORY_POLL_INTERVAL_MS) {
                controller.lastDirectoryFetchAt = now;
                const mode = playerState.gameMode ?? 'story';
                void fetch(pilotDirectoryUrl(mode))
                    .then(res => (res.ok ? res.json() : []))
                    .then((pilots: PilotDirectoryEntry[]) => {
                        if (Array.isArray(pilots)) {
                            controller.directoryPilots = pilots;
                        }
                    })
                    .catch(() => {});
            }

            if (!playerState.wingId) {
                controller.lastRenderKey = 'solo';
                renderWingHud(root, { wingId: undefined, leaderSystemId: undefined, members: [], needsJumpToWing: false }, controller, {
                    onOpenRoster: () => {
                        activeWorld?.emitNow(OpenPilotDirectoryEvent, undefined);
                    },
                    onTargetWingmate: () => {},
                    onPlotToSystem: () => {},
                });
                return;
            }

            const summary = collectWingHudMembers({
                myUuid: playerUuid,
                myPilotId: world.resources.get(LocalPilotIdResource),
                myState: playerState,
                currentSystemId: systemId,
                inSystemEntities: world.entities.entries(),
                directoryPilots: controller.directoryPilots,
                gameData,
            });

            const renderKey = JSON.stringify({
                collapsed: controller.collapsed,
                wingId: summary.wingId,
                leaderSystemId: summary.leaderSystemId,
                members: summary.members.map(m => [
                    m.id,
                    m.inSystem,
                    m.systemName,
                    Math.round((m.shieldRatio ?? -1) * 20),
                    Math.round((m.armorRatio ?? -1) * 20),
                    m.isOnline,
                ]),
            });
            if (renderKey === controller.lastRenderKey) {
                return;
            }
            controller.lastRenderKey = renderKey;
            renderWingHud(root, summary, controller, {
                onOpenRoster: () => {
                    activeWorld?.emitNow(OpenPilotDirectoryEvent, undefined);
                },
                onTargetWingmate: (entityUuid: string) => {
                    activePlayer?.components.set(TargetComponent, { target: entityUuid });
                },
                onPlotToSystem: (destSystemId: string) => {
                    if (!activeGameData || !activePlayer) return;
                    const state = activePlayer.components.get(PlayerStateComponent);
                    void plotJumpRouteToSystem(
                        activeGameData,
                        activeSystemId,
                        destSystemId,
                        state,
                    ).then(route => {
                        const jumpRoute = activePlayer?.components.get(JumpRouteComponent);
                        if (jumpRoute && route.length > 0) {
                            jumpRoute.route = route;
                        }
                    });
                },
            });
        },
    };
    return controller;
}

function makeHudChipButton(label: string, onClick: () => void, accent = false): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.style.cssText = `
        border: 1px solid ${accent ? CLASSIC_HUD_CSS.borderActive : CLASSIC_HUD_CSS.border};
        background: ${accent ? CLASSIC_HUD_CSS.bgButtonActive : CLASSIC_HUD_CSS.bgButton};
        color: ${accent ? CLASSIC_HUD_CSS.accentGold : CLASSIC_HUD_CSS.accentSilver};
        border-radius: 2px;
        padding: 2px 7px;
        font: 10px ${CLASSIC_HUD_CSS.fontFamily};
        letter-spacing: 0.04em;
        cursor: pointer;
    `;
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        btn.blur();
        onClick();
    });
    return btn;
}

function renderWingHud(
    root: HTMLDivElement,
    summary: WingHudSummary,
    controller: WingHudController,
    actions: {
        onOpenRoster: () => void;
        onTargetWingmate: (entityUuid: string) => void;
        onPlotToSystem: (systemId: string) => void;
    },
) {
    root.replaceChildren();

    if (!summary.wingId) {
        const pill = document.createElement('div');
        pill.style.cssText = `
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 8px;
            background: ${CLASSIC_HUD_CSS.bgTranslucent};
            border: 1px solid ${CLASSIC_HUD_CSS.border};
            border-radius: 2px;
            font-size: 11px;
        `;
        const rosterBtn = makeHudChipButton('PILOTS / WING', actions.onOpenRoster, true);
        pill.appendChild(rosterBtn);
        root.appendChild(pill);
        return;
    }

    const panel = document.createElement('div');
    panel.style.cssText = `
        min-width: 224px;
        max-width: 270px;
        background: ${CLASSIC_HUD_CSS.bgPanel};
        border: 1px solid ${CLASSIC_HUD_CSS.border};
        border-radius: 2px;
        padding: 7px 9px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
    `;

    const header = document.createElement('div');
    header.style.cssText = `
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: ${controller.collapsed ? '0' : '6px'};
    `;
    const title = document.createElement('span');
    title.textContent = `WING (${summary.members.length + 1})`;
    title.style.cssText = `font-size: 11px; font-weight: bold; color: ${CLASSIC_HUD_CSS.accentGold}; letter-spacing: 0.06em;`;

    const controls = document.createElement('div');
    controls.style.cssText = 'display: flex; gap: 4px;';
    controls.appendChild(makeHudChipButton('Roster', actions.onOpenRoster));
    if (summary.needsJumpToWing && summary.leaderSystemId) {
        const dest = summary.leaderSystemId;
        controls.appendChild(makeHudChipButton('Plot Wing', () => actions.onPlotToSystem(dest), true));
    }
    controls.appendChild(makeHudChipButton(controller.collapsed ? '+' : '−', () => {
        controller.collapsed = !controller.collapsed;
        controller.lastRenderKey = '';
    }));
    header.append(title, controls);
    panel.appendChild(header);

    if (controller.collapsed) {
        root.appendChild(panel);
        return;
    }

    if (summary.members.length === 0) {
        const empty = document.createElement('div');
        empty.textContent = 'Awaiting wingmates… Open Roster to invite pilots.';
        empty.style.cssText = `font-size: 10px; color: ${CLASSIC_HUD_CSS.textSecondary}; padding: 2px 0;`;
        panel.appendChild(empty);
        root.appendChild(panel);
        return;
    }

    for (const member of summary.members) {
        const row = document.createElement('div');
        row.style.cssText = `
            padding: 5px 6px;
            margin-top: 4px;
            background: ${CLASSIC_HUD_CSS.bgRow};
            border: 1px solid ${member.inSystem ? CLASSIC_HUD_CSS.border : CLASSIC_HUD_CSS.borderSubtle};
            border-radius: 2px;
        `;

        const top = document.createElement('div');
        top.style.cssText = 'display: flex; justify-content: space-between; align-items: center; gap: 6px;';
        const name = document.createElement('span');
        name.textContent = `${member.isLeader ? '[LDR] ' : ''}${member.pilotName}`;
        name.style.cssText = `font-size: 11px; font-weight: bold; color: ${member.inSystem ? CLASSIC_HUD_CSS.textPrimary : CLASSIC_HUD_CSS.textSecondary};`;

        const btn = member.inSystem && member.entityUuid
            ? makeHudChipButton('TGT', () => actions.onTargetWingmate(member.entityUuid!), true)
            : makeHudChipButton('PLOT', () => actions.onPlotToSystem(member.systemId));
        top.append(name, btn);

        const sub = document.createElement('div');
        sub.textContent = `${member.shipName} · ${member.inSystem ? 'In System' : member.systemName}`;
        sub.style.cssText = `font-size: 10px; color: ${member.inSystem ? CLASSIC_HUD_CSS.accentSilver : CLASSIC_HUD_CSS.textMuted}; margin-top: 2px;`;
        row.append(top, sub);

        if (member.inSystem && (member.shieldRatio !== undefined || member.armorRatio !== undefined)) {
            const bars = document.createElement('div');
            bars.style.cssText = 'display: flex; flex-direction: column; gap: 2px; margin-top: 4px;';

            const makeBar = (ratio: number | undefined, color: string) => {
                const track = document.createElement('div');
                track.style.cssText = `height: 4px; background: ${CLASSIC_HUD_CSS.barTrack}; border-radius: 1px; overflow: hidden;`;
                const fill = document.createElement('div');
                fill.style.cssText = `height: 100%; width: ${percentWidth(ratio)}; background: ${color};`;
                track.appendChild(fill);
                return track;
            };
            bars.append(
                makeBar(member.shieldRatio, CLASSIC_HUD_CSS.shieldBar),
                makeBar(member.armorRatio, armorBarColor(member.armorRatio)),
            );
            row.appendChild(bars);
        }

        panel.appendChild(row);
    }

    root.appendChild(panel);
}

const WingHudSyncSystem = new System({
    name: 'WingHudSyncSystem',
    args: [
        PlayerShipSelector,
        PlayerStateComponent,
        UUID,
        GetEntity,
        GetWorld,
        GameDataResource,
        Optional(SystemIdResource),
        Optional(WingHudControllerResource),
    ] as const,
    step(_selector, playerState, playerUuid, playerEntity, world, gameData, systemId, controller) {
        if (!controller) return;
        controller.update(
            world,
            playerEntity,
            playerUuid,
            playerState,
            systemId ?? playerState.currentSystem ?? 'nova:130',
            gameData,
        );
    },
});

const WingHudVisibilitySystem = new System({
    name: 'WingHudVisibilitySystem',
    args: [
        SingletonComponent,
        GetWorld,
        Optional(WingHudControllerResource),
        Optional(StarmapResource),
        Optional(MegaSystemMapResource),
    ] as const,
    step(_singleton, world, controller, starmap, megaMap) {
        if (!controller) return;
        const hidden = isSpaceportOpen(world)
            || Boolean(starmap?.container.visible)
            || Boolean(megaMap?.visible);
        const desired = hidden ? 'none' : '';
        if (controller.root.style.display !== desired) {
            controller.root.style.display = desired;
        }
    },
});

export const WingHudPlugin: Plugin = {
    name: 'WingHudPlugin',
    build(world) {
        const controller = createWingHudController();
        if (controller) {
            world.resources.set(WingHudControllerResource, controller);
        }
        world.addSystem(WingHudVisibilitySystem);
        world.addSystem(WingHudSyncSystem);
    },
    remove(world) {
        world.removeSystem(WingHudVisibilitySystem);
        world.removeSystem(WingHudSyncSystem);
        const controller = world.resources.get(WingHudControllerResource);
        controller?.cleanup();
        world.resources.delete(WingHudControllerResource);
    },
};
