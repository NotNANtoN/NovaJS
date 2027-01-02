import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import {
    MovementPhysics,
    MovementState,
} from 'nova_ecs/plugins/movement_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { ammoOutfitIds } from 'novadatainterface/WeaponData';
import { fnv1a32 } from '../../common/hash';
import { sameResourceId } from '../../common/resource_id';
import { computeShipPickupRadius } from '../asteroid_plugin';
import {
    conquestCargoRarity,
    conquestCargoUnitPrice,
    effectiveArenaOutfitPrice,
    effectiveArenaOutfitSellRefund,
    isCloakOutfitData,
} from '../conquest_cargo';
import {
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_BOT_OUTFIT_IDS,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    computeConquestTractorStats,
    ConquestBotBrain,
    ConquestBotMode,
    ConquestBotState,
    ShipCombatProfile,
    computeRecentIncomingDps,
    estimateHullCombatTier,
    evaluateShipCombatProfile,
} from '../conquest_config';
import { WeaponsComponent } from '../fire_weapon_plugin';
import { ArmorComponent } from '../health_plugin';
import {
    getMegaHubSpec,
    isMegaShipAllowedForDoctrine,
    isVellosAllowedForDoctrine,
    MEGA_HUB_SPECS,
    MEGA_OUTPOST_UTILITY_OUTFITS,
    resolveMegaBotDoctrine,
} from '../mega_system_hubs';
import { MEGA_SAFE_RADIUS, megaSystemBeltRingForRadius } from '../mega_system_layout';
import { OutfitsState } from '../outfit_plugin';
import type { PlanetaryVeinReserveState } from '../planetary_harvest_plugin';
import { disengageShip } from '../ship_actions';
import { BAY_WEAPON_FIGHTER_OUTFIT } from '../weapon_plugin';
import {
    getVellosOutfitPurchaseRejection,
    isVellosPersistentLicenseId,
    VELLOS_CREATE_DART_ID,
    VELLOS_CREATE_DART_INITIAL_CHARGES,
    VELLOS_DART_AMMO_OUTFIT_ID,
    VELLOS_PSYCHIC_DISCIPLINE_IDS,
} from '../vellos_disciplines';
import { WeaponsState } from '../weapons_state';
import { resolveBotShipData } from './bot_spawning';
import {
    extractShipWeaponCapabilities,
    getOrCreateDogfightCache,
    SCRATCH_WEAPON_CAPS,
} from './dogfight_mlp';
import {
    chooseNeuralDockPurchase,
    estimateShipDataDps,
    evalMacroModePolicy,
    getMacroPolicyWeights,
    getOrCreateMacroCache,
    MACRO_MODE_V9_OBS_DIM,
    MacroModeAction,
    MacroPolicyRuntime,
    SCRATCH_MACRO_OBS,
    SCRATCH_MACRO_V9_OBS,
    ShopCandidateContext,
} from './macro_policy_mlp';
import {
    applyMinerActionToShip,
    buildMinerObservation,
    evalMinerPolicy,
    getActiveMinerArch,
    getOrCreateMinerCache,
    MINER_V5_AST_CNT_OFF,
    MINER_V5_AST_DATA_OFF,
    MINER_V5_AST_DIM,
    MINER_V5_MAX_ASTS,
    MINER_V5_MAX_ORES,
    MINER_V5_ORE_CNT_OFF,
    MINER_V5_ORE_DATA_OFF,
    MINER_V5_ORE_DIM,
    MINER_V7_AST_DIM,
    MINER_V7_ORE_CNT_OFF,
    MINER_V7_ORE_DATA_OFF,
    MinerObsInput,
    SCRATCH_MINER_OBS,
    SCRATCH_MINER_V5_OBS,
    SCRATCH_MINER_V7_OBS,
} from './miner_mlp';
import {
    ConquestAsteroidsRows,
    ConquestOresRows,
    ConquestProjectilesRows,
    ConquestSystemPlanet,
    ConquestTelemetryHook,
    upgradeCostForTier,
    wrappedDelta,
    wrappedDistSq,
} from './runtime';
import { BotTacticalCache, dyingShipHazardsScratch, tacticalShipScratch } from './tactical_assess';
import {
    applyUnifiedFlightActionToShip,
    chooseUnifiedDockPurchase,
    evalUnifiedFlightPolicy,
    getOrCreateUnifiedBotCache,
    getUnifiedBrainHook,
    hubFactionCodeForPlanet,
    packUnifiedFfaObservation,
    SCRATCH_U_INTENT_LOGITS,
    SCRATCH_U_RAW_LOGITS,
    SCRATCH_UNIFIED_OBS,
    scratchSelectedShipIdx,
    scratchSelectedTargetSlot,
    scratchValidTargetShipCount,
    UNIFIED_MAX_SHIPS,
    UnifiedFfaRuntime,
    UnifiedShopSellCandidate,
    UnifiedShopShipCandidate,
    UnifiedShopV13State,
    UnifiedTickFlatArrays,
    UNIFIED_MAX_GRU_H,
    UNIFIED_OBS_DIM,
    UNIFIED_V12_OBS_DIM,
} from './unified_ffa_brain';

const MACRO_EVAL_INTERVAL_MS = 500; // 2 Hz staggered
const MINER_EVAL_INTERVAL_MS = 50;  // 20 Hz staggered

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Discovers ALL available Conquest / Arena shop outfits dynamically from
 * `gameData` (not hardcoded to 5 IDs!) so any future outfits or weapons added
 * to the catalog are automatically evaluated by the universal stat-delta shopper.
 */
function discoverShopOutfits(
    gameData: GameDataInterface,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
): Array<{ outfit: OutfitData; ownedCount: number }> {
    const out: Array<{ outfit: OutfitData; ownedCount: number }> = [];
    const seen = new Set<string>();
    const owned = ownedOutfits ?? {};

    // 1. Always inspect known Conquest bot outfits first
    for (let i = 0; i < CONQUEST_BOT_OUTFIT_IDS.length; i++) {
        const id = CONQUEST_BOT_OUTFIT_IDS[i]!;
        const data = gameData.data.Outfit.getCached?.(id);
        if (data && data.id === id) {
            seen.add(id);
            out.push({ outfit: data, ownedCount: owned[id] ?? 0 });
        }
    }

    // 2. Also inspect any extra cached shop outfits in `gameData` (e.g. newly added
    //    custom Arena outfits/weapons with `price > 0` and `conquest:` or `arena:` prefix)
    const gotten = (gameData.data.Outfit as { gotten?: Record<string, OutfitData> }).gotten;
    if (gotten) {
        for (const id in gotten) {
            if (seen.has(id)) continue;
            if (!id.startsWith('conquest:') && !id.startsWith('arena:')) continue;
            const data = gotten[id];
            if (!data || !(data.price > 0)) continue;
            seen.add(id);
            out.push({ outfit: data, ownedCount: owned[id] ?? 0 });
        }
    }
    return out;
}

export function buyBotUpgradesWithNeuralShopper(params: {
    botState: ConquestBotState;
    tiers: readonly string[];
    gameData: GameDataInterface;
    systemId: string;
    botId: string;
    selfShipData: ShipData | undefined;
    selfProfile: ShipCombatProfile;
    cargoCap: number;
    planet?: ConquestSystemPlanet;
    isMega?: boolean;
    maxPurchases?: number;
    matchTimeRemainingNorm?: number;
    creditsPerMinNorm?: number;
    weights?: MacroPolicyRuntime;
    telemetry?: ConquestTelemetryHook;
}): { hullUpgraded: boolean; outfitsBought: number } {
    if (params.isMega && params.planet && getMegaHubSpec(params.planet.id)) {
        return buyBotUpgradesAtMegaHubHeuristic({
            botState: params.botState,
            gameData: params.gameData,
            systemId: params.systemId,
            botId: params.botId,
            planet: params.planet,
            isMega: true,
            maxPurchases: params.maxPurchases,
            telemetry: params.telemetry,
        });
    }
    const {
        botState,
        tiers,
        gameData,
        systemId,
        botId,
        selfProfile,
        cargoCap,
        maxPurchases = 4,
        matchTimeRemainingNorm,
        creditsPerMinNorm,
        weights,
        telemetry,
    } = params;
    let hullUpgraded = false;
    let outfitsBought = 0;

    for (let iter = 0; iter < maxPurchases; iter++) {
        const canUpgradeHull = botState.tier + 1 < tiers.length;
        const nextHullCost = canUpgradeHull ? upgradeCostForTier(botState.tier) : Infinity;
        const nextShip = canUpgradeHull
            ? resolveBotShipData(gameData, botState.factionGovt, botState.tier + 1, botState.archetype)
            : undefined;
        const curShip = resolveBotShipData(gameData, botState.factionGovt, botState.tier, botState.archetype);
        const curProfile = evaluateShipCombatProfile({
            shipId: curShip?.id,
            botTier: botState.tier,
            shipData: curShip,
            ownedOutfits: botState.ownedOutfits,
            gameData,
        });
        const availableOutfits = discoverShopOutfits(gameData, botState.ownedOutfits);
        const ctx: ShopCandidateContext = {
            tier: botState.tier,
            credits: botState.gatheredCredits,
            nextHullCost,
            curMaxHp: Math.max(50, curProfile.maxHp || selfProfile.maxHp),
            curDps: Math.max(10, curProfile.estimatedDps || selfProfile.estimatedDps),
            curSpeed: Math.max(100, curProfile.speed || selfProfile.speed),
            curTurnRate: curShip?.physics.turnRate ?? 2.6,
            curCargoCap: Math.max(12, curShip?.cargoCapacity ?? cargoCap),
            matchTimeRemainingNorm,
            creditsPerMinNorm,
        };

        const choice = chooseNeuralDockPurchase({
            ctx,
            canUpgradeHull,
            nextShip,
            availableOutfits,
            gameData,
            weights,
            botId,
        });

        if (choice.kind === 'save') {
            break;
        }
        if (choice.kind === 'hull' && canUpgradeHull && botState.gatheredCredits >= nextHullCost) {
            const fromTier = botState.tier;
            botState.gatheredCredits -= nextHullCost;
            botState.tier += 1;
            hullUpgraded = true;
            telemetry?.onHullUpgraded?.(
                systemId,
                botId,
                fromTier,
                botState.tier,
                nextShip?.id ?? tiers[botState.tier] ?? 'nova:128',
            );
            continue;
        }
        if (choice.kind === 'outfit') {
            const price = Math.max(1, effectiveArenaOutfitPrice(choice.outfit, true) || 25_000);
            if (botState.gatheredCredits >= price) {
                botState.gatheredCredits -= price;
                const nextOwned = { ...(botState.ownedOutfits ?? {}) };
                nextOwned[choice.outfit.id] = (nextOwned[choice.outfit.id] ?? 0) + 1;
                botState.ownedOutfits = nextOwned;
                outfitsBought++;
                telemetry?.onOutfitPurchased?.(systemId, botId, choice.outfit.id, price);
                continue;
            }
        }
        break;
    }

    return { hullUpgraded, outfitsBought };
}

// Shared Sol Mega-System retail outfits (mirrors availability_core.ts CONQUEST_SHARED_OUTFITS)
const MEGA_BOT_SHARED_OUTFIT_NUMS: readonly number[] = [
    128, 129, 130, 131, 132, 133,
    134, 136,
    177, 179, 228,
    180, 182,
    188, // Escape Pod (Arena Hull Insurance!)
    190, 192,
    193, 195,
    199,
    262,
    270,
    437,
];

const VELLOS_BOT_ATTUNEMENT: Readonly<Record<number, readonly string[]>> = {
    175: ['conquest:vellos_javelin_license'],
    174: ['conquest:vellos_javelin_license', 'conquest:vellos_arrow_license'],
    173: ['conquest:vellos_javelin_license', 'conquest:vellos_arrow_license', 'conquest:vellos_dart_license'],
};

function shipHasBayWeapon(ship: ShipData, gameData: GameDataInterface): boolean {
    for (const oid of Object.keys(ship.outfits ?? {})) {
        const od = gameData.data.Outfit.getCached?.(oid);
        if (!od?.weapons) continue;
        for (const wid of Object.keys(od.weapons)) {
            if (gameData.data.Weapon.getCached?.(wid)?.type === 'BayWeaponData') return true;
        }
    }
    return false;
}

function isVellosBotHull(shipId: string | undefined): boolean {
    if (!shipId) return false;
    return sameResourceId(shipId, 'nova:173')
        || sameResourceId(shipId, 'nova:174')
        || sameResourceId(shipId, 'nova:175');
}

const ammoAndFighterIdsCache = new WeakMap<GameDataInterface, Set<string>>();

function getAllAmmoAndFighterOutfitIds(gameData: GameDataInterface): Set<string> {
    let ids = ammoAndFighterIdsCache.get(gameData);
    if (ids) return ids;
    ids = new Set<string>(Object.values(BAY_WEAPON_FIGHTER_OUTFIT));
    const gottenWeapons = (gameData.data.Weapon as { gotten?: Record<string, { ammoType?: unknown }> }).gotten;
    if (gottenWeapons) {
        for (const wid in gottenWeapons) {
            const wd = gottenWeapons[wid];
            if (!wd) continue;
            for (const aid of ammoOutfitIds(wd.ammoType as Parameters<typeof ammoOutfitIds>[0])) {
                ids.add(aid);
            }
        }
    }
    // Also cover retail ammo IDs even before lazy Weapon cache hydration
    for (const num of [135, 137, 139, 141, 143, 146, 152, 156, 170, 176, 277, 330, 346, 436]) {
        ids.add(`nova:${num}`);
    }
    ammoAndFighterIdsCache.set(gameData, ids);
    return ids;
}

