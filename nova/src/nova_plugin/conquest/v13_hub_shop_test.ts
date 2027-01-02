import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import {
    ArenaProtectionComponent,
} from '../arena_protection_component';
import {
    ConquestBotBrain,
    ConquestBotState,
    estimateHullCombatTier,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
} from '../conquest_config';
import { ArmorComponent, ShieldComponent } from '../health_plugin';
import { OutfitsState, OutfitsStateComponent } from '../outfit_plugin';
import { Stat } from '../stat';
import { WeaponsState, WeaponsStateComponent } from '../weapons_state';
import { applyConquestBotHullAndOutfitsSync, selectBotLaunchPlanet } from './bot_spawning';
import { resolveMegaBotDoctrine } from '../mega_system_hubs';
import {
    buyBotUpgradesAtMegaHubHeuristic,
    buyBotUpgradesWithUnifiedShopper,
    syncBotLiveAmmoOnDock,
} from './rl_tactical_bridge';
import { ConquestSystemPlanet } from './runtime';
import {
    loadUnifiedFfaWeights,
    packUnifiedFfaObservation,
    setUnifiedBrainHook,
    UNIFIED_V13_OBS_DIM,
    UNIFIED_V13_PLANET_CNT_OFF,
    UNIFIED_V13_PLANET_DIM,
    UnifiedFfaRuntime,
} from './unified_ffa_brain';

function makeMinimalV13Runtime(): UnifiedFfaRuntime {
    const H = 64;
    const G = 16;
    const obsDim = UNIFIED_V13_OBS_DIM;
    const trunkIn = 64 + 16 * 3 + 16 * 3 + 16 * 2 + 16 * 2 + 16 * 2 + 4 * 8;
    const zArr = (n: number) => Array<number>(n).fill(0);
    const zB64 = (nBytes: number) => Buffer.alloc(nBytes).toString('base64');
    const packBytes = (rows: number, cols: number) => rows * Math.ceil(cols / 8);
    const rt = loadUnifiedFfaWeights({
        version: 13,
        trained: true,
        arch: 'unified_ffa_w1a1_v1',
        obsDim,
        resH: H,
        gruDim: G,
        flightActDim: 7,
        dockDim: 12,
        dockH: 8,
        shopDim: 30,
        shopH: 8,
        signedEnc: true,
        scaleCoreEnc: 1, coreEncW: zB64(64 * 76), coreEncB: zArr(64),
        scaleS1: 1, s1: zB64(16 * 12), sb1: zArr(16), scaleS2: 1, s2: zB64(16 * 16), sb2: zArr(16), sa: zArr(2 * 16), sab: zArr(2),
        scaleP1: 1, p1: zB64(16 * 6), pb1: zArr(16), scaleP2: 1, p2: zB64(16 * 16), pb2: zArr(16), pa: zArr(2 * 16), pab: zArr(2),
        scaleA1: 1, a1: zB64(16 * 8), ab1: zArr(16), scaleA2: 1, a2: zB64(16 * 16), ab2: zArr(16), aa: zArr(16), aab: 0,
        scaleO1: 1, o1: zB64(16 * 6), ob1: zArr(16), scaleO2: 1, o2: zB64(16 * 16), ob2: zArr(16), oa: zArr(16), oab: 0,
        scalePl1: 1, pl1: zB64(16 * UNIFIED_V13_PLANET_DIM), plb1: zArr(16), scalePl2: 1, pl2: zB64(16 * 16), plb2: zArr(16), pla: zArr(16), plab: 0,
        scaleRad: 1, radW: zB64(8 * 3 * 3), radB: zArr(8),
        w1Bin: zB64(packBytes(H, trunkIn)), w1Alpha: zArr(H), b1: zArr(H),
        wGiBin: zB64(packBytes(3 * G, H)), wGiAlpha: zArr(3 * G), bGi: zArr(3 * G),
        scaleWgh: 1, wGh: zB64(3 * G * G), bGh: zArr(3 * G),
        w2Bin: zB64(packBytes(H, H)), w2Alpha: zArr(H), b2: zArr(H),
        wGBin: zB64(packBytes(H, G)), wGAlpha: zArr(H),
        w2bBin: zB64(packBytes(H, H)), w2bAlpha: zArr(H), b2b: zArr(H),
        scaleWFlight: 1, wFlight: zB64(7 * H), bFlight: zArr(7),
        scaleWGOut: 1, wGOut: zB64(7 * G),
        scaleWSkip: 1, wSkip: zB64(7 * 76),
        scaleWD1: 1, wD1: zB64(8 * (G + 12)), bD1: zArr(8), wD2: zArr(8), bD2: 0,
        scaleWSh1: 1, wSh1: zB64(8 * (G + 30)), bSh1: zArr(8), wSh2: zArr(8), bSh2: 0,
    });
    if (!rt) throw new Error('Failed to build minimal v13 runtime');
    return rt;
}

function makeBotState(overrides: Partial<ConquestBotState>): ConquestBotState {
    return {
        callsign: 'TestPilot',
        mode: 'gather',
        factionGovt: FEDERATION_GOVT,
        homeSystem: 'nova:130',
        tier: 5,
        gatheredCredits: 80_000,
        lastModeSwitchAt: 0,
        upgradePending: false,
        ...overrides,
    };
}

function makeBrain(): ConquestBotBrain {
    return {};
}

function makeShipPhysics(ship: ReturnType<typeof getDefaultShipData>) {
    return {
        maxVelocity: ship.physics.speed,
        turnRate: ship.physics.turnRate,
        acceleration: ship.physics.acceleration,
        movementType: MovementType.INERTIAL,
    };
}

