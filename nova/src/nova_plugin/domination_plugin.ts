import * as t from 'io-ts';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { PlanetData } from 'novadatainterface/PlanetData';
import { ShipData } from 'novadatainterface/ShipData';
import { Entities, GetEntity, GetWorld, UUID } from 'nova_ecs/arg_types';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    broadcastChat,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { consumeRequest } from 'nova_ecs/transient_request';
import { SingletonComponent } from 'nova_ecs/world';
import { v4 as uuidV4 } from 'uuid';
import { resourceId } from '../common/resource_id';
import { CombatAuthorityComponent } from './combat_resources';
import { ConquestBotComponent, isArenaMode } from './conquest_config';
import { DisabledComponent, PlayerDeathComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { EntityBudgetResource, reserveEntity } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import {
    GovernmentFlags,
    GovernmentRelation,
    GovernmentRelationResource,
} from './govt_relations';
import { ArmorComponent } from './health_plugin';
import { recordFor } from './legal_record';
import { AlienGuardianComponent } from './mega_system_plugin';
import { executeSetOperations, parseSetExpression } from './ncb';
import { createNcbHandlers } from './ncb_handlers';
import {
    GovtComponent,
    NpcAIComponent,
    NpcCombatRoleComponent,
} from './npc_components';
import {
    ProvocationResource,
    recordPersonalProvocation,
    recordProvocation,
} from './npc_hostility';
import { makeNpc } from './make_npc';
import { PlanetDataComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerState, PlayerStateComponent } from './player_state';
import { isArenaRealmMode, RealmModeResource } from './realm';
import { ShipDataComponent } from './ship_plugin';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

export const DOMINATION_MIN_KILLS = 10;
export const DOMINATION_MIN_SHIP_COST = 250_000;
export const DOMINATION_MIN_ESCORT_KILLS = 5;
export const DOMINATION_MIN_ESCORTS = 2;
export const DOMINATION_LEGAL_PENALTY = 25;
export const DEFAULT_PLANET_TRIBUTE = 5_000;
export const HOSTILE_BRIBE_COST = 2_000;
const MIN_DEFENSE_SHIPS = 2;
const MAX_DEFENSE_SHIPS = 8;

const DemandTributeRequest = t.type({
    planetId: t.string,
    planetUuid: t.string,
    sequence: t.number,
});
export type DemandTributeRequest = t.TypeOf<typeof DemandTributeRequest>;
export const DemandTributeRequestComponent = new Component<DemandTributeRequest>(
    'DemandTributeRequestComponent',
);

const DominationStatus = t.union([
    t.literal('too-weak'),
    t.literal('already-dominated'),
    t.literal('uninhabited'),
    t.literal('siege-started'),
    t.literal('siege-active'),
    t.literal('dominated'),
    t.literal('rejected'),
]);
export type DominationStatus = t.TypeOf<typeof DominationStatus>;

const DominationOutcome = t.intersection([
    t.type({
        planetId: t.string,
        planetName: t.string,
        sequence: t.number,
        status: DominationStatus,
    }),
    t.partial({
        remainingDefenders: t.number,
        totalDefenders: t.number,
        initialTribute: t.number,
        dailyTribute: t.number,
        reason: t.string,
    }),
]);
export type DominationOutcome = t.TypeOf<typeof DominationOutcome>;
export const DominationOutcomeComponent = new Component<DominationOutcome>(
    'DominationOutcomeComponent',
);

const MercyRequest = t.intersection([
    t.type({
        target: t.string,
        sequence: t.number,
    }),
    t.partial({
        kind: t.union([t.literal('mercy'), t.literal('bribe')]),
    }),
]);
export type MercyRequest = t.TypeOf<typeof MercyRequest>;
export const MercyRequestComponent = new Component<MercyRequest>(
    'MercyRequestComponent',
);

const MercyOutcome = t.intersection([
    t.type({
        target: t.string,
        sequence: t.number,
        accepted: t.boolean,
        kind: t.union([t.literal('mercy'), t.literal('bribe')]),
    }),
    t.partial({
        reason: t.string,
        cost: t.number,
    }),
]);
export type MercyOutcome = t.TypeOf<typeof MercyOutcome>;
export const MercyOutcomeComponent = new Component<MercyOutcome>(
    'MercyOutcomeComponent',
);

export interface PlanetaryDefenderTag {
    siegeId: string;
    planetId: string;
    attackerUuid: string;
}
export const PlanetaryDefenderComponent = new Component<PlanetaryDefenderTag>(
    'PlanetaryDefenderComponent',
);

const DominationSequenceComponent = new Component<number>('DominationSequenceComponent');
const MercySequenceComponent = new Component<number>('MercySequenceComponent');

replicationPolicies.register(DemandTributeRequestComponent, {
    codec: DemandTributeRequest,
    authority: 'owning-client',
});
replicationPolicies.register(DominationOutcomeComponent, {
    codec: DominationOutcome,
    authority: 'server',
});
replicationPolicies.register(MercyRequestComponent, {
    codec: MercyRequest,
    authority: 'owning-client',
});
replicationPolicies.register(MercyOutcomeComponent, {
    codec: MercyOutcome,
    authority: 'server',
});
replicationPolicies.register(PlanetaryDefenderComponent, {
    codec: t.type({
        siegeId: t.string,
        planetId: t.string,
        attackerUuid: t.string,
    }),
    authority: 'local-only',
});
replicationPolicies.register(DominationSequenceComponent, {
    codec: t.number,
    authority: 'local-only',
});
replicationPolicies.register(MercySequenceComponent, {
    codec: t.number,
    authority: 'local-only',
});

export interface ActivePlanetarySiege {
    siegeId: string;
    planetId: string;
    planetName: string;
    planetUuid: string;
    attackerUuid: string;
    defenderUuids: Set<string>;
    totalDefenders: number;
    onDominate?: string;
    tribute: number;
    startedAt: number;
    sequence: number;
}

export const PlanetarySiegeResource = new Resource<Map<string, ActivePlanetarySiege>>(
    'PlanetarySiegeResource',
);

export const DominationRandomResource = new Resource<() => number>(
    'DominationRandomResource',
);

export interface DominationReadinessResult {
    ready: boolean;
    status?: 'too-weak' | 'already-dominated' | 'uninhabited';
    reason?: string;
}

/**
 * Evaluate whether a pilot has enough combat reputation or warship firepower to
 * challenge a planet's orbital defense fleet. Prevents Tier 0 starter shuttles
 * from trivially intimidating inhabited worlds.
 */
export function evaluateDominationReadiness(
    state: Pick<PlayerState, 'kills' | 'dominatedStellars' | 'escorts'>,
    shipData: Pick<ShipData, 'cost' | 'physics'> | undefined,
    planetData: Pick<PlanetData, 'id' | 'inhabited' | 'canLand' | 'techLevel' | 'tribute'>,
): DominationReadinessResult {
    if (planetData.inhabited === false || planetData.canLand === false) {
        return {
            ready: false,
            status: 'uninhabited',
            reason: 'Uninhabited or non-landable stellars cannot pay tribute.',
        };
    }
    if (state.dominatedStellars?.includes(planetData.id)) {
        return {
            ready: false,
            status: 'already-dominated',
            reason: 'This stellar is already paying you daily tribute.',
        };
    }
    const kills = state.kills ?? 0;
    const shipCost = shipData?.cost ?? 0;
    const escorts = state.escorts?.length ?? 0;
    const hasCombatStanding = kills >= DOMINATION_MIN_KILLS;
    const hasWarship = shipCost >= DOMINATION_MIN_SHIP_COST;
    const hasTaskForce = kills >= DOMINATION_MIN_ESCORT_KILLS
        && escorts >= DOMINATION_MIN_ESCORTS;

    if (!hasCombatStanding && !hasWarship && !hasTaskForce) {
        return {
            ready: false,
            status: 'too-weak',
            reason: `Requires at least ${DOMINATION_MIN_KILLS} kills, a combat vessel (${DOMINATION_MIN_SHIP_COST.toLocaleString()}+ cr), or ${DOMINATION_MIN_ESCORT_KILLS} kills with ${DOMINATION_MIN_ESCORTS}+ escorts.`,
        };
    }
    return { ready: true };
}

/**
 * Compute how many defense fleet vessels a planet launches in response to a
 * tribute demand, honoring EV Nova's spöb DefCount (including 1000*N + M wave
 * notation) with sensible gameplay bounds.
 */
export function computeDefenseFleetCount(
    planetData: Pick<PlanetData, 'defenseCount' | 'techLevel' | 'tribute'>,
): number {
    const raw = planetData.defenseCount;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        const decoded = raw >= 1000
            ? Math.max(Math.floor(raw / 1000), raw % 1000)
            : raw;
        return Math.min(MAX_DEFENSE_SHIPS, Math.max(MIN_DEFENSE_SHIPS, Math.floor(decoded)));
    }
    const tech = Math.max(1, planetData.techLevel ?? 4);
    const derived = Math.floor(tech / 2) + 2;
    return Math.min(6, Math.max(3, derived));
}

