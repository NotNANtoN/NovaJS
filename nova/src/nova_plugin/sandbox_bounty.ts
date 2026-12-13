import * as t from 'io-ts';
import { v4 as uuid } from 'uuid';
import { Entities } from 'nova_ecs/arg_types';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Component } from 'nova_ecs/component';
import { Position } from 'nova_ecs/datatypes/position';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    excludeFromStateHash,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { clampRandom } from '../common/random';
import { sameResourceId } from '../common/resource_id';
import { BoardingNoticeComponent } from './boarding_notice';
import { BoardingOutcomeEvent } from './boarding_plugin';
import { CombatAuthorityComponent } from './combat_resources';
import {
    DeathEvent,
    DisableOnZeroArmorComponent,
    LastAttackerComponent,
} from './death_plugin';
import { EntityBudgetResource, reserveEntity } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { GovtComponent, makeNpc } from './npc_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import {
    PlayerState,
    PlayerStateComponent,
    PlayerStoreResource,
    SandboxBountyContract,
} from './player_state';
import {
    calculateJumpDistances,
    ProceduralSystem,
    seededRandom,
} from './procedural_missions';
import { isSandboxMode } from './sandbox_config';
import { ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

export const MAX_ACTIVE_SANDBOX_BOUNTIES = 4;
export const BOUNTY_CAPTURE_BONUS_MULTIPLIER = 1.25;
export const PIRATE_BOUNTY_GOVT_ID = 130;

export interface SandboxBountyOffer extends SandboxBountyContract {
    readonly jumpDistance: number;
    readonly tierLabel: string;
}

export interface SandboxBountyBoardInput {
    currentSystemId: string;
    currentPlanetId?: string;
    gameDate: number;
    systems: readonly ProceduralSystem[];
    kills?: number;
    availableShipIds?: readonly string[];
    seed?: string;
}

export const SandboxBountyTargetCodec = t.type({
    bountyId: t.string,
    targetName: t.string,
    callsign: t.string,
    tier: t.number,
    reward: t.number,
    ratingBonus: t.number,
    hunterToken: t.string,
    hunterUuid: t.string,
});

export type SandboxBountyTarget = t.TypeOf<typeof SandboxBountyTargetCodec>;

export const SandboxBountyTargetComponent =
    new Component<SandboxBountyTarget>('SandboxBountyTargetComponent');

replicationPolicies.register(SandboxBountyTargetComponent, {
    codec: SandboxBountyTargetCodec,
    authority: 'server',
});
excludeFromStateHash(SandboxBountyTargetComponent.name);

const BOUNTY_FIRST_NAMES = [
    'Vex',
    'Kira',
    'Drax',
    'Silas',
    'Nyx',
    'Marek',
    'Rhea',
    'Kallum',
    'Tarin',
    'Vane',
    'Sora',
    'Gideon',
] as const;

const BOUNTY_CALLSIGNS = [
    'Ironfang',
    'Redshift',
    'Voidreaper',
    'Blackstar',
    'Razorwing',
    'Deadlock',
    'Ghostfire',
    'Shatterhull',
    'Wraith',
    'Hellion',
    'Corsair',
    'Nighthawk',
] as const;

const BOUNTY_SURNAMES = [
    'Korr',
    'Voss',
    'Drake',
    'Krell',
    'Malik',
    'Thorne',
    'Sable',
    'Renn',
    'Varek',
    'Caine',
    'Harrow',
    'Zane',
] as const;

interface BountyShipArchetype {
    readonly shipId: string;
    readonly shipName: string;
    readonly tier: 1 | 2 | 3 | 4;
    readonly baseReward: number;
    readonly ratingBonus: number;
}

/**
 * Verified retail EV Nova combat hulls across 4 bounty threat tiers.
 */
export const SANDBOX_BOUNTY_SHIP_ARCHETYPES: readonly BountyShipArchetype[] = [
    { shipId: 'nova:167', shipName: 'Pirate Viper', tier: 1, baseReward: 25_000, ratingBonus: 2 },
    { shipId: 'nova:135', shipName: 'Rogue Lightning', tier: 1, baseReward: 32_000, ratingBonus: 3 },
    { shipId: 'nova:133', shipName: 'Outlaw Starbridge', tier: 2, baseReward: 55_000, ratingBonus: 4 },
    { shipId: 'nova:155', shipName: 'Renegade Firebird', tier: 2, baseReward: 62_000, ratingBonus: 5 },
    { shipId: 'nova:165', shipName: 'Mod Starbridge Ace', tier: 3, baseReward: 95_000, ratingBonus: 7 },
    { shipId: 'nova:137', shipName: 'Corsair Valkyrie', tier: 3, baseReward: 110_000, ratingBonus: 8 },
    { shipId: 'nova:156', shipName: 'Warlord Phoenix', tier: 3, baseReward: 125_000, ratingBonus: 9 },
    { shipId: 'nova:152', shipName: 'Dread Abomination', tier: 4, baseReward: 185_000, ratingBonus: 12 },
    { shipId: 'nova:140', shipName: 'Stolen IDA Frigate', tier: 4, baseReward: 210_000, ratingBonus: 14 },
];

export function bountyTierLabel(tier: number): string {
    switch (Math.max(1, Math.min(4, Math.round(tier)))) {
        case 1: return '★ Rookie Outlaw';
        case 2: return '★★ Veteran Raider';
        case 3: return '★★★ Syndicate Ace';
        default: return '★★★★ Pirate Warlord';
    }
}

export function bountyTargetDisplayLabel(
    bounty: Pick<SandboxBountyTarget, 'targetName' | 'tier'>,
): string {
    return `[BOUNTY] ${bounty.targetName} [T${bounty.tier}]`;
}

function hashSeed(seed: string): number {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/**
 * Generates 3–5 huntable named NPC ace / pirate lord bounties in nearby
 * systems for the Freelancer Sandbox Spaceport Bar Bounty Board.
 */
export function generateSandboxBountyBoard(
    input: SandboxBountyBoardInput,
): SandboxBountyOffer[] {
    const seed = input.seed
        ?? `bounty:${input.currentSystemId}:${input.currentPlanetId ?? ''}:${Math.floor(input.gameDate)}`;
    const random = seededRandom(seed);
    const distances = calculateJumpDistances(input.currentSystemId, input.systems);

    const nearby = input.systems
        .map(sys => ({
            system: sys,
            distance: distances.get(sys.id),
        }))
        .filter((entry): entry is { system: ProceduralSystem; distance: number } =>
            entry.distance !== undefined && entry.distance >= 1 && entry.distance <= 4)
        .sort((a, b) => a.system.id.localeCompare(b.system.id));

    const fallbackSystems = nearby.length > 0
        ? nearby
        : input.systems
            .filter(sys => !sameResourceId(sys.id, input.currentSystemId))
            .map(system => ({ system, distance: 1 }));
    const candidateSystems = fallbackSystems.length > 0
        ? fallbackSystems
        : input.systems.map(system => ({ system, distance: 0 }));

    if (candidateSystems.length === 0) {
        return [];
    }

    const availableSet = input.availableShipIds
        ? new Set(input.availableShipIds)
        : undefined;
    const validArchetypes = availableSet
        ? SANDBOX_BOUNTY_SHIP_ARCHETYPES.filter(a => availableSet.has(a.shipId))
        : SANDBOX_BOUNTY_SHIP_ARCHETYPES;
    const pool: readonly BountyShipArchetype[] = validArchetypes.length > 0
        ? validArchetypes
        : [{
            shipId: input.availableShipIds?.[0] ?? 'nova:128',
            shipName: 'Outlaw Raider',
            tier: 1,
            baseReward: 30_000,
            ratingBonus: 2,
        }];

    const kills = Math.max(0, Math.floor(input.kills ?? 0));
    const maxPreferredTier = kills >= 25 ? 4 : kills >= 10 ? 3 : kills >= 3 ? 2 : 2;
    const count = 3 + Math.floor(clampRandom(random()) * 3); // 3 to 5 bounties
    const boardTag = hashSeed(seed).toString(16);
    const usedCallsigns = new Set<string>();
    const offers: SandboxBountyOffer[] = [];

    for (let i = 0; i < count; i++) {
        const picked = candidateSystems[
            Math.floor(clampRandom(random()) * candidateSystems.length)]!;
        // Guarantee at least one high-tier lucrative bounty on the board.
        const desiredMaxTier = i === count - 1 ? 4 : maxPreferredTier;
        const tierCandidates = pool.filter(a => a.tier <= desiredMaxTier);
        const archetypePool = tierCandidates.length > 0 ? tierCandidates : pool;
        const archetype = archetypePool[
            Math.floor(clampRandom(random()) * archetypePool.length)]!;

        const first = BOUNTY_FIRST_NAMES[
            Math.floor(clampRandom(random()) * BOUNTY_FIRST_NAMES.length)]!;
        let callsign = BOUNTY_CALLSIGNS[
            Math.floor(clampRandom(random()) * BOUNTY_CALLSIGNS.length)]!;
        if (usedCallsigns.has(callsign)) {
            const unused = BOUNTY_CALLSIGNS.find(c => !usedCallsigns.has(c));
            if (unused) callsign = unused;
        }
        usedCallsigns.add(callsign);
        const surname = BOUNTY_SURNAMES[
            Math.floor(clampRandom(random()) * BOUNTY_SURNAMES.length)]!;
        const targetName = `${first} '${callsign}' ${surname}`;

        const distanceBonus = picked.distance * (6_000 + archetype.tier * 4_500);
        const variance = 0.88 + clampRandom(random()) * 0.28;
        const reward = Math.max(
            15_000,
            Math.round(((archetype.baseReward + distanceBonus) * variance) / 500) * 500,
        );

        offers.push({
            id: `bounty:${boardTag}:${i}`,
            targetName,
            callsign,
            shipId: archetype.shipId,
            shipName: archetype.shipName,
            systemId: picked.system.id,
            systemName: picked.system.name ?? picked.system.id,
            tier: archetype.tier,
            reward,
            ratingBonus: archetype.ratingBonus,
            acceptedDate: Math.floor(input.gameDate),
            status: 'active',
            jumpDistance: picked.distance,
            tierLabel: bountyTierLabel(archetype.tier),
        });
    }

    return offers;
}

export function activeSandboxBounties(
    state: Pick<PlayerState, 'sandboxBounties'> | undefined,
): SandboxBountyContract[] {
    return (state?.sandboxBounties ?? []).filter(b => b.status === 'active');
}

export function acceptSandboxBounty(
    state: PlayerState,
    offer: SandboxBountyContract,
): { accepted: boolean; reason?: string } {
    if (!isSandboxMode(state)) {
        return { accepted: false, reason: 'Bounty Board is only available in Freelancer Sandbox mode.' };
    }
    state.sandboxBounties = state.sandboxBounties ?? [];
    if (state.sandboxBounties.some(b => b.id === offer.id)) {
        return { accepted: false, reason: 'Bounty contract already on your roster.' };
    }
    const activeCount = state.sandboxBounties.filter(b => b.status === 'active').length;
    if (activeCount >= MAX_ACTIVE_SANDBOX_BOUNTIES) {
        return {
            accepted: false,
            reason: `Active bounty limit reached (${MAX_ACTIVE_SANDBOX_BOUNTIES}/${MAX_ACTIVE_SANDBOX_BOUNTIES}).`,
        };
    }
    state.sandboxBounties.push({
        id: offer.id,
        targetName: offer.targetName,
        callsign: offer.callsign,
        shipId: offer.shipId,
        shipName: offer.shipName,
        systemId: offer.systemId,
        systemName: offer.systemName,
        tier: offer.tier,
        reward: offer.reward,
        ratingBonus: offer.ratingBonus,
        acceptedDate: state.gameDate,
        status: 'active',
    });
    return { accepted: true };
}

export function completeSandboxBounty(
    state: PlayerState,
    bountyId: string,
    captured = false,
): { bounty: SandboxBountyContract; payout: number; ratingBonus: number } | undefined {
    const entry = state.sandboxBounties?.find(
        b => b.id === bountyId && b.status === 'active',
    );
    if (!entry) {
        return undefined;
    }
    entry.status = 'completed';
    const payout = captured
        ? Math.round(entry.reward * BOUNTY_CAPTURE_BONUS_MULTIPLIER)
        : entry.reward;
    state.credits = Math.max(0, (state.credits ?? 0) + payout);
    state.kills = (state.kills ?? 0) + entry.ratingBonus;
    return {
        bounty: entry,
        payout,
        ratingBonus: entry.ratingBonus,
    };
}

/**
 * Bonus outfits applied to spawned bounty targets based on threat tier
 * (filtered against the loaded Outfit catalog).
 */
export function bountyTierBonusOutfits(tier: number): Readonly<Record<string, number>> {
    if (tier >= 4) {
        return { 'nova:182': 2, 'nova:195': 2, 'nova:177': 1, 'nova:199': 1 };
    }
    if (tier === 3) {
        return { 'nova:180': 2, 'nova:195': 1, 'nova:193': 1, 'nova:199': 1 };
    }
    if (tier === 2) {
        return { 'nova:130': 1, 'nova:193': 1, 'nova:199': 1 };
    }
    return { 'nova:193': 1 };
}

export function bountyTierStatMultiplier(tier: number): number {
    switch (Math.max(1, Math.min(4, Math.round(tier)))) {
        case 1: return 1.1;
        case 2: return 1.25;
        case 3: return 1.4;
        default: return 1.6;
    }
}

const SpawnedSandboxBounties = new Resource<Set<string>>('SpawnedSandboxBounties');

function resolveBountyPayoutForEntity(
    target: SandboxBountyTarget,
    entities: Map<string, import('nova_ecs/entity').Entity>,
    preferredHunterUuid: string | undefined,
    captured: boolean,
): boolean {
    const candidateUuids = [
        ...(preferredHunterUuid ? [preferredHunterUuid] : []),
        target.hunterUuid,
    ];
    for (const hunterUuid of candidateUuids) {
        const hunter = entities.get(hunterUuid);
        const state = hunter?.components.get(PlayerStateComponent);
        if (!hunter || !state || !isSandboxMode(state)) {
            continue;
        }
        const completion = completeSandboxBounty(state, target.bountyId, captured);
        if (!completion) {
            continue;
        }
        const authority = hunter.components.get(CombatAuthorityComponent);
        if (authority && !authority.retired) {
            authority.state.credits = state.credits;
            authority.state.kills = state.kills;
            authority.commit();
            authority.project(hunter);
        }
        const verb = captured ? 'CAPTURED ALIVE' : 'ELIMINATED';
        hunter.components.set(BoardingNoticeComponent, {
            text: `🏆 BOUNTY ${verb}: ${target.targetName} — +${completion.payout.toLocaleString()} cr (+${completion.ratingBonus} Combat Rating)!`,
        });
        return true;
    }
    return false;
}

/**
 * Server-side system that spawns tracked Freelancer Sandbox Bar bounty targets
 * whenever a Sandbox pilot jumps into the bounty's system.
 */
export const SandboxBountySpawnSystem = new AsyncSystem({
    name: 'SandboxBountySpawn',
    exclusive: true,
    args: [
        Entities,
        GameDataResource,
        SystemIdResource,
        PlatformResource,
        SpawnedSandboxBounties,
        Optional(PlayerStoreResource),
        Optional(EntityBudgetResource),
        SingletonComponent,
    ] as const,
    canSkipStep(entities, _gameData, systemId, platform, spawnedKeys, playerStore) {
        if (platform !== 'node') {
            return true;
        }
        for (const entity of entities.values()) {
            const mp = entity.components.get(MultiplayerData);
            const state = entity.components.get(PlayerStateComponent);
            if (!mp || mp.owner === 'server' || !state || !isSandboxMode(state)) {
                continue;
            }
            const bounties = state.sandboxBounties;
            if (!bounties || bounties.length === 0) {
                continue;
            }
            const hunterToken = playerStore?.getTokenForPeer(mp.owner) ?? mp.owner;
            for (const bounty of bounties) {
                if (bounty.status === 'active'
                    && sameResourceId(bounty.systemId, systemId)
                    && !spawnedKeys.has(`${hunterToken}:${bounty.id}`)) {
                    return false;
                }
            }
        }
        return true;
    },
    async step(entities, gameData, systemId, platform, spawnedKeys, playerStore, budget) {
        if (platform !== 'node') {
            return;
        }

        // Snapshot candidates before any await so Immer drafts are never touched after yielding.
        const requests: Array<{
            hunterUuid: string;
            hunterToken: string;
            hunterPosition: [number, number];
            bounty: SandboxBountyContract;
            spawnKey: string;
        }> = [];

        const liveBountyKeys = new Set<string>();
        for (const entity of entities.values()) {
            const bt = entity.components.get(SandboxBountyTargetComponent);
            if (bt) {
                liveBountyKeys.add(`${bt.hunterToken}:${bt.bountyId}`);
            }
        }

        for (const [entityUuid, entity] of entities) {
            const mp = entity.components.get(MultiplayerData);
            const rawState = entity.components.get(PlayerStateComponent);
            if (!mp || mp.owner === 'server' || !rawState || !isSandboxMode(rawState)) {
                continue;
            }
            const state = plainSnapshot(rawState);
            const hunterToken = playerStore?.getTokenForPeer(mp.owner) ?? mp.owner;
            const move = entity.components.get(MovementStateComponent);
            const hunterPosition: [number, number] = move
                ? [move.position.x, move.position.y]
                : [0, 0];

            for (const bounty of state.sandboxBounties ?? []) {
                if (bounty.status !== 'active') continue;
                if (!sameResourceId(bounty.systemId, systemId)) continue;
                const spawnKey = `${hunterToken}:${bounty.id}`;
                if (liveBountyKeys.has(spawnKey) || spawnedKeys.has(spawnKey)) {
                    continue;
                }
                requests.push({
                    hunterUuid: entityUuid,
                    hunterToken,
                    hunterPosition,
                    bounty,
                    spawnKey,
                });
            }
        }

        if (requests.length === 0) {
            return;
        }

        const ids = await gameData.ids;
        const availableShips = new Set(ids.Ship ?? []);
        const availableOutfits = new Set(ids.Outfit ?? []);

        for (const req of requests) {
            if (spawnedKeys.has(req.spawnKey)) {
                continue;
            }
            const shipId = availableShips.has(req.bounty.shipId)
                ? req.bounty.shipId
                : (ids.Ship[0] ?? req.bounty.shipId);
            let shipData;
            try {
                shipData = await gameData.data.Ship.get(shipId);
            } catch {
                continue;
            }
            if (!entities.has(req.hunterUuid)) {
                continue;
            }

            const npc = makeNpc(shipData);
            const angle = Math.random() * Math.PI * 2;
            const dist = 950 + Math.random() * 450;
            const move = npc.components.get(MovementStateComponent);
            if (move) {
                move.position = new Position(
                    req.hunterPosition[0] + Math.cos(angle) * dist,
                    req.hunterPosition[1] + Math.sin(angle) * dist,
                );
            }

            // Scale loadout and defenses with threat tier.
            const outfits = new Map<string, { count: number }>(
                Object.entries(shipData.outfits).map(([id, count]) => [id, { count }]),
            );
            for (const [outfitId, count] of Object.entries(bountyTierBonusOutfits(req.bounty.tier))) {
                if (availableOutfits.has(outfitId)) {
                    const prev = outfits.get(outfitId)?.count ?? 0;
                    outfits.set(outfitId, { count: prev + count });
                }
            }
            npc.components.set(OutfitsStateComponent, outfits);

            const mult = bountyTierStatMultiplier(req.bounty.tier);
            const shieldMax = Math.max(1, Math.round((shipData.physics.shield ?? 100) * mult));
            const armorMax = Math.max(1, Math.round((shipData.physics.armor ?? 100) * mult));
            npc.components.set(ShieldComponent, new Stat({
                current: shieldMax,
                max: shieldMax,
                recharge: shipData.physics.shieldRecharge ?? 0,
            }));
            npc.components.set(ArmorComponent, new Stat({
                current: armorMax,
                max: armorMax,
                recharge: shipData.physics.armorRecharge ?? 0,
            }));
            npc.components.set(ShipDataComponent, shipData);
            npc.components.set(GovtComponent, { id: PIRATE_BOUNTY_GOVT_ID });
            npc.components.set(DisableOnZeroArmorComponent, undefined);
            npc.components.set(TargetComponent, { target: req.hunterUuid });
            npc.components.set(MultiplayerData, { owner: 'server' });
            npc.components.set(SandboxBountyTargetComponent, {
                bountyId: req.bounty.id,
                targetName: req.bounty.targetName,
                callsign: req.bounty.callsign,
                tier: req.bounty.tier,
                reward: req.bounty.reward,
                ratingBonus: req.bounty.ratingBonus,
                hunterToken: req.hunterToken,
                hunterUuid: req.hunterUuid,
            });

            if (budget && !reserveEntity(budget, npc, 'ship')) {
                continue;
            }
            entities.set(`bounty-${uuid()}`, npc);
            spawnedKeys.add(req.spawnKey);

            const hunter = entities.get(req.hunterUuid);
            hunter?.components.set(BoardingNoticeComponent, {
                text: `🎯 BOUNTY DETECTED: ${req.bounty.targetName} (${req.bounty.shipName}) spotted on sensors!`,
            });
        }
    },
});

/**
 * Awards bounty payout and combat rating boost when a tracked bounty ship is destroyed.
 */
export const SandboxBountyKillSystem = new System({
    name: 'SandboxBountyKill',
    events: [DeathEvent],
    args: [
        SandboxBountyTargetComponent,
        Optional(LastAttackerComponent),
        Entities,
        PlatformResource,
    ] as const,
    step(bountyTarget, lastAttacker, entities, platform) {
        if (platform !== 'node') {
            return;
        }
        resolveBountyPayoutForEntity(bountyTarget, entities, lastAttacker, false);
    },
});

/**
 * Awards bounty payout (+25% live capture bonus) when a tracked bounty ship is captured via boarding.
 */
export const SandboxBountyCaptureSystem = new System({
    name: 'SandboxBountyCapture',
    events: [BoardingOutcomeEvent],
    args: [
        BoardingOutcomeEvent,
        Entities,
        PlatformResource,
        SingletonComponent,
    ] as const,
    step(outcome, entities, platform) {
        if (platform !== 'node') {
            return;
        }
        if (!outcome.capturedShip && !outcome.commandeered) {
            return;
        }
        const targetEntity = entities.get(outcome.target);
        const bountyTarget = targetEntity?.components.get(SandboxBountyTargetComponent);
        if (!bountyTarget) {
            return;
        }
        resolveBountyPayoutForEntity(bountyTarget, entities, outcome.boarder, true);
    },
});

export const SandboxBountyPlugin: Plugin = {
    name: 'SandboxBountyPlugin',
    build(world) {
        world.resources.set(SpawnedSandboxBounties, new Set());
        const deltaMaker = world.resources.get(DeltaResource);
        if (deltaMaker) {
            deltaMaker.addComponent(SandboxBountyTargetComponent, {
                componentType: SandboxBountyTargetCodec,
            });
        }
        world.addComponent(SandboxBountyTargetComponent);
        world.addSystem(SandboxBountySpawnSystem);
        world.addSystem(SandboxBountyKillSystem);
        world.addSystem(SandboxBountyCaptureSystem);
    },
    remove(world) {
        world.removeSystem(SandboxBountyCaptureSystem);
        world.removeSystem(SandboxBountyKillSystem);
        world.removeSystem(SandboxBountySpawnSystem);
    },
};
