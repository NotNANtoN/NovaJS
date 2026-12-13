import * as t from 'io-ts';
import type { CommodityPriceLevel } from 'novadatainterface/CommodityData';
import type { GovtData } from 'novadatainterface/GovtData';
import type { JunkData } from 'novadatainterface/JunkData';
import type { PlanetData } from 'novadatainterface/PlanetData';
import { Entities } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    excludeFromStateHash,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { clampRandom } from '../common/random';
import { resourceId } from '../common/resource_id';
import { BoardingNoticeComponent } from './boarding_notice';
import { CombatAuthorityComponent } from './combat_resources';
import { GameDataResource } from './game_data_resource';
import { GovernmentRelationResource } from './govt_relations';
import { applyCrime } from './legal_record';
import { GovtComponent, NpcCombatRoleComponent } from './npc_components';
import { PlatformResource } from './platform_plugin';
import { PlayerState, PlayerStateComponent } from './player_state';
import { seededRandom } from './procedural_missions';
import { isSandboxMode } from './sandbox_config';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

export const SANDBOX_MARKET_CYCLE_DAYS = 4;
export const CONTRABAND_SCAN_INTERVAL_MS = 15_000;
export const CONTRABAND_GRACE_WINDOW_MS = 15_000;
export const CONTRABAND_BRIBE_COOLDOWN_MS = 45_000;
export const CONTRABAND_SCAN_RANGE = 2_200;
export const DEFAULT_SMUGGLING_PENALTY = 25;

export interface SandboxMarketEvent {
    readonly kind: 'boom' | 'surplus';
    readonly commodity: string;
    readonly multiplier: number;
    readonly percentDelta: number;
    readonly badge: string;
    readonly description: string;
}

export interface SandboxTradeOffer {
    commodity: string;
    cargoKey?: string;
    priceLevel?: CommodityPriceLevel;
    price: number;
    canBuy?: boolean;
    canSell?: boolean;
    marketBadge?: string;
    marketNote?: string;
    isContraband?: boolean;
}

export interface SandboxMarketPricingContext {
    readonly gameMode?: 'story' | 'sandbox' | 'conquest' | string;
    readonly planet: Pick<PlanetData, 'id' | 'name' | 'government'>;
    readonly systemId?: string;
    readonly gameDate: number;
    readonly government?: Pick<GovtData, 'id' | 'name' | 'scanFine' | 'crimeTolerance' | 'penalties'>;
    readonly junkGoods?: readonly JunkData[];
    readonly playerState?: Pick<PlayerState, 'holds'>;
}

const PIRATE_ANARCHIC_GOVT_IDS = new Set([130, 131]);

const PIRATE_PORT_KEYWORDS = [
    'pirate',
    'marauder',
    'anarch',
    'tortuga',
    'haven',
    'smuggl',
    'outlaw',
    'corsair',
    'black market',
    'syndicate',
];

const CONTRABAND_KEYWORDS = [
    'contraband',
    'narcotic',
    'illegal',
    'smuggl',
    'opium',
    'spice',
    'black market',
    'munition',
    'kestrel',
    'bio-weapon',
    'drug',
];

export const SANDBOX_CONTRABAND_GOODS: ReadonlyArray<{
    readonly commodity: string;
    readonly cargoKey: string;
    readonly basePrice: number;
}> = [
    {
        commodity: 'Contraband Spice',
        cargoKey: 'Contraband Spice',
        basePrice: 1_200,
    },
    {
        commodity: 'Illegal Munitions',
        cargoKey: 'Illegal Munitions',
        basePrice: 1_850,
    },
];

function bareNumericId(id: string | number | undefined): number | undefined {
    if (typeof id === 'number') {
        return Number.isFinite(id) ? id : undefined;
    }
    if (typeof id !== 'string') {
        return undefined;
    }
    const match = /(-?\d+)$/.exec(id);
    return match ? Number(match[1]) : undefined;
}

/**
 * Returns true when a spaceport belongs to pirates, marauders, or anarchic
 * independent space where black-market contraband fetches premium prices.
 */