export function planetDailyTribute(
    planetData: Pick<PlanetData, 'tribute' | 'techLevel'>,
): number {
    if (typeof planetData.tribute === 'number' && Number.isFinite(planetData.tribute) && planetData.tribute > 0) {
        return Math.floor(planetData.tribute);
    }
    const tech = Math.max(1, planetData.techLevel ?? 3);
    return Math.max(1_000, Math.min(DEFAULT_PLANET_TRIBUTE, tech * 1_000));
}

/**
 * Compute the probability (0..1) that a hostile ship accepts a pilot's plea
 * for mercy and calls off its attack.
 */
export function computeMercyChance(options: {
    relation: GovernmentRelation;
    record: number;
    isDisabled?: boolean;
    govtFlags?: number;
}): number {
    const flags = options.govtFlags ?? 0;
    const isRelentless = Boolean(
        (flags & GovernmentFlags.alwaysAttacksPlayer)
        || (flags & GovernmentFlags.xenophobic),
    );
    let chance: number;
    if (isRelentless) {
        chance = options.record >= 0 ? 0.25 : 0.15;
    } else if (options.relation === 'ally' || options.record >= 0) {
        chance = 0.8;
    } else if (options.record >= -15) {
        chance = 0.65;
    } else if (options.record >= -50) {
        chance = 0.4;
    } else {
        chance = 0.2;
    }
    if (options.isDisabled) {
        chance += 0.15;
    }
    return Math.min(0.95, Math.max(0.05, chance));
}

