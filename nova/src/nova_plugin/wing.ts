import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import {
    ActiveMission,
    PlayerState,
    PlayerStateComponent,
    PlayerStorePort,
} from './player_state';
import { sameResourceId as sameId } from '../common/resource_id';
import {
    areSystemsSameOrVariants,
    SystemLookup,
    variantIndexForCatalog,
    visibleJumpTarget,
} from './system_variants';

/**
 * EV Nova mïsn ShipGoal values that represent combat / tactical objectives
 * suitable for co-op wing credit when wingmates fight together in the same
 * star system:
 * - 0: Destroy all special ships
 * - 1: Disable (and/or arrest) special ships
 * - 5: Rescue special ships from attackers
 * - 6: Chase off special ships (destroy or force jump)
 */
export const COMBAT_SHARED_SHIP_GOALS = new Set<number>([0, 1, 5, 6]);

export function isCombatSharedMissionGoal(goal: number | undefined): boolean {
    return goal !== undefined && COMBAT_SHARED_SHIP_GOALS.has(goal);
}

/**
 * Two pilots are wingmates when both carry the same non-empty `wingId`.
 */
export function areWingmates(
    a: Pick<PlayerState, 'wingId'> | undefined,
    b: Pick<PlayerState, 'wingId'> | undefined,
): boolean {
    const wingA = a?.wingId?.trim();
    const wingB = b?.wingId?.trim();
    return Boolean(wingA && wingB && wingA === wingB);
}

/**
 * Deterministic shared Wing ID for a pair or group of pilots. If the inviter
 * already belongs to a wing, joining extends that wing so 3+ pilots can fly
 * together; otherwise a canonical wing ID is minted.
 */
export function deriveWingId(
    inviterWingId: string | undefined,
    peerA: string,
    peerB: string,
): string {
    const existing = inviterWingId?.trim();
    if (existing) {
        return existing;
    }
    const sorted = [peerA, peerB].sort();
    return `wing:${sorted[0]}:${sorted[1]}`;
}

/**
 * Co-op Wing combat share awarded to assisting wingmates present in the same
 * system when a combat mission's ship goal completes.
 */
export function calculateWingCombatShare(payVal: number | undefined): number {
    if (!payVal || !Number.isFinite(payVal) || payVal <= 0) {
        return 2_500;
    }
    return Math.max(2_500, Math.floor(payVal * 0.25));
}

/**
 * Find all pilots in the current system room who should receive combat goal
 * progress when a mission ship in this system is destroyed, disabled, or
 * chased off:
 * 1. The mission ship's owner (if present in the system, or if one of their
 *    wingmates in the system scored the objective).
 * 2. Any wingmate in the **same system** who has an active combat mission with
 *    the same `missionId` (or an active combat mission targeting ships in this
 *    system).
 */
export function findCoopMissionGoalRecipients(
    players: readonly (readonly [string, { owner: string }, PlayerState])[],
    missionOwnerToken: string,
    missionUuid: string,
    store: PlayerStorePort | undefined,
    systemId?: string,
    systems?: SystemLookup,
): Array<{ playerUuid: string; missionUuid: string }> {
    const tokenOf = (mp: { owner: string }) =>
        store?.getTokenForPeer(mp.owner) ?? mp.owner;

    const ownerEntry = players.find(
        ([, mp]) => tokenOf(mp) === missionOwnerToken,
    );
    if (!ownerEntry) {
        return [];
    }

    const recipients: Array<{ playerUuid: string; missionUuid: string }> = [
        { playerUuid: ownerEntry[0], missionUuid },
    ];

    const ownerState = ownerEntry[2];
    if (!ownerState.wingId) {
        return recipients;
    }

    const ownerMission = ownerState.activeMissions.find(
        entry =>
            (entry.missionUuid ?? `${entry.missionId}:${entry.acceptedDate ?? 0}`)
            === missionUuid,
    );
    const goal = ownerMission?.shipGoalProgress?.goal;
    if (goal !== undefined && !isCombatSharedMissionGoal(goal)) {
        return recipients;
    }

    for (const [peerUuid, , peerState] of players) {
        if (peerUuid === ownerEntry[0] || !areWingmates(ownerState, peerState)) {
            continue;
        }
        for (const entry of peerState.activeMissions) {
            if (entry.state !== 'active' || entry.shipGoalProgress?.completed) {
                continue;
            }
            const peerGoal = entry.shipGoalProgress?.goal;
            if (!isCombatSharedMissionGoal(peerGoal)) {
                continue;
            }
            const sameMission = ownerMission
                ? sameId(entry.missionId, ownerMission.missionId)
                : false;
            const sameSystemFight = Boolean(
                systemId
                && entry.shipSystem
                && (entry.shipSystem === '*'
                    || sameId(entry.shipSystem, systemId)
                    || (systems && areSystemsSameOrVariants(
                        entry.shipSystem, systemId, systems))),
            );
            if (sameMission || sameSystemFight) {
                const peerMissionUuid =
                    entry.missionUuid ?? `${entry.missionId}:${entry.acceptedDate ?? 0}`;
                recipients.push({
                    playerUuid: peerUuid,
                    missionUuid: peerMissionUuid,
                });
                break;
            }
        }
    }

    return recipients;
}