export function isPirateOrAnarchicSpaceport(
    planet: Pick<PlanetData, 'id' | 'name' | 'government'>,
    government?: Pick<GovtData, 'id' | 'name' | 'scanFine' | 'crimeTolerance'>,
): boolean {
    const govtNum = planet.government ?? bareNumericId(government?.id);
    if (govtNum !== undefined && PIRATE_ANARCHIC_GOVT_IDS.has(govtNum)) {
        return true;
    }
    if (govtNum === undefined || govtNum < 0) {
        return true;
    }
    if (government) {
        const lowerName = (government.name ?? '').toLowerCase();
        if (PIRATE_PORT_KEYWORDS.some(keyword => lowerName.includes(keyword))) {
            return true;
        }
        if ((government.scanFine ?? 0) === 0 && (government.crimeTolerance ?? 0) >= 500) {
            return true;
        }
    }
    const lowerPlanet = (planet.name ?? '').toLowerCase();
    return PIRATE_PORT_KEYWORDS.some(keyword => lowerPlanet.includes(keyword));
}

/**
 * Returns true when a system government enforces lawful customs scans.
 */
export function isLawfulGovernment(
    government: Pick<GovtData, 'id' | 'name' | 'scanFine' | 'crimeTolerance' | 'penalties'> | undefined,
): boolean {
    if (!government) {
        return false;
    }
    const num = bareNumericId(government.id);
    if (num !== undefined && PIRATE_ANARCHIC_GOVT_IDS.has(num)) {
        return false;
    }
    const lower = (government.name ?? '').toLowerCase();
    if (PIRATE_PORT_KEYWORDS.some(keyword => lower.includes(keyword))) {
        return false;
    }
    if ((government.scanFine ?? 0) > 0 || (government.penalties?.smuggling ?? 0) > 0) {
        return true;
    }
    return num === 128 || num === 129;
}

/**
 * Determines whether a commodity/jünk entry counts as illegal contraband.
 */
export function isContrabandCommodity(
    commodityName: string,
    junkGoods?: readonly Pick<JunkData, 'name' | 'lcName' | 'flags' | 'scanMask'>[],
): boolean {
    const lower = commodityName.trim().toLowerCase();
    if (!lower) {
        return false;
    }
    if (junkGoods) {
        const matchingJunk = junkGoods.find(j =>
            j.name.toLowerCase() === lower
            || (j.lcName && j.lcName.toLowerCase() === lower));
        if (matchingJunk) {
            if ((matchingJunk.scanMask ?? 0) !== 0 || ((matchingJunk.flags ?? 0) & 0x1) !== 0) {
                return true;
            }
        }
    }
    return CONTRABAND_KEYWORDS.some(keyword => lower.includes(keyword));
}

/**
 * Deterministically generates 1–2 rotating market events (BOOM and SURPLUS)
 * for a planet's traded commodities based on the current game date cycle.
 */
export function getSandboxMarketEvents(
    planetId: string,
    systemId: string | undefined,
    gameDate: number,
    commodities: readonly string[],
): SandboxMarketEvent[] {
    const unique = [...new Set(commodities.filter(Boolean))];
    if (unique.length === 0) {
        return [];
    }
    const cycle = Math.floor(Math.floor(gameDate) / SANDBOX_MARKET_CYCLE_DAYS);
    const seed = `sbx-market:${systemId ?? ''}:${planetId}:${cycle}`;
    const random = seededRandom(seed);
    const events: SandboxMarketEvent[] = [];

    const boomIndex = Math.floor(clampRandom(random()) * unique.length);
    const boomCommodity = unique[boomIndex]!;
    const boomPercent = 25 + Math.floor(clampRandom(random()) * 7) * 5; // +25% .. +55%
    events.push({
        kind: 'boom',
        commodity: boomCommodity,
        multiplier: 1 + boomPercent / 100,
        percentDelta: boomPercent,
        badge: `[BOOM +${boomPercent}%]`,
        description: `Market Boom: ${boomCommodity} in high demand (+${boomPercent}%).`,
    });

    if (unique.length >= 2) {
        let surplusIndex = Math.floor(clampRandom(random()) * unique.length);
        if (surplusIndex === boomIndex) {
            surplusIndex = (boomIndex + 1) % unique.length;
        }
        const surplusCommodity = unique[surplusIndex]!;
        const surplusPercent = 20 + Math.floor(clampRandom(random()) * 5) * 5; // -20% .. -40%
        events.push({
            kind: 'surplus',
            commodity: surplusCommodity,
            multiplier: 1 - surplusPercent / 100,
            percentDelta: -surplusPercent,
            badge: `[SURPLUS -${surplusPercent}%]`,
            description: `Market Surplus: ${surplusCommodity} oversupplied (-${surplusPercent}%).`,
        });
    }

    return events;
}