/**
 * Resolve ship IDs for a planet's orbital defense fleet from:
 * 1) Planet's `defenseFleet` (Dude or Ship ID)
 * 2) Current system's `npcSpawns` (preferring matching government)
 * 3) Any ship from the Ship catalog (preferring matching government)
 */
export async function resolveDefenseShipIds(
    gameData: GameDataInterface,
    planetData: PlanetData,
    systemId?: string,
): Promise<string[]> {
    const shipIds: string[] = [];

    if (planetData.defenseFleet) {
        const dude = await gameData.data.Dude?.get(planetData.defenseFleet).catch(() => undefined);
        if (dude && dude.ships.length > 0) {
            for (const entry of dude.ships) {
                if (entry.id) {
                    shipIds.push(entry.id);
                }
            }
        } else {
            const directShip = await gameData.data.Ship.get(planetData.defenseFleet).catch(() => undefined);
            if (directShip) {
                shipIds.push(directShip.id);
            }
        }
    }

    if (shipIds.length === 0 && systemId) {
        const systemData = await gameData.data.System.get(systemId).catch(() => undefined);
        if (systemData?.npcs?.length) {
            const matched: string[] = [];
            const fallback: string[] = [];
            for (const spawn of systemData.npcs) {
                if (!spawn.ships?.length) continue;
                const bucket = (planetData.government !== undefined
                    && planetData.government >= 0
                    && spawn.government === planetData.government)
                    ? matched
                    : fallback;
                for (const s of spawn.ships) {
                    if (s.id) bucket.push(s.id);
                }
            }
            shipIds.push(...(matched.length > 0 ? matched : fallback));
        }
    }

    if (shipIds.length === 0) {
        const ids = await gameData.ids;
        const candidateIds = ids.Ship.filter(
            id => !id.startsWith('conquest:') && !id.startsWith('debug:'),
        );
        const preferred: string[] = [];
        const fallback: string[] = [];
        for (const id of candidateIds.slice(0, 40)) {
            const ship = await gameData.data.Ship.get(id).catch(() => undefined);
            if (!ship) continue;
            if (planetData.government !== undefined
                && planetData.government >= 0
                && ship.inherentGovt === planetData.government) {
                preferred.push(ship.id);
            } else if (ship.cost >= 80_000 || fallback.length < 4) {
                fallback.push(ship.id);
            }
        }
        shipIds.push(...(preferred.length > 0 ? preferred : fallback));
    }

    if (shipIds.length === 0) {
        const ids = await gameData.ids;
        if (ids.Ship[0]) {
            shipIds.push(ids.Ship[0]);
        }
    }

    return shipIds;
}