/**
 * Resolve the jump destination for a pilot, preferring a wingmate's active
 * system variant when jumping toward the same system so wingmates arrive in
 * the exact same system room for co-op fights while remaining free to jump
 * anywhere on their own.
 */
export function resolveWingJumpTarget(
    nextSystem: string,
    currentSystemLinks: readonly string[],
    playerState: PlayerState | undefined,
    entities: ReadonlyMap<string, Entity> | undefined,
    systems: SystemLookup & { getCached(id: string): any },
     JumpingToGetter?: (entity: Entity) => string | undefined,
): string {
    const index = variantIndexForCatalog(systems);
    const ownTarget = visibleJumpTarget(
        nextSystem,
        currentSystemLinks,
        playerState?.missionBits,
        id => systems.getCached(id),
        index,
    );
    if (!playerState?.wingId || !entities) {
        return ownTarget;
    }

    for (const [, entity] of entities) {
        const peerMp = entity.components.get(MultiplayerData);
        const peerState = entity.components.get(PlayerStateComponent);
        if (!peerMp || peerMp.owner === 'server' || !peerState
            || peerState === playerState
            || !areWingmates(playerState, peerState)) {
            continue;
        }

        // 1. If a wingmate in the current system is already jumping to a
        // variant of `nextSystem`, follow them into that exact variant room.
        const peerJumpTo = JumpingToGetter?.(entity);
        if (peerJumpTo && areSystemsSameOrVariants(peerJumpTo, nextSystem, systems)) {
            return peerJumpTo;
        }

        // 2. If a wingmate has an active combat mission targeting a variant of
        // `nextSystem`, resolve `nextSystem` using the wingmate's missionBits
        // so both pilots enter the variant where the mission fleet spawns.
        const hasMissionInTarget = peerState.activeMissions.some(
            (entry: ActiveMission) =>
                entry.state === 'active'
                && Boolean(entry.shipSystem)
                && entry.shipSystem !== '*'
                && areSystemsSameOrVariants(entry.shipSystem!, nextSystem, systems),
        );
        if (hasMissionInTarget) {
            const wingmateVariant = visibleJumpTarget(
                nextSystem,
                currentSystemLinks,
                peerState.missionBits,
                id => systems.getCached(id),
                index,
            );
            if (areSystemsSameOrVariants(wingmateVariant, nextSystem, systems)) {
                return wingmateVariant;
            }
        }
    }

    return ownTarget;
}

export interface WingBountyParticipant {
    readonly playerUuid: string;
    readonly isKiller?: boolean;
    readonly damageDealt?: number;
}

export interface WingBountyShare {
    readonly playerUuid: string;
    readonly credits: number;
}

const WING_ASSIST_BONUS_PER_MATE = 0.15;
const WING_ASSIST_BONUS_MAX = 0.45;
const WING_EQUAL_PARTICIPATION_FLOOR = 0.25;