/**
 * Computes the black-market sell/buy multiplier at a pirate/anarchic port
 * for a given date cycle (+50% to +80% sell premium!).
 */
export function blackMarketPremiumPercent(
    planetId: string,
    commodity: string,
    gameDate: number,
): number {
    const cycle = Math.floor(Math.floor(gameDate) / SANDBOX_MARKET_CYCLE_DAYS);
    const random = seededRandom(`sbx-blackmkt:${planetId}:${commodity}:${cycle}`);
    return 50 + Math.floor(clampRandom(random()) * 7) * 5; // +50% .. +80%
}

/**
 * Applies Freelancer Sandbox dynamic market events (BOOM/SURPLUS) and
 * pirate/anarchic black-market contraband pricing to a spaceport's trade offers.
 * Returns offers unchanged in Story and Conquest modes.
 */
export function applySandboxMarketPricing<T extends SandboxTradeOffer>(
    offers: readonly T[],
    context: SandboxMarketPricingContext,
): SandboxTradeOffer[] {
    if (context.gameMode !== 'sandbox') {
        return offers.map(offer => ({ ...offer }));
    }

    const piratePort = isPirateOrAnarchicSpaceport(context.planet, context.government);
    const standardNames = offers
        .filter(o => !isContrabandCommodity(o.cargoKey ?? o.commodity, context.junkGoods))
        .map(o => o.commodity);
    const events = getSandboxMarketEvents(
        context.planet.id,
        context.systemId,
        context.gameDate,
        standardNames,
    );
    const eventByCommodity = new Map(events.map(e => [e.commodity, e]));

    const adjusted: SandboxTradeOffer[] = offers.map(offer => {
        const key = offer.cargoKey ?? offer.commodity;
        const contraband = isContrabandCommodity(key, context.junkGoods);
        if (contraband) {
            if (piratePort) {
                const premiumPct = blackMarketPremiumPercent(
                    context.planet.id,
                    key,
                    context.gameDate,
                );
                return {
                    ...offer,
                    price: Math.max(1, Math.round(offer.price * (1 + premiumPct / 100))),
                    priceLevel: 'high',
                    canSell: true,
                    isContraband: true,
                    marketBadge: `[BLACK MKT +${premiumPct}%]`,
                    marketNote: `Black-market contraband premium (+${premiumPct}%) at this free port.`,
                };
            }
            return {
                ...offer,
                isContraband: true,
                marketBadge: '[CONTRABAND]',
                marketNote: 'Illegal cargo — customs patrols in lawful space will scan for this.',
            };
        }

        const event = eventByCommodity.get(offer.commodity);
        if (!event) {
            return { ...offer };
        }
        return {
            ...offer,
            price: Math.max(1, Math.round(offer.price * event.multiplier)),
            priceLevel: event.kind === 'boom' ? 'high' : 'low',
            marketBadge: event.badge,
            marketNote: event.description,
        };
    });

    // At pirate/anarchic spaceports, ensure contraband goods are tradeable so
    // smuggling runs are always accessible in Sandbox mode.
    if (piratePort) {
        const presentKeys = new Set(adjusted.map(o => (o.cargoKey ?? o.commodity).toLowerCase()));
        for (const good of SANDBOX_CONTRABAND_GOODS) {
            if (presentKeys.has(good.cargoKey.toLowerCase())) {
                continue;
            }
            const premiumPct = blackMarketPremiumPercent(
                context.planet.id,
                good.cargoKey,
                context.gameDate,
            );
            const cycle = Math.floor(Math.floor(context.gameDate) / SANDBOX_MARKET_CYCLE_DAYS);
            const random = seededRandom(`sbx-port-role:${context.planet.id}:${good.cargoKey}:${cycle}`);
            // Ports alternate between cheap contraband sources and lucrative black-market buyers
            // so smugglers can buy low at one haven and sell high at another!
            const isSupplier = clampRandom(random()) < 0.45;
            if (isSupplier) {
                const discountPct = 20 + Math.floor(clampRandom(random()) * 4) * 5;
                adjusted.push({
                    commodity: good.commodity,
                    cargoKey: good.cargoKey,
                    price: Math.max(1, Math.round(good.basePrice * (1 - discountPct / 100))),
                    priceLevel: 'low',
                    canBuy: true,
                    canSell: true,
                    isContraband: true,
                    marketBadge: `[SMUGGLE -${discountPct}%]`,
                    marketNote: `Underground supplier (-${discountPct}%). Smuggle to another free port for huge profits!`,
                });
            } else {
                adjusted.push({
                    commodity: good.commodity,
                    cargoKey: good.cargoKey,
                    price: Math.max(1, Math.round(good.basePrice * (1 + premiumPct / 100))),
                    priceLevel: 'high',
                    canBuy: true,
                    canSell: true,
                    isContraband: true,
                    marketBadge: `[BLACK MKT +${premiumPct}%]`,
                    marketNote: `Black-market demand (+${premiumPct}%) for smuggled ${good.commodity}!`,
                });
            }
            presentKeys.add(good.cargoKey.toLowerCase());
        }

        // Allow selling any other contraband jünk the player is currently holding
        // at pirate/anarchic ports for a black-market premium.
        for (const hold of context.playerState?.holds ?? []) {
            if (hold.isMissionCargo || hold.tons <= 0) continue;
            if (presentKeys.has(hold.commodity.toLowerCase())) continue;
            if (!isContrabandCommodity(hold.commodity, context.junkGoods)) continue;
            const matchingJunk = context.junkGoods?.find(
                j => j.name.toLowerCase() === hold.commodity.toLowerCase()
                    || j.lcName?.toLowerCase() === hold.commodity.toLowerCase(),
            );
            const base = matchingJunk?.basePrice && matchingJunk.basePrice > 0
                ? matchingJunk.basePrice
                : 1_500;
            const premiumPct = blackMarketPremiumPercent(
                context.planet.id,
                hold.commodity,
                context.gameDate,
            );
            adjusted.push({
                commodity: hold.commodity,
                cargoKey: hold.commodity,
                price: Math.max(1, Math.round(base * (1 + premiumPct / 100))),
                priceLevel: 'high',
                canBuy: false,
                canSell: true,
                isContraband: true,
                marketBadge: `[BLACK MKT +${premiumPct}%]`,
                marketNote: `Black-market buyer paying +${premiumPct}% for your smuggled cargo!`,
            });
            presentKeys.add(hold.commodity.toLowerCase());
        }
    }

    return adjusted;
}