function siegeKey(attackerUuid: string, planetId: string): string {
    return `${attackerUuid}:${planetId}`;
}

export const DominationRequestSystem = new AsyncSystem({
    name: 'DominationRequestSystem',
    args: [
        DemandTributeRequestComponent,
        PlayerStateComponent,
        MultiplayerData,
        PlatformResource,
        GetEntity,
        Entities,
        UUID,
        GameDataResource,
        PlanetarySiegeResource,
        ProvocationResource,
        TimeResource,
        GetWorld,
        Optional(ShipDataComponent),
        Optional(SystemIdResource),
        Optional(RealmModeResource),
        Optional(EntityBudgetResource),
    ] as const,
    async step(
        request,
        state,
        multiplayer,
        platform,
        player,
        entities,
        playerUuid,
        gameData,
        sieges,
        provocation,
        time,
        world,
        shipData,
        systemId,
        realmMode,
        budget,
    ) {
        if (platform !== 'node' || multiplayer.owner === 'server') {
            return;
        }
        consumeRequest(player, DemandTributeRequestComponent);
        if (!Number.isSafeInteger(request.sequence) || request.sequence <= 0) {
            return;
        }
        if (request.sequence <= (player.components.get(DominationSequenceComponent) ?? 0)) {
            return;
        }
        player.components.set(DominationSequenceComponent, request.sequence);

        if (isArenaMode(state) || isArenaRealmMode(realmMode)) {
            player.components.set(DominationOutcomeComponent, {
                planetId: request.planetId,
                planetName: request.planetId,
                sequence: request.sequence,
                status: 'rejected',
                reason: 'Planetary domination is only available in Story Co-op.',
            });
            return;
        }

        // Locate the target planet entity in this system
        let planetEntity = entities.get(request.planetUuid);
        if (!planetEntity || !planetEntity.components.has(PlanetDataComponent)) {
            for (const [, candidate] of entities) {
                const candidatePlanet = candidate.components.get(PlanetDataComponent);
                if (candidatePlanet?.id === request.planetId) {
                    planetEntity = candidate;
                    break;
                }
            }
        }
        const planetData = planetEntity?.components.get(PlanetDataComponent);
        if (!planetEntity || !planetData) {
            player.components.set(DominationOutcomeComponent, {
                planetId: request.planetId,
                planetName: request.planetId,
                sequence: request.sequence,
                status: 'rejected',
                reason: 'Target stellar not found in current system.',
            });
            return;
        }

        const key = siegeKey(playerUuid, planetData.id);
        const existingSiege = sieges.get(key);
        if (existingSiege) {
            player.components.set(DominationOutcomeComponent, {
                planetId: planetData.id,
                planetName: planetData.name,
                sequence: request.sequence,
                status: 'siege-active',
                remainingDefenders: existingSiege.defenderUuids.size,
                totalDefenders: existingSiege.totalDefenders,
            });
            return;
        }

        const readiness = evaluateDominationReadiness(state, shipData, planetData);
        if (!readiness.ready && readiness.status) {
            player.components.set(DominationOutcomeComponent, {
                planetId: planetData.id,
                planetName: planetData.name,
                sequence: request.sequence,
                status: readiness.status,
                reason: readiness.reason,
            });
            return;
        }

        const requestSnap = {
            planetId: request.planetId,
            planetUuid: request.planetUuid,
            sequence: request.sequence,
        };
        const planetSnap: PlanetData = {
            ...planetData,
            position: [planetData.position[0], planetData.position[1]],
        };
        const planetPosRaw = planetEntity.components.get(MovementStateComponent)?.position;
        const planetPos = new Position(
            planetPosRaw?.x ?? planetSnap.position[0],
            planetPosRaw?.y ?? planetSnap.position[1],
        );
        const now = time.time;
        const planetGovt = planetSnap.government ?? -1;

        // Escalate government hostility synchronously
        if (planetGovt >= 0) {
            recordProvocation(
                provocation,
                planetGovt,
                playerUuid,
                now,
                requestSnap.planetUuid,
                'deliberate-targeting',
            );
        }

        // Load defense fleet ship definitions asynchronously using detached snapshots
        const count = computeDefenseFleetCount(planetSnap);
        const shipPool = await resolveDefenseShipIds(gameData, planetSnap, systemId);
        const defenderShips: ShipData[] = [];
        for (let i = 0; i < count; i++) {
            const shipId = shipPool[i % Math.max(1, shipPool.length)];
            if (!shipId) break;
            const defenderShipData = await gameData.data.Ship.get(shipId).catch(() => undefined);
            if (defenderShipData) {
                defenderShips.push(defenderShipData);
            }
        }

        // Re-read live player entity after async yields
        const livePlayer = world.entities.get(playerUuid);
        const liveState = livePlayer?.components.get(PlayerStateComponent);
        if (!livePlayer || !liveState) {
            return;
        }

        const updatedState: PlayerState = structuredClone(liveState);
        if (planetGovt >= 0) {
            const govtKey = resourceId(planetGovt);
            const records = { ...(updatedState.legalRecords ?? {}) };
            records[govtKey] = (records[govtKey] ?? 0) - DOMINATION_LEGAL_PENALTY;
            updatedState.legalRecords = records;
            livePlayer.components.set(PlayerStateComponent, updatedState);
        }

        const siegeId = `siege-${planetSnap.id}-${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
        const defenderUuids = new Set<string>();
        const effectiveGovt = planetGovt >= 0 ? planetGovt : 999;

        for (let i = 0; i < defenderShips.length; i++) {
            const defenderShipData = defenderShips[i];
            const angle = (Math.PI * 2 * i) / Math.max(1, defenderShips.length);
            const radius = 240 + (i % 2) * 55;
            const defender = makeNpc(defenderShipData);
            if (budget && !reserveEntity(budget, defender, 'ship', true)) {
                break;
            }
            const defenderUuid = uuidV4();
            defender.name = `${planetSnap.name} Defense ${defenderShipData.name}`;
            defender.components.set(MultiplayerData, { owner: 'server' });
            defender.components.set(GovtComponent, { id: effectiveGovt });
            defender.components.set(NpcCombatRoleComponent, 'military');
            defender.components.set(TargetComponent, { target: playerUuid });
            defender.components.set(PlanetaryDefenderComponent, {
                siegeId,
                planetId: planetSnap.id,
                attackerUuid: playerUuid,
            });
            defender.components.set(MovementStateComponent, {
                position: new Position(
                    planetPos.x + Math.cos(angle) * radius,
                    planetPos.y + Math.sin(angle) * radius,
                ),
                velocity: new Vector(0, 0),
                rotation: new Angle(angle + Math.PI / 2),
                accelerating: 0,
                turnBack: false,
                turning: 0,
            });

            world.entities.set(defenderUuid, defender);
            defenderUuids.add(defenderUuid);
            recordPersonalProvocation(provocation, defenderUuid, playerUuid, now);
        }

        const tribute = planetDailyTribute(planetSnap);
        if (defenderUuids.size === 0) {
            // Fallback if no ships exist in a synthetic test catalog
            completeDomination(livePlayer, updatedState, {
                siegeId,
                planetId: planetSnap.id,
                planetName: planetSnap.name,
                planetUuid: requestSnap.planetUuid,
                attackerUuid: playerUuid,
                defenderUuids,
                totalDefenders: 0,
                onDominate: planetSnap.onDominate,
                tribute,
                startedAt: now,
                sequence: requestSnap.sequence,
            }, world);
            return;
        }

        sieges.set(key, {
            siegeId,
            planetId: planetSnap.id,
            planetName: planetSnap.name,
            planetUuid: requestSnap.planetUuid,
            attackerUuid: playerUuid,
            defenderUuids,
            totalDefenders: defenderUuids.size,
            onDominate: planetSnap.onDominate,
            tribute,
            startedAt: now,
            sequence: requestSnap.sequence,
        });

        livePlayer.components.set(DominationOutcomeComponent, {
            planetId: planetSnap.id,
            planetName: planetSnap.name,
            sequence: requestSnap.sequence,
            status: 'siege-started',
            remainingDefenders: defenderUuids.size,
            totalDefenders: defenderUuids.size,
            dailyTribute: tribute,
        });

        broadcastChat(world, {
            to: 'all',
            fromName: `${planetSnap.name} Defense Control`,
            text: `Planetary defense fleet launched (${defenderUuids.size} vessels)! Defeat all defenders to force ${planetSnap.name}'s surrender!`,
            kind: 'security',
        });
    },
});