/**
 * Splits a combat bounty across co-op wingmates present in the system.
 *
 * - Returns an empty list for non-positive/non-finite bounties or empty rosters.
 * - A solo pilot receives 100% of the floored bounty.
 * - Multi-pilot wings earn a modest co-op bonus (+15% per assisting wingmate,
 *   capped at +45%), divided using damage weights above a 25% equal-participation
 *   floor (or evenly when no positive damage breakdown is provided). Any integer
 *   rounding remainder is assigned to the killer (or first participant) so the
 *   sum of awarded shares always equals the exact total pool.
 */
export function computeWingBountySplit(
    totalBounty: number,
    participants: readonly WingBountyParticipant[],
): WingBountyShare[] {
    if (!Number.isFinite(totalBounty) || totalBounty <= 0 || participants.length === 0) {
        return [];
    }

    const deduped: Array<{ playerUuid: string; isKiller: boolean; damageDealt: number }> = [];
    const byUuid = new Map<string, number>();
    for (const participant of participants) {
        const uuid = participant.playerUuid?.trim();
        if (!uuid) {
            continue;
        }
        const safeDamage = participant.damageDealt !== undefined
            && Number.isFinite(participant.damageDealt)
            && participant.damageDealt > 0
            ? participant.damageDealt
            : 0;
        const existingIdx = byUuid.get(uuid);
        if (existingIdx !== undefined) {
            const entry = deduped[existingIdx]!;
            entry.isKiller = entry.isKiller || Boolean(participant.isKiller);
            entry.damageDealt += safeDamage;
        } else {
            byUuid.set(uuid, deduped.length);
            deduped.push({
                playerUuid: uuid,
                isKiller: Boolean(participant.isKiller),
                damageDealt: safeDamage,
            });
        }
    }

    if (deduped.length === 0) {
        return [];
    }

    const baseBounty = Math.floor(totalBounty);
    if (baseBounty <= 0) {
        return [];
    }
    if (deduped.length === 1) {
        return [{ playerUuid: deduped[0]!.playerUuid, credits: baseBounty }];
    }

    const bonusMultiplier = 1 + Math.min(
        WING_ASSIST_BONUS_MAX,
        (deduped.length - 1) * WING_ASSIST_BONUS_PER_MATE,
    );
    const totalPool = Math.floor(baseBounty * bonusMultiplier);
    const totalDamage = deduped.reduce((sum, entry) => sum + entry.damageDealt, 0);

    const shares = deduped.map(entry => ({
        playerUuid: entry.playerUuid,
        credits: 0,
    }));

    let allocated = 0;
    if (totalDamage > 0) {
        const equalCut = Math.floor((totalPool * WING_EQUAL_PARTICIPATION_FLOOR) / deduped.length);
        const damagePool = totalPool - equalCut * deduped.length;
        for (let i = 0; i < deduped.length; i++) {
            const damageShare = Math.floor(damagePool * (deduped[i]!.damageDealt / totalDamage));
            const credits = equalCut + damageShare;
            shares[i]!.credits = credits;
            allocated += credits;
        }
    } else {
        const each = Math.floor(totalPool / deduped.length);
        for (let i = 0; i < deduped.length; i++) {
            shares[i]!.credits = each;
            allocated += each;
        }
    }

    const remainder = totalPool - allocated;
    if (remainder > 0) {
        let recipientIndex = deduped.findIndex(entry => entry.isKiller);
        if (recipientIndex < 0) {
            recipientIndex = 0;
            if (totalDamage > 0) {
                for (let i = 1; i < deduped.length; i++) {
                    if (deduped[i]!.damageDealt > deduped[recipientIndex]!.damageDealt) {
                        recipientIndex = i;
                    }
                }
            }
        }
        shares[recipientIndex]!.credits += remainder;
    }

    return shares;
}

export interface WingRallyDestination {
    readonly systemId: string;
    readonly source: 'wingmate-jumping' | 'wingmate-mission' | 'wingmate-system';
    readonly wingmateUuid?: string;
}