function computeShipCapacityState(
    curShip: ShipData | undefined,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    gameData: GameDataInterface,
    soldStockOutfits?: Readonly<Record<string, number>>,
): { netFreeMass: number; freeGuns: number; freeTurrets: number } {
    // Retail novaparse convention: ship.physics.freeMass is GROSS mass (freeSpace + stockOutfits.mass);
    // positive outfit.physics.freeMass = mass consumed, negative = Mass Expansion added.
    let netFreeMass = curShip?.physics.freeMass ?? 25;
    let usedGuns = 0;
    let usedTurrets = 0;

    const account = (oid: string, cnt: number) => {
        if (cnt <= 0) return;
        const od = gameData.data.Outfit.getCached?.(oid);
        if (!od) return;
        if (od.physics.freeMass) netFreeMass -= od.physics.freeMass * cnt;
        const flags = od.flags ?? 0;
        if ((flags & 0x0001) !== 0) usedGuns += cnt;
        if ((flags & 0x0002) !== 0) usedTurrets += cnt;
    };

    for (const [oid, cnt] of Object.entries(curShip?.outfits ?? {})) {
        const netStock = Math.max(0, cnt - (soldStockOutfits?.[oid] ?? 0));
        account(oid, netStock);
    }
    for (const [oid, cnt] of Object.entries(ownedOutfits ?? {})) account(oid, cnt);

    const maxGuns = curShip?.maxGuns ?? 8;
    const maxTurrets = curShip?.maxTurrets ?? 8;
    return {
        netFreeMass: Math.max(0, netFreeMass),
        freeGuns: Math.max(0, maxGuns - usedGuns),
        freeTurrets: Math.max(0, maxTurrets - usedTurrets),
    };
}