function completeDomination(
    attacker: import('nova_ecs/entity').Entity,
    attackerState: PlayerState,
    siege: ActivePlanetarySiege,
    world: import('nova_ecs/world').World,
) {
    const nextState: PlayerState = structuredClone(attackerState);
    nextState.dominatedStellars = nextState.dominatedStellars ?? [];
    if (!nextState.dominatedStellars.includes(siege.planetId)) {
        nextState.dominatedStellars.push(siege.planetId);
    }

    if (siege.onDominate?.trim()) {
        try {
            executeSetOperations(
                parseSetExpression(siege.onDominate),
                nextState.missionBits,
                { handlers: createNcbHandlers({ state: nextState }) },
            );
        } catch (error) {
            console.warn(`Could not run OnDominate '${siege.onDominate}'`, error);
        }
    }

    const initialTribute = siege.tribute;
    nextState.credits = (nextState.credits ?? 0) + initialTribute;
    const auth = attacker.components.get(CombatAuthorityComponent);
    if (auth) {
        auth.state.credits = nextState.credits;
        auth.commit();
    }
    attacker.components.set(PlayerStateComponent, nextState);

    attacker.components.set(DominationOutcomeComponent, {
        planetId: siege.planetId,
        planetName: siege.planetName,
        sequence: siege.sequence,
        status: 'dominated',
        remainingDefenders: 0,
        totalDefenders: siege.totalDefenders,
        initialTribute,
        dailyTribute: siege.tribute,
    });

    broadcastChat(world, {
        to: 'all',
        fromName: `${siege.planetName} Traffic Control`,
        text: `Our defense fleet is defeated! ${siege.planetName} submits to your rule. ${initialTribute.toLocaleString()} cr initial tribute transferred (${siege.tribute.toLocaleString()} cr/day).`,
        kind: 'security',
    });
}