function findMatchingLink(
    targetSystemId: string,
    currentSystemLinks: readonly string[],
    systems: SystemLookup,
): string | undefined {
    for (const link of currentSystemLinks) {
        if (sameId(link, targetSystemId)
            || areSystemsSameOrVariants(link, targetSystemId, systems)) {
            return link;
        }
    }
    return undefined;
}

/**
 * Resolves the best directly reachable hyperspace rally destination for a pilot
 * flying in a Wing:
 * 1. A wingmate in the current system who is actively jumping to a linked system
 *    (follows them into their exact variant room).
 * 2. A wingmate in the current system with an active combat mission targeting a
 *    linked system (routes into the wingmate's variant room for that system).
 * 3. A remote wingmate already present in a linked system (from
 *    `options.remoteWingmateSystems`).
 * Returns `undefined` when the pilot is not in a wing or no wing rally target
 * is directly reachable via `currentSystemLinks`.
 */
export function resolveWingRallyDestination(
    currentSystemLinks: readonly string[],
    playerState: PlayerState | undefined,
    entities: ReadonlyMap<string, Entity> | undefined,
    systems: SystemLookup & { getCached(id: string): any },
    options?: {
        jumpingToGetter?: (entity: Entity) => string | undefined;
        remoteWingmateSystems?: ReadonlyMap<string, string> | readonly string[];
    },
): WingRallyDestination | undefined {
    if (!playerState?.wingId || currentSystemLinks.length === 0) {
        return undefined;
    }

    const index = variantIndexForCatalog(systems);
    let missionRally: WingRallyDestination | undefined;

    if (entities) {
        for (const [peerUuid, entity] of entities) {
            const peerMp = entity.components.get(MultiplayerData);
            const peerState = entity.components.get(PlayerStateComponent);
            if (!peerMp || peerMp.owner === 'server' || !peerState
                || peerState === playerState
                || !areWingmates(playerState, peerState)) {
                continue;
            }

            const peerJumpTo = options?.jumpingToGetter?.(entity);
            if (peerJumpTo && findMatchingLink(peerJumpTo, currentSystemLinks, systems)) {
                return {
                    systemId: peerJumpTo,
                    source: 'wingmate-jumping',
                    wingmateUuid: peerUuid,
                };
            }

            if (!missionRally) {
                for (const entry of peerState.activeMissions) {
                    if (entry.state !== 'active'
                        || entry.shipGoalProgress?.completed
                        || !isCombatSharedMissionGoal(entry.shipGoalProgress?.goal)
                        || !entry.shipSystem
                        || entry.shipSystem === '*') {
                        continue;
                    }
                    const matchedLink = findMatchingLink(
                        entry.shipSystem,
                        currentSystemLinks,
                        systems,
                    );
                    if (!matchedLink) {
                        continue;
                    }
                    const resolvedVariant = visibleJumpTarget(
                        matchedLink,
                        currentSystemLinks,
                        peerState.missionBits,
                        id => systems.getCached(id),
                        index,
                    );
                    const systemId = areSystemsSameOrVariants(
                        resolvedVariant,
                        entry.shipSystem,
                        systems,
                    )
                        ? resolvedVariant
                        : entry.shipSystem;
                    missionRally = {
                        systemId,
                        source: 'wingmate-mission',
                        wingmateUuid: peerUuid,
                    };
                    break;
                }
            }
        }
    }

    if (missionRally) {
        return missionRally;
    }

    const remote = options?.remoteWingmateSystems;
    if (remote) {
        if (Array.isArray(remote)) {
            for (const remoteSystemId of remote) {
                if (findMatchingLink(remoteSystemId, currentSystemLinks, systems)) {
                    return {
                        systemId: remoteSystemId,
                        source: 'wingmate-system',
                    };
                }
            }
        } else {
            for (const [wingmateUuid, remoteSystemId] of remote) {
                if (findMatchingLink(remoteSystemId, currentSystemLinks, systems)) {
                    return {
                        systemId: remoteSystemId,
                        source: 'wingmate-system',
                        wingmateUuid,
                    };
                }
            }
        }
    }

    return undefined;
}