export function countContrabandTons(
    state: Pick<PlayerState, 'holds'>,
    junkGoods?: readonly Pick<JunkData, 'name' | 'lcName' | 'flags' | 'scanMask'>[],
): number {
    return (state.holds ?? [])
        .filter(hold => !hold.isMissionCargo && hold.tons > 0
            && isContrabandCommodity(hold.commodity, junkGoods))
        .reduce((sum, hold) => sum + hold.tons, 0);
}

export function confiscateContraband(
    state: PlayerState,
    junkGoods?: readonly Pick<JunkData, 'name' | 'lcName' | 'flags' | 'scanMask'>[],
): number {
    let confiscated = 0;
    state.holds = (state.holds ?? []).filter(hold => {
        if (!hold.isMissionCargo && hold.tons > 0
            && isContrabandCommodity(hold.commodity, junkGoods)) {
            confiscated += hold.tons;
            return false;
        }
        return true;
    });
    return confiscated;
}

export function calculateContrabandStopTerms(
    contrabandTons: number,
    government?: Pick<GovtData, 'scanFine'>,
): { fineAmount: number; bribeAmount: number } {
    const tons = Math.max(1, Math.floor(contrabandTons));
    const baseFine = Math.max(1_500, government?.scanFine ?? 2_500);
    const fineAmount = Math.round((baseFine + tons * 350) / 100) * 100;
    const bribeAmount = Math.round((fineAmount * 1.4) / 100) * 100;
    return { fineAmount, bribeAmount };
}