export const PlanetarySiegeMonitorSystem = new System({
    name: 'PlanetarySiegeMonitorSystem',
    args: [
        PlanetarySiegeResource,
        Entities,
        PlatformResource,
        GetWorld,
        SingletonComponent,
    ] as const,
    step(sieges, entities, platform, world) {
        if (platform !== 'node' || sieges.size === 0) {
            return;
        }
        for (const [key, siege] of [...sieges.entries()]) {
            const attacker = entities.get(siege.attackerUuid);
            const attackerState = attacker?.components.get(PlayerStateComponent);
            if (!attacker || !attackerState || attacker.components.has(PlayerDeathComponent)) {
                sieges.delete(key);
                continue;
            }

            for (const defenderUuid of [...siege.defenderUuids]) {
                const defender = entities.get(defenderUuid);
                const armor = defender?.components.get(ArmorComponent);
                const defeated = !defender
                    || Boolean(defender.components.get(DisabledComponent))
                    || defender.components.has(DestructionStartedComponent)
                    || (armor !== undefined && armor.current <= 0);
                if (defeated) {
                    siege.defenderUuids.delete(defenderUuid);
                }
            }

            if (siege.defenderUuids.size === 0) {
                sieges.delete(key);
                completeDomination(attacker, attackerState, siege, world);
            }
        }
    },
});