describe('v13 Hub-Aware Routing, Live Ammo Persistence, Cambrian Fix & Bot Outfit Selling', () => {
    afterEach(() => {
        setUnifiedBrainHook(undefined);
    });

    it('routes depleted Polaris torpedo ships to Europa (pl[12]=1) while leaving Earth/Mars at 0 and detects unarmed Cambrian', () => {
        const gd = new MockGameData();

        const baseProj = getDefaultProjectileWeaponData();
        gd.data.Weapon.map.set('nova:156', {
            ...baseProj,
            id: 'nova:156',
            name: 'Polaron Torpedo',
            ammoType: ['outfit', 'nova:156'],
            reload: 600,
            damage: { ...baseProj.damage, shield: 80, armor: 100 },
        });
        gd.data.Outfit.map.set('nova:155', {
            ...getDefaultOutfitData(),
            id: 'nova:155',
            name: 'Polaron Torpedo Tube',
            price: 120_000,
            max: 4,
            flags: 0x0001,
            weapons: { 'nova:156': 1 },
            physics: { ...getDefaultOutfitData().physics, freeMass: 15 },
        });
        gd.data.Outfit.map.set('nova:156', {
            ...getDefaultOutfitData(),
            id: 'nova:156',
            name: 'Polaron Torpedo',
            price: 2_500,
            max: 100,
            physics: { ...getDefaultOutfitData().physics, freeMass: 0 },
        });

        const zephyr = {
            ...getDefaultShipData(),
            id: 'nova:256',
            name: 'Polaris Zephyr',
            cost: 1_500_000,
            maxGuns: 4,
            maxTurrets: 2,
            outfits: { 'nova:155': 1, 'nova:156': 10 },
            physics: { ...getDefaultOutfitData().physics, ...getDefaultShipData().physics, freeMass: 60 },
        };
        gd.data.Ship.map.set('nova:256', zephyr);

        const cambrian = {
            ...getDefaultShipData(),
            id: 'nova:160',
            name: 'Polaris Cambrian',
            cost: 2_500_000,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 0 },
        };
        gd.data.Ship.map.set('nova:160', cambrian);

        expect(estimateHullCombatTier('nova:160', 0)).toBe(2);
        const cambProfile = evaluateShipCombatProfile({
            shipId: 'nova:160',
            botTier: 2,
            shipData: cambrian,
            gameData: gd,
        });
        expect(cambProfile.estimatedDps).toBe(0);

        const planets: ConquestSystemPlanet[] = [
            { id: 'nova:128', name: 'Earth', position: new Position(800, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
            { id: 'nova:158', name: 'Mars', position: new Position(0, 900), radius: 50, inhabited: true, canLand: true, isStation: false },
            { id: 'nova:160', name: 'Europa', position: new Position(-1200, 0), radius: 50, inhabited: true, canLand: true, isStation: true },
            { id: 'conquest:sol_venus', name: 'Venus Outpost', position: new Position(0, -700), radius: 40, inhabited: true, canLand: true, isStation: false },
        ];

        const botEnt = new Entity('bot-zephyr');
        const mov = {
            position: new Position(0, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        };
        const weapons: WeaponsState = new Map([['nova:156', { count: 1, firing: false, fireTime: 0 }]]);
        const outfits: OutfitsState = new Map([
            ['nova:155', { count: 1 }],
            ['nova:156', { count: 0 }],
        ]);
        const botState = makeBotState({
            botId: 'bot-z',
            tier: 5,
            shipId: 'nova:256',
            gatheredCredits: 80_000,
            carriedCargo: [
                { commodity: 'Food', tons: 1 },
                { commodity: 'Platinum', tons: 10 },
            ],
        });
        const brain = makeBrain();
        const zProf = evaluateShipCombatProfile({
            shipId: 'nova:256',
            botTier: 5,
            shipData: zephyr,
            gameData: gd,
        });

        const packed = packUnifiedFfaObservation({
            botEntity: botEnt,
            botUuid: 'bot-zephyr',
            botState,
            brain,
            movement: mov,
            physics: makeShipPhysics(zephyr),
            weapons,
            outfits,
            selfProfile: zProf,
            selfShieldRatio: 1,
            selfArmorRatio: 1,
            cargoCap: 20,
            carriedTons: 11,
            estimatedCargoCredits: 50_000,
            nextHullCost: 2_000_000,
            minOutfitCost: 15_000,
            nowMs: 1_000,
            ffaRankNorm: 0.5,
            hostileShips: [],
            projectiles: [],
            asteroids: [],
            ores: [],
            systemPlanets: planets,
            marketMultiplierForPlanet: (pid, comm) => (pid === 'nova:128' && comm === 'Platinum' ? 1.5 : 1.0),
            obsDim: UNIFIED_V13_OBS_DIM,
            selfShipData: zephyr,
            entities: new Map([['bot-zephyr', botEnt]]),
            gameData: gd,
            out: new Float32Array(UNIFIED_V13_OBS_DIM),
        });

        const obs = packed.obs;
        expect(obs[68]).toBe(0);
        expect(obs[69]).toBeGreaterThan(0.95);
        expect(obs[73]).toBeCloseTo(-1, 3);
        expect(obs[74]).toBeCloseTo(0, 3);

        // Planets sorted by distance: Venus (700), Earth (800), Mars (900), Europa (1200)
        expect(obs[UNIFIED_V13_PLANET_CNT_OFF]).toBe(4);
        const plBase = UNIFIED_V13_PLANET_CNT_OFF + 1;
        const canRefill = (slot: number) => obs[plBase + slot * UNIFIED_V13_PLANET_DIM + 12];
        const mktMult = (slot: number) => obs[plBase + slot * UNIFIED_V13_PLANET_DIM + 6];
        expect(canRefill(0)).toBe(0);
        expect(canRefill(1)).toBe(0);
        expect(canRefill(2)).toBe(0);
        expect(canRefill(3)).toBe(1);
        expect(mktMult(1)).toBeGreaterThan(0.4);

        // Unarmed Cambrian detection + Venus utility-only outpost pl[14] stays 0 while Earth is 1
        const cambPacked = packUnifiedFfaObservation({
            botEntity: botEnt,
            botUuid: 'bot-camb',
            botState: makeBotState({ botId: 'bot-c', tier: 2, shipId: 'nova:160', gatheredCredits: 10_000 }),
            brain,
            movement: mov,
            physics: makeShipPhysics(cambrian),
            weapons: new Map(),
            outfits: new Map(),
            selfProfile: cambProfile,
            selfShieldRatio: 1,
            selfArmorRatio: 1,
            cargoCap: 100,
            carriedTons: 0,
            estimatedCargoCredits: 0,
            nextHullCost: 500_000,
            minOutfitCost: 5_000,
            nowMs: 1_000,
            ffaRankNorm: 0.5,
            hostileShips: [],
            projectiles: [],
            asteroids: [],
            ores: [],
            systemPlanets: planets,
            obsDim: UNIFIED_V13_OBS_DIM,
            selfShipData: cambrian,
            entities: new Map([['bot-camb', botEnt]]),
            gameData: gd,
            out: new Float32Array(UNIFIED_V13_OBS_DIM),
        });
        expect(cambPacked.obs[68]).toBe(1);
        expect(cambPacked.obs[13]).toBe(0);
        expect(cambPacked.obs[14]).toBe(0);
        const cambUsefulOut = (slot: number) => cambPacked.obs[plBase + slot * UNIFIED_V13_PLANET_DIM + 14];
        expect(cambUsefulOut(0)).toBe(0);
        expect(cambUsefulOut(1)).toBe(1);
    });

    it('persists live depleted ammo across wrong-hub docking, refills at Europa, and cleanly sells obsolete outfits with zero churn', () => {
        const gd = new MockGameData();
        const baseProj2 = getDefaultProjectileWeaponData();
        gd.data.Weapon.map.set('nova:156', {
            ...baseProj2,
            id: 'nova:156',
            ammoType: ['outfit', 'nova:156'],
            reload: 600,
            damage: { ...baseProj2.damage, shield: 80, armor: 100 },
        });
        gd.data.Outfit.map.set('nova:155', {
            ...getDefaultOutfitData(),
            id: 'nova:155',
            name: 'Polaron Torpedo Tube',
            price: 120_000,
            max: 4,
            flags: 0x0001,
            weapons: { 'nova:156': 1 },
            physics: { ...getDefaultOutfitData().physics, freeMass: 15 },
        });
        gd.data.Outfit.map.set('nova:156', {
            ...getDefaultOutfitData(),
            id: 'nova:156',
            name: 'Polaron Torpedo',
            price: 2_000,
            max: 80,
            physics: { ...getDefaultOutfitData().physics, freeMass: 0 },
        });
        gd.data.Outfit.map.set('nova:128', {
            ...getDefaultOutfitData(),
            id: 'nova:128',
            name: 'Light Blaster',
            price: 20_000,
            max: 4,
            flags: 0x0001,
            physics: { ...getDefaultOutfitData().physics, freeMass: 10 },
        });
        gd.data.Outfit.map.set('nova:199', {
            ...getDefaultOutfitData(),
            id: 'nova:199',
            name: 'Locked Core Module',
            price: 50_000,
            max: 1,
            flags: 0x0008, // OUTFIT_FLAG_CANT_SELL
            physics: { ...getDefaultOutfitData().physics, freeMass: 10 },
        });
        gd.data.Outfit.map.set('nova:188', {
            ...getDefaultOutfitData(),
            id: 'nova:188',
            name: 'Escape Pod',
            price: 25_000,
            max: 1,
            isEscapePod: true,
            physics: { ...getDefaultOutfitData().physics, freeMass: 5 },
        });

        const ship = {
            ...getDefaultShipData(),
            id: 'nova:256',
            name: 'Polaris Zephyr',
            cost: 1_500_000,
            maxGuns: 2,
            maxTurrets: 1,
            outfits: { 'nova:155': 1, 'nova:156': 10, 'nova:128': 1, 'nova:199': 1 },
            physics: { ...getDefaultShipData().physics, freeMass: 45 },
        };
        gd.data.Ship.map.set('nova:256', ship);

        const botState = makeBotState({
            botId: 'bot-sell-test',
            tier: 5,
            shipId: 'nova:256',
            gatheredCredits: 100_000,
            ownedOutfits: { 'nova:188': 1 },
        });

        // 1. Live flight depleted Polaron Torpedoes to 0 -> sync on dock at Earth
        const liveOutfits: OutfitsState = new Map([
            ['nova:155', { count: 1 }],
            ['nova:156', { count: 0 }],
            ['nova:128', { count: 1 }],
            ['nova:199', { count: 1 }],
            ['nova:188', { count: 1 }],
        ]);
        syncBotLiveAmmoOnDock(botState, liveOutfits, ship, gd);
        expect(botState.ammoOverrides?.['nova:156']).toBe(0);

        // 2. Dock at Earth: Earth does NOT stock Polaron Torpedoes; force-pick Light Blaster sell candidate!
        const rt = makeMinimalV13Runtime();
        let sawSellCandidate = false;
        let sellCalls = 0;
        setUnifiedBrainHook({
            onFlightDecision: () => {},
            onDockDecision: () => true,
            onShopDecision: (_botId, _gru, candFeats) => {
                if (sellCalls === 0) {
                    sellCalls++;
                    const sellIdx = candFeats.findIndex(f => (f[22] ?? 0) > 0.5);
                    if (sellIdx > 0) {
                        sawSellCandidate = true;
                        const allSells = candFeats.filter(f => (f[22] ?? 0) > 0.5);
                        // Only Light Blaster (nova:128) is sellable; CANT_SELL (nova:199), Escape Pod (nova:188),
                        // ammo (nova:156), AND the ship's ONLY armed weapon (nova:155) are strictly protected!
                        expect(allSells.length).toBe(1);
                        return sellIdx;
                    }
                }
                return 0;
            },
        });

        const earthPlanet: ConquestSystemPlanet = {
            id: 'nova:128',
            name: 'Earth',
            position: new Position(800, 0),
            radius: 50,
            inhabited: true,
            canLand: true,
            isStation: false,
        };
        const europaPlanet: ConquestSystemPlanet = {
            id: 'nova:160',
            name: 'Europa',
            position: new Position(-1200, 0),
            radius: 50,
            inhabited: true,
            canLand: true,
            isStation: true,
        };
        const prof = evaluateShipCombatProfile({
            shipId: 'nova:256',
            botTier: 5,
            shipData: ship,
            ownedOutfits: botState.ownedOutfits,
            gameData: gd,
        });

        buyBotUpgradesWithUnifiedShopper({
            botState,
            tiers: ['nova:128'],
            gameData: gd,
            systemId: 'nova:130',
            botId: 'bot-sell-test',
            selfShipData: ship,
            selfProfile: prof,
            cargoCap: 20,
            planet: earthPlanet,
            isMega: true,
            maxPurchases: 4,
            weights: rt,
        });

        expect(sawSellCandidate).toBeTrue();
        expect(botState.soldStockOutfits?.['nova:128']).toBe(1);
        expect(botState.gatheredCredits).toBe(105_000);
        expect(botState.ammoOverrides?.['nova:156']).toBe(0);

        const ent = new Entity('bot-undock')
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(MovementPhysicsComponent, makeShipPhysics(ship))
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 5 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(WeaponsStateComponent, new Map())
            .addComponent(OutfitsStateComponent, new Map());

        applyConquestBotHullAndOutfitsSync(ent, ship, botState.ownedOutfits, gd, {
            soldStockOutfits: botState.soldStockOutfits,
            ammoOverrides: botState.ammoOverrides,
        });
        const undockOutfits = ent.components.get(OutfitsStateComponent)!;
        expect(undockOutfits.get('nova:128')?.count ?? 0).toBe(0);
        expect(undockOutfits.get('nova:156')?.count ?? 0).toBe(0);

        // 3. Dock at Europa: refillBotOwnedWeaponAmmo MUST refill Polaron Torpedoes!
        setUnifiedBrainHook({
            onFlightDecision: () => {},
            onDockDecision: () => true,
            onShopDecision: () => 0,
        });
        buyBotUpgradesWithUnifiedShopper({
            botState,
            tiers: ['nova:128'],
            gameData: gd,
            systemId: 'nova:130',
            botId: 'bot-sell-test',
            selfShipData: ship,
            selfProfile: prof,
            cargoCap: 20,
            planet: europaPlanet,
            isMega: true,
            maxPurchases: 4,
            weights: rt,
        });
        expect(botState.ammoOverrides?.['nova:156'] ?? 0).toBeGreaterThan(0);
        applyConquestBotHullAndOutfitsSync(ent, ship, botState.ownedOutfits, gd, {
            soldStockOutfits: botState.soldStockOutfits,
            ammoOverrides: botState.ammoOverrides,
        });
        expect(ent.components.get(OutfitsStateComponent)!.get('nova:156')?.count ?? 0).toBeGreaterThan(0);
    });

    it('previews real Vell-os Javelin ship stats on the Earth attunement license without Cloak sign collision', () => {
        const gd = new MockGameData();
        const baseProj = getDefaultProjectileWeaponData();
        gd.data.Weapon.map.set('nova:180', {
            ...baseProj,
            id: 'nova:180',
            name: 'Winter Tempest',
            reload: 250,
            damage: { ...baseProj.damage, shield: 120, armor: 120 },
        });
        gd.data.Outfit.map.set('nova:224', {
            ...getDefaultOutfitData(),
            id: 'nova:224',
            name: 'Winter Tempest Organ',
            price: 0,
            max: 1,
            weapons: { 'nova:180': 1 },
        });
        gd.data.Outfit.map.set('conquest:vellos_javelin_license', {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_javelin_license',
            name: 'Vell-os T1 Attunement (Javelin)',
            price: 7_500_000,
            max: 1,
        });
        gd.data.Outfit.map.set('conquest:vellos_dart_license', {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_dart_license',
            name: 'Vell-os T3 Attunement (Dart)',
            price: 950_000,
            max: 1,
        });
        const starbridge = {
            ...getDefaultShipData(),
            id: 'nova:149',
            name: 'Pirate Starbridge',
            cost: 1_200_000,
            outfits: {},
            physics: { ...getDefaultShipData().physics, shield: 300, armor: 200, speed: 260, freeMass: 20 },
        };
        const javelin = {
            ...getDefaultShipData(),
            id: 'nova:175',
            name: 'Vell-os Javelin',
            cost: 0,
            outfits: { 'nova:224': 1 },
            physics: { ...getDefaultShipData().physics, shield: 2_500, armor: 800, speed: 460, freeMass: 0 },
        };
        gd.data.Ship.map.set('nova:149', starbridge);
        gd.data.Ship.map.set('nova:175', javelin);

        const rt = makeMinimalV13Runtime();
        const botState = makeBotState({
            botId: 'bot-vellos-test',
            tier: 5, // Pirate Starbridge (Tier 5) -> Dart (Tier 4) skipped, Javelin (Tier 7) offered!
            shipId: 'nova:149',
            gatheredCredits: 9_000_000,
        });
        const earthPlanet: ConquestSystemPlanet = {
            id: 'nova:128',
            name: 'Earth',
            position: new Position(800, 0),
            radius: 50,
            inhabited: true,
            canLand: true,
            isStation: false,
        };
        let javelinFeat: Float32Array | undefined;
        let sawDartLic = false;
        let shopCalls = 0;
        setUnifiedBrainHook({
            onFlightDecision: () => {},
            onDockDecision: () => true,
            onShopDecision: (_botId, _gru, candFeats) => {
                shopCalls++;
                // Call 1: pick Javelin license (out[1] === 1, out[20] === 1, out[21] === 7/8, out[2] > 0)
                // Call 2: immediately manifest free Vell-os Javelin ship (out[1] === 1, out[2] === 0)!
                for (let i = 1; i < candFeats.length; i++) {
                    const f = candFeats[i]!;
                    if (Math.abs((f[1] ?? 0) - 1) < 1e-4) {
                        if (Math.abs((f[21] ?? 0) - 4 / 8) < 1e-3 && (f[2] ?? 0) > 0) sawDartLic = true;
                        if (shopCalls === 1 && (f[20] ?? 0) > 0.5 && (f[2] ?? 0) > 0) {
                            javelinFeat = new Float32Array(f);
                            return i;
                        }
                        if (shopCalls === 2 && Math.abs((f[21] ?? 0) - 7 / 8) < 1e-3 && (f[2] ?? 0) < 0.05) {
                            return i;
                        }
                    }
                }
                return 0;
            },
        });
        const prof = evaluateShipCombatProfile({ shipId: 'nova:149', botTier: 5, shipData: starbridge, gameData: gd });
        const shopRes = buyBotUpgradesWithUnifiedShopper({
            botState,
            tiers: ['nova:128'],
            gameData: gd,
            systemId: 'nova:130',
            botId: 'bot-vellos-test',
            selfShipData: starbridge,
            selfProfile: prof,
            cargoCap: 20,
            planet: earthPlanet,
            isMega: true,
            maxPurchases: 1, // Even with maxPurchases=1, buying a license allows manifesting the free ship!
            weights: rt,
        });
        expect(sawDartLic).toBeFalse();
        expect(javelinFeat).toBeDefined();
        expect(javelinFeat![1]).toBe(1);               // Full hull parity!
        expect(javelinFeat![4]).toBeGreaterThan(0.5);  // Huge HP gain previewed!
        expect(javelinFeat![5]).toBeGreaterThan(0.5);  // Huge DPS gain previewed!
        expect(javelinFeat![19]).toBe(0);              // Zero Cloak sign collision!
        expect(javelinFeat![20]).toBe(1);              // Create Dart psychic bay flagged!
        expect(javelinFeat![21]).toBeCloseTo(7 / 8, 3); // Tier 7 capital flagged!
        expect(shopRes.hullUpgraded).toBeTrue();
        expect(botState.shipId).toBe('nova:175');      // Manifested Vell-os Javelin in the SAME dock!
        expect(botState.ownedOutfits?.['conquest:vellos_javelin_license']).toBe(1);

        // Verify Earth emits pl[13] > 0.5 for a rich Tier-5 ship even BEFORE owning the Javelin license!
        const botEnt2 = new Entity('bot-vellos-obs');
        const richState = makeBotState({
            botId: 'bot-vellos-obs',
            tier: 5,
            shipId: 'nova:149',
            gatheredCredits: 8_000_000,
        });
        const packedV = packUnifiedFfaObservation({
            botEntity: botEnt2,
            botUuid: 'bot-vellos-obs',
            botState: richState,
            brain: makeBrain(),
            movement: {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            },
            physics: makeShipPhysics(starbridge),
            weapons: new Map(),
            outfits: new Map(),
            selfProfile: prof,
            selfShieldRatio: 1,
            selfArmorRatio: 1,
            cargoCap: 20,
            carriedTons: 0,
            estimatedCargoCredits: 0,
            nextHullCost: 7_500_000,
            minOutfitCost: 25_000,
            nowMs: 1_000,
            ffaRankNorm: 0.5,
            hostileShips: [],
            projectiles: [],
            asteroids: [],
            ores: [],
            systemPlanets: [earthPlanet],
            obsDim: UNIFIED_V13_OBS_DIM,
            selfShipData: starbridge,
            entities: new Map([['bot-vellos-obs', botEnt2]]),
            gameData: gd,
            out: new Float32Array(UNIFIED_V13_OBS_DIM),
        });
        const earthPlOff = UNIFIED_V13_PLANET_CNT_OFF + 1;
        expect(packedV.obs[earthPlOff + 13]).toBeGreaterThan(0.5);
    });

    it('flags obs[60]=1 for safeOrbit ships beyond the top-4 nearest ships when a Capital carries a Fighter Bay', () => {
        const gd = new MockGameData();
        gd.data.Weapon.map.set('nova:350', {
            id: 'nova:350',
            name: 'Viper Bay',
            type: 'BayWeaponData',
            shipID: 'nova:166',
            reload: 400,
            fireSimultaneously: false,
            fireGroup: 'secondary',
            guidance: 'bay',
            ammoType: ['outfit', 'nova:351'],
            useFiringAnimation: false,
            destroyShipWhenFiring: false,
            fireOnlyIfKeyCarried: false,
            vulnerableToPD: false,
            shotSpeed: 0,
            duration: 0,
            exitType: 'center',
            burstCount: 0,
            burstReload: 0,
            inaccuracy: 0,
            maxAmmo: 6,
            prefix: 'nova',
            damage: { shield: 0, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            blastRadius: 0,
            impact: 0,
            proxRadius: 0,
            proxSafety: 0,
            trailParticles: { count: 0, velocity: 0, lifeMin: 0, lifeMax: 0, color: 0 },
            hitParticles: { count: 0, velocity: 0, lifeMin: 0, lifeMax: 0, color: 0 },
            physics: getDefaultShipData().physics,
            graphic: null,
            sound: null,
            loopSound: false,
            oneAmmoPerBurst: false,
            submunitions: [],
            spinRate: 0,
        } as unknown as ReturnType<typeof getDefaultProjectileWeaponData>);
        const carrier = {
            ...getDefaultShipData(),
            id: 'nova:141',
            name: 'Federation Carrier',
            cost: 12_000_000,
            outfits: {},
        };
        gd.data.Ship.map.set('nova:141', carrier);
        const botEnt = new Entity('bot-carrier');
        const prof = evaluateShipCombatProfile({ shipId: 'nova:141', botTier: 7, shipData: carrier, gameData: gd });
        const weapons: WeaponsState = new Map([['nova:350', { count: 1, firing: false, fireTime: 0 }]]);
        // 4 closer open-space hostiles + a 5th safeOrbit hostile at 1,350u behind the carrier!
        const hostiles = [
            { uuid: 'h1', x: 300, y: 0, vx: 0, vy: 0, rotationRad: 0, hpRatio: 1, combatRating: 5, isDisabled: false, safeOrbit: false, spawnProtected: false },
            { uuid: 'h2', x: 400, y: 0, vx: 0, vy: 0, rotationRad: 0, hpRatio: 1, combatRating: 5, isDisabled: false, safeOrbit: false, spawnProtected: false },
            { uuid: 'h3', x: 500, y: 0, vx: 0, vy: 0, rotationRad: 0, hpRatio: 1, combatRating: 5, isDisabled: false, safeOrbit: false, spawnProtected: false },
            { uuid: 'h4', x: 600, y: 0, vx: 0, vy: 0, rotationRad: 0, hpRatio: 1, combatRating: 5, isDisabled: false, safeOrbit: false, spawnProtected: false },
            { uuid: 'h5-port', x: 0, y: 1_350, vx: 0, vy: 0, rotationRad: 0, hpRatio: 1, combatRating: 2, isDisabled: false, safeOrbit: true, spawnProtected: false },
        ];
        const packed = packUnifiedFfaObservation({
            botEntity: botEnt,
            botUuid: 'bot-carrier',
            botState: makeBotState({ botId: 'bot-c', tier: 7, shipId: 'nova:141', gatheredCredits: 1_000_000 }),
            brain: makeBrain(),
            movement: {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            },
            physics: makeShipPhysics(carrier),
            weapons,
            outfits: new Map([['nova:351', { count: 6 }]]),
            selfProfile: prof,
            selfShieldRatio: 1,
            selfArmorRatio: 1,
            cargoCap: 50,
            carriedTons: 0,
            estimatedCargoCredits: 0,
            nextHullCost: Infinity,
            minOutfitCost: 25_000,
            nowMs: 1_000,
            ffaRankNorm: 0.5,
            hostileShips: hostiles,
            projectiles: [],
            asteroids: [],
            ores: [],
            systemPlanets: [],
            obsDim: UNIFIED_V13_OBS_DIM,
            selfShipData: carrier,
            entities: new Map([['bot-carrier', botEnt]]),
            gameData: gd,
            out: new Float32Array(UNIFIED_V13_OBS_DIM),
        });
        expect(packed.obs[60]).toBe(1);
    });

    it('enforces real-retail Sol Hub ship & outfit pricing for Heuristic bots in ffa_mega (no cheap legacy ladder)', () => {
        const gd = new MockGameData();
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cost: 25_000,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 15 },
        };
        const blaster = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:130',
            name: 'Light Blaster',
            reload: 200,
            damage: { ...getDefaultProjectileWeaponData().damage, shield: 15, armor: 15 },
        };
        const blasterOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:128',
            name: 'Light Blaster',
            price: 12_000,
            max: 4,
            flags: 0x0001,
            weapons: { 'nova:130': 1 },
            physics: { ...getDefaultOutfitData().physics, freeMass: 3 },
        };
        const escapePod = {
            ...getDefaultOutfitData(),
            id: 'nova:188',
            name: 'Escape Pod',
            price: 25_000,
            max: 1,
            isEscapePod: true,
            physics: { ...getDefaultOutfitData().physics, freeMass: 2 },
        };
        const starbridge = {
            ...getDefaultShipData(),
            id: 'nova:133',
            name: 'Starbridge',
            cost: 1_600_000,
            maxGuns: 4,
            maxTurrets: 2,
            outfits: { 'nova:128': 2 },
            physics: { ...getDefaultShipData().physics, freeMass: 60 },
        };
        gd.data.Weapon.map.set('nova:130', blaster);
        gd.data.Outfit.map.set('nova:128', blasterOutfit);
        gd.data.Outfit.map.set('nova:188', escapePod);
        gd.data.Ship.map.set('nova:128', shuttle);
        gd.data.Ship.map.set('nova:133', starbridge);

        const earth: ConquestSystemPlanet = {
            id: 'nova:128',
            name: 'Earth',
            position: new Position(0, 0),
            radius: 50,
            inhabited: true,
            canLand: true,
            isStation: false,
        };

        // With 180k credits (enough for legacy Tier 5 ladder!), Shuttle MUST NOT get a free/cheap Starbridge!
        const poorBot = makeBotState({
            botId: 'heur-poor',
            tier: 0,
            shipId: 'nova:128',
            gatheredCredits: 180_000,
        });
        const rPoor = buyBotUpgradesAtMegaHubHeuristic({
            botState: poorBot,
            gameData: gd,
            systemId: 'nova:128',
            botId: 'heur-poor',
            planet: earth,
            isMega: true,
        });
        expect(rPoor.hullUpgraded).toBeFalse();
        expect(poorBot.tier).toBe(0);
        expect(poorBot.shipId).toBe('nova:128');

        // With 1.62M credits (real Starbridge cost 1.6M - 20k trade-in = 1.58M + 25k Escape Pod!), buys Starbridge + Escape Pod!
        const richBot = makeBotState({
            botId: 'heur-rich',
            tier: 0,
            shipId: 'nova:128',
            gatheredCredits: 1_620_000,
        });
        const rRich = buyBotUpgradesAtMegaHubHeuristic({
            botState: richBot,
            gameData: gd,
            systemId: 'nova:128',
            botId: 'heur-rich',
            planet: earth,
            isMega: true,
        });
        expect(rRich.hullUpgraded).toBeTrue();
        expect(richBot.shipId).toBe('nova:133');
        expect(richBot.ownedOutfits?.['nova:188']).toBe(1);
        expect(richBot.ownedOutfits?.['nova:128']).toBe(1);
        expect(richBot.gatheredCredits).toBe(3_000);
    });

    it('surfaces 3-state orbital sentry rules in Unified obs (220u empty-space no-fire, hostile landing denial, warning state)', () => {
        const gd = new MockGameData();
        const viper = {
            ...getDefaultShipData(),
            id: 'nova:167',
            name: 'Viper',
            cost: 120_000,
            outfits: {},
        };
        gd.data.Ship.map.set('nova:167', viper);
        const prof = evaluateShipCombatProfile({ shipId: 'nova:167', botTier: 2, shipData: viper, gameData: gd });
        const planets: ConquestSystemPlanet[] = [
            { id: 'nova:128', name: 'Earth', position: new Position(120, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
            { id: 'nova:158', name: 'Mars', position: new Position(900, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
        ];
        const botEnt = new Entity('bot-sentry');
        botEnt.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            portAggroSec: 12,
            portAggroPlanetIds: ['nova:128'],
            portWarnPlanetId: 'nova:158',
            portWarnSec: 9,
        });
        const packed = packUnifiedFfaObservation({
            botEntity: botEnt,
            botUuid: 'bot-sentry',
            botState: makeBotState({ botId: 'bot-s', tier: 2, shipId: 'nova:167', gatheredCredits: 50_000 }),
            brain: makeBrain(),
            movement: {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            },
            physics: makeShipPhysics(viper),
            weapons: new Map(),
            outfits: new Map(),
            selfProfile: prof,
            selfShieldRatio: 1,
            selfArmorRatio: 1,
            cargoCap: 20,
            carriedTons: 0,
            estimatedCargoCredits: 0,
            nextHullCost: 500_000,
            minOutfitCost: 25_000,
            nowMs: 1_000,
            ffaRankNorm: 0.5,
            hostileShips: [],
            projectiles: [],
            asteroids: [],
            ores: [],
            systemPlanets: planets,
            obsDim: UNIFIED_V13_OBS_DIM,
            selfShipData: viper,
            entities: new Map([['bot-sentry', botEnt]]),
            gameData: gd,
            out: new Float32Array(UNIFIED_V13_OBS_DIM),
        });
        // 0 ships present, yet obs[60] MUST be 1 inside 220u!
        expect(packed.obs[60]).toBe(1);
        // bestSafe & bestMkt MUST route away from red-hostile Earth to peaceful/warned Mars!
        expect(packed.bestSafePlanet?.id).toBe('nova:158');
        expect(packed.bestMarketPlanet?.id).toBe('nova:158');
        // Planet 0 = Earth (120u away, hostile): canLand=0, danger=1.5, portConflict=-1
        const earthOff = UNIFIED_V13_PLANET_CNT_OFF + 1;
        expect(packed.obs[earthOff + 5]).toBe(0);
        expect(packed.obs[earthOff + 7]).toBe(1.5);
        expect(packed.obs[earthOff + 11]).toBe(-1);
        // Planet 1 = Mars (900u away, warned): danger>=0.85, portConflict=-0.5
        const marsOff = earthOff + UNIFIED_V13_PLANET_DIM;
        expect(packed.obs[marsOff + 7]).toBeGreaterThanOrEqual(0.85);
        expect(packed.obs[marsOff + 11]).toBe(-0.5);
    });

    it('enforces 6-faction bot doctrines across all 5 Sol hubs while keeping universal starter/mining hulls open', () => {
        const gd = new MockGameData();
        const blaster = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:128',
            damage: { ...getDefaultProjectileWeaponData().damage, shield: 30, armor: 30 },
            reload: 250,
        };
        gd.data.Weapon.map.set('nova:128', blaster);
        gd.data.Outfit.map.set('nova:128', {
            ...getDefaultOutfitData(),
            id: 'nova:128',
            name: 'Light Blaster',
            price: 10_000,
            max: 4,
            weapons: { 'nova:128': 1 },
        });
        gd.data.Outfit.map.set('conquest:vellos_javelin_license', {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_javelin_license',
            name: 'Vell-os Javelin License',
            price: 7_500_000,
            max: 1,
        });

        const addShip = (id: string, name: string, cost: number) => {
            gd.data.Ship.map.set(id, {
                ...getDefaultShipData(),
                id,
                name,
                cost,
                outfits: { 'nova:128': 2 },
                physics: { ...getDefaultShipData().physics, freeMass: 80 },
            });
        };
        addShip('nova:128', 'Shuttle', 10_000);
        addShip('nova:129', 'Heavy Shuttle', 18_000);
        addShip('nova:379', 'Asteroid Miner', 150_000);
        addShip('nova:143', 'Fed Carrier', 12_000_000);
        addShip('nova:175', 'Vell-os Javelin', 0);
        addShip('nova:380', 'Aurora Thunderforge', 14_000_000);
        addShip('nova:164', 'Polaris Raven', 10_000_000);
        addShip('nova:147', 'Pirate Carrier', 15_000_000);
        addShip('nova:180', 'Rebel Dragon', 3_000_000);

        // 1. All 16 ffa bots cover all 6 doctrines and spawn across all 5 Sol hubs!
        const planets: ConquestSystemPlanet[] = [
            { id: 'nova:128', name: 'Earth', position: new Position(500, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
            { id: 'nova:158', name: 'Mars', position: new Position(800, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
            { id: 'nova:160', name: 'Europa', position: new Position(1100, 0), radius: 50, inhabited: true, canLand: true, isStation: true },
            { id: 'conquest:dwarf_ceres', name: 'Ceres', position: new Position(1400, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
            { id: 'conquest:moon_titan', name: 'Titan', position: new Position(1700, 0), radius: 50, inhabited: true, canLand: true, isStation: false },
        ];
        const doctrines = new Set<string>();
        const launchHubs = new Set<string>();
        for (let i = 0; i < 16; i++) {
            const id = `ffa-${i}`;
            const d = resolveMegaBotDoctrine(id);
            expect(d).toBeDefined();
            doctrines.add(d!);
            const p = selectBotLaunchPlanet(planets, { isFfa: true, isMega: true, indexSeed: i, factionGovt: FEDERATION_GOVT, botId: id });
            launchHubs.add(p.id);
        }
        expect(doctrines.size).toBe(6);
        expect(launchHubs.size).toBe(5);
        expect(resolveMegaBotDoctrine('ffa-1')).toBe('auroran');
        expect(selectBotLaunchPlanet(planets, { isFfa: true, isMega: true, indexSeed: 1, factionGovt: FEDERATION_GOVT, botId: 'ffa-1' }).id).toBe('nova:158');
        expect(selectBotLaunchPlanet(planets, { isFfa: true, isMega: true, indexSeed: 2, factionGovt: FEDERATION_GOVT, botId: 'ffa-2' }).id).toBe('conquest:moon_titan');
        expect(selectBotLaunchPlanet(planets, { isFfa: true, isMega: true, indexSeed: 3, factionGovt: FEDERATION_GOVT, botId: 'ffa-3' }).id).toBe('conquest:dwarf_ceres');
        expect(selectBotLaunchPlanet(planets, { isFfa: true, isMega: true, indexSeed: 4, factionGovt: FEDERATION_GOVT, botId: 'ffa-4' }).id).toBe('nova:160');

        // 2. Auroran bot (ffa-1) docked at Earth CANNOT buy Fed Carrier or Vell-os Javelin, ONLY universal Asteroid Miner!
        const aurBot = makeBotState({
            botId: 'ffa-1',
            tier: 0,
            shipId: 'nova:128',
            gatheredCredits: 20_000_000,
        });
        buyBotUpgradesAtMegaHubHeuristic({
            botState: aurBot,
            gameData: gd,
            systemId: 'nova:130',
            botId: 'ffa-1',
            planet: planets[0]!, // Earth
            isMega: true,
        });
        expect(aurBot.shipId).toBe('nova:379'); // Universal Asteroid Miner only!
        expect(aurBot.ownedOutfits?.['conquest:vellos_javelin_license']).toBeUndefined();

        // When ffa-1 docks at Mars, it buys Aurora Thunderforge!
        buyBotUpgradesAtMegaHubHeuristic({
            botState: aurBot,
            gameData: gd,
            systemId: 'nova:130',
            botId: 'ffa-1',
            planet: planets[1]!, // Mars
            isMega: true,
        });
        expect(aurBot.shipId).toBe('nova:380');

        // 3. Rebel bot (ffa-2) observation shines pl[15]=1.0 & pl[13]>0 on Titan, while Mars/Europa/Ceres stay pl[13]=0!
        const shuttle = gd.data.Ship.getCached('nova:128')!;
        const prof = evaluateShipCombatProfile({ shipId: 'nova:128', botTier: 0, shipData: shuttle, gameData: gd });
        const rebBot = makeBotState({ botId: 'ffa-2', tier: 0, shipId: 'nova:128', gatheredCredits: 5_000_000 });
        const botEnt = new Entity('bot-rebel');
        const packed = packUnifiedFfaObservation({
            botEntity: botEnt,
            botUuid: 'bot-rebel',
            botState: rebBot,
            brain: makeBrain(),
            movement: { position: new Position(0, 0), velocity: new Vector(0, 0), rotation: new Angle(0), accelerating: 0, turning: 0, turnBack: false },
            physics: makeShipPhysics(shuttle),
            weapons: new Map(),
            outfits: new Map(),
            selfProfile: prof,
            selfShieldRatio: 1,
            selfArmorRatio: 1,
            cargoCap: 10,
            carriedTons: 0,
            estimatedCargoCredits: 0,
            nextHullCost: 3_000_000,
            minOutfitCost: 10_000,
            nowMs: 1_000,
            ffaRankNorm: 0.5,
            hostileShips: [],
            projectiles: [],
            asteroids: [],
            ores: [],
            systemPlanets: planets,
            obsDim: UNIFIED_V13_OBS_DIM,
            selfShipData: shuttle,
            entities: new Map([['bot-rebel', botEnt]]),
            gameData: gd,
            out: new Float32Array(UNIFIED_V13_OBS_DIM),
        });
        const plBase = UNIFIED_V13_PLANET_CNT_OFF + 1;
        // Titan is slot 4 (dist 1700) -> pl[15] MUST be 1.0 (own doctrine home hub) and pl[13] > 0!
        expect(packed.obs[plBase + 4 * UNIFIED_V13_PLANET_DIM + 15]).toBe(1.0);
        expect(packed.obs[plBase + 4 * UNIFIED_V13_PLANET_DIM + 13]).toBeGreaterThan(0);
        // Earth (slot 0) is NOT Rebel's home hub -> pl[15] = 0.6!
        expect(packed.obs[plBase + 15]).toBeCloseTo(0.6, 5);

        // 4. Anti-camp spawning: if a hostile T2+ warship camps Earth, Federation bot (ffa-0) redirects to a safe major hub!
        const earthCamped = new Map<string, number>([['nova:128', 12.5]]);
        const redirected = selectBotLaunchPlanet(planets, {
            isFfa: true,
            isMega: true,
            indexSeed: 0,
            factionGovt: 128,
            botId: 'ffa-0',
            planetCamperThreat: earthCamped,
        });
        expect(redirected.id).not.toBe('nova:128');
        // If all hubs are camped, picks the hub with the lowest camper threat.
        const allCamped = new Map<string, number>([
            ['nova:128', 20.0],
            ['nova:158', 15.0],
            ['nova:160', 3.0],
            ['conquest:dwarf_ceres', 12.0],
            ['conquest:moon_titan', 9.0],
        ]);
        const leastCamped = selectBotLaunchPlanet(planets, {
            isFfa: true,
            isMega: true,
            indexSeed: 0,
            factionGovt: 128,
            botId: 'ffa-0',
            planetCamperThreat: allCamped,
        });
        expect(leastCamped.id).toBe('nova:160');
    });
});