export const ContrabandScanCodec = t.type({
    active: t.boolean,
    patrolUuid: t.string,
    governmentId: t.number,
    governmentName: t.string,
    fineAmount: t.number,
    bribeAmount: t.number,
    contrabandTons: t.number,
    warnedAt: t.number,
    deadlineAt: t.number,
    sequence: t.number,
});
export type ContrabandScanState = t.TypeOf<typeof ContrabandScanCodec>;

export const ContrabandScanComponent =
    new Component<ContrabandScanState>('ContrabandScanComponent');

replicationPolicies.register(ContrabandScanComponent, {
    codec: ContrabandScanCodec,
    authority: 'server',
});
excludeFromStateHash(ContrabandScanComponent.name);

export const ContrabandResolutionRequestCodec = t.type({
    action: t.union([t.literal('pay_fine'), t.literal('bribe')]),
    patrolUuid: t.string,
    sequence: t.number,
});
export type ContrabandResolutionRequest = t.TypeOf<typeof ContrabandResolutionRequestCodec>;

export const ContrabandResolutionRequestComponent =
    new Component<ContrabandResolutionRequest>('ContrabandResolutionRequestComponent');

replicationPolicies.register(ContrabandResolutionRequestComponent, {
    codec: ContrabandResolutionRequestCodec,
    authority: 'entity-owner',
});
excludeFromStateHash(ContrabandResolutionRequestComponent.name);

interface ContrabandTrackerState {
    nextScanAt: Map<string, number>;
    lastHandledRequestSeq: Map<string, number>;
    sequence: number;
}

const ContrabandTrackerResource =
    new Resource<ContrabandTrackerState>('ContrabandTrackerResource');

function findScanningPatrol(
    entities: Map<string, import('nova_ecs/entity').Entity>,
    playerPos: { x: number; y: number } | undefined,
    systemGovtId: number,
): string | undefined {
    let bestUuid: string | undefined;
    let bestDist = CONTRABAND_SCAN_RANGE;
    for (const [uuid, entity] of entities) {
        const mp = entity.components.get(MultiplayerData);
        if (!mp || mp.owner !== 'server') continue;
        const role = entity.components.get(NpcCombatRoleComponent);
        const govt = entity.components.get(GovtComponent);
        if (role !== 'military' && govt?.id !== systemGovtId) continue;
        if (govt && govt.id !== systemGovtId) continue;
        const move = entity.components.get(MovementStateComponent);
        if (!playerPos || !move) {
            return uuid;
        }
        const dist = Math.hypot(
            move.position.x - playerPos.x,
            move.position.y - playerPos.y,
        );
        if (dist <= bestDist) {
            bestDist = dist;
            bestUuid = uuid;
        }
    }
    return bestUuid;
}

/**
 * Resolves a player's hail response (pay fine or bribe) to an active
 * contraband cargo scan warning.
 */
export function resolveContrabandStop(
    state: PlayerState,
    scan: ContrabandScanState,
    action: 'pay_fine' | 'bribe',
    junkGoods?: readonly Pick<JunkData, 'name' | 'lcName' | 'flags' | 'scanMask'>[],
): { resolved: boolean; confiscated: number; paid: number; message: string } {
    if (action === 'bribe') {
        if ((state.credits ?? 0) < scan.bribeAmount) {
            return {
                resolved: false,
                confiscated: 0,
                paid: 0,
                message: `Insufficient credits to bribe customs (${scan.bribeAmount.toLocaleString()} cr needed).`,
            };
        }
        state.credits -= scan.bribeAmount;
        return {
            resolved: true,
            confiscated: 0,
            paid: scan.bribeAmount,
            message: `Bribe accepted (${scan.bribeAmount.toLocaleString()} cr). ${scan.governmentName} patrol looks the other way — contraband intact!`,
        };
    }

    const paid = Math.min(Math.max(0, state.credits ?? 0), scan.fineAmount);
    state.credits = Math.max(0, (state.credits ?? 0) - paid);
    const confiscated = confiscateContraband(state, junkGoods);
    return {
        resolved: true,
        confiscated,
        paid,
        message: `Customs fine paid (${paid.toLocaleString()} cr). ${confiscated}t contraband confiscated; cleared to proceed.`,
    };
}