export const MercySystem = new System({
    name: 'MercySystem',
    args: [
        MercyRequestComponent,
        PlayerStateComponent,
        MultiplayerData,
        PlatformResource,
        GetEntity,
        Entities,
        UUID,
        ProvocationResource,
        Optional(GovernmentRelationResource),
        Optional(DominationRandomResource),
    ] as const,
    step(
        request,
        state,
        multiplayer,
        platform,
        player,
        entities,
        playerUuid,
        provocation,
        governments,
        randomFn,
    ) {
        if (platform !== 'node' || multiplayer.owner === 'server') {
            return;
        }
        consumeRequest(player, MercyRequestComponent);
        if (!Number.isSafeInteger(request.sequence) || request.sequence <= 0) {
            return;
        }
        if (request.sequence <= (player.components.get(MercySequenceComponent) ?? 0)) {
            return;
        }
        player.components.set(MercySequenceComponent, request.sequence);

        const kind = request.kind ?? 'mercy';
        const target = entities.get(request.target);
        if (
            !target
            || request.target === playerUuid
            || !target.components.has(NpcAIComponent)
            || target.components.has(ConquestBotComponent)
            || target.components.has(AlienGuardianComponent)
        ) {
            player.components.set(MercyOutcomeComponent, {
                target: request.target,
                sequence: request.sequence,
                accepted: false,
                kind,
                reason: 'invalid-target',
            });
            return;
        }

        const clearHostility = () => {
            provocation.personalAttackersByVictim.get(request.target)?.delete(playerUuid);
            const targetGovt = target.components.get(GovtComponent)?.id;
            if (targetGovt !== undefined) {
                provocation.attackersByVictimGovernment.get(targetGovt)?.delete(playerUuid);
                provocation.threatReportsByGovernment.get(targetGovt)?.delete(playerUuid);
            }
            const targetComp = target.components.get(TargetComponent);
            if (targetComp && targetComp.target === playerUuid) {
                targetComp.target = undefined;
            }
        };

        if (kind === 'bribe') {
            const cost = HOSTILE_BRIBE_COST;
            if ((state.credits ?? 0) < cost) {
                player.components.set(MercyOutcomeComponent, {
                    target: request.target,
                    sequence: request.sequence,
                    accepted: false,
                    kind: 'bribe',
                    reason: 'cannot-afford',
                    cost,
                });
                return;
            }
            state.credits -= cost;
            const auth = player.components.get(CombatAuthorityComponent);
            if (auth) {
                auth.state.credits = state.credits;
                auth.commit();
            }
            clearHostility();
            player.components.set(MercyOutcomeComponent, {
                target: request.target,
                sequence: request.sequence,
                accepted: true,
                kind: 'bribe',
                reason: 'bribed',
                cost,
            });
            return;
        }

        const govtId = target.components.get(GovtComponent)?.id;
        const govtData = govtId !== undefined ? governments?.getCached(govtId) : undefined;
        const record = govtData
            ? recordFor(state.legalRecords, govtData.id, govtData)
            : (govtId !== undefined ? (state.legalRecords?.[resourceId(govtId)] ?? 0) : 0);
        const rel: GovernmentRelation = govtData
            ? ((govtData.flags ?? 0) & GovernmentFlags.alwaysAttacksPlayer
                ? 'enemy'
                : record < -20 ? 'enemy' : record > 0 ? 'ally' : 'neutral')
            : 'neutral';

        const chance = computeMercyChance({
            relation: rel,
            record,
            isDisabled: Boolean(player.components.get(DisabledComponent)),
            govtFlags: govtData?.flags,
        });
        const roll = (randomFn ?? Math.random)();
        if (roll < chance) {
            clearHostility();
            player.components.set(MercyOutcomeComponent, {
                target: request.target,
                sequence: request.sequence,
                accepted: true,
                kind: 'mercy',
                reason: 'spared',
            });
        } else {
            player.components.set(MercyOutcomeComponent, {
                target: request.target,
                sequence: request.sequence,
                accepted: false,
                kind: 'mercy',
                reason: 'refused',
            });
        }
    },
});

export const DominationPlugin: Plugin = {
    name: 'DominationPlugin',
    build(world) {
        const delta = world.resources.get(DeltaResource);
        if (!delta) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.resources.set(PlanetarySiegeResource, new Map());
        world.addComponent(DemandTributeRequestComponent);
        world.addComponent(DominationOutcomeComponent);
        world.addComponent(MercyRequestComponent);
        world.addComponent(MercyOutcomeComponent);
        world.addComponent(PlanetaryDefenderComponent);
        world.addComponent(DominationSequenceComponent);
        world.addComponent(MercySequenceComponent);
        delta.addComponent(DemandTributeRequestComponent, { componentType: DemandTributeRequest });
        delta.addComponent(DominationOutcomeComponent, { componentType: DominationOutcome });
        delta.addComponent(MercyRequestComponent, { componentType: MercyRequest });
        delta.addComponent(MercyOutcomeComponent, { componentType: MercyOutcome });
        world.addSystem(DominationRequestSystem);
        world.addSystem(PlanetarySiegeMonitorSystem);
        world.addSystem(MercySystem);
    },
    remove(world) {
        world.removeSystem(DominationRequestSystem);
        world.removeSystem(PlanetarySiegeMonitorSystem);
        world.removeSystem(MercySystem);
        world.resources.delete(PlanetarySiegeResource);
    },
};