function outfitOrShipNeedsOffHubAmmo(
    outfitIds: Iterable<string>,
    hub: ReturnType<typeof getMegaHubSpec>,
    gameData: GameDataInterface,
): boolean {
    if (!hub) return false;
    for (const oid of outfitIds) {
        const od = gameData.data.Outfit.getCached?.(oid);
        if (!od?.weapons) continue;
        for (const wid of Object.keys(od.weapons)) {
            const wd = gameData.data.Weapon.getCached?.(wid);
            if (!wd) continue;
            if (wd.type === 'BayWeaponData') {
                const fid = BAY_WEAPON_FIGHTER_OUTFIT[wid];
                if (fid && !isAmmoStockedAtHub(hub, fid)) return true;
                continue;
            }
            const aIds = ammoOutfitIds(wd.ammoType);
            if (aIds.length > 0 && !aIds.some(aid => isAmmoStockedAtHub(hub, aid))) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Syncs real live remaining ammo counts from `OutfitsStateComponent` back into
 * `botState.ammoOverrides` upon docking so bots experience true ammo persistence
 * and must visit matching faction hubs (e.g. Europa for Polaris torpedoes) to rearm.
 */
export function syncBotLiveAmmoOnDock(
    botState: ConquestBotState,
    selfOutfits: OutfitsState | undefined,
    curShip: ShipData | undefined,
    gameData: GameDataInterface,
): void {
    if (!selfOutfits || !curShip || isVellosBotHull(curShip.id)) return;
    const ammoSet = getAllAmmoAndFighterOutfitIds(gameData);
    const overrides: Record<string, number> = { ...(botState.ammoOverrides ?? {}) };
    let changed = false;
    // Record live count for every ammo ID installed on stock hull, ownedOutfits, or live outfits
    const tracked = new Set<string>();
    for (const oid of Object.keys(curShip.outfits ?? {})) {
        if (ammoSet.has(oid)) tracked.add(oid);
    }
    for (const oid of Object.keys(botState.ownedOutfits ?? {})) {
        if (ammoSet.has(oid)) tracked.add(oid);
    }
    for (const oid of selfOutfits.keys()) {
        if (ammoSet.has(oid)) tracked.add(oid);
    }
    for (const aid of tracked) {
        const liveCnt = Math.max(0, Math.floor(selfOutfits.get(aid)?.count ?? 0));
        overrides[aid] = liveCnt;
        changed = true;
    }
    if (changed) {
        botState.ammoOverrides = overrides;
    }
}

function isAmmoStockedAtHub(
    hub: ReturnType<typeof getMegaHubSpec>,
    ammoId: string,
): boolean {
    if (!hub) return true;
    const m = /^nova:(\d+)$/.exec(ammoId);
    const num = m ? Number(m[1]) : NaN;
    if (!Number.isFinite(num)) return false;
    return hub.outfitNums.has(num)
        || (hub.outpostUtilityOnly && MEGA_OUTPOST_UTILITY_OUTFITS.has(num))
        || (!hub.outpostUtilityOnly && (
            MEGA_BOT_SHARED_OUTFIT_NUMS.includes(num)
            || num === 135 || num === 137 // IR / Radar Missiles matching shared launchers 134 / 136
        ));
}

function discoverMegaHubShipCandidates(
    gameData: GameDataInterface,
    planetId: string,
    curShip: ShipData | undefined,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    credits: number,
    botId?: string,
): UnifiedShopShipCandidate[] | undefined {
    const hub = getMegaHubSpec(planetId);
    if (!hub) return undefined;
    if (!hub.hasShipyard) return [];

    const doctrine = resolveMegaBotDoctrine(botId);
    const curCost = curShip?.cost ?? 10_000;
    const tradeIn = Math.floor(curCost * 0.8);
    const curTier = curShip ? estimateHullCombatTier(curShip.id, 0) : 0;
    const curProf = evaluateShipCombatProfile({
        shipId: curShip?.id,
        botTier: curTier,
        shipData: curShip,
        ownedOutfits,
        gameData,
    });
    const owned = ownedOutfits ?? {};

    const eligible: Array<UnifiedShopShipCandidate & { combatScore: number; cargoCap: number }> = [];
    for (const num of hub.shipNums) {
        if (!isMegaShipAllowedForDoctrine(hub, num, doctrine)) continue;
        const id = `nova:${num}`;
        if (curShip && sameResourceId(id, curShip.id)) continue;
        const vellosReqs = VELLOS_BOT_ATTUNEMENT[num];
        if (vellosReqs) {
            if (!hub.allowsVellos || !isVellosAllowedForDoctrine(doctrine) || !vellosReqs.some(lic => (owned[lic] ?? 0) > 0)) continue;
        }
        const ship = gameData.data.Ship.getCached?.(id);
        if (!ship || !sameResourceId(ship.id, id)) continue;
        const netCost = Math.max(0, Math.floor(ship.cost) - tradeIn);
        if (credits < netCost) continue;
        const tier = estimateHullCombatTier(ship.id, 0);
        const isVellos = Boolean(vellosReqs);
        // Never offer cheaper hulls or tier downgrades (trading a 2M Destroyer into a 150k Asteroid Miner
        // vaporizes 1.85M cr with zero refund!). Unlocked free Vell-os ships require strictly higher tier.
        if (isVellos ? tier <= curTier : (ship.cost <= curCost || tier < curTier)) {
            continue;
        }
        const hasBay = shipHasBayWeapon(ship, gameData);
        const candStockDps = estimateShipDataDps(ship, gameData);
        const candCap = computeShipCapacityState(ship, undefined, gameData);
        // Never trap an armed warship into an unarmed 0-DPS hull (e.g. Cambrian/Sprite with 0 freeMass, or unarmed 12M Leviathan!)
        if (candStockDps <= 0 && !hasBay && (candCap.netFreeMass <= 0 || curProf.estimatedDps > 40)) {
            continue;
        }
        const prof = evaluateShipCombatProfile({ shipId: ship.id, botTier: tier, shipData: ship, gameData });
        eligible.push({
            ship,
            netCost,
            tier,
            hasBay,
            netFreeMass: candCap.netFreeMass,
            stockDps: candStockDps,
            needsOffHubAmmo: outfitOrShipNeedsOffHubAmmo(Object.keys(ship.outfits ?? {}), hub, gameData),
            combatScore: prof.combatRating,
            cargoCap: ship.cargoCapacity,
        });
    }
    // Return ALL eligible affordable ships at this hub (no 8-ship truncation!) sorted by tier/combat power.
    eligible.sort((a, b) => b.tier - a.tier || b.combatScore - a.combatScore || b.ship.cost - a.ship.cost);
    return eligible;
}

function discoverMegaHubOutfits(
    gameData: GameDataInterface,
    planetId: string,
    curShip: ShipData | undefined,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    credits: number,
    soldStockOutfits?: Readonly<Record<string, number>>,
    soldThisDock?: ReadonlySet<string>,
    botId?: string,
): {
    outfits: Array<{ outfit: OutfitData; ownedCount: number; needsOffHubAmmo: boolean }>;
    freeMass: number;
    freeGuns: number;
    freeTurrets: number;
} | undefined {
    const hub = getMegaHubSpec(planetId);
    if (!hub) return undefined;
    if (!hub.hasOutfitter) return { outfits: [], freeMass: 0, freeGuns: 0, freeTurrets: 0 };

    const doctrine = resolveMegaBotDoctrine(botId);

    const owned = ownedOutfits ?? {};
    const cap = computeShipCapacityState(curShip, owned, gameData, soldStockOutfits);
    const remFreeMass = cap.netFreeMass;
    const isVellosHull = isVellosBotHull(curShip?.id);
    const ammoAndFighters = getAllAmmoAndFighterOutfitIds(gameData);
    let alreadyOwnsCloak = false;
    for (const [oid, cnt] of Object.entries(owned)) {
        if (cnt <= 0) continue;
        const od = gameData.data.Outfit.getCached?.(oid);
        if (od && isCloakOutfitData(od)) {
            alreadyOwnsCloak = true;
            break;
        }
    }
    if (!alreadyOwnsCloak && curShip?.outfits) {
        for (const [oid, cnt] of Object.entries(curShip.outfits)) {
            const net = Math.max(0, cnt - (soldStockOutfits?.[oid] ?? 0));
            if (net <= 0) continue;
            const od = gameData.data.Outfit.getCached?.(oid);
            if (od && isCloakOutfitData(od)) {
                alreadyOwnsCloak = true;
                break;
            }
        }
    }

    const priority: Array<{ outfit: OutfitData; ownedCount: number; needsOffHubAmmo: boolean; score: number }> = [];
    const seen = new Set<string>();
    const consider = (id: string, boost: number) => {
        if (seen.has(id)) return;
        seen.add(id);
        if (soldThisDock?.has(id)) return; // Zero buy-sell churn guarantee!
        // Exact human parity (combat_resources.ts): Vell-os hulls cannot mount physical hardware,
        // physical hulls cannot channel Vell-os psychic disciplines, and Javelins cannot duplicate native weapons.
        if (getVellosOutfitPurchaseRejection({
            outfitId: id,
            hullId: curShip?.id,
            hull: curShip,
            installedCounts: owned,
            arenaMode: true,
        })) return;
        if (ammoAndFighters.has(id)) return;
        const data = gameData.data.Outfit.getCached?.(id);
        if (!data || !sameResourceId(data.id, id)) return;
        const isCloak = isCloakOutfitData(data);
        if (isCloak && alreadyOwnsCloak) return; // Exact human parity: max 1 cloaking device across all hubs
        const price = effectiveArenaOutfitPrice(data, true);
        if (!(price > 0) || credits < price) return;
        const ownedCount = owned[id] ?? 0;
        const stockCount = Math.max(0, (curShip?.outfits?.[id] ?? 0) - (soldStockOutfits?.[id] ?? 0));
        const maxAllowed = Math.max(1, data.max || 1);
        if (ownedCount + stockCount >= maxAllowed) return;
        const massNeed = Math.max(0, data.physics.freeMass ?? 0);
        if (massNeed > remFreeMass) return;
        const flags = data.flags ?? 0;
        if ((flags & 0x0001) !== 0 && cap.freeGuns <= 0) return;
        if ((flags & 0x0002) !== 0 && cap.freeTurrets <= 0) return;
        const hasWeapon = Boolean(data.weapons && Object.keys(data.weapons).length > 0);
        const sc = boost
            + (data.isEscapePod || id === 'nova:188' ? 100 : 0)
            + (isCloak ? 90 : 0)
            + (isVellosPersistentLicenseId(id) ? 95 : 0)
            + (hasWeapon ? 45 : 0)
            + ((data.physics.freeMass ?? 0) < 0 ? 35 : 0)
            + Math.min(40, price / 20_000);
        priority.push({
            outfit: data,
            ownedCount: ownedCount + stockCount,
            needsOffHubAmmo: outfitOrShipNeedsOffHubAmmo([id], hub, gameData),
            score: sc,
        });
    };

    // 1. Conquest arena upgrades (+ Deep Space Scanner + Vell-os licenses on Earth only)
    for (const id of CONQUEST_BOT_OUTFIT_IDS) consider(id, 60);
    consider('conquest:deep_space_scanner', 45);
    if (hub.allowsVellos) {
        if (isVellosAllowedForDoctrine(doctrine)) {
            const curTier = curShip ? estimateHullCombatTier(curShip.id, 0) : 0;
            const hasJavLic = (owned['conquest:vellos_javelin_license'] ?? 0) > 0;
            const hasArrLic = hasJavLic || (owned['conquest:vellos_arrow_license'] ?? 0) > 0;
            // Only offer Vell-os licenses that unlock a strictly higher-tier hull than currently owned
            if (!hasJavLic && curTier < 7) consider('conquest:vellos_javelin_license', 75);
            if (!hasArrLic && curTier < 6) consider('conquest:vellos_arrow_license', 65);
            if (!hasArrLic && curTier < 4) consider('conquest:vellos_dart_license', 60);
        }
        if (isVellosHull) {
            for (const disciplineId of VELLOS_PSYCHIC_DISCIPLINE_IDS) {
                consider(disciplineId, 60);
            }
        }
    }
    // 2. Hub-exclusive faction outfits
    for (const num of hub.outfitNums) consider(`nova:${num}`, 50);
    // 3. Shared / Frontier Outpost utility outfits
    const baseNums = hub.outpostUtilityOnly ? MEGA_OUTPOST_UTILITY_OUTFITS : MEGA_BOT_SHARED_OUTFIT_NUMS;
    for (const num of baseNums) consider(`nova:${num}`, 20);

    // Return ALL affordable legal outfits at this hub (no 15-outfit truncation!) so every weapon,
    // defense, Escape Pod, reactor, Mass Expansion, and utility upgrade is 100% reachable.
    priority.sort((a, b) => b.score - a.score);
    return {
        outfits: priority.map(({ outfit, ownedCount, needsOffHubAmmo }) => ({ outfit, ownedCount, needsOffHubAmmo })),
        freeMass: remFreeMass,
        freeGuns: cap.freeGuns,
        freeTurrets: cap.freeTurrets,
    };
}

function discoverMegaHubSellCandidates(
    gameData: GameDataInterface,
    planetId: string,
    curShip: ShipData | undefined,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    soldStockOutfits: Readonly<Record<string, number>> | undefined,
    boughtThisDock: ReadonlySet<string>,
    cap: { netFreeMass: number; freeGuns: number; freeTurrets: number },
): UnifiedShopSellCandidate[] {
    const hub = getMegaHubSpec(planetId);
    if (!hub || !hub.hasOutfitter || !curShip || isVellosBotHull(curShip.id)) return [];
    // Strictly require constrained capacity (mass or hardpoints full) so rich warships NEVER strip their own stock guns needlessly!
    const tightCap = cap.netFreeMass < 25 || cap.freeGuns === 0 || cap.freeTurrets === 0;
    if (!tightCap) return [];
    if (hub.outpostUtilityOnly && cap.netFreeMass >= 15) return [];

    const ammoAndFighters = getAllAmmoAndFighterOutfitIds(gameData);
    const counts = new Map<string, number>();
    for (const [oid, cnt] of Object.entries(curShip.outfits ?? {})) {
        const net = Math.max(0, cnt - (soldStockOutfits?.[oid] ?? 0));
        if (net > 0) counts.set(oid, (counts.get(oid) ?? 0) + net);
    }
    for (const [oid, cnt] of Object.entries(ownedOutfits ?? {})) {
        if (cnt > 0) counts.set(oid, (counts.get(oid) ?? 0) + cnt);
    }

    // Count total installed weapon outfits so a bot NEVER sells its very last weapon and disarms itself!
    let totalWeaponOutfits = 0;
    for (const [oid, cnt] of counts) {
        if (cnt <= 0 || ammoAndFighters.has(oid)) continue;
        const od = gameData.data.Outfit.getCached?.(oid);
        if (od?.weapons && Object.keys(od.weapons).length > 0) {
            totalWeaponOutfits += cnt;
        }
    }

    const out: UnifiedShopSellCandidate[] = [];
    for (const [oid, cnt] of counts) {
        if (cnt <= 0 || boughtThisDock.has(oid) || ammoAndFighters.has(oid)) continue;
        if (isVellosPersistentLicenseId(oid) || oid === 'nova:188') continue;
        const data = gameData.data.Outfit.getCached?.(oid);
        if (!data || !sameResourceId(data.id, oid)) continue;
        // Exact human parity (combat_resources.ts:1898): forbid OUTFIT_FLAG_CANT_SELL (0x0008)
        const flags = data.flags ?? 0;
        if ((flags & 0x0008) !== 0) continue;
        if (data.isEscapePod || isCloakOutfitData(data)) continue;
        const isWeaponOutfit = Boolean(data.weapons && Object.keys(data.weapons).length > 0);
        if (isWeaponOutfit && totalWeaponOutfits <= 1) continue;
        const freedMass = Math.max(0, data.physics.freeMass ?? 0);
        const freesMount = ((flags & 0x0001) !== 0) || ((flags & 0x0002) !== 0);
        if (freedMass <= 0 && !freesMount) continue;
        const refund = effectiveArenaOutfitSellRefund(data, true);
        out.push({ outfit: data, refund, ownedCount: cnt, freedMass, freesMount });
    }
    // Prioritize freeing hardpoints & low-price obsolete stock weapons first
    out.sort((a, b) => (Number(b.freesMount) - Number(a.freesMount)) || (a.outfit.price - b.outfit.price));
    return out.slice(0, 6);
}

const nextMegaHubShipCostCache = new WeakMap<GameDataInterface, Map<string, number>>();

export function estimateNextMegaHubShipNetCost(
    gameData: GameDataInterface,
    curShip: ShipData | undefined,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    botId?: string,
): number {
    const doctrine = resolveMegaBotDoctrine(botId);
    const allowVellos = isVellosAllowedForDoctrine(doctrine);
    const owned = ownedOutfits ?? {};
    const vellosMask = allowVellos
        ? (((owned['conquest:vellos_dart_license'] ?? 0) > 0 ? 1 : 0)
            | ((owned['conquest:vellos_arrow_license'] ?? 0) > 0 ? 2 : 0)
            | ((owned['conquest:vellos_javelin_license'] ?? 0) > 0 ? 4 : 0))
        : 0;
    const cacheKey = `${curShip?.id ?? ''}:${vellosMask}:${doctrine ?? '*'}`;
    let perGd = nextMegaHubShipCostCache.get(gameData);
    if (!perGd) {
        perGd = new Map<string, number>();
        nextMegaHubShipCostCache.set(gameData, perGd);
    }
    const cached = perGd.get(cacheKey);
    if (cached !== undefined) return cached;

    const curCost = curShip?.cost ?? 10_000;
    const tradeIn = Math.floor(curCost * 0.8);
    const curTier = curShip ? estimateHullCombatTier(curShip.id, 0) : 0;
    let cheapest = Infinity;
    for (let i = 0; i < MEGA_HUB_SPECS.length; i++) {
        const hub = MEGA_HUB_SPECS[i]!;
        if (!hub.hasShipyard) continue;
        for (const num of hub.shipNums) {
            if (!isMegaShipAllowedForDoctrine(hub, num, doctrine)) continue;
            const id = `nova:${num}`;
            if (curShip && sameResourceId(id, curShip.id)) continue;
            const vellosReqs = VELLOS_BOT_ATTUNEMENT[num];
            if (vellosReqs) {
                if (!allowVellos || !hub.allowsVellos || !vellosReqs.some(lic => (owned[lic] ?? 0) > 0)) continue;
                const vTier = estimateHullCombatTier(id, 0);
                if (vTier <= curTier) continue;
                perGd.set(cacheKey, 1_000);
                return 1_000; // Already attuned — strictly higher-tier Vell-os ship is free at Earth!
            }
            const ship = gameData.data.Ship.getCached?.(id);
            if (!ship || !sameResourceId(ship.id, id)) continue;
            const tier = estimateHullCombatTier(ship.id, 0);
            if (ship.cost <= curCost || tier < curTier) continue;
            const net = Math.max(1_000, Math.floor(ship.cost) - tradeIn);
            if (net < cheapest) cheapest = net;
        }
    }
    perGd.set(cacheKey, cheapest);
    return cheapest;
}

function refillBotOwnedWeaponAmmo(params: {
    botState: ConquestBotState;
    curShip: ShipData | undefined;
    planet: ConquestSystemPlanet | undefined;
    gameData: GameDataInterface;
    isMega: boolean;
}): number {
    const { botState, curShip, planet, gameData, isMega } = params;
    if (!curShip || !planet || !planet.inhabited) return 0;
    if (isVellosBotHull(curShip.id)) return 0;
    const hub = isMega ? getMegaHubSpec(planet.id) : undefined;
    if (hub && !hub.hasOutfitter) return 0;

    // Collect installed weapons from stock hull outfits (minus soldStockOutfits) + purchased outfits
    const installedOutfitIds = new Set<string>();
    for (const [oid, cnt] of Object.entries(curShip.outfits ?? {})) {
        if (cnt - (botState.soldStockOutfits?.[oid] ?? 0) > 0) installedOutfitIds.add(oid);
    }
    for (const [oid, cnt] of Object.entries(botState.ownedOutfits ?? {})) {
        if (cnt > 0) installedOutfitIds.add(oid);
    }

    // Track per-weapon refill targets so dual-ID weapons (e.g. Radar/Disabling Radar or Wraithii 152/346)
    // never double-buy two separate ammo stacks, and Fighter Bays stock up to 12 fighters at their home hub!
    const refillTargets = new Map<string, { ammoId: string; desiredCap: number }>();
    for (const oid of installedOutfitIds) {
        const od = gameData.data.Outfit.getCached?.(oid);
        if (!od?.weapons) continue;
        for (const [wid, wcnt] of Object.entries(od.weapons)) {
            if (wcnt <= 0) continue;
            const wd = gameData.data.Weapon.getCached?.(wid);
            if (!wd) continue;
            if (wd.type === 'BayWeaponData') {
                const fighterOutfitId = BAY_WEAPON_FIGHTER_OUTFIT[wid];
                if (fighterOutfitId && isAmmoStockedAtHub(hub, fighterOutfitId)) {
                    const prev = refillTargets.get(fighterOutfitId);
                    const cap = 12;
                    if (!prev || cap > prev.desiredCap) {
                        refillTargets.set(fighterOutfitId, { ammoId: fighterOutfitId, desiredCap: cap });
                    }
                }
                continue;
            }
            const aIds = ammoOutfitIds(wd.ammoType);
            if (aIds.length === 0) continue;
            // Pick the FIRST ammo ID stocked at this hub for this weapon (prevents dual-ID double-buying)
            const stockedId = aIds.find(aid => isAmmoStockedAtHub(hub, aid));
            if (!stockedId) continue;
            // Realistic fire-rate-scaled cap: fast chainguns/wraithii up to 400 rounds, missiles/torps up to 80
            const desiredCap = (wd.reload || 500) < 200 ? 400 : 80;
            const prev = refillTargets.get(stockedId);
            if (!prev || desiredCap > prev.desiredCap) {
                refillTargets.set(stockedId, { ammoId: stockedId, desiredCap });
            }
        }
    }
    if (refillTargets.size === 0) return 0;

    let remFreeMass = computeShipCapacityState(curShip, botState.ownedOutfits, gameData, botState.soldStockOutfits).netFreeMass;

    // Spend at most 25% of liquid credits on ammo/fighter refills so bots preserve ship-upgrade savings
    let ammoBudget = Math.floor(botState.gatheredCredits * 0.25);
    let boughtTotal = 0;

    for (const { ammoId, desiredCap } of refillTargets.values()) {
        const ammoOutfit = gameData.data.Outfit.getCached?.(ammoId);
        if (!ammoOutfit || !sameResourceId(ammoOutfit.id, ammoId) || !(ammoOutfit.price > 0)) continue;
        const stockCnt = curShip.outfits?.[ammoId] ?? 0;
        const ownedCnt = botState.ownedOutfits?.[ammoId] ?? 0;
        const heldNow = botState.ammoOverrides && Object.prototype.hasOwnProperty.call(botState.ammoOverrides, ammoId)
            ? Math.max(0, Math.floor(botState.ammoOverrides[ammoId]!))
            : (stockCnt + ownedCnt);
        const maxAllowed = Math.max(1, ammoOutfit.max || 1);
        const cap = Math.min(maxAllowed, desiredCap);
        const need = Math.max(0, cap - heldNow);
        if (need <= 0) continue;
        const massPerUnit = Math.max(0, ammoOutfit.physics.freeMass ?? 0);
        let canBuy = Math.min(need, Math.floor(ammoBudget / ammoOutfit.price));
        if (massPerUnit > 0) {
            canBuy = Math.min(canBuy, Math.floor(remFreeMass / massPerUnit));
        }
        if (canBuy <= 0) continue;
        const totalCost = canBuy * ammoOutfit.price;
        botState.gatheredCredits -= totalCost;
        ammoBudget -= totalCost;
        remFreeMass -= canBuy * massPerUnit;
        const nextOwned = { ...(botState.ownedOutfits ?? {}) };
        nextOwned[ammoId] = (nextOwned[ammoId] ?? 0) + canBuy;
        botState.ownedOutfits = nextOwned;
        if (botState.ammoOverrides) {
            botState.ammoOverrides = {
                ...botState.ammoOverrides,
                [ammoId]: heldNow + canBuy,
            };
        }
        boughtTotal += canBuy;
    }
    return boughtTotal;
}

export function buyBotUpgradesWithUnifiedShopper(params: {
    botState: ConquestBotState;
    tiers: readonly string[];
    gameData: GameDataInterface;
    systemId: string;
    botId: string;
    selfShipData: ShipData | undefined;
    selfProfile: ShipCombatProfile;
    cargoCap: number;
    planet?: ConquestSystemPlanet;
    isMega?: boolean;
    maxPurchases?: number;
    matchTimeRemainingNorm?: number;
    creditsPerMinNorm?: number;
    weights: UnifiedFfaRuntime;
    telemetry?: ConquestTelemetryHook;
}): { hullUpgraded: boolean; outfitsBought: number } {
    const {
        botState,
        tiers,
        gameData,
        systemId,
        botId,
        selfProfile,
        cargoCap,
        planet,
        isMega = false,
        maxPurchases = 4,
        matchTimeRemainingNorm,
        creditsPerMinNorm,
        weights,
        telemetry,
    } = params;
    const cache = getOrCreateUnifiedBotCache(botId);
    let hullUpgraded = false;
    let outfitsBought = 0;
    let sellsThisDock = 0;
    let maxIter = maxPurchases;
    const boughtThisDock = new Set<string>();
    const soldThisDock = new Set<string>();
    const useMegaHubShop = Boolean(isMega && planet && getMegaHubSpec(planet.id));

    for (let iter = 0; iter < maxIter; iter++) {
        const curShip = resolveBotShipData(
            gameData,
            botState.factionGovt,
            botState.tier,
            botState.archetype,
            botState.shipId,
        );
        const curProfile = evaluateShipCombatProfile({
            shipId: curShip?.id,
            botTier: botState.tier,
            shipData: curShip,
            ownedOutfits: botState.ownedOutfits,
            soldStockOutfits: botState.soldStockOutfits,
            gameData,
        });

        let canUpgradeHull = false;
        let nextHullCost = Infinity;
        let nextShip: ShipData | undefined;
        let candidateShips: UnifiedShopShipCandidate[] | undefined;
        let availableOutfits: Array<{ outfit: OutfitData; ownedCount: number; needsOffHubAmmo?: boolean }>;
        let sellCandidates: UnifiedShopSellCandidate[] | undefined;
        let curFreeMass = curShip?.physics.freeMass ?? 25;
        let curFreeMounts = 2;

        if (useMegaHubShop && planet) {
            candidateShips = hullUpgraded
                ? []
                : (discoverMegaHubShipCandidates(
                    gameData,
                    planet.id,
                    curShip,
                    botState.ownedOutfits,
                    botState.gatheredCredits,
                    botId,
                ) ?? []);
            canUpgradeHull = candidateShips.length > 0;
            if (candidateShips.length > 0) {
                nextShip = candidateShips[0]!.ship;
                nextHullCost = candidateShips[0]!.netCost;
            } else {
                nextHullCost = estimateNextMegaHubShipNetCost(gameData, curShip, botState.ownedOutfits, botId);
            }
            const hubOut = discoverMegaHubOutfits(
                gameData,
                planet.id,
                curShip,
                botState.ownedOutfits,
                botState.gatheredCredits,
                botState.soldStockOutfits,
                soldThisDock,
                botId,
            );
            availableOutfits = hubOut ? hubOut.outfits : discoverShopOutfits(gameData, botState.ownedOutfits);
            if (hubOut) {
                curFreeMass = hubOut.freeMass;
                curFreeMounts = hubOut.freeGuns + hubOut.freeTurrets;
                if (weights.isV13 && sellsThisDock < 3) {
                    sellCandidates = discoverMegaHubSellCandidates(
                        gameData,
                        planet.id,
                        curShip,
                        botState.ownedOutfits,
                        botState.soldStockOutfits,
                        boughtThisDock,
                        { netFreeMass: hubOut.freeMass, freeGuns: hubOut.freeGuns, freeTurrets: hubOut.freeTurrets },
                    );
                }
            }
        } else {
            canUpgradeHull = botState.tier + 1 < tiers.length;
            nextHullCost = canUpgradeHull ? upgradeCostForTier(botState.tier) : Infinity;
            nextShip = canUpgradeHull
                ? resolveBotShipData(gameData, botState.factionGovt, botState.tier + 1, botState.archetype)
                : undefined;
            availableOutfits = discoverShopOutfits(gameData, botState.ownedOutfits);
        }

        const v13State: UnifiedShopV13State | undefined = weights.isV13
            ? {
                curIsUnarmed: curProfile.estimatedDps <= 0,
                curNetFreeMass: curFreeMass,
                curFreeMounts,
                curHubFactionCode: planet ? hubFactionCodeForPlanet(planet.id) : 0,
            }
            : undefined;

        const ctx: ShopCandidateContext = {
            tier: botState.tier,
            credits: botState.gatheredCredits,
            nextHullCost: Number.isFinite(nextHullCost) ? Math.max(1_000, nextHullCost) : Infinity,
            curMaxHp: Math.max(50, curProfile.maxHp || selfProfile.maxHp),
            curDps: Math.max(10, curProfile.estimatedDps || selfProfile.estimatedDps),
            curSpeed: Math.max(100, curProfile.speed || selfProfile.speed),
            curTurnRate: curShip?.physics.turnRate ?? 2.6,
            curCargoCap: Math.max(10, curShip?.cargoCapacity ?? cargoCap),
            matchTimeRemainingNorm,
            creditsPerMinNorm,
        };

        const choice = chooseUnifiedDockPurchase({
            ctx,
            canUpgradeHull,
            nextShip,
            candidateShips,
            curFreeMass,
            availableOutfits,
            sellCandidates,
            v13State,
            gameData,
            gruHidden: cache.gruHidden,
            weights,
            botId,
        });

        if (choice.kind === 'save') {
            break;
        }
        if (choice.kind === 'sell') {
            const oid = choice.outfit.id;
            const ownedCnt = botState.ownedOutfits?.[oid] ?? 0;
            if (ownedCnt > 0 && botState.ownedOutfits) {
                const nextOwned = { ...botState.ownedOutfits };
                if (ownedCnt > 1) nextOwned[oid] = ownedCnt - 1;
                else delete nextOwned[oid];
                botState.ownedOutfits = Object.keys(nextOwned).length > 0 ? nextOwned : undefined;
            } else {
                const nextSold = { ...(botState.soldStockOutfits ?? {}) };
                nextSold[oid] = (nextSold[oid] ?? 0) + 1;
                botState.soldStockOutfits = nextSold;
            }
            botState.gatheredCredits += choice.refund;
            soldThisDock.add(oid);
            sellsThisDock++;
            continue;
        }
        if (choice.kind === 'hull') {
            if (useMegaHubShop && choice.ship) {
                const netCost = Math.max(0, choice.netCost ?? 0);
                if (botState.gatheredCredits >= netCost) {
                    const fromTier = botState.tier;
                    botState.gatheredCredits -= netCost;
                    botState.shipId = choice.ship.id;
                    botState.tier = estimateHullCombatTier(choice.ship.id, botState.tier);
                    // Preserve permanent Vell-os attunement licenses across hull swaps (matches human rule)
                    const preserved: Record<string, number> = {};
                    if (botState.ownedOutfits) {
                        for (const [k, v] of Object.entries(botState.ownedOutfits)) {
                            if (isVellosPersistentLicenseId(k) && v > 0) preserved[k] = v;
                        }
                    }
                    if (choice.ship.id === 'nova:175') {
                        preserved['nova:224'] = Math.max(preserved['nova:224'] ?? 0, 1);
                        preserved['nova:336'] = Math.max(preserved['nova:336'] ?? 0, 1);
                        preserved['nova:226'] = Math.max(preserved['nova:226'] ?? 0, 3);
                    }
                    botState.ownedOutfits = Object.keys(preserved).length > 0 ? preserved : undefined;
                    botState.soldStockOutfits = undefined;
                    botState.ammoOverrides = undefined;
                    hullUpgraded = true;
                    telemetry?.onHullUpgraded?.(
                        systemId,
                        botId,
                        fromTier,
                        botState.tier,
                        choice.ship.id,
                    );
                    continue;
                }
            } else if (canUpgradeHull && botState.gatheredCredits >= nextHullCost) {
                const fromTier = botState.tier;
                botState.gatheredCredits -= nextHullCost;
                botState.tier += 1;
                botState.shipId = nextShip?.id ?? tiers[botState.tier];
                botState.soldStockOutfits = undefined;
                botState.ammoOverrides = undefined;
                hullUpgraded = true;
                telemetry?.onHullUpgraded?.(
                    systemId,
                    botId,
                    fromTier,
                    botState.tier,
                    nextShip?.id ?? tiers[botState.tier] ?? 'nova:128',
                );
                continue;
            }
        }
        if (choice.kind === 'outfit') {
            const price = Math.max(1, effectiveArenaOutfitPrice(choice.outfit, true) || 25_000);
            if (botState.gatheredCredits >= price) {
                botState.gatheredCredits -= price;
                const nextOwned = { ...(botState.ownedOutfits ?? {}) };
                nextOwned[choice.outfit.id] = (nextOwned[choice.outfit.id] ?? 0) + 1;
                if (choice.outfit.id === VELLOS_CREATE_DART_ID) {
                    nextOwned[VELLOS_DART_AMMO_OUTFIT_ID] = Math.max(
                        nextOwned[VELLOS_DART_AMMO_OUTFIT_ID] ?? 0,
                        VELLOS_CREATE_DART_INITIAL_CHARGES,
                    );
                }
                botState.ownedOutfits = nextOwned;
                boughtThisDock.add(choice.outfit.id);
                outfitsBought++;
                // Unlocking a Vell-os attunement license on Earth makes the Dart/Arrow/Javelin
                // immediately free to manifest on the very next click in this same dock.
                if (isVellosPersistentLicenseId(choice.outfit.id)) {
                    hullUpgraded = false;
                    maxIter = Math.min(maxIter + 1, maxPurchases + 2);
                }
                telemetry?.onOutfitPurchased?.(systemId, botId, choice.outfit.id, price);
                continue;
            }
        }
        break;
    }

    // Fair mirror of human Outfitter "Refill Ammo" button for installed missile launchers & fighter bays
    if (useMegaHubShop && planet) {
        const finalShip = resolveBotShipData(
            gameData,
            botState.factionGovt,
            botState.tier,
            botState.archetype,
            botState.shipId,
        );
        refillBotOwnedWeaponAmmo({
            botState,
            curShip: finalShip,
            planet,
            gameData,
            isMega,
        });
    }

    return { hullUpgraded, outfitsBought };
}

/**
 * Real-retail Sol Mega-System shopping for Heuristic (and legacy 3-brain) bots:
 * enforces exact human & Unified-RL economy parity (80% hull trade-in, real retail
 * ship & outfit prices, mass/hardpoint limits, Escape Pod insurance, Vell-os
 * attunement licenses + same-dock manifestation, and hub-specific ammo refills).
 */
export function buyBotUpgradesAtMegaHubHeuristic(params: {
    botState: ConquestBotState;
    gameData: GameDataInterface;
    systemId: string;
    botId: string;
    planet: ConquestSystemPlanet;
    isMega: boolean;
    maxPurchases?: number;
    telemetry?: ConquestTelemetryHook;
}): { hullUpgraded: boolean; outfitsBought: number } {
    const {
        botState,
        gameData,
        systemId,
        botId,
        planet,
        isMega,
        maxPurchases = 4,
        telemetry,
    } = params;
    let hullUpgraded = false;
    let outfitsBought = 0;
    let maxIter = maxPurchases;
    const boughtThisDock = new Set<string>();

    for (let iter = 0; iter < maxIter; iter++) {
        const curShip = resolveBotShipData(
            gameData,
            botState.factionGovt,
            botState.tier,
            botState.archetype,
            botState.shipId,
        );
        const curCost = curShip?.cost ?? 10_000;
        const curTier = curShip ? estimateHullCombatTier(curShip.id, botState.tier) : botState.tier;
        const isVellos = isVellosBotHull(curShip?.id);

        const candidates = hullUpgraded
            ? []
            : (discoverMegaHubShipCandidates(
                gameData,
                planet.id,
                curShip,
                botState.ownedOutfits,
                botState.gatheredCredits,
                botId,
            ) ?? []);

        const hubOut = discoverMegaHubOutfits(
            gameData,
            planet.id,
            curShip,
            botState.ownedOutfits,
            botState.gatheredCredits,
            botState.soldStockOutfits,
            undefined,
            botId,
        );

        // 1. On Tier 1+ non-Vell-os hulls, always insure with an Escape Pod first if available!
        if (curTier >= 1 && !isVellos && (botState.ownedOutfits?.['nova:188'] ?? 0) === 0 && hubOut) {
            const podEntry = hubOut.outfits.find(o => o.outfit.id === 'nova:188' || o.outfit.isEscapePod);
            if (podEntry && botState.gatheredCredits >= podEntry.outfit.price) {
                const price = Math.max(1, podEntry.outfit.price);
                botState.gatheredCredits -= price;
                const nextOwned = { ...(botState.ownedOutfits ?? {}) };
                nextOwned[podEntry.outfit.id] = (nextOwned[podEntry.outfit.id] ?? 0) + 1;
                botState.ownedOutfits = nextOwned;
                boughtThisDock.add(podEntry.outfit.id);
                outfitsBought++;
                telemetry?.onOutfitPurchased?.(systemId, botId, podEntry.outfit.id, price);
                continue;
            }
        }

        // 2. Buy strongest affordable armed real-retail hull upgrade at this Sol hub!
        const bestShip = candidates[0];
        if (bestShip && botState.gatheredCredits >= bestShip.netCost) {
            const meaningfulStep = curTier === 0
                || bestShip.tier > curTier
                || bestShip.ship.cost >= curCost * 1.25;
            if (meaningfulStep) {
                const fromTier = botState.tier;
                botState.gatheredCredits -= bestShip.netCost;
                botState.shipId = bestShip.ship.id;
                botState.tier = estimateHullCombatTier(bestShip.ship.id, botState.tier);
                const preserved: Record<string, number> = {};
                if (botState.ownedOutfits) {
                    for (const [k, v] of Object.entries(botState.ownedOutfits)) {
                        if (isVellosPersistentLicenseId(k) && v > 0) preserved[k] = v;
                    }
                }
                if (bestShip.ship.id === 'nova:175') {
                    preserved['nova:224'] = Math.max(preserved['nova:224'] ?? 0, 1);
                    preserved['nova:336'] = Math.max(preserved['nova:336'] ?? 0, 1);
                    preserved['nova:226'] = Math.max(preserved['nova:226'] ?? 0, 3);
                }
                botState.ownedOutfits = Object.keys(preserved).length > 0 ? preserved : undefined;
                botState.soldStockOutfits = undefined;
                botState.ammoOverrides = undefined;
                hullUpgraded = true;
                telemetry?.onHullUpgraded?.(
                    systemId,
                    botId,
                    fromTier,
                    botState.tier,
                    bestShip.ship.id,
                );
                continue;
            }
        }

        // 3. Tier 0 Shuttles save to upgrade out of the Shuttle instead of buying stripped junk outfits.
        if (curTier === 0 || !hubOut || hubOut.outfits.length === 0) {
            break;
        }

        // 4. Smart real-retail outfit selection: prioritize Vell-os licenses, Cloaks, Conquest gear,
        //    and hub weapons/defenses while saving toward higher-tier warships.
        const nextHullCost = estimateNextMegaHubShipNetCost(gameData, curShip, botState.ownedOutfits, botId);
        const saveFrac = botState.personality === 'upgrader' ? 0.52 : 0.68;
        const savingForHull = Number.isFinite(nextHullCost)
            && botState.gatheredCredits >= nextHullCost * saveFrac;
        let ownedNonPod = 0;
        for (const [oid, cnt] of Object.entries(botState.ownedOutfits ?? {})) {
            if (cnt > 0 && oid !== 'nova:188' && !isVellosPersistentLicenseId(oid)) {
                ownedNonPod += cnt;
            }
        }
        const maxDesiredOutfits = Math.min(10, 2 + curTier * 2);

        let pickedOutfit: OutfitData | undefined;
        for (let i = 0; i < hubOut.outfits.length; i++) {
            const entry = hubOut.outfits[i]!;
            const od = entry.outfit;
            if (boughtThisDock.has(od.id) && !od.weapons) continue;
            const isVellosLic = isVellosPersistentLicenseId(od.id);
            const isPrioritySpecial = isVellosLic
                || isCloakOutfitData(od)
                || od.isEscapePod
                || od.id === 'nova:188'
                || (curTier <= 3 && od.id === 'conquest:mining_tractor');
            if (isPrioritySpecial) {
                pickedOutfit = od;
                break;
            }
            if (ownedNonPod >= maxDesiredOutfits) continue;
            if (savingForHull && effectiveArenaOutfitPrice(od, true) > botState.gatheredCredits * 0.28) continue;
            const hasWeapon = Boolean(od.weapons && Object.keys(od.weapons).length > 0);
            if (!hasWeapon && entry.ownedCount >= 2) continue;
            pickedOutfit = od;
            break;
        }

        const pickedPrice = pickedOutfit ? Math.max(1, effectiveArenaOutfitPrice(pickedOutfit, true)) : 0;
        if (!pickedOutfit || botState.gatheredCredits < pickedPrice) {
            break;
        }
        const price = pickedPrice;
        botState.gatheredCredits -= price;
        const nextOwned = { ...(botState.ownedOutfits ?? {}) };
        nextOwned[pickedOutfit.id] = (nextOwned[pickedOutfit.id] ?? 0) + 1;
        if (pickedOutfit.id === VELLOS_CREATE_DART_ID) {
            nextOwned[VELLOS_DART_AMMO_OUTFIT_ID] = Math.max(
                nextOwned[VELLOS_DART_AMMO_OUTFIT_ID] ?? 0,
                VELLOS_CREATE_DART_INITIAL_CHARGES,
            );
        }
        botState.ownedOutfits = nextOwned;
        boughtThisDock.add(pickedOutfit.id);
        outfitsBought++;
        if (isVellosPersistentLicenseId(pickedOutfit.id)) {
            hullUpgraded = false;
            maxIter = Math.min(maxIter + 1, maxPurchases + 2);
        }
        telemetry?.onOutfitPurchased?.(systemId, botId, pickedOutfit.id, price);
    }

    const finalShip = resolveBotShipData(
        gameData,
        botState.factionGovt,
        botState.tier,
        botState.archetype,
        botState.shipId,
    );
    refillBotOwnedWeaponAmmo({
        botState,
        curShip: finalShip,
        planet,
        gameData,
        isMega,
    });

    return { hullUpgraded, outfitsBought };
}

const SCRATCH_U_GRU_BEFORE = new Float32Array(UNIFIED_MAX_GRU_H);

export function stepUnifiedBrainControl(params: {
    botEntity: Entity;
    botUuid: string;
    botKey: string;
    botState: ConquestBotState;
    brain: ConquestBotBrain;
    movement: MovementState;
    physics: MovementPhysics | undefined;
    weapons: WeaponsState | undefined;
    selfOutfits: OutfitsState | undefined;
    selfProfile: ShipCombatProfile;
    selfShield: { current: number; max: number } | undefined;
    selfArmor: { current: number; max: number } | undefined;
    targetComp: { target?: string };
    tactical: BotTacticalCache;
    projectiles: ConquestProjectilesRows;
    asteroids: ConquestAsteroidsRows;
    ores: ConquestOresRows;
    systemPlanets: readonly ConquestSystemPlanet[];
    cargoCap: number;
    carriedTons: number;
    estimatedCargoCredits: number;
    nextHullCost: number;
    minOutfitCost: number;
    ffaRankNorm: number;
    nowMs: number;
    marketMultiplierForPlanet?: (planetId: string, commodity: string) => number;
    veinReserves?: PlanetaryVeinReserveState;
    selfShipData?: ShipData;
    entities: EntityMap;
    gameData: GameDataInterface;
    weights: UnifiedFfaRuntime;
    tickFlat?: UnifiedTickFlatArrays;
    ensureShipSummaries: () => void;
}): {
    wantLandOrHarvest: boolean;
    bestMarketPlanet: ConquestSystemPlanet | undefined;
    bestSafePlanet: ConquestSystemPlanet | undefined;
    nearestHarvestPlanet: ConquestSystemPlanet | undefined;
} {
    const cache = getOrCreateUnifiedBotCache(params.botKey);
    const stagger = (fnv1a32(params.botUuid) % 3) * 16;
    const due = cache.lastEvalMs === -Infinity
        || params.nowMs < cache.lastEvalMs
        || (params.nowMs - cache.lastEvalMs) >= MINER_EVAL_INTERVAL_MS;

    let bestMarketPlanet: ConquestSystemPlanet | undefined;
    let bestSafePlanet: ConquestSystemPlanet | undefined;
    let nearestHarvestPlanet: ConquestSystemPlanet | undefined;

    if (due) {
        params.ensureShipSummaries();
        const shR = params.selfShield && params.selfShield.max > 0
            ? params.selfShield.current / params.selfShield.max
            : 1;
        const arR = params.selfArmor && params.selfArmor.max > 0
            ? params.selfArmor.current / params.selfArmor.max
            : 1;

        const packed = packUnifiedFfaObservation({
            botEntity: params.botEntity,
            botUuid: params.botUuid,
            botState: params.botState,
            brain: params.brain,
            movement: params.movement,
            physics: params.physics,
            weapons: params.weapons,
            outfits: params.selfOutfits,
            selfProfile: params.selfProfile,
            selfShieldRatio: shR,
            selfArmorRatio: arR,
            cargoCap: params.cargoCap,
            carriedTons: params.carriedTons,
            estimatedCargoCredits: params.estimatedCargoCredits,
            nextHullCost: params.nextHullCost,
            minOutfitCost: params.minOutfitCost,
            nowMs: params.nowMs,
            ffaRankNorm: params.ffaRankNorm,
            hostileShips: tacticalShipScratch,
            projectiles: params.projectiles,
            asteroids: params.asteroids,
            ores: params.ores,
            systemPlanets: params.systemPlanets,
            planetDangerMap: params.tactical.planetDangerMap,
            marketMultiplierForPlanet: params.marketMultiplierForPlanet,
            dyingHazards: dyingShipHazardsScratch,
            currentTargetUuid: params.targetComp.target,
            useTargetUuidLead: params.weights.hasTargetPointer,
            obsDim: params.weights.obsDim,
            veinReserves: params.veinReserves,
            selfShipData: params.selfShipData,
            entities: params.entities,
            gameData: params.gameData,
            tickFlat: params.tickFlat,
            out: cache.lastObs,
        });
        cache.hasObs = true;
        bestMarketPlanet = packed.bestMarketPlanet;
        bestSafePlanet = packed.bestSafePlanet;
        nearestHarvestPlanet = packed.nearestHarvestPlanet;

        const hook = getUnifiedBrainHook();
        if (hook?.onFlightDecision) {
            SCRATCH_U_GRU_BEFORE.set(cache.gruHidden);
        }
        const reselectIntent = cache.lastIntentMs === -Infinity
            || params.nowMs < cache.lastIntentMs
            || (params.nowMs - cache.lastIntentMs) >= MACRO_EVAL_INTERVAL_MS;
        const chosenIntent = evalUnifiedFlightPolicy(
            cache.lastObs,
            cache.actions,
            params.weights,
            cache.gruHidden,
            {
                currentIntent: cache.intent,
                reselect: reselectIntent,
                selectIntent: hook?.onSelectIntent
                    ? (logits) => hook.onSelectIntent!(params.botKey, logits)
                    : undefined,
                selectTarget: hook?.onSelectTarget
                    ? (tgtLogits, validShipCnt) => hook.onSelectTarget!(params.botKey, tgtLogits, validShipCnt)
                    : undefined,
            },
        );
        if (chosenIntent >= 0) {
            cache.intent = chosenIntent;
            if (reselectIntent) {
                cache.lastIntentMs = params.nowMs;
            }
        }
        if (hook?.onFlightDecision) {
            let obsForHook = cache.lastObs;
            if (hook.recordFullObs344 && params.weights.obsDim !== UNIFIED_V12_OBS_DIM && params.weights.obsDim !== UNIFIED_OBS_DIM) {
                packUnifiedFfaObservation({
                    botEntity: params.botEntity,
                    botUuid: params.botUuid,
                    botState: params.botState,
                    brain: params.brain,
                    movement: params.movement,
                    physics: params.physics,
                    weapons: params.weapons,
                    outfits: params.selfOutfits,
                    selfProfile: params.selfProfile,
                    selfShieldRatio: shR,
                    selfArmorRatio: arR,
                    cargoCap: params.cargoCap,
                    carriedTons: params.carriedTons,
                    estimatedCargoCredits: params.estimatedCargoCredits,
                    nextHullCost: params.nextHullCost,
                    minOutfitCost: params.minOutfitCost,
                    nowMs: params.nowMs,
                    ffaRankNorm: params.ffaRankNorm,
                    hostileShips: tacticalShipScratch,
                    projectiles: params.projectiles,
                    asteroids: params.asteroids,
                    ores: params.ores,
                    systemPlanets: params.systemPlanets,
                    planetDangerMap: params.tactical.planetDangerMap,
                    marketMultiplierForPlanet: params.marketMultiplierForPlanet,
                    dyingHazards: dyingShipHazardsScratch,
                    currentTargetUuid: params.targetComp.target,
                    useTargetUuidLead: params.weights.hasTargetPointer,
                    obsDim: UNIFIED_OBS_DIM,
                    veinReserves: params.veinReserves,
                    selfShipData: params.selfShipData,
                    entities: params.entities,
                    gameData: params.gameData,
                    out: SCRATCH_UNIFIED_OBS,
                });
                obsForHook = SCRATCH_UNIFIED_OBS;
            }
            hook.onFlightDecision(
                params.botKey,
                obsForHook,
                SCRATCH_U_GRU_BEFORE,
                SCRATCH_U_RAW_LOGITS,
                cache.actions,
                cache.intent,
                reselectIntent,
                SCRATCH_U_INTENT_LOGITS,
                scratchSelectedTargetSlot,
                scratchValidTargetShipCount,
            );
        }

        // Learned 4-ship target selection (v14 TargetPointerHead or v13 Ship Attention Head 1; NEVER locks safeOrbit/spawnProtected!)
        const explicitNoShipTarget = params.weights.hasTargetPointer && scratchSelectedTargetSlot === UNIFIED_MAX_SHIPS;
        const learnedTargetValid = scratchSelectedShipIdx >= 0
            && scratchSelectedShipIdx < packed.shipCount
            && packed.shipInvuln[scratchSelectedShipIdx] === 0;
        const learnedTargetUuid = learnedTargetValid ? packed.shipUuids[scratchSelectedShipIdx] : undefined;
        let targetIsCombatShip = false;
        if (learnedTargetUuid) {
            params.targetComp.target = learnedTargetUuid;
            targetIsCombatShip = true;
        } else if (!explicitNoShipTarget && packed.nearestHostileUuid) {
            params.targetComp.target = packed.nearestHostileUuid;
            targetIsCombatShip = true;
        } else if (packed.nearestAstUuid) {
            params.targetComp.target = packed.nearestAstUuid;
        } else if (params.targetComp.target !== undefined) {
            params.targetComp.target = undefined;
        }
        cache.targetIsCombatShip = targetIsCombatShip;

        cache.lastEvalMs = cache.lastEvalMs === -Infinity ? params.nowMs - stagger : params.nowMs;
    }

    const { wantLandOrHarvest } = applyUnifiedFlightActionToShip(
        params.movement,
        params.physics,
        params.weapons,
        params.gameData,
        cache.actions.subarray(0, params.weights.flightActDim),
        params.targetComp.target,
        params.botEntity,
        params.nowMs,
        cache.targetIsCombatShip,
    );

    return {
        wantLandOrHarvest,
        bestMarketPlanet,
        bestSafePlanet,
        nearestHarvestPlanet,
    };
}

export interface RlMacroStepParams {
    botEntity: Entity;
    botUuid: string;
    botState: ConquestBotState;
    brain: ConquestBotBrain;
    movement: MovementState;
    tactical: BotTacticalCache;
    selfProfile: ShipCombatProfile;
    selfShield: { current: number; max: number } | undefined;
    selfArmor: { current: number; max: number } | undefined;
    selfOutfits: OutfitsState | undefined;
    asteroids: ConquestAsteroidsRows;
    ores: ConquestOresRows;
    systemPlanets: readonly ConquestSystemPlanet[];
    cargoCap: number;
    carriedTons: number;
    estimatedCargoCredits: number;
    minUpgradeCost: number;
    nowMs: number;
    targetComp: { target?: string };
    weapons: WeaponsState | undefined;
    systemId: string;
    botIdForTelemetry: string;
    macroWeights?: MacroPolicyRuntime;
    telemetry?: ConquestTelemetryHook;
    marketMultiplierForPlanet?: (planetId: string, commodity: string) => number;
    switchBotMode: (
        state: ConquestBotState,
        mode: ConquestBotMode,
        clearSquad?: boolean,
        brain?: ConquestBotBrain,
    ) => void;
    clearHarvestBeam: () => void;
    enterRetreat: (reason: string) => void;
    ensureShipSummaries: () => void;
}

function sellableCargoAtPlanet(
    botState: ConquestBotState,
    planetId: string,
    isStation: boolean,
    marketMultiplierForPlanet?: (planetId: string, commodity: string) => number,
): { tons: number; value: number; avgMult: number } {
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) return { tons: 0, value: 0, avgMult: 1 };
    let tons = 0;
    let value = 0;
    let weightedMult = 0;
    const stationBonus = isStation ? 1.25 : 1;
    for (let i = 0; i < cargo.length; i++) {
        const entry = cargo[i]!;
        const t = Math.max(0, Math.floor(entry.tons));
        if (t <= 0) continue;
        if (!entry.originPlanetId || !sameResourceId(entry.originPlanetId, planetId)) {
            const mult = marketMultiplierForPlanet
                ? marketMultiplierForPlanet(planetId, entry.commodity)
                : 1;
            tons += t;
            weightedMult += t * mult;
            value += t * conquestCargoUnitPrice(entry.commodity) * mult * stationBonus;
        }
    }
    return { tons, value, avgMult: tons > 0 ? weightedMult / tons : 1 };
}

/**
 * Evaluates Head A (Macro-Strategist MLP) at 2 Hz staggered for `ffa_mega` RL bots.
 * Allows the RL policy to decide when to mine safe vs. rich inner-ring rocks,
 * scoop floating loot, orbit-harvest, dock/trade/upgrade, attack a weak/defeatable
 * target, or retreat to a safe planet!
 */
export function stepRlMacroDecision(params: RlMacroStepParams): boolean {
    const {
        botEntity,
        botUuid,
        botState,
        brain,
        movement,
        tactical,
        selfProfile,
        selfShield,
        selfArmor,
        selfOutfits,
        asteroids,
        ores,
        systemPlanets,
        cargoCap,
        carriedTons,
        estimatedCargoCredits,
        minUpgradeCost,
        nowMs,
        targetComp,
        weapons,
        systemId,
        botIdForTelemetry,
        telemetry,
        switchBotMode,
        clearHarvestBeam,
        enterRetreat,
        ensureShipSummaries,
    } = params;

    const cache = getOrCreateMacroCache(botEntity);
    const stagger = (fnv1a32(botUuid) % 8) * 60;
    const due = cache.lastEvalMs === -Infinity
        || nowMs < cache.lastEvalMs
        || (nowMs - cache.lastEvalMs) >= MACRO_EVAL_INTERVAL_MS;
    if (!due) {
        return true;
    }

    ensureShipSummaries();
    const posX = movement.position.x;
    const posY = movement.position.y;
    const selfRating = Math.max(1, selfProfile.combatRating);
    const nextCost = Number.isFinite(minUpgradeCost) ? Math.max(1_000, minUpgradeCost) : 45_000;

    // Scan combat opportunities directly from tacticalShipScratch so RL learns
    // its own engagement judgment (not restricted to hardcoded thresholds!).
    let bestOppUuid: string | undefined;
    let bestOppRating = 0;
    let bestOppHpRatio = 1;
    let bestOppDist = 1_800;
    let bestOppValue = 0;
    let bestOppUtil = -Infinity;

    for (let i = 0; i < tacticalShipScratch.length; i++) {
        const cand = tacticalShipScratch[i]!;
        if (cand.uuid === botUuid || cand.ownerUuid === botUuid) continue;
        // Never pick spawn-protected or safe-orbit sheltered Shuttles (avoids mode thrashing with tactical_ai).
        if (
            (cand.spawnProtected && selfProfile.tier >= 2)
            || (cand.safeOrbit && (cand.spawnProtected || cand.tier === 0))
        ) {
            continue;
        }
        const dx = wrappedDelta(posX, cand.x);
        const dy = wrappedDelta(posY, cand.y);
        const dSq = dx * dx + dy * dy;
        if (dSq > 1_650 * 1_650) continue;
        const d = Math.sqrt(dSq);
        if (cand.isDisabled) {
            // Only finish disabled hulks if Tier 1+, within finish range, reachable tier, and not poaching safe orbit.
            if (
                selfProfile.tier < 1
                || cand.tier > selfProfile.tier + 2
                || (cand.safeOrbit && cand.uuid !== targetComp.target)
                || d > 750
            ) {
                continue;
            }
        }
        const effectiveRating = cand.isDisabled
            ? Math.max(1, selfRating * 0.2)
            : cand.combatRating;
        const ratio = selfRating / Math.max(1, effectiveRating);
        const estCost = 20_000 + cand.tier * 35_000 + cand.tier * cand.tier * 18_000;
        const bounty = Math.max(4_500, estCost * 0.35);
        const missingHp = 1 - cand.hpRatio;
        const util = Math.log2(Math.max(0.1, ratio)) * 2.5
            + missingHp * 2.0
            + missingHp * missingHp * 2.5
            - d / 900
            + bounty / 80_000;
        if (util > bestOppUtil) {
            bestOppUtil = util;
            bestOppUuid = cand.uuid;
            bestOppRating = cand.isDisabled ? 0 : cand.combatRating;
            bestOppHpRatio = cand.hpRatio;
            bestOppDist = d;
            bestOppValue = bounty;
        }
    }

    // Nearest asteroid vs. richest inner/mid-ring asteroid vs. streaking comet
    let nearRockDist = 2_500;
    let richRockDist = 3_000;
    let nearestCometDist = 5_000;
    let bestRichScore = -Infinity;
    for (let i = 0; i < asteroids.length; i++) {
        const [, rockMov, rockAst] = asteroids[i]!;
        const d = Math.sqrt(wrappedDistSq(posX, posY, rockMov.position.x, rockMov.position.y));
        if (d < nearRockDist) nearRockDist = d;
        if (rockAst.isComet && d < nearestCometDist) nearestCometDist = d;
        const rOrig = Math.hypot(rockMov.position.x, rockMov.position.y);
        const ring = megaSystemBeltRingForRadius(rOrig);
        const ringW = rockAst.isComet ? 12 : rockAst.isSwarm ? 6 : ring === 'inner_rare' ? 6 : ring === 'mid_industrial' ? 2.5 : 1;
        const sc = ringW / (d + 300);
        if (sc > bestRichScore) {
            bestRichScore = sc;
            richRockDist = d;
        }
    }

    // Best floating ore
    let bestOreDist = 1_500;
    let bestOreWeight = 0;
    let bestOreSc = -Infinity;
    for (let i = 0; i < ores.length; i++) {
        const [, ore, oreMov] = ores[i]!;
        if (Math.floor(ore.tons) < 1) continue;
        if (ore.spawnedAt !== undefined && nowMs - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) continue;
        const d = Math.sqrt(wrappedDistSq(posX, posY, oreMov.position.x, oreMov.position.y));
        if (d > 1_200) continue;
        const rarity = ore.rarity ?? conquestCargoRarity(ore.commodity);
        const w = rarity === 'jackpot' ? 10 : rarity === 'rare' ? 5 : rarity === 'industrial' ? 2 : 1;
        const sc = w / (d + 100);
        if (sc > bestOreSc) {
            bestOreSc = sc;
            bestOreDist = d;
            bestOreWeight = w;
        }
    }

    // Safest valid planet distances & live market stats
    let safePlanetId: string | undefined;
    let safePlanetDist = 3_000;
    let sellableAtSafe = 0;
    let sellableValueAtSafe = 0;
    let bestSafeAvgMult = 1;
    let worstPortAvgMult = Infinity;
    let bestSafeIsStation = false;
    let harvestPlanetDist = 3_000;
    let bestSafeSc = -Infinity;
    let bestHarvSc = -Infinity;
    for (let p = 0; p < systemPlanets.length; p++) {
        const planet = systemPlanets[p]!;
        const d = Math.sqrt(wrappedDistSq(posX, posY, planet.position.x, planet.position.y));
        const danger = tactical.planetDangerMap?.get(planet.id) ?? 0;
        const sc = 2_000 / (d + 250) - (danger / selfRating) * 2.5;
        if (!planet.isStation && !planet.inhabited && sc > bestHarvSc) {
            bestHarvSc = sc;
            harvestPlanetDist = d;
        }
        if (!planet.canLand) continue;
        const sell = planet.inhabited
            ? sellableCargoAtPlanet(botState, planet.id, Boolean(planet.isStation), params.marketMultiplierForPlanet)
            : { tons: 0, value: 0, avgMult: 1 };
        if (sell.tons > 0 && sell.avgMult < worstPortAvgMult) worstPortAvgMult = sell.avgMult;
        if (carriedTons <= 0 || sell.tons > 0) {
            let landSc = sc;
            if (sell.tons > 0) {
                landSc += Math.min(4.0, sell.tons * 0.2);
                if (planet.isStation) landSc += 1.8;
                landSc += (sell.avgMult - 1) * 8.0;
            }
            if (landSc > bestSafeSc) {
                bestSafeSc = landSc;
                safePlanetId = planet.id;
                safePlanetDist = d;
                sellableAtSafe = sell.tons;
                sellableValueAtSafe = sell.value;
                bestSafeAvgMult = sell.avgMult;
                bestSafeIsStation = Boolean(planet.isStation);
            }
        }
    }
    if (!Number.isFinite(worstPortAvgMult)) worstPortAvgMult = bestSafeAvgMult;
    const hasUninhabitedHarvestSite = bestHarvSc !== -Infinity;

    const recentDps = computeRecentIncomingDps(brain, nowMs);
    const dogfightCache = getOrCreateDogfightCache(botEntity);
    const hasTractor = Boolean(
        (selfOutfits?.get('conquest:mining_tractor')?.count ?? 0) > 0
        || (botState.ownedOutfits?.['conquest:mining_tractor'] ?? 0) > 0,
    );
    let ownedOutfitCount = 0;
    if (botState.ownedOutfits) {
        for (const k in botState.ownedOutfits) {
            ownedOutfitCount += botState.ownedOutfits[k] ?? 0;
        }
    }

    const strongRating = Math.max(
        tactical.strongestImmediateThreatRating ?? 0,
        tactical.strongestThreatRating ?? 0,
    );
    const strongDist = Math.min(
        tactical.strongestImmediateThreatDist ?? 1_600,
        tactical.strongestThreatDist ?? 1_600,
    );
    const strongClosing = Boolean(
        tactical.strongestImmediateThreatClosing || tactical.strongestThreatClosing,
    );

    const effMacro = params.macroWeights ?? getMacroPolicyWeights();
    const isMacroV9 = effMacro?.modeObsDim === MACRO_MODE_V9_OBS_DIM;
    const obs = isMacroV9 ? SCRATCH_MACRO_V9_OBS : SCRATCH_MACRO_OBS;
    obs[0] = clamp(botState.tier / 7, 0, 1);
    obs[1] = clamp(Math.log2(selfRating / 30) / 5, 0, 1);
    obs[2] = clamp(selfShield && selfShield.max > 0 ? selfShield.current / selfShield.max : 1, 0, 1);
    obs[3] = clamp(selfArmor && selfArmor.max > 0 ? selfArmor.current / selfArmor.max : 1, 0, 1);
    obs[4] = clamp(cargoCap > 0 ? carriedTons / cargoCap : 0, 0, 1);
    obs[5] = clamp(estimatedCargoCredits / nextCost, 0, 2) * 0.5;
    obs[6] = clamp(botState.gatheredCredits / nextCost, 0, 2) * 0.5;
    obs[7] = clamp((botState.gatheredCredits + estimatedCargoCredits) / nextCost, 0, 2) * 0.5;
    obs[8] = clamp((recentDps / Math.max(10, selfProfile.effectiveHp)) * 5, 0, 1);
    obs[9] = botState.mode === 'attack' ? clamp(dogfightCache.disengageSignal, 0, 1) : 0;

    obs[10] = clamp(nearRockDist / 2_500, 0, 1);
    obs[11] = clamp(richRockDist / 3_000, 0, 1);
    obs[12] = bestOreWeight > 0 ? clamp(bestOreDist / 1_500, 0, 1) : 1;
    obs[13] = clamp(bestOreWeight / 10, 0, 1);
    obs[14] = clamp(safePlanetDist / 3_000, 0, 1);
    obs[15] = clamp(cargoCap > 0 ? sellableAtSafe / cargoCap : 0, 0, 1);
    obs[16] = clamp(harvestPlanetDist / 3_000, 0, 1);
    obs[17] = clamp(Math.hypot(posX, posY) / MEGA_SAFE_RADIUS, 0, 1);
    obs[18] = hasTractor ? 1 : 0;
    obs[19] = clamp(ownedOutfitCount / 6, 0, 1);

    obs[20] = bestOppUuid ? 1 : 0;
    obs[21] = bestOppUuid
        ? clamp(Math.log2(selfRating / Math.max(1, bestOppRating)) * 0.5, -1, 1)
        : 0;
    obs[22] = bestOppUuid ? clamp(bestOppHpRatio, 0, 1) : 1;
    obs[23] = bestOppUuid ? clamp(bestOppDist / 1_800, 0, 1) : 1;
    obs[24] = bestOppUuid ? clamp(bestOppValue / nextCost, 0, 1) : 0;
    obs[25] = strongRating > 0 ? 1 : 0;
    obs[26] = strongRating > 0
        ? clamp(Math.log2(strongRating / selfRating) * 0.5, -1, 1)
        : 0;
    obs[27] = strongRating > 0 ? clamp(strongDist / 1_600, 0, 1) : 1;
    obs[28] = strongClosing ? 1 : 0;

    obs[29] = botState.mode === 'attack' ? 1 : 0;
    obs[30] = botState.mode === 'retreat' ? 1 : 0;
    obs[31] = clamp(Math.max(0, nowMs - botState.lastModeSwitchAt) / 10_000, 0, 1);

    // Extended real-economy features (32..37)
    obs[32] = clamp(1 - (nowMs % 180_000) / 180_000, 0, 1); // matchTimeRemainingNorm
    obs[33] = clamp((botState.gatheredCredits + estimatedCargoCredits) / Math.max(15_000, nextCost * 2), 0, 1);
    obs[34] = clamp(sellableValueAtSafe / nextCost, 0, 1); // true commodity-priced sellable value!
    obs[35] = estimatedCargoCredits > sellableValueAtSafe
        ? clamp((estimatedCargoCredits - sellableValueAtSafe) / nextCost, 0, 1)
        : 0;
    obs[36] = hasUninhabitedHarvestSite ? clamp(1 - harvestPlanetDist / 3_500, 0, 1) : 0;
    obs[37] = recentDps > 0.5 ? 1 : 0;

    // v3 Trade-ROI, Upgrade-Readiness & Proactive-Haul features (38..43)
    if (obs.length >= 44) {
        const sellVal = sellableValueAtSafe;
        const travelSec = Math.max(3, safePlanetDist / 160);
        const nearestDanger = safePlanetId ? (tactical.planetDangerMap?.get(safePlanetId) ?? 0) : 0;
        obs[38] = botState.gatheredCredits >= nextCost ? 1 : 0;
        obs[39] = (botState.gatheredCredits + Math.max(sellVal, estimatedCargoCredits)) >= nextCost ? 1 : 0;
        obs[40] = clamp((sellVal / travelSec) / 4_000, 0, 1);
        obs[41] = clamp(1 - obs[11]!, 0, 1); // richRing proximity/bonus
        obs[42] = clamp(nearestDanger / Math.max(1, selfRating * 1.5), 0, 1);
        obs[43] = isMacroV9
            ? clamp((obs[4]! - 0.55) / 0.45, 0, 1)   // v9 fix: true cargo-full haul urgency
            : clamp((obs[6]! - 0.60) / 0.40, 0, 1);  // legacy v3-v8 compat
    }
    // v9 Live-Market Arbitrage & Comet Proximity features (44..47)
    if (isMacroV9) {
        obs[44] = clamp((bestSafeAvgMult - 0.65) / 0.70, 0, 1);
        obs[45] = clamp((bestSafeAvgMult - worstPortAvgMult) / 0.70, 0, 1);
        obs[46] = bestSafeIsStation ? 1 : 0;
        obs[47] = clamp(1 - nearestCometDist / 2_400, 0, 1);
    }

    let validMask = 0x7f;
    if (!bestOppUuid) validMask &= ~(1 << MacroModeAction.ATTACK_OPPORTUNITY);
    if (!hasUninhabitedHarvestSite) validMask &= ~(1 << MacroModeAction.HARVEST_PLANET);
    if (bestOreWeight <= 0 || carriedTons >= cargoCap) validMask &= ~(1 << MacroModeAction.SCOOP_LOOT);
    // When cargo hold is full, masking gather/harvest prevents full-hold stalling
    // while keeping HAUL_DOCK, ATTACK_OPPORTUNITY, and RETREAT_DOCK selectable!
    if (cargoCap > 0 && carriedTons >= cargoCap) {
        validMask &= ~(1 << MacroModeAction.MINE_SAFE);
        validMask &= ~(1 << MacroModeAction.MINE_RICH);
        validMask &= ~(1 << MacroModeAction.HARVEST_PLANET);
    }
    const postUndockCooldown = brain.landingRetryAfter !== undefined && nowMs < brain.landingRetryAfter;
    const canBuyUpgrade = Number.isFinite(minUpgradeCost) && botState.gatheredCredits >= minUpgradeCost;
    if (carriedTons <= 0 && (postUndockCooldown || (!canBuyUpgrade && selfProfile.healthRatio > 0.85))) {
        validMask &= ~(1 << MacroModeAction.HAUL_DOCK);
    }
    // Just undocked healthy: fly out instead of immediately re-landing on the same pad.
    if (postUndockCooldown && selfProfile.healthRatio > 0.70) {
        validMask &= ~(1 << MacroModeAction.RETREAT_DOCK);
    }
    if (validMask === 0) validMask = 1 << MacroModeAction.MINE_SAFE;

    const chosen = evalMacroModePolicy(obs, validMask, params.macroWeights, botIdForTelemetry);
    if (chosen === -1) return false;

    cache.action = chosen;
    cache.lastEvalMs = cache.lastEvalMs === -Infinity ? nowMs - stagger : nowMs;

    switch (chosen) {
        case MacroModeAction.MINE_SAFE:
            brain.rlGatherPreference = 'safe';
            if (botState.mode !== 'gather') {
                clearHarvestBeam();
                disengageShip(targetComp, weapons);
                switchBotMode(botState, 'gather', false, brain);
            }
            break;
        case MacroModeAction.MINE_RICH:
            brain.rlGatherPreference = 'rich';
            if (botState.mode !== 'gather') {
                clearHarvestBeam();
                disengageShip(targetComp, weapons);
                switchBotMode(botState, 'gather', false, brain);
            }
            break;
        case MacroModeAction.SCOOP_LOOT:
            brain.rlGatherPreference = 'scoop';
            if (botState.mode !== 'gather') {
                clearHarvestBeam();
                disengageShip(targetComp, weapons);
                switchBotMode(botState, 'gather', false, brain);
            }
            break;
        case MacroModeAction.HARVEST_PLANET:
            if (botState.mode !== 'harvest') {
                disengageShip(targetComp, weapons);
                switchBotMode(botState, 'harvest', false, brain);
            }
            break;
        case MacroModeAction.HAUL_DOCK:
            if (botState.mode !== 'haul') {
                clearHarvestBeam();
                disengageShip(targetComp, weapons);
                switchBotMode(botState, 'haul', false, brain);
            }
            break;
        case MacroModeAction.ATTACK_OPPORTUNITY:
            if (bestOppUuid) {
                clearHarvestBeam();
                if (botState.mode !== 'attack' || targetComp.target !== bestOppUuid) {
                    switchBotMode(botState, 'attack', false, brain);
                    targetComp.target = bestOppUuid;
                    telemetry?.onAttackInitiated?.(
                        systemId,
                        botIdForTelemetry,
                        selfRating,
                        bestOppRating,
                        bestOppHpRatio,
                        bestOppDist,
                    );
                }
            }
            break;
        case MacroModeAction.RETREAT_DOCK:
            enterRetreat(selfProfile.healthRatio < 0.45 ? 'rl_low_hp' : 'rl_threat');
            break;
    }
    return true;
}

const SCRATCH_MV5_ADSQ = new Float64Array(MINER_V5_MAX_ASTS);
const SCRATCH_MV5_AIDX = new Int32Array(MINER_V5_MAX_ASTS);
const SCRATCH_MV5_OSC = new Float64Array(MINER_V5_MAX_ORES);
const SCRATCH_MV5_OIDX = new Int32Array(MINER_V5_MAX_ORES);
const SCRATCH_MV5_OVAL = new Float32Array(MINER_V5_MAX_ORES);
const SCRATCH_MV5_ODIST = new Float32Array(MINER_V5_MAX_ORES);

const SCRATCH_MINER_INPUT: MinerObsInput = {
    selfX: 0, selfY: 0, selfVx: 0, selfVy: 0, selfRotationRad: 0,
    selfMaxVelocity: 300, selfTurnRate: 2.5,
    cargoFreeRatio: 1, magnetRadius: 100, primaryReady: 1,
    hasTurret: 0, primaryRange: 650,
    hasAsteroid: false, astX: 0, astY: 0, astVx: 0, astVy: 0, astHpRatio: 1,
    hasAsteroid2: false, ast2X: 0, ast2Y: 0,
    oreCount: 0,
    oreX0: 0, oreY0: 0, oreVx0: 0, oreVy0: 0, oreVal0: 0,
    oreX1: 0, oreY1: 0, oreVx1: 0, oreVy1: 0, oreVal1: 0,
    hasThreat: false, threatX: 0, threatY: 0, threatRelRating: 0,
};

/**
 * Evaluates Brain 2 (RL Micro-Miner & Ore Scooper) at 20 Hz staggered for
 * `ffa_mega` bots in `mode === 'gather'`, flying the ship to shatter drifting
 * asteroids and scoop scattered ore chunks.
 */
export function stepRlMinerControl(params: {
    botEntity: Entity;
    botUuid: string;
    botState: ConquestBotState;
    movement: MovementState;
    physics: MovementPhysics | undefined;
    weapons: WeaponsState | undefined;
    selfOutfits: OutfitsState | undefined;
    selfProfile?: ShipCombatProfile;
    entities: EntityMap;
    gameData: GameDataInterface;
    asteroidUuid: string | undefined;
    asteroidMov: MovementState | undefined;
    asteroids?: ConquestAsteroidsRows;
    ores: ConquestOresRows;
    cargoCap: number;
    carriedTons: number;
    nowMs: number;
}): boolean {
    const {
        botEntity,
        botUuid,
        botState,
        movement,
        physics,
        weapons,
        selfOutfits,
        selfProfile,
        entities,
        gameData,
        asteroidUuid,
        asteroidMov,
        asteroids,
        ores,
        cargoCap,
        carriedTons,
        nowMs,
    } = params;

    const cache = getOrCreateMinerCache(botEntity);
    const stagger = (fnv1a32(botUuid) % 3) * 16;
    const due = cache.lastEvalMs === -Infinity
        || nowMs < cache.lastEvalMs
        || (nowMs - cache.lastEvalMs) >= MINER_EVAL_INTERVAL_MS;

    const posX = movement.position.x;
    const posY = movement.position.y;
    const astDist = asteroidMov
        ? Math.sqrt(wrappedDistSq(posX, posY, asteroidMov.position.x, asteroidMov.position.y))
        : 9_999;

    if (due) {
        const tractorCount = Math.max(
            selfOutfits?.get('conquest:mining_tractor')?.count ?? 0,
            botState.ownedOutfits?.['conquest:mining_tractor'] ?? 0,
        );
        const tractorStats = computeConquestTractorStats(tractorCount);
        const pickupRadius = computeShipPickupRadius(botEntity);
        const magnetRadius = Math.max(
            pickupRadius + 20,
            tractorStats.radius,
            CONQUEST_BASE_MAGNET_RADIUS + botState.tier * 12,
        );

        // Primary weapon ready
        let primReady = 1;
        const weaponsLocal = botEntity.components.get(WeaponsComponent);
        if (weapons && weaponsLocal) {
            primReady = 0;
            for (const [wId, wState] of weapons) {
                if (wState.count <= 0) continue;
                const owed = weaponsLocal.get(wId)?.shotsOwed ?? 1;
                if (owed >= 0.99) { primReady = 1; break; }
            }
        }

        // Top 2 best nearby floating ores
        let oreCount = 0;
        let s0 = -Infinity, s1 = -Infinity;
        let x0 = 0, y0 = 0, vx0 = 0, vy0 = 0, v0 = 0;
        let x1 = 0, y1 = 0, vx1 = 0, vy1 = 0, v1 = 0;
        for (let i = 0; i < ores.length; i++) {
            const [oUuid, ore, oMov] = ores[i]!;
            if (!entities.has(oUuid) || Math.floor(ore.tons) < 1) continue;
            const dx = wrappedDelta(posX, oMov.position.x);
            const dy = wrappedDelta(posY, oMov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > 850 * 850) continue;
            const ready = ore.spawnedAt === undefined || (nowMs - ore.spawnedAt) >= CONQUEST_ORE_SCATTER_DELAY_MS;
            const price = conquestCargoUnitPrice(ore.commodity);
            const valW = price >= 8_000 ? 10 : price >= 4_000 ? 5 : price >= 1_800 ? 2 : 1;
            const sc = (valW * (ready ? 1 : 0.45)) / (Math.sqrt(dSq) + 90);
            const valNorm = (valW / 10) * (ready ? 1 : -0.5);
            if (sc > s0) {
                s1 = s0; x1 = x0; y1 = y0; vx1 = vx0; vy1 = vy0; v1 = v0;
                s0 = sc; x0 = oMov.position.x; y0 = oMov.position.y; vx0 = oMov.velocity.x; vy0 = oMov.velocity.y; v0 = valNorm;
                if (oreCount < 2) oreCount++;
            } else if (sc > s1) {
                s1 = sc; x1 = oMov.position.x; y1 = oMov.position.y; vx1 = oMov.velocity.x; vy1 = oMov.velocity.y; v1 = valNorm;
                if (oreCount < 2) oreCount++;
            }
        }

        // 2nd nearest asteroid lookahead
        let hasAsteroid2 = false;
        let ast2X = 0, ast2Y = 0;
        let ast2DSq = 1_400 * 1_400;
        if (asteroids) {
            for (let i = 0; i < asteroids.length; i++) {
                const [aUuid, aMov] = asteroids[i]!;
                if (aUuid === asteroidUuid) continue;
                const dSq = wrappedDistSq(posX, posY, aMov.position.x, aMov.position.y);
                if (dSq < ast2DSq) {
                    ast2DSq = dSq;
                    hasAsteroid2 = true;
                    ast2X = aMov.position.x;
                    ast2Y = aMov.position.y;
                }
            }
        }

        // Nearest hostile ship within 1,000u
        let hasThreat = false;
        let threatX = 0, threatY = 0, threatVx = 0, threatVy = 0;
        let threatRelRating = 0;
        let threatDSq = 1_000 * 1_000;
        const selfRating = Math.max(1, selfProfile?.combatRating ?? 40);
        for (let i = 0; i < tacticalShipScratch.length; i++) {
            const cand = tacticalShipScratch[i]!;
            if (cand.uuid === botUuid || cand.ownerUuid === botUuid || cand.isDisabled) continue;
            const dx = wrappedDelta(posX, cand.x);
            const dy = wrappedDelta(posY, cand.y);
            const dSq = dx * dx + dy * dy;
            if (dSq < threatDSq) {
                threatDSq = dSq;
                hasThreat = true;
                threatX = cand.x;
                threatY = cand.y;
                threatVx = cand.vx;
                threatVy = cand.vy;
                threatRelRating = clamp(Math.log2(Math.max(1, cand.combatRating) / selfRating) * 0.5, -1, 1);
            }
        }

        let astHpRatio = 1;
        if (asteroidUuid) {
            const aEnt = entities.get(asteroidUuid);
            const aArmor = aEnt?.components.get(ArmorComponent);
            if (aArmor && aArmor.max > 0) {
                astHpRatio = clamp(aArmor.current / aArmor.max, 0, 1);
            }
        }

        const caps = extractShipWeaponCapabilities(weapons, gameData, SCRATCH_WEAPON_CAPS, selfOutfits);
        SCRATCH_MINER_INPUT.selfX = posX;
        SCRATCH_MINER_INPUT.selfY = posY;
        SCRATCH_MINER_INPUT.selfVx = movement.velocity.x;
        SCRATCH_MINER_INPUT.selfVy = movement.velocity.y;
        SCRATCH_MINER_INPUT.selfRotationRad = movement.rotation.angle;
        SCRATCH_MINER_INPUT.selfMaxVelocity = physics?.maxVelocity ?? 160;
        SCRATCH_MINER_INPUT.selfTurnRate = physics?.turnRate ?? 2.5;
        SCRATCH_MINER_INPUT.cargoFreeRatio = cargoCap > 0 ? clamp((cargoCap - carriedTons) / cargoCap, 0, 1) : 0;
        SCRATCH_MINER_INPUT.magnetRadius = magnetRadius;
        SCRATCH_MINER_INPUT.primaryReady = primReady;
        SCRATCH_MINER_INPUT.hasTurret = caps.hasTurret;
        SCRATCH_MINER_INPUT.primaryRange = caps.primaryRange;
        SCRATCH_MINER_INPUT.primaryShotSpeed = caps.primaryShotSpeed;
        SCRATCH_MINER_INPUT.hasAsteroid = Boolean(asteroidUuid && asteroidMov);
        SCRATCH_MINER_INPUT.astX = asteroidMov?.position.x ?? 0;
        SCRATCH_MINER_INPUT.astY = asteroidMov?.position.y ?? 0;
        SCRATCH_MINER_INPUT.astVx = asteroidMov?.velocity.x ?? 0;
        SCRATCH_MINER_INPUT.astVy = asteroidMov?.velocity.y ?? 0;
        SCRATCH_MINER_INPUT.astHpRatio = astHpRatio;
        SCRATCH_MINER_INPUT.hasAsteroid2 = hasAsteroid2;
        SCRATCH_MINER_INPUT.ast2X = ast2X;
        SCRATCH_MINER_INPUT.ast2Y = ast2Y;
        SCRATCH_MINER_INPUT.oreCount = oreCount;
        SCRATCH_MINER_INPUT.oreX0 = x0; SCRATCH_MINER_INPUT.oreY0 = y0;
        SCRATCH_MINER_INPUT.oreVx0 = vx0; SCRATCH_MINER_INPUT.oreVy0 = vy0; SCRATCH_MINER_INPUT.oreVal0 = v0;
        SCRATCH_MINER_INPUT.oreX1 = x1; SCRATCH_MINER_INPUT.oreY1 = y1;
        SCRATCH_MINER_INPUT.oreVx1 = vx1; SCRATCH_MINER_INPUT.oreVy1 = vy1; SCRATCH_MINER_INPUT.oreVal1 = v1;
        SCRATCH_MINER_INPUT.hasThreat = hasThreat;
        SCRATCH_MINER_INPUT.threatX = threatX;
        SCRATCH_MINER_INPUT.threatY = threatY;
        SCRATCH_MINER_INPUT.threatVx = threatVx;
        SCRATCH_MINER_INPUT.threatVy = threatVy;
        SCRATCH_MINER_INPUT.threatRelRating = threatRelRating;

        const minerArch = getActiveMinerArch();
        const isMinerV5 = minerArch === 'attn_deepsets_miner_v5';
        const isMinerV7 = minerArch === 'attn_deepsets_miner_v7';
        if (isMinerV5 || isMinerV7) {
            const mObs = isMinerV7 ? SCRATCH_MINER_V7_OBS : SCRATCH_MINER_V5_OBS;
            const astDim = isMinerV7 ? MINER_V7_AST_DIM : MINER_V5_AST_DIM;
            const oreCntOff = isMinerV7 ? MINER_V7_ORE_CNT_OFF : MINER_V5_ORE_CNT_OFF;
            const oreDataOff = isMinerV7 ? MINER_V7_ORE_DATA_OFF : MINER_V5_ORE_DATA_OFF;
            mObs.fill(0);
            buildMinerObservation(SCRATCH_MINER_INPUT, mObs);
            const theta = movement.rotation.angle;
            const cosT = Math.cos(theta), sinT = Math.sin(theta);
            const svx = movement.velocity.x, svy = movement.velocity.y;
            const primRange = Math.max(250, caps.primaryRange);
            // Zero-GC insertion sort for top-6 asteroids (v7 prioritizes $9.5k/t comets & swarm rocks!)
            if (asteroids) {
                let aCnt = 0;
                const maxRange = isMinerV7 ? 1_650 : 1_400;
                for (let i = 0; i < asteroids.length; i++) {
                    const [, aMov, aAst] = asteroids[i]!;
                    const dx = wrappedDelta(posX, aMov.position.x);
                    const dy = wrappedDelta(posY, aMov.position.y);
                    const dSq = dx * dx + dy * dy;
                    if (dSq > maxRange * maxRange) continue;
                    const prioSq = isMinerV7
                        ? (aAst.isComet ? dSq * 0.20 : aAst.isSwarm ? dSq * 0.50 : dSq)
                        : dSq;
                    if (aCnt < MINER_V5_MAX_ASTS || prioSq < SCRATCH_MV5_ADSQ[MINER_V5_MAX_ASTS - 1]!) {
                        let p = aCnt < MINER_V5_MAX_ASTS ? aCnt : MINER_V5_MAX_ASTS - 1;
                        if (aCnt < MINER_V5_MAX_ASTS) aCnt++;
                        while (p > 0 && prioSq < SCRATCH_MV5_ADSQ[p - 1]!) {
                            SCRATCH_MV5_ADSQ[p] = SCRATCH_MV5_ADSQ[p - 1]!;
                            SCRATCH_MV5_AIDX[p] = SCRATCH_MV5_AIDX[p - 1]!;
                            p--;
                        }
                        SCRATCH_MV5_ADSQ[p] = prioSq;
                        SCRATCH_MV5_AIDX[p] = i;
                    }
                }
                mObs[MINER_V5_AST_CNT_OFF] = aCnt;
                for (let k = 0; k < aCnt; k++) {
                    const [aUuid, aMov, aAst] = asteroids[SCRATCH_MV5_AIDX[k]!]!;
                    const dx = wrappedDelta(posX, aMov.position.x);
                    const dy = wrappedDelta(posY, aMov.position.y);
                    const dvx = aMov.velocity.x - svx, dvy = aMov.velocity.y - svy;
                    const aArm = entities.get(aUuid)?.components.get(ArmorComponent);
                    const hp = aArm && aArm.max > 0 ? clamp(aArm.current / aArm.max, 0, 1) : 1;
                    const off = MINER_V5_AST_DATA_OFF + k * astDim;
                    mObs[off] = clamp((dx * cosT + dy * sinT) / 900, -1.5, 1.5);
                    mObs[off + 1] = clamp((dx * sinT - dy * cosT) / 900, -1.5, 1.5);
                    mObs[off + 2] = clamp((dvx * cosT + dvy * sinT) / 250, -1.5, 1.5);
                    mObs[off + 3] = clamp((dvx * sinT - dvy * cosT) / 250, -1.5, 1.5);
                    mObs[off + 4] = hp;
                    mObs[off + 5] = Math.hypot(dx, dy) <= primRange * 0.95 ? 1 : 0;
                    if (isMinerV7) {
                        mObs[off + 6] = aAst.isComet ? 1 : 0;
                        mObs[off + 7] = aAst.isSwarm ? 1 : 0;
                    }
                }
            }
            // Zero-GC insertion sort for top-6 floating ore chunks within 1,200u
            let oCnt = 0;
            for (let i = 0; i < ores.length; i++) {
                const [oUuid, ore, oMov] = ores[i]!;
                if (!entities.has(oUuid) || Math.floor(ore.tons) < 1) continue;
                const dx = wrappedDelta(posX, oMov.position.x);
                const dy = wrappedDelta(posY, oMov.position.y);
                const dSq = dx * dx + dy * dy;
                if (dSq > 1_200 * 1_200) continue;
                const ready = ore.spawnedAt === undefined || (nowMs - ore.spawnedAt) >= CONQUEST_ORE_SCATTER_DELAY_MS;
                const price = conquestCargoUnitPrice(ore.commodity);
                const valW = price >= 8_000 ? 10 : price >= 4_000 ? 5 : price >= 1_800 ? 2 : 1;
                const d = Math.sqrt(dSq);
                const sc = (valW * (ready ? 1 : 0.45)) / (d + 90);
                if (oCnt < MINER_V5_MAX_ORES || sc > SCRATCH_MV5_OSC[MINER_V5_MAX_ORES - 1]!) {
                    let p = oCnt < MINER_V5_MAX_ORES ? oCnt : MINER_V5_MAX_ORES - 1;
                    if (oCnt < MINER_V5_MAX_ORES) oCnt++;
                    while (p > 0 && sc > SCRATCH_MV5_OSC[p - 1]!) {
                        SCRATCH_MV5_OSC[p] = SCRATCH_MV5_OSC[p - 1]!;
                        SCRATCH_MV5_OIDX[p] = SCRATCH_MV5_OIDX[p - 1]!;
                        SCRATCH_MV5_OVAL[p] = SCRATCH_MV5_OVAL[p - 1]!;
                        SCRATCH_MV5_ODIST[p] = SCRATCH_MV5_ODIST[p - 1]!;
                        p--;
                    }
                    SCRATCH_MV5_OSC[p] = sc;
                    SCRATCH_MV5_OIDX[p] = i;
                    SCRATCH_MV5_OVAL[p] = (valW / 10) * (ready ? 1 : -0.5);
                    SCRATCH_MV5_ODIST[p] = clamp(d / 1_200, 0, 1);
                }
            }
            mObs[oreCntOff] = oCnt;
            for (let k = 0; k < oCnt; k++) {
                const [, , oMov] = ores[SCRATCH_MV5_OIDX[k]!]!;
                const dx = wrappedDelta(posX, oMov.position.x);
                const dy = wrappedDelta(posY, oMov.position.y);
                const dvx = oMov.velocity.x - svx, dvy = oMov.velocity.y - svy;
                const off = oreDataOff + k * MINER_V5_ORE_DIM;
                mObs[off] = clamp((dx * cosT + dy * sinT) / 650, -1.5, 1.5);
                mObs[off + 1] = clamp((dx * sinT - dy * cosT) / 650, -1.5, 1.5);
                mObs[off + 2] = clamp((dvx * cosT + dvy * sinT) / 250, -1.5, 1.5);
                mObs[off + 3] = clamp((dvx * sinT - dvy * cosT) / 250, -1.5, 1.5);
                mObs[off + 4] = SCRATCH_MV5_OVAL[k]!;
                mObs[off + 5] = SCRATCH_MV5_ODIST[k]!;
            }
            if (!evalMinerPolicy(mObs, cache.actions)) {
                return false;
            }
        } else {
            buildMinerObservation(SCRATCH_MINER_INPUT, SCRATCH_MINER_OBS);
            if (!evalMinerPolicy(SCRATCH_MINER_OBS, cache.actions)) {
                return false;
            }
        }
        cache.lastEvalMs = cache.lastEvalMs === -Infinity ? nowMs - stagger : nowMs;
    }

    applyMinerActionToShip(
        movement,
        physics,
        weapons,
        gameData,
        asteroidUuid,
        astDist,
        cache.actions,
    );
    return true;
}