/**
 * Server-side Freelancer Sandbox customs cargo-scan system.
 * Carrying illegal contraband in lawful government systems triggers periodic
 * patrol cargo-scan warnings; the pilot can flee/jump, pay the fine or bribe
 * on hail, or fight when the patrol opens fire.
 */
export const SandboxContrabandScanSystem = new System({
    name: 'SandboxContrabandScan',
    args: [
        Entities,
        TimeResource,
        PlatformResource,
        SystemIdResource,
        GameDataResource,
        ContrabandTrackerResource,
        Optional(GovernmentRelationResource),
        SingletonComponent,
    ] as const,
    step(entities, time, platform, systemId, gameData, tracker, govts) {
        if (platform !== 'node') {
            return;
        }
        const systemData = gameData.data.System.getCached?.(systemId);
        const systemGovtNum = systemData?.government;
        if (systemGovtNum === undefined || systemGovtNum < 0) {
            return;
        }
        const govtData = govts?.getCached(systemGovtNum)
            ?? gameData.data.Govt?.getCached?.(resourceId(systemGovtNum));
        if (!isLawfulGovernment(govtData)) {
            return;
        }

        const junkCatalog = gameData.data.Junk?.gotten
            ? Object.values(gameData.data.Junk.gotten)
            : undefined;
        const now = time.time;

        for (const [playerUuid, entity] of entities) {
            const mp = entity.components.get(MultiplayerData);
            const state = entity.components.get(PlayerStateComponent);
            if (!mp || mp.owner === 'server' || !state || !isSandboxMode(state)) {
                continue;
            }

            const activeScan = entity.components.get(ContrabandScanComponent);
            const request = entity.components.get(ContrabandResolutionRequestComponent);

            // 1. Process hail resolution request (pay fine or bribe).
            if (activeScan?.active && request) {
                const lastSeq = tracker.lastHandledRequestSeq.get(playerUuid) ?? 0;
                if (request.sequence > lastSeq) {
                    tracker.lastHandledRequestSeq.set(playerUuid, request.sequence);
                    const outcome = resolveContrabandStop(
                        state,
                        activeScan,
                        request.action,
                        junkCatalog,
                    );
                    if (outcome.resolved) {
                        const authority = entity.components.get(CombatAuthorityComponent);
                        if (authority && !authority.retired) {
                            authority.state.credits = state.credits;
                            authority.commit();
                            authority.project(entity);
                        }
                        entity.components.set(ContrabandScanComponent, {
                            ...activeScan,
                            active: false,
                        });
                        const patrol = entities.get(activeScan.patrolUuid);
                        if (patrol?.components.get(TargetComponent)?.target === playerUuid) {
                            patrol.components.set(TargetComponent, { target: undefined });
                        }
                        tracker.nextScanAt.set(
                            playerUuid,
                            now + (request.action === 'bribe'
                                ? CONTRABAND_BRIBE_COOLDOWN_MS
                                : CONTRABAND_SCAN_INTERVAL_MS),
                        );
                    }
                    entity.components.set(BoardingNoticeComponent, { text: outcome.message });
                    continue;
                }
            }

            const contrabandTons = countContrabandTons(state, junkCatalog);

            // Clear active scan if player jettisoned all contraband in time.
            if (activeScan?.active && contrabandTons <= 0) {
                entity.components.set(ContrabandScanComponent, {
                    ...activeScan,
                    active: false,
                });
                entity.components.set(BoardingNoticeComponent, {
                    text: `${activeScan.governmentName} Customs: Cargo hold clean. Scan aborted.`,
                });
                continue;
            }

            // 2. Enforce deadline if pilot ignored the customs warning.
            if (activeScan?.active && now >= activeScan.deadlineAt) {
                entity.components.set(ContrabandScanComponent, {
                    ...activeScan,
                    active: false,
                });
                const victimKey = resourceId(activeScan.governmentId);
                if (govtData) {
                    const govtMap = new Map<string, GovtData>([[victimKey, govtData]]);
                    const updated = applyCrime(state.legalRecords, 'smuggling', {
                        victim: victimKey,
                        governments: govtMap,
                    });
                    if (updated[victimKey] === (state.legalRecords?.[victimKey] ?? govtData.initialRecord ?? 0)) {
                        updated[victimKey] = (updated[victimKey] ?? 0) - DEFAULT_SMUGGLING_PENALTY;
                    }
                    state.legalRecords = updated;
                } else {
                    state.legalRecords = {
                        ...(state.legalRecords ?? {}),
                        [victimKey]: (state.legalRecords?.[victimKey] ?? 0) - DEFAULT_SMUGGLING_PENALTY,
                    };
                }
                const patrol = entities.get(activeScan.patrolUuid);
                if (patrol) {
                    patrol.components.set(TargetComponent, { target: playerUuid });
                }
                tracker.nextScanAt.set(playerUuid, now + CONTRABAND_SCAN_INTERVAL_MS * 2);
                entity.components.set(BoardingNoticeComponent, {
                    text: `⚠️ SMUGGLING VIOLATION: ${activeScan.governmentName} Patrol opening fire! Jump out or fight!`,
                });
                continue;
            }

            if (activeScan?.active || contrabandTons <= 0) {
                continue;
            }

            // 3. Periodic customs scan check in lawful systems.
            const nextAt = tracker.nextScanAt.get(playerUuid) ?? 0;
            if (now < nextAt) {
                continue;
            }
            const playerPos = entity.components.get(MovementStateComponent)?.position;
            const patrolUuid = findScanningPatrol(entities, playerPos, systemGovtNum) ?? 'customs-grid';
            const terms = calculateContrabandStopTerms(contrabandTons, govtData);
            const govName = govtData?.name || 'System Customs';
            const sequence = ++tracker.sequence;
            entity.components.set(ContrabandScanComponent, {
                active: true,
                patrolUuid,
                governmentId: systemGovtNum,
                governmentName: govName,
                fineAmount: terms.fineAmount,
                bribeAmount: terms.bribeAmount,
                contrabandTons,
                warnedAt: now,
                deadlineAt: now + CONTRABAND_GRACE_WINDOW_MS,
                sequence,
            });
            tracker.nextScanAt.set(playerUuid, now + CONTRABAND_SCAN_INTERVAL_MS);
            entity.components.set(BoardingNoticeComponent, {
                text: `🚨 CUSTOMS SCAN: ${govName} Patrol detected ${contrabandTons}t contraband! Hail to pay ${terms.fineAmount.toLocaleString()} cr fine / ${terms.bribeAmount.toLocaleString()} cr bribe, or jump!`,
            });
        }
    },
});

export const SandboxEconomyPlugin: Plugin = {
    name: 'SandboxEconomyPlugin',
    build(world) {
        world.resources.set(ContrabandTrackerResource, {
            nextScanAt: new Map(),
            lastHandledRequestSeq: new Map(),
            sequence: 0,
        });
        const deltaMaker = world.resources.get(DeltaResource);
        if (deltaMaker) {
            deltaMaker.addComponent(ContrabandScanComponent, {
                componentType: ContrabandScanCodec,
            });
            deltaMaker.addComponent(ContrabandResolutionRequestComponent, {
                componentType: ContrabandResolutionRequestCodec,
            });
        }
        world.addComponent(ContrabandScanComponent);
        world.addComponent(ContrabandResolutionRequestComponent);
        world.addSystem(SandboxContrabandScanSystem);
    },
    remove(world) {
        world.removeSystem(SandboxContrabandScanSystem);
    },
};
