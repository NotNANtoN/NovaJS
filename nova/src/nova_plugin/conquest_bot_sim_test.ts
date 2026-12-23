import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { v4 as uuid } from 'uuid';
import {
    AURORAN_GOVT,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_CORRIDOR_SYSTEMS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    ConquestBotBrainComponent,
    ConquestBotComponent,
    ConquestBotState,
    enqueueConquestBotTransfer,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
    isBotRogue,
    shouldBotRetreat,
} from './conquest_config';
import {
    applyConquestBotHullAndOutfitsSync,
    spawnConquestBotEntity,
} from './conquest/bot_spawning';
import {
    botTacticalCache,
} from './conquest/tactical_assess';
import { wrappedDistSq } from './conquest/runtime';
import {
    createHeadlessConquestSim,
    SIM_PLANETS,
} from './conquest_sim_harness';
import { AppliedDamageEvent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { EntityBudgetResource } from './entity_budget';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { JumpStateComponent } from './jump_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import {
    BOT_LANDING_DESCENT_DURATION_MS,
    LANDING_ASCENT_DURATION_MS,
    LandingStateComponent,
} from './planet_plugin';
import { HarvestBeamStateComponent } from './planetary_harvest_plugin';
import { initiateShipJump } from './ship_actions';
import { ShipComponent } from './ship_plugin';
import { TargetComponent } from './target_component';

function createMulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
}

function freezeRosterSpawns(
    matchController: import('./conquest_match').ConquestMatchController,
    untilMs = 999_999_999,
): void {
    for (const r of matchController.rosterValues()) {
        r.respawnAt = untilMs;
        r.respawnRemainingMs = untilMs;
        r.initialLaunchSlot = undefined;
    }
}

describe('Strategic Conquest/FFA Bot AI & Headless 3-System Simulation', () => {
    let originalRandom: () => number;

    beforeEach(() => {
        originalRandom = Math.random;
        Math.random = createMulberry32(0xC040E57);
    });

    afterEach(() => {
        Math.random = originalRandom;
    });

    it('Micro-Sim 1 (David vs Goliath): Tier 0 Shuttle refuses suicide attack against Tier 5 Cruiser, flees when hit, docks at a different safe planet to heal gradually, and relocates/jumps away', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        // Remove any auto-launched bot from the initial hydration step
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }
        // Reset roster bot ffa-0 so we can track its real docking & gradual healing
        const davidRoster = sim.matchController.getRosterBot('ffa-0')!;
        davidRoster.alive = true;
        davidRoster.spawnedInWorld = true;
        davidRoster.currentSystem = CONQUEST_SOL_SYSTEM;
        davidRoster.docked = undefined;

        const davidState: ConquestBotState = {
            botId: 'ffa-0',
            callsign: 'David Shuttle',
            archetype: 'interceptor',
            personality: 'upgrader',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 0,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const goliathState: ConquestBotState = {
            botId: 'ffa-6',
            callsign: 'Goliath Cruiser',
            archetype: 'capital',
            personality: 'raider',
            mode: 'attack',
            factionGovt: AURORAN_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 5,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const goliathRoster = sim.matchController.getRosterBot('ffa-6')!;
        goliathRoster.alive = true;
        goliathRoster.spawnedInWorld = true;
        goliathRoster.currentSystem = CONQUEST_SOL_SYSTEM;
        goliathRoster.tier = 5;

        // Place Goliath camping Earth (0, 0) from (-260, 140) (295u from Earth -> Earth is camped!)
        // and David at (840, -380) (~1,216u from Goliath: inside 1,400u threat awareness,
        // closer to Mars [1120, -680], so David flees, avoids Earth, docks at Mars, heals gradually, and relocates/jumps away!)
        const davidEnt = spawnConquestBotEntity(
            sim.gameData,
            budget,
            davidState,
            new Position(840, -380),
            new Angle(0),
            new Vector(60, -60),
        )!;
        const goliathEnt = spawnConquestBotEntity(
            sim.gameData,
            budget,
            goliathState,
            new Position(-260, 140),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const davidUuid = 'david-shuttle';
        const goliathUuid = 'goliath-cruiser';
        solWorld.entities.set(davidUuid, davidEnt);
        solWorld.entities.set(goliathUuid, goliathEnt);
        sim.matchController.markBotSpawned('ffa-0', CONQUEST_SOL_SYSTEM, davidUuid, 'nova:128');
        sim.matchController.markBotSpawned('ffa-6', CONQUEST_SOL_SYSTEM, goliathUuid, goliathEnt.components.get(ShipComponent)?.id);
        await sim.flushAsync();

        // Verify physics-grounded combat profile ranks Goliath >> David
        const davidProfile = evaluateShipCombatProfile({
            shipId: 'nova:128',
            botTier: 0,
            shield: davidEnt.components.get(ShieldComponent),
            armor: davidEnt.components.get(ArmorComponent),
            gameData: sim.gameData,
        });
        const goliathProfile = evaluateShipCombatProfile({
            shipId: goliathEnt.components.get(ShipComponent)?.id,
            botTier: 5,
            shield: goliathEnt.components.get(ShieldComponent),
            armor: goliathEnt.components.get(ArmorComponent),
            gameData: sim.gameData,
        });
        expect(goliathProfile.combatRating).toBeGreaterThan(davidProfile.combatRating * 4);

        // Simulate Goliath landing a heavy hit on David (bringing David down to ~35% HP)
        const dShield = davidEnt.components.get(ShieldComponent)!;
        const dArmor = davidEnt.components.get(ArmorComponent)!;
        dShield.current = 0;
        dArmor.current = Math.round(dArmor.max * 0.78);
        solWorld.emitNow(
            AppliedDamageEvent,
            { shield: 55, armor: 10, damager: goliathUuid },
            [davidUuid],
        );

        // Hold Goliath camping Earth so David must pick a DIFFERENT safe planet (Mars)!
        let davidEverAttackedGoliath = false;
        let davidFled = false;
        let davidDockedNonEarth = false;
        let davidDockedPlanetId: string | undefined;
        let davidUndockedDwellMs: number | undefined;
        let davidEscapedToAdjacentSystem = false;
        let davidRelocatedAwayAfterUndock = false;

        for (let tick = 0; tick < 600; tick++) {
            const gMov = goliathEnt.components.get(MovementStateComponent);
            if (gMov) {
                gMov.position = new Position(-260, 140);
                gMov.velocity = new Vector(0, 0);
            }
            await sim.step(1);

            const liveDavidEntry = sim.getLiveBots().find(b =>
                b.entity.components.get(ConquestBotComponent)?.botId === 'ffa-0');
            if (liveDavidEntry) {
                const st = liveDavidEntry.entity.components.get(ConquestBotComponent)!;
                const tgt = liveDavidEntry.entity.components.get(TargetComponent)?.target;
                if (st.mode === 'attack' && tgt === goliathUuid) {
                    davidEverAttackedGoliath = true;
                }
                if (st.mode === 'retreat') {
                    davidFled = true;
                }
                if (davidUndockedDwellMs !== undefined) {
                    const dMov = liveDavidEntry.entity.components.get(MovementStateComponent);
                    if (dMov) {
                        const distFromGoliath = Math.sqrt(
                            wrappedDistSq(dMov.position.x, dMov.position.y, -260, 140),
                        );
                        const distFromDockPlanet = davidDockedPlanetId === SIM_PLANETS.solMars.id
                            ? Math.sqrt(wrappedDistSq(dMov.position.x, dMov.position.y, SIM_PLANETS.solMars.pos[0], SIM_PLANETS.solMars.pos[1]))
                            : Math.sqrt(wrappedDistSq(dMov.position.x, dMov.position.y, SIM_PLANETS.solLuna.pos[0], SIM_PLANETS.solLuna.pos[1]));
                        if (distFromGoliath > 900 && (distFromDockPlanet > 300 || st.mode === 'jump_escape')) {
                            davidRelocatedAwayAfterUndock = true;
                        }
                    }
                }
            }

            const dockedNow = sim.matchController.getRosterBot('ffa-0')?.docked;
            if (dockedNow && davidDockedPlanetId === undefined) {
                davidDockedPlanetId = dockedNow.planetId;
                if (dockedNow.planetId !== SIM_PLANETS.solEarth.id) {
                    davidDockedNonEarth = true;
                }
            }
            const undockRec = sim.telemetry.undockRecords.find(r => r.botId === 'ffa-0');
            if (undockRec && davidUndockedDwellMs === undefined) {
                davidUndockedDwellMs = undockRec.dwellMs;
            }
            if (davidRoster.currentSystem !== CONQUEST_SOL_SYSTEM) {
                davidEscapedToAdjacentSystem = true;
                break;
            }
        }

        expect(davidEverAttackedGoliath).toBeFalse();
        expect(davidFled).toBeTrue();
        expect(davidDockedNonEarth).toBeTrue();
        expect(davidUndockedDwellMs).toBeDefined();
        const davidUndockRecord = sim.telemetry.undockRecords.find(r => r.botId === 'ffa-0');
        expect(davidUndockRecord?.endHealthRatio).toBeGreaterThanOrEqual(0.98);
        // Damaged bot heals gradually at 0.25/s -> must take > 1.5s (not instant 0ms reset!)
        expect(davidUndockedDwellMs!).toBeGreaterThan(1_500);
        // After healing, David must genuinely escape via hyperjump OR relocate far from Goliath/dock planet
        expect(davidEscapedToAdjacentSystem || davidRelocatedAwayAfterUndock).toBeTrue();
    });

    it('Micro-Sim 2 (Predator vs Prey): Strong Tier 4 Cruiser hunts nearby winnable prey and scores a kill without chasing across the whole map', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        const hunterState: ConquestBotState = {
            botId: 'ffa-0',
            callsign: 'Hunter Cruiser',
            archetype: 'capital',
            personality: 'raider',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 4,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const farPreyState: ConquestBotState = {
            botId: 'ffa-1',
            callsign: 'Far Scout',
            archetype: 'interceptor',
            personality: 'upgrader',
            mode: 'gather',
            factionGovt: AURORAN_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 1,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const nearPreyState: ConquestBotState = {
            botId: 'ffa-2',
            callsign: 'Near Gunboat',
            archetype: 'gunship',
            personality: 'guardian',
            mode: 'attack',
            factionGovt: AURORAN_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 2,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };

        const hunter = spawnConquestBotEntity(sim.gameData, budget, hunterState, new Position(0, 0))!;
        const farPrey = spawnConquestBotEntity(sim.gameData, budget, farPreyState, new Position(3_200, 0))!;
        const nearPrey = spawnConquestBotEntity(sim.gameData, budget, nearPreyState, new Position(420, 0))!;
        // Weaken nearPrey slightly so the firefight concludes cleanly within a few seconds
        const nearShield = nearPrey.components.get(ShieldComponent)!;
        nearShield.current = Math.round(nearShield.max * 0.45);

        solWorld.entities.set('hunter', hunter);
        solWorld.entities.set('far-prey', farPrey);
        solWorld.entities.set('near-prey', nearPrey);
        await sim.flushAsync();

        await sim.step(10);
        // Must lock onto the nearby winnable target, NOT the far ship 3,200u away!
        expect(hunter.components.get(TargetComponent)?.target).toBe('near-prey');

        // Step up to 25 simulated seconds until near-prey is destroyed
        let nearPreyKilled = false;
        for (let i = 0; i < 500; i++) {
            await sim.step(1);
            if (!solWorld.entities.has('near-prey')) {
                nearPreyKilled = true;
                break;
            }
        }
        expect(nearPreyKilled).toBeTrue();

        // After killing near-prey, hunter must NOT chase far-prey at 3,200u (> 1,650u max pursuit range)
        const farMov = farPrey.components.get(MovementStateComponent);
        if (farMov) {
            farMov.position = new Position(3_200, 0);
            farMov.velocity = new Vector(0, 0);
        }
        await sim.step(10);
        expect(hunter.components.get(TargetComponent)?.target).not.toBe('far-prey');
    });

    it('Micro-Sim 3 (Zero Fake Credits): Bots mine drifting asteroids + orbit-harvest planets, trade across different planets, buy Conquest outfits and upgrade hulls', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 10,
            disableAutoAsteroids: false,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // Launch 2 peaceful workers in Sol (1 asteroid miner, 1 planetary harvester)
        const r0 = sim.matchController.getRosterBot('ffa-0')!;
        const r1 = sim.matchController.getRosterBot('ffa-1')!;
        const minerState: ConquestBotState = {
            botId: 'ffa-0',
            callsign: r0.callsign,
            archetype: 'gunship',
            personality: 'upgrader',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 0,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const harvesterState: ConquestBotState = {
            botId: 'ffa-1',
            callsign: r1.callsign,
            archetype: 'interceptor',
            personality: 'upgrader',
            mode: 'harvest',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 0,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };

        const minerEnt = spawnConquestBotEntity(sim.gameData, budget, minerState, new Position(360, 0))!;
        const harvesterEnt = spawnConquestBotEntity(sim.gameData, budget, harvesterState, new Position(-120, 80))!;
        const mId = uuid();
        const hId = uuid();
        solWorld.entities.set(mId, minerEnt);
        solWorld.entities.set(hId, harvesterEnt);
        sim.matchController.markBotSpawned('ffa-0', CONQUEST_SOL_SYSTEM, mId, 'nova:128');
        sim.matchController.markBotSpawned('ffa-1', CONQUEST_SOL_SYSTEM, hId, 'nova:128');
        await sim.flushAsync();

        let sawHarvestBeam = false;
        for (let i = 0; i < 2_600; i++) {
            await sim.step(1);
            if (!sawHarvestBeam) {
                for (const ent of solWorld.entities.values()) {
                    if (ent.components.get(HarvestBeamStateComponent)?.active) {
                        sawHarvestBeam = true;
                        break;
                    }
                }
            }
        }

        const tel = sim.telemetry;
        expect(tel.asteroidsDestroyedByBots).toBeGreaterThan(0);
        expect(tel.oreChunksScooped).toBeGreaterThan(0);
        expect(tel.planetHarvestTons).toBeGreaterThan(0);
        expect(sawHarvestBeam).toBeTrue();
        expect(tel.cargoSalesCount).toBeGreaterThan(0);
        expect(tel.crossPlanetSalesCount).toBeGreaterThan(0);
        expect(tel.totalCreditsFromSales).toBeGreaterThan(20_000);
        expect(tel.hullUpgradesCount).toBeGreaterThan(0);
        expect(tel.outfitsPurchasedCount).toBeGreaterThan(0);
    });

    it('Full 240s Headless 3-System FFA Arena Sim (16 bots): proves real mining, planetary harvesting, cross-planet trading, outfits & hull upgrades, strength-gated combat, strategic fleeing, gradual healing, and 3-system circulation', async () => {
        const wallStart = performance.now();
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 12,
        });

        await sim.stepSeconds(240);
        const wallMs = performance.now() - wallStart;
        const tel = sim.telemetry;

        const avgAttackRatio = tel.attackInitiations.length > 0
            ? tel.attackInitiations.reduce((s, a) => s + a.ratio, 0) / tel.attackInitiations.length
            : 0;
        const suicideAttacks = tel.attackInitiations.filter(
            a => a.ratio < 0.78 && a.targetHealthRatio > 0.30,
        );
        const systemsWithBots = new Set<string>();
        for (const sample of tel.botsPerSystemSamples) {
            for (const [sysId, count] of Object.entries(sample)) {
                if (count > 0) systemsWithBots.add(sysId);
            }
        }

        // Check zero stuck/leaked roster bots
        let stuckDocked = 0;
        for (const r of sim.matchController.rosterValues()) {
            if (r.docked && r.docked.dockedElapsedMs > 15_000) {
                stuckDocked++;
            }
        }

        console.log(
            `[SIM FFA 240s] wall=${wallMs.toFixed(0)}ms | rocks=${tel.asteroidsDestroyedByBots} ore=${tel.oreTonsScooped}t `
            + `harvest=${tel.planetHarvestTons}t(${tel.harvestedPlanetIds.size} planets) | `
            + `sales=${tel.cargoSalesCount} (xPlanet=${tel.crossPlanetSalesCount}, xSys=${tel.crossSystemSalesCount}, cr=${tel.totalCreditsFromSales}) | `
            + `upgrades=${tel.hullUpgradesCount} (maxT=${tel.maxTierReached}) outfits=${tel.outfitsPurchasedCount} | `
            + `docks=${tel.dockCount}/${tel.undockCount} escJumps=${tel.escapeJumpsAfterUndock} jumps=${tel.jumpsCompleted} | `
            + `attacks=${tel.attackInitiations.length} (avgRatio=${avgAttackRatio.toFixed(2)}, suicides=${suicideAttacks.length}) `
            + `flees=${tel.fleeInitiations.length} kills=${tel.shipKills} damagedDocks=${tel.damagedDockDwellsMs.length}`,
        );

        // 1. Real economy (zero fake passive credits; inhabited ports are markets only,
        // so asteroid mining & uninhabited moon extraction drive hauling sales!)
        expect(tel.asteroidsDestroyedByBots).toBeGreaterThan(5);
        expect(tel.oreTonsScooped).toBeGreaterThan(10);
        expect(tel.asteroidsDestroyedByBots + tel.planetHarvestTons).toBeGreaterThan(20);
        expect(tel.cargoSalesCount).toBeGreaterThan(8);
        expect(tel.crossPlanetSalesCount + tel.crossSystemSalesCount).toBeGreaterThan(3);
        expect(tel.totalCreditsFromSales).toBeGreaterThan(100_000);

        // 2. Real progression (hull tiers + Conquest outfits)
        expect(tel.hullUpgradesCount).toBeGreaterThan(8);
        expect(tel.maxTierReached).toBeGreaterThanOrEqual(2);
        expect(tel.outfitsPurchasedCount).toBeGreaterThanOrEqual(2);

        // 3. Real docking & gradual repair (all docks enforce min dwell; damaged non-upgraded docks take > 1.5s;
        //    deterministic damaged gradual repair > 1.5s is also unconditionally asserted in Micro-Sim 1)
        expect(tel.dockCount).toBeGreaterThan(8);
        expect(tel.undockCount).toBeGreaterThan(6);
        expect(tel.undockRecords.length).toBeGreaterThan(6);
        expect(Math.min(...tel.undockRecords.map(r => r.dwellMs))).toBeGreaterThanOrEqual(1_150);
        if (tel.damagedDockDwellsMs.length > 0) {
            expect(Math.min(...tel.damagedDockDwellsMs)).toBeGreaterThan(1_500);
        }

        // 4. Strength-gated combat & strategic fleeing (zero suicide dives into vastly stronger ships!)
        expect(suicideAttacks.length).toBe(0);
        expect(tel.attackInitiations.length).toBeGreaterThan(0);
        expect(avgAttackRatio).toBeGreaterThanOrEqual(0.95);
        expect(tel.fleeInitiations.length).toBeGreaterThan(0);

        // 5. Cross-system circulation & anti-deadlock invariants
        expect(tel.jumpsCompleted).toBeGreaterThan(2);
        expect(systemsWithBots.size).toBe(CONQUEST_CORRIDOR_SYSTEMS.length);
        expect(stuckDocked).toBe(0);
        expect(sim.getLiveBots().length + [...sim.matchController.rosterValues()].filter(r => r.docked).length).toBeGreaterThan(4);
    }, 20_000);

    it('Full 180s Headless 3-System Team Conquest Sim (16 bots, 8 Fed vs 8 Auroran): proves faction economy, upgrades, Frontier pushing, strategic retreats, and zero friendly-fire chaos', async () => {
        const wallStart = performance.now();
        const sim = await createHeadlessConquestSim({
            ruleset: 'conquest',
            initialAsteroidsPerSystem: 12,
        });

        await sim.stepSeconds(180);
        const wallMs = performance.now() - wallStart;
        const tel = sim.telemetry;

        const suicideAttacks = tel.attackInitiations.filter(
            a => a.ratio < 0.78 && a.targetHealthRatio > 0.30,
        );
        let rogueBotsNow = 0;
        for (const { entity } of sim.getLiveBots()) {
            if (isBotRogue(entity.components.get(ConquestBotComponent), sim.nowMs)) {
                rogueBotsNow++;
            }
        }
        let stuckDocked = 0;
        for (const r of sim.matchController.rosterValues()) {
            if (r.docked && r.docked.dockedElapsedMs > 15_000) {
                stuckDocked++;
            }
        }

        const frontierJumps = (tel.jumpsByRoute.get(`${CONQUEST_SOL_SYSTEM}->${CONQUEST_FRONTIER_SYSTEM}`) ?? 0)
            + (tel.jumpsByRoute.get(`${CONQUEST_AURORA_SYSTEM}->${CONQUEST_FRONTIER_SYSTEM}`) ?? 0);

        console.log(
            `[SIM CONQUEST 180s] wall=${wallMs.toFixed(0)}ms | rocks=${tel.asteroidsDestroyedByBots} ore=${tel.oreTonsScooped}t `
            + `harvest=${tel.planetHarvestTons}t | sales=${tel.cargoSalesCount} (cr=${tel.totalCreditsFromSales}) | `
            + `upgrades=${tel.hullUpgradesCount} (maxT=${tel.maxTierReached}) outfits=${tel.outfitsPurchasedCount} | `
            + `frontierJumps=${frontierJumps} totalJumps=${tel.jumpsCompleted} | `
            + `attacks=${tel.attackInitiations.length} (suicides=${suicideAttacks.length}) flees=${tel.fleeInitiations.length} rogues=${rogueBotsNow}`,
        );

        expect(tel.asteroidsDestroyedByBots + tel.planetHarvestTons).toBeGreaterThan(20);
        expect(tel.cargoSalesCount).toBeGreaterThan(5);
        expect(tel.hullUpgradesCount).toBeGreaterThan(5);
        expect(tel.maxTierReached).toBeGreaterThanOrEqual(2);
        expect(tel.outfitsPurchasedCount).toBeGreaterThan(0);
        expect(frontierJumps).toBeGreaterThan(0);
        expect(suicideAttacks.length).toBe(0);
        expect(rogueBotsNow).toBeLessThanOrEqual(3); // No mass friendly-fire civil war
        expect(stuckDocked).toBe(0);
    }, 20_000);

    it('Regression (a): Admin resetBots & resetMatch with active and docked high-tier bots causes zero resurrection or roster corruption', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // Spawn an active Tier 4 bot right on Earth ready to dock on the very next tick,
        // and place a second Tier 5 bot already docked on Mars.
        const activeState: ConquestBotState = {
            botId: 'ffa-0',
            callsign: 'Whale Active',
            archetype: 'capital',
            personality: 'upgrader',
            mode: 'haul',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 4,
            gatheredCredits: 80_000,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: true,
        };
        const activeEnt = spawnConquestBotEntity(
            sim.gameData,
            budget,
            activeState,
            new Position(0, 0),
        )!;
        solWorld.entities.set('whale-active-uuid', activeEnt);
        sim.matchController.markBotSpawned('ffa-0', CONQUEST_SOL_SYSTEM, 'whale-active-uuid', 'nova:140');
        sim.matchController.markBotSpawned('ffa-1', CONQUEST_SOL_SYSTEM, 'whale-docked-uuid', 'nova:141');
        const dockedAccepted = sim.matchController.dockRosterBot('ffa-1', 'whale-docked-uuid', {
            planetId: SIM_PLANETS.solMars.id,
            planetName: SIM_PLANETS.solMars.name,
            planetPos: [...SIM_PLANETS.solMars.pos],
            planetRadius: 80,
            systemId: CONQUEST_SOL_SYSTEM,
            dockedAt: sim.nowMs,
            dockedElapsedMs: 500,
            hullUpgraded: false,
            startHealthRatio: 0.4,
            shieldRatio: 0.5,
            armorRatio: 0.5,
            escapeAfterUndock: false,
            nextMode: 'gather',
            botState: { ...activeState, botId: 'ffa-1', tier: 5 },
        });
        expect(dockedAccepted).toBeTrue();
        await sim.step(1);

        // Trigger admin resetBots! On this exact tick, old entity 'whale-active-uuid' must NOT
        // run tactical AI or dock/sync into the fresh Tier 0 roster, and docked 'ffa-1' is wiped!
        sim.matchController.resetBots(sim.nowMs);
        await sim.step(1);

        expect(solWorld.entities.has('whale-active-uuid')).toBeFalse();
        const fresh0 = sim.matchController.getRosterBot('ffa-0')!;
        const fresh1 = sim.matchController.getRosterBot('ffa-1')!;
        expect(fresh0.alive).toBeFalse();
        expect(fresh0.tier).toBe(0);
        expect(fresh0.docked).toBeUndefined();
        expect(fresh1.alive).toBeFalse();
        expect(fresh1.tier).toBe(0);
        expect(fresh1.docked).toBeUndefined();

        // Defense-in-depth: stale entityUuid cannot corrupt roster via direct calls either
        sim.matchController.syncRosterBotProgress('ffa-0', CONQUEST_SOL_SYSTEM, 5, 99_999, 'whale-active-uuid');
        expect(sim.matchController.getRosterBot('ffa-0')!.tier).toBe(0);
        expect(sim.matchController.dockRosterBot('ffa-0', 'whale-active-uuid', {
            planetId: SIM_PLANETS.solEarth.id,
            planetName: SIM_PLANETS.solEarth.name,
            planetPos: [0, 0],
            planetRadius: 80,
            systemId: CONQUEST_SOL_SYSTEM,
            dockedAt: sim.nowMs,
            dockedElapsedMs: 0,
            hullUpgraded: false,
            startHealthRatio: 1,
            shieldRatio: 1,
            armorRatio: 1,
            escapeAfterUndock: false,
            nextMode: 'gather',
            botState: activeState,
        })).toBeFalse();

        // Also test startNewRound / resetMatch wiping docked bots cleanly
        sim.matchController.resetMatch(sim.nowMs, true);
        await sim.step(1);
        for (const r of sim.matchController.rosterValues()) {
            expect(r.docked).toBeUndefined();
            expect(r.tier).toBe(0);
        }
    });

    it('Regression (b): Dying/exploding bots (DestructionStartedComponent or armor <= 0) cannot dock, harvest, or jump', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // 1. Dying bot sitting directly on Earth in 'haul' mode must NOT dock!
        const dyingHauler = spawnConquestBotEntity(
            sim.gameData,
            budget,
            {
                botId: 'ffa-0',
                callsign: 'Dying Hauler',
                archetype: 'gunship',
                personality: 'upgrader',
                mode: 'haul',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 50_000,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: true,
            },
            new Position(0, 0),
        )!;
        dyingHauler.components.set(DestructionStartedComponent, true);
        dyingHauler.components.set(HarvestBeamStateComponent, {
            active: true,
            planetId: SIM_PLANETS.solEarth.id,
            planetUuid: `planet ${SIM_PLANETS.solEarth.id}`,
            commodity: 'Luxury Goods',
            rarity: 'rare',
            progress: 0.5,
        });
        solWorld.entities.set('dying-hauler', dyingHauler);
        sim.matchController.markBotSpawned('ffa-0', CONQUEST_SOL_SYSTEM, 'dying-hauler', 'nova:129');

        // 2. Dying bot mid-jump in 'departing' phase must have its jump cancelled and NEVER transfer!
        const dyingJumper = spawnConquestBotEntity(
            sim.gameData,
            budget,
            {
                botId: 'ffa-1',
                callsign: 'Dying Jumper',
                archetype: 'interceptor',
                personality: 'raider',
                mode: 'jump_escape',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 2,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(2_000, 0),
        )!;
        initiateShipJump(dyingJumper, CONQUEST_SOL_SYSTEM, CONQUEST_FRONTIER_SYSTEM, sim.nowMs);
        dyingJumper.components.get(ArmorComponent)!.current = 0;
        dyingJumper.components.set(DestructionStartedComponent, true);
        solWorld.entities.set('dying-jumper', dyingJumper);
        sim.matchController.markBotSpawned('ffa-1', CONQUEST_SOL_SYSTEM, 'dying-jumper', 'nova:144');

        await sim.step(3);

        // Dying hauler never docked and its harvest beam was cleared!
        expect(sim.matchController.getRosterBot('ffa-0')!.docked).toBeUndefined();
        expect(dyingHauler.components.has(HarvestBeamStateComponent)).toBeFalse();
        // Dying jumper had its JumpStateComponent cancelled and never transferred to Frontier!
        expect(dyingJumper.components.has(JumpStateComponent)).toBeFalse();
        expect(sim.matchController.getRosterBot('ffa-1')!.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
    });

    it('Regression (c): Cross-room clock skew (+60s offset between Sol and Frontier) does not falsely kill transferring bots or stall docked/respawning bots', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'conquest',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const frontierWorld = sim.getWorld(CONQUEST_FRONTIER_SYSTEM);
        const solTime = solWorld.resources.get(TimeResource)!;
        const frontierTime = frontierWorld.resources.get(TimeResource)!;

        // Apply +60,000ms clock skew: Frontier is 60s ahead of Sol!
        solTime.time = 10_000;
        frontierTime.time = 70_000;
        solTime.delta_ms = 50;
        solTime.delta_s = 0.05;
        frontierTime.delta_ms = 50;
        frontierTime.delta_s = 0.05;

        // 1. Transfer initiated from Sol (t=10_000) to Frontier (t=70_000) must NOT be killed by 60s skew!
        sim.matchController.markBotTransferred('fed-0', CONQUEST_FRONTIER_SYSTEM, 2, 5_000, solTime.time);
        for (let i = 0; i < 10; i++) {
            frontierTime.time += 50;
            frontierWorld.step();
        }
        expect(sim.matchController.getRosterBot('fed-0')!.alive).toBeTrue();

        // Enqueue the transfer packet -> bot arrives cleanly in Frontier!
        enqueueConquestBotTransfer({
            from: CONQUEST_SOL_SYSTEM,
            to: CONQUEST_FRONTIER_SYSTEM,
            departurePosition: [1_000, 0],
            matchGeneration: sim.matchController.getMatchGeneration(),
            botResetGeneration: sim.matchController.getBotResetGeneration(),
            botState: {
                botId: 'fed-0',
                callsign: 'Skew Pilot',
                archetype: 'interceptor',
                personality: 'raider',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 2,
                gatheredCredits: 5_000,
                lastModeSwitchAt: solTime.time,
                upgradePending: false,
            },
        }, sim.transferQueue);
        frontierTime.time += 50;
        frontierWorld.step();
        expect(sim.matchController.getRosterBot('fed-0')!.spawnedInWorld).toBeTrue();

        // 2. Bot dies in Frontier (t=70_550) with 2s respawn cooldown -> Sol (t=10_000) MUST respawn it in ~2s!
        sim.matchController.markBotDied('fed-0', frontierTime.time, 2_000);
        for (let i = 0; i < 45; i++) {
            solTime.time += 50;
            solWorld.step();
        }
        expect(sim.matchController.getRosterBot('fed-0')!.alive).toBeTrue();
        expect(sim.matchController.getRosterBot('fed-0')!.spawnedInWorld).toBeTrue();

        // 3. Docked bot with dockedAt recorded at skewed timestamp still undocks in ~1.25s of Sol dt!
        const spawnedUuid = sim.matchController.getRosterBot('fed-0')!.entityUuid!;
        const dockedOk = sim.matchController.dockRosterBot('fed-0', spawnedUuid, {
            planetId: SIM_PLANETS.solEarth.id,
            planetName: SIM_PLANETS.solEarth.name,
            planetPos: [0, 0],
            planetRadius: 80,
            systemId: CONQUEST_SOL_SYSTEM,
            dockedAt: 999_999, // Wildly skewed timestamp!
            dockedElapsedMs: 0,
            hullUpgraded: true,
            startHealthRatio: 1,
            shieldRatio: 1,
            armorRatio: 1,
            escapeAfterUndock: false,
            nextMode: 'gather',
            botState: {
                botId: 'fed-0',
                callsign: 'Skew Pilot',
                archetype: 'interceptor',
                personality: 'raider',
                mode: 'gather',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 0,
                gatheredCredits: 0,
                lastModeSwitchAt: solTime.time,
                upgradePending: false,
            },
        });
        expect(dockedOk).toBeTrue();
        solWorld.entities.delete(spawnedUuid);
        for (let i = 0; i < 30; i++) {
            solTime.time += 50;
            solWorld.step();
        }
        expect(sim.matchController.getRosterBot('fed-0')!.docked).toBeUndefined();
        expect(sim.matchController.getRosterBot('fed-0')!.spawnedInWorld).toBeTrue();
    });

    it('Regression (d): In-place hull upgrade preserves ownedOutfits with ShipOutfitsProvider active AND ConquestBotComponent suppresses server-only WebSocket deltas', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        const deltaMaker = solWorld.resources.get(DeltaResource)!;

        const botState: ConquestBotState = {
            callsign: 'Outfitted Miner',
            archetype: 'gunship',
            personality: 'upgrader',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 1,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
            ownedOutfits: {
                'conquest:mining_tractor': 1,
                'conquest:shield_overcharger': 1,
            },
        };
        const botEnt = spawnConquestBotEntity(sim.gameData, budget, botState, new Position(300, 0))!;
        solWorld.entities.set('outfitted-bot', botEnt);
        await sim.step(2);

        // Upgrade hull in-place to Tier 2 while keeping ownedOutfits
        const tier2Ship = sim.gameData.data.Ship.getCached('nova:145')!;
        applyConquestBotHullAndOutfitsSync(botEnt, tier2Ship, botState.ownedOutfits, sim.gameData, {
            setShipComponent: true,
            restoreHealth: true,
        });
        await sim.step(3);
        await sim.flushAsync();

        // ShipOutfitsProvider MUST NOT have clobbered our Conquest ownedOutfits!
        const outfits = botEnt.components.get(OutfitsStateComponent)!;
        expect(outfits.get('conquest:mining_tractor')?.count).toBe(1);
        expect(outfits.get('conquest:shield_overcharger')?.count).toBe(1);

        // Verify ConquestBotComponent slim delta replication:
        // Consume initial full state first
        deltaMaker.getDelta(botEnt);
        // Mutating server-only fields emits ZERO ConquestBotComponent deltas!
        botState.gatheredCredits += 25_000;
        botState.lastModeSwitchAt += 1_000;
        botState.upgradePending = true;
        botState.carriedCargo = [{ commodity: 'Rare Crystals', tons: 5 }];
        const noDelta = deltaMaker.getDelta(botEnt);
        expect(noDelta?.componentDeltas?.has(ConquestBotComponent.name) ?? false).toBeFalse();

        // Mutating client-visible field (`tier`) DOES emit a slim delta!
        botState.tier = 2;
        const tierDelta = deltaMaker.getDelta(botEnt);
        expect(tierDelta?.componentDeltas?.has(ConquestBotComponent.name)).toBeTrue();
    });

    it('Regression (e): Team Conquest bot in rival faction homeworld refuses to dock/trade there and routes out toward Frontier/home', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'conquest',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const auroraWorld = sim.getWorld(CONQUEST_AURORA_SYSTEM);
        const budget = auroraWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...auroraWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                auroraWorld.entities.delete(id);
            }
        }

        // Place a Federation bot carrying sellable cargo + upgrade credits RIGHT ON Aurora Prime!
        const fedInvaderState: ConquestBotState = {
            botId: 'fed-0',
            callsign: 'Fed Raider',
            archetype: 'gunship',
            personality: 'upgrader',
            mode: 'haul',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 2,
            gatheredCredits: 50_000,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: true,
            carriedCargo: [{ commodity: 'Rare Crystals', tons: 8, originSystemId: CONQUEST_FRONTIER_SYSTEM }],
        };
        const fedInvader = spawnConquestBotEntity(
            sim.gameData,
            budget,
            fedInvaderState,
            new Position(0, 0),
        )!;
        auroraWorld.entities.set('fed-invader', fedInvader);
        sim.matchController.markBotSpawned('fed-0', CONQUEST_AURORA_SYSTEM, 'fed-invader', 'nova:145');

        // Step 15 simulated seconds: must NEVER dock on Aurora Prime and must jump out to Frontier!
        let everDockedInAurora = false;
        let jumpedBackToFrontier = false;
        for (let i = 0; i < 300; i++) {
            await sim.step(1);
            const r = sim.matchController.getRosterBot('fed-0')!;
            if (r.docked && r.docked.systemId === CONQUEST_AURORA_SYSTEM) {
                everDockedInAurora = true;
            }
            if (r.currentSystem === CONQUEST_FRONTIER_SYSTEM) {
                jumpedBackToFrontier = true;
                break;
            }
        }

        expect(everDockedInAurora).toBeFalse();
        expect(jumpedBackToFrontier).toBeTrue();
    });

    it('Regression (f): Distant flying-away Tier-5 Cruiser does not mask a close rushing Tier-4 Destroyer in force balance & retreat logic', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const budget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // Self: Tier 1 Scout at (0, 0) (guardian keepout = 850u)
        const scoutState: ConquestBotState = {
            callsign: 'Scout',
            archetype: 'interceptor',
            personality: 'guardian',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 1,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const scout = spawnConquestBotEntity(sim.gameData, budget, scoutState, new Position(0, 0))!;
        // Threat A: Tier 6 Carrier at 1,300u (> 850u keepout) flying AWAY (+200, 0)
        const distantCarrier = spawnConquestBotEntity(
            sim.gameData,
            budget,
            { ...scoutState, callsign: 'Distant Carrier', archetype: 'capital', tier: 6, factionGovt: AURORAN_GOVT },
            new Position(1_300, 0),
            new Angle(0),
            new Vector(200, 0),
        )!;
        // Threat B: Tier 4 Gunboat at 450u (inside 850u keepout!) rushing INWARD (-220, 0)
        const closeRusher = spawnConquestBotEntity(
            sim.gameData,
            budget,
            { ...scoutState, callsign: 'Close Rusher', archetype: 'gunship', tier: 4, factionGovt: AURORAN_GOVT },
            new Position(450, 0),
            new Angle(0),
            new Vector(-220, 0),
        )!;

        solWorld.entities.set('scout', scout);
        solWorld.entities.set('distant-carrier', distantCarrier);
        solWorld.entities.set('close-rusher', closeRusher);
        await sim.flushAsync();
        await sim.step(1);

        const scoutProfile = evaluateShipCombatProfile({
            shipId: scout.components.get(ShipComponent)?.id,
            botTier: 1,
            shield: scout.components.get(ShieldComponent),
            armor: scout.components.get(ArmorComponent),
            gameData: sim.gameData,
        });
        const out = botTacticalCache.get(scout)!;
        expect(out).toBeDefined();

        // Distant carrier wins overall strongestThreat*, flying away outside keepout...
        expect(out.strongestThreatUuid).toBe('distant-carrier');
        expect(out.strongestThreatClosing).toBeFalse();
        expect(out.strongestThreatDist!).toBeGreaterThan(1_200);
        // ...while strongestImmediateThreat* MUST capture the close rushing Gunboat!
        expect(out.strongestImmediateThreatRating!).toBeGreaterThan(scoutProfile.combatRating * 1.2);
        expect(out.strongestImmediateThreatDist!).toBeLessThan(600);
        expect(out.strongestImmediateThreatClosing).toBeTrue();

        // And both shouldBotRetreat AND live tactical AI MUST trigger retreat!
        expect(out.retreatRecommended).toBeTrue();
        expect(scoutState.mode).toBe('retreat');
        expect(shouldBotRetreat({
            selfTier: 1,
            selfHealthRatio: 1,
            friendlyPower: out.friendlyPower,
            enemyPower: out.enemyPower,
            maxEnemyTier: out.maxEnemyTier,
            personality: 'guardian',
            isFfa: true,
            selfRating: scoutProfile.combatRating,
            strongestThreatRating: out.strongestThreatRating,
            strongestThreatDist: out.strongestThreatDist,
            strongestThreatClosing: out.strongestThreatClosing,
            strongestImmediateThreatRating: out.strongestImmediateThreatRating,
            strongestImmediateThreatDist: out.strongestImmediateThreatDist,
            strongestImmediateThreatClosing: out.strongestImmediateThreatClosing,
        })).toBeTrue();
    });

    it('Regression (g): Roster bot animates 800ms landing descent, aborts on combat damage with backoff, completes uninterrupted dock, and relaunches with 480ms ascending animation', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.worlds.get(CONQUEST_SOL_SYSTEM)!;
        const solBudget = solWorld.resources.get(EntityBudgetResource)!;
        const earth = SIM_PLANETS.solEarth;
        const rosterBot = [...sim.matchController.rosterValues()][0]!;

        const botState: ConquestBotState = {
            botId: rosterBot.botId,
            callsign: rosterBot.callsign,
            archetype: 'interceptor',
            personality: 'upgrader',
            mode: 'haul',
            factionGovt: rosterBot.factionGovt,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 0,
            gatheredCredits: 35_000,
            lastModeSwitchAt: 0,
            upgradePending: true,
        };
        const bot = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            botState,
            new Position(earth.pos[0] + 60, earth.pos[1]),
            new Angle(0),
            new Vector(0, 0),
        )!;
        solWorld.entities.set('landing-bot', bot);
        sim.matchController.markBotSpawned(rosterBot.botId, CONQUEST_SOL_SYSTEM, 'landing-bot', 'nova:128');
        await sim.flushAsync();

        // 1. Stepping once at the planet starts the 800ms descent animation instead of instant vanishing!
        await sim.step(1);
        expect(solWorld.entities.has('landing-bot')).toBeTrue();
        const descentState = bot.components.get(LandingStateComponent);
        expect(descentState).toBeDefined();
        expect(descentState?.phase).toBe('descending');
        expect(descentState?.durationMs).toBe(BOT_LANDING_DESCENT_DURATION_MS);

        // 2. Taking combat damage mid-descent immediately interrupts landing and sets landingRetryAfter backoff!
        await sim.step(3);
        solWorld.emitNow(
            AppliedDamageEvent,
            { shield: 15, armor: 0, damager: 'enemy-1', fromExplosion: false },
            ['landing-bot'],
        );
        expect(bot.components.has(LandingStateComponent)).toBeFalse();
        expect(solWorld.entities.has('landing-bot')).toBeTrue();
        expect(rosterBot.docked).toBeUndefined();
        const brain = bot.components.get(ConquestBotBrainComponent)!;
        const curTime = solWorld.resources.get(TimeResource)!.time;
        expect(brain.landingRetryAfter ?? 0).toBeGreaterThan(curTime);

        // 3. Once backoff clears and the bot is near Earth undisturbed, it descends for 800ms and docks cleanly!
        delete brain.landingRetryAfter;
        bot.components.get(MovementStateComponent)!.position = new Position(earth.pos[0] + 50, earth.pos[1]);
        bot.components.get(ConquestBotComponent)!.mode = 'haul';

        await sim.step(1);
        expect(bot.components.get(LandingStateComponent)?.phase).toBe('descending');
        expect(solWorld.entities.has('landing-bot')).toBeTrue();

        // Advance ~1.2s (> 800ms descent) -> bot finishes descent and docks off-map!
        await sim.step(18);
        expect(solWorld.entities.has('landing-bot')).toBeFalse();
        expect(rosterBot.docked).toBeDefined();

        // 4. Advance until the bot finishes docked dwell/repair and relaunches -> MUST have 480ms ascending animation!
        let relaunchedEntity: import('nova_ecs/entity').Entity | undefined;
        for (let i = 0; i < 120; i++) {
            await sim.step(1);
            if (!rosterBot.docked && rosterBot.entityUuid) {
                relaunchedEntity = solWorld.entities.get(rosterBot.entityUuid);
                if (relaunchedEntity) {
                    break;
                }
            }
        }
        expect(relaunchedEntity).toBeDefined();
        const ascentState = relaunchedEntity!.components.get(LandingStateComponent);
        expect(ascentState).toBeDefined();
        expect(ascentState?.phase).toBe('ascending');
        expect(ascentState?.durationMs).toBe(LANDING_ASCENT_DURATION_MS);

        // After > 480ms, ascending component clears cleanly
        await sim.step(12);
        expect(relaunchedEntity!.components.has(LandingStateComponent)).toBeFalse();
    });

    it('remembers a player grudge across landing & undocking: switches to other tasks while landed, then re-engages when player undocks nearby', async () => {
        const { makeShip } = await import('./make_ship');
        const { createInitialPlayerState, PlayerStateComponent } = await import('./player_state');
        const { MultiplayerData } = await import('nova_ecs/plugins/multiplayer_plugin');

        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const solBudget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // Tier 2 gunship bot (personality 'upgrader' normally ignores players > 600u unless it holds a grudge!)
        const botState: ConquestBotState = {
            botId: 'ffa-2',
            callsign: 'Grudge Hunter',
            archetype: 'gunship',
            personality: 'upgrader',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 2,
            gatheredCredits: 0,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: false,
        };
        const bot = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            botState,
            new Position(0, 0),
            new Angle(0),
            new Vector(0, 0),
        )!;
        solWorld.entities.set('grudge-bot', bot);

        // Human player in a weaker Tier 0 Shuttle who shoots the bot, then lands!
        const shuttleData = sim.gameData.data.Ship.getCached('nova:128')!;
        const makePlayerEntity = (x: number, y: number, owner: string, pilotName = 'Captain') => {
            const pState = createInitialPlayerState();
            pState.gameMode = 'ffa';
            pState.pilotName = pilotName;
            pState.shipId = 'nova:128';
            const ent = makeShip(shuttleData);
            ent.components.set(PlayerStateComponent, pState);
            ent.components.set(MultiplayerData, { owner });
            const mov = ent.components.get(MovementStateComponent)!;
            mov.position = new Position(x, y);
            return ent;
        };

        const playerBeforeLand = makePlayerEntity(0, -400, 'peer-nova', 'Captain');
        solWorld.entities.set('player-session-1', playerBeforeLand);
        await sim.flushAsync();

        // Player lands a shot on the bot -> bot records grudge keyed by stable unique ID, NOT pilotName!
        solWorld.emitNow(
            AppliedDamageEvent,
            { shield: 10, armor: 0, damager: 'player-session-1', fromExplosion: false },
            ['grudge-bot'],
        );
        const brain = bot.components.get(ConquestBotBrainComponent)!;
        expect(brain.memoryByPilotKey?.has('player:peer-nova')).toBeTrue();
        expect(brain.memoryByPilotKey?.has('player:Captain')).toBeFalse();

        // Player lands on Earth (entity disappears from world) -> bot switches to other tasks (harvest/gather)
        solWorld.entities.delete('player-session-1');
        // Advance ~6s so bot leaves attack mode and resumes economy work
        for (let i = 0; i < 60; i++) {
            await sim.step(1);
        }
        expect(bot.components.get(ConquestBotComponent)!.mode).not.toBe('attack');

        // A DIFFERENT innocent player ALSO named "Captain" at 850u (> upgrader's 600u normal sight)
        // MUST NOT inherit the grudge recorded against 'peer-nova'!
        const botPos = bot.components.get(MovementStateComponent)!.position;
        const innocentSameName = makePlayerEntity(botPos.x, botPos.y - 850, 'peer-innocent', 'Captain');
        solWorld.entities.set('player-innocent', innocentSameName);
        await sim.flushAsync();
        await sim.step(6);
        expect(bot.components.get(TargetComponent)?.target).not.toBe('player-innocent');
        solWorld.entities.delete('player-innocent');

        // Original offender undocks with a BRAND-NEW entity UUID at ~850u away -> bot recognizes 'peer-nova' and re-engages!
        const botPosAfter = bot.components.get(MovementStateComponent)!.position;
        const playerAfterUndock = makePlayerEntity(botPosAfter.x, botPosAfter.y - 850, 'peer-nova', 'Captain');
        solWorld.entities.set('player-session-2-fresh-uuid', playerAfterUndock);
        await sim.flushAsync();

        let reengagedFreshPlayer = false;
        for (let i = 0; i < 15; i++) {
            await sim.step(1);
            const curState = bot.components.get(ConquestBotComponent)!;
            const curTarget = bot.components.get(TargetComponent)?.target;
            if (curState.mode === 'attack' && curTarget === 'player-session-2-fresh-uuid') {
                reengagedFreshPlayer = true;
                break;
            }
        }
        expect(reengagedFreshPlayer).toBeTrue();
    });

    it('preserves active pilot memory across bot docking and undocking', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const solBudget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        const earth = SIM_PLANETS.solEarth;
        const rosterBot = [...sim.matchController.rosterValues()][0]!;
        const botState: ConquestBotState = {
            botId: rosterBot.botId,
            callsign: rosterBot.callsign,
            archetype: 'gunship',
            personality: 'upgrader',
            mode: 'haul',
            factionGovt: rosterBot.factionGovt,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 1,
            gatheredCredits: 60_000,
            lastModeSwitchAt: sim.nowMs,
            upgradePending: true,
        };
        const bot = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            botState,
            new Position(earth.pos[0] + 40, earth.pos[1]),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const brain = bot.components.get(ConquestBotBrainComponent)!;
        brain.memoryByPilotKey = new Map([
            ['player:remembered-rival', {
                lastSeenX: 100,
                lastSeenY: -200,
                lastSeenAt: sim.nowMs,
                cameFromAngle: 0,
                lastCombatRating: 120,
                grudgeUntil: sim.nowMs + 45_000,
                attackedMeAt: sim.nowMs,
            }],
            ['player:expired-rival', {
                lastSeenX: 0,
                lastSeenY: 0,
                lastSeenAt: sim.nowMs - 90_000,
                cameFromAngle: 0,
                lastCombatRating: 80,
                grudgeUntil: sim.nowMs - 45_000,
                attackedMeAt: sim.nowMs - 90_000,
            }],
        ]);
        solWorld.entities.set('dock-mem-bot', bot);
        sim.matchController.markBotSpawned(rosterBot.botId, CONQUEST_SOL_SYSTEM, 'dock-mem-bot', 'nova:128');
        await sim.flushAsync();

        // Advance through 800ms landing descent so bot docks off-map
        for (let i = 0; i < 20 && solWorld.entities.has('dock-mem-bot'); i++) {
            await sim.step(1);
        }
        expect(rosterBot.docked).toBeDefined();
        expect(rosterBot.docked?.memoryByPilotKey?.has('player:remembered-rival')).toBeTrue();
        expect(rosterBot.docked?.memoryByPilotKey?.has('player:expired-rival')).toBeFalse();

        // Advance until bot undocks -> relaunched entity MUST still remember the active rival!
        let relaunched: import('nova_ecs/entity').Entity | undefined;
        for (let i = 0; i < 120; i++) {
            await sim.step(1);
            if (!rosterBot.docked && rosterBot.entityUuid) {
                relaunched = solWorld.entities.get(rosterBot.entityUuid);
                if (relaunched) break;
            }
        }
        expect(relaunched).toBeDefined();
        const relaunchedBrain = relaunched!.components.get(ConquestBotBrainComponent)!;
        expect(relaunchedBrain.memoryByPilotKey?.has('player:remembered-rival')).toBeTrue();
    });

    it('focuses on immediate forward-arc contacts over equidistant unseen contacts directly behind the nose', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const solBudget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // Observer bot facing North (Angle 0 -> forward vector (0, -1))
        const hunter = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-1',
                callsign: 'Forward Focus',
                archetype: 'striker',
                personality: 'raider',
                mode: 'gather',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 3,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, 0),
            new Angle(0),
            new Vector(0, 0),
        )!;
        // Two identical winnable Tier 1 targets at exact distance 600u:
        // one directly ahead (0, -600), one directly behind (0, +600)
        const preyFront = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-3',
                callsign: 'Prey Ahead',
                archetype: 'interceptor',
                personality: 'curious',
                mode: 'gather',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, -600),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const preyBehind = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-4',
                callsign: 'Prey Behind',
                archetype: 'interceptor',
                personality: 'curious',
                mode: 'gather',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, 600),
            new Angle(0),
            new Vector(0, 0),
        )!;
        solWorld.entities.set('hunter', hunter);
        solWorld.entities.set('prey-behind', preyBehind);
        solWorld.entities.set('prey-front', preyFront);
        await sim.flushAsync();

        await sim.step(1);
        const cache = botTacticalCache.get(hunter);
        expect(cache?.bestWinnableTargetUuid).toBe('prey-front');
        expect(hunter.components.get(TargetComponent)?.target).toBe('prey-front');
    });

    it('prioritizes high-value rare/jackpot drops over closer common ore, filters sub-ton/guarded ore, abandons stuck chases, and never drops active combat lock within 900u', async () => {
        const { makeOre, OreComponent } = await import('./asteroid_plugin');
        const { findBestValuableOre } = await import('./conquest/tactical_ai');

        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        freezeRosterSpawns(sim.matchController);

        const solWorld = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const solBudget = solWorld.resources.get(EntityBudgetResource)!;
        for (const [id, ent] of [...solWorld.entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                solWorld.entities.delete(id);
            }
        }

        // 1. Direct priority check: jackpot Salvage Core at 420u ahead beats closer common Water Ice at 160u;
        //    sub-ton (< 1 ton) ore is rejected cleanly!
        const commonIce = makeOre('nova:140', 'Water Ice', 2, new Position(0, 160), new Vector(0, 0), 0, 'common');
        const subTonJackpot = makeOre('nova:140', 'Salvage Core', 0.4, new Position(0, -120), new Vector(0, 0), 0, 'jackpot');
        const jackpotCore = makeOre('nova:140', 'Salvage Core', 2, new Position(0, -420), new Vector(0, 0), 0, 'jackpot');
        solWorld.entities.set('ore-common', commonIce);
        solWorld.entities.set('ore-subton', subTonJackpot);
        solWorld.entities.set('ore-jackpot', jackpotCore);

        const oreRows = [
            ['ore-common', commonIce.components.get(OreComponent)!, commonIce.components.get(MovementStateComponent)!] as const,
            ['ore-subton', subTonJackpot.components.get(OreComponent)!, subTonJackpot.components.get(MovementStateComponent)!] as const,
            ['ore-jackpot', jackpotCore.components.get(OreComponent)!, jackpotCore.components.get(MovementStateComponent)!] as const,
        ];
        const picked = findBestValuableOre({
            ores: oreRows,
            entities: solWorld.entities,
            posX: 0,
            posY: 0,
            selfHeadingRad: 0,
            nowMs: 10_000,
            maxRadius: 750,
            highValueOnly: false,
        });
        expect(picked?.uuid).toBe('ore-jackpot');

        // 2. Hostile-guarded ore within 420u is skipped in favor of safe unguarded ore
        const guardBot = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-guard',
                callsign: 'Ore Guard',
                archetype: 'gunship',
                personality: 'guardian',
                mode: 'gather',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 2,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, -450),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const guardRow = [
            'guard-ship',
            guardBot.components.get(MovementStateComponent)!,
            { id: 'nova:128' },
            undefined,
            { id: AURORAN_GOVT },
            undefined,
            undefined,
            guardBot.components.get(ConquestBotComponent),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
        ] as unknown as import('./conquest/runtime').ConquestShipsRows[number];

        const pickedWithGuard = findBestValuableOre({
            ores: oreRows,
            entities: solWorld.entities,
            posX: 0,
            posY: 0,
            selfHeadingRad: 0,
            nowMs: 10_000,
            maxRadius: 750,
            highValueOnly: false,
            ships: [guardRow],
            botUuid: 'self-bot',
            botFaction: FEDERATION_GOVT,
            isFfa: true,
        });
        // 'ore-jackpot' at (0,-420) is 30u from hostile 'guard-ship' at (0,-450) -> skipped;
        // 'ore-common' at (0,+160) is 610u (> 420u) from 'guard-ship' -> safely selected!
        expect(pickedWithGuard?.uuid).toBe('ore-common');

        // 3. End-to-end opportunistic scavenge in harvest mode: bot harvesting near Earth breaks off
        //    to scoop a nearby Salvage Core!
        solWorld.entities.delete('ore-common');
        solWorld.entities.delete('ore-subton');
        solWorld.entities.delete('ore-jackpot');

        const harvester = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-5',
                callsign: 'Loot Scavenger',
                archetype: 'interceptor',
                personality: 'upgrader',
                mode: 'harvest',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(120, 0),
            new Angle(0),
            new Vector(0, 0),
        )!;
        solWorld.entities.set('harvester', harvester);

        const nearbyJackpot = makeOre(
            'nova:140',
            'Salvage Core',
            3,
            new Position(120, -260),
            new Vector(0, 0),
            0,
            'jackpot',
        );
        solWorld.entities.set('jackpot-drop', nearbyJackpot);
        await sim.flushAsync();

        // Advance simulation -> harvester swoops in and scoops the Salvage Core into carriedCargo!
        let scoopedJackpot = false;
        for (let tick = 0; tick < 80; tick++) {
            await sim.step(1);
            const cargo = harvester.components.get(ConquestBotComponent)?.carriedCargo ?? [];
            if (cargo.some(c => c.commodity === 'Salvage Core' && c.tons >= 3)) {
                scoopedJackpot = true;
                break;
            }
        }
        expect(scoopedJackpot).toBeTrue();
        expect(solWorld.entities.has('jackpot-drop')).toBeFalse();

        // 4. Per-ore chase timeout (4s): an unreachable drifting ore is abandoned with a cooldown!
        solWorld.entities.delete('harvester');
        const chaser = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-6',
                callsign: 'Timeout Tester',
                archetype: 'interceptor',
                personality: 'curious',
                mode: 'gather',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, 0),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const unreachableOre = makeOre(
            'nova:140',
            'Rare Crystals',
            2,
            new Position(0, -500),
            new Vector(0, 0),
            0,
            'rare',
        );
        solWorld.entities.set('chaser', chaser);
        solWorld.entities.set('unreachable-ore', unreachableOre);
        await sim.flushAsync();

        const chaserBrain = chaser.components.get(ConquestBotBrainComponent)!;
        let abandoned = false;
        // stepMs = 50ms -> 100 ticks = 5,000ms (> 4,000ms CONQUEST_ORE_CHASE_TIMEOUT_MS)
        for (let tick = 0; tick < 100; tick++) {
            // Keep pinning the ore 500u ahead of the bot so it can never be scooped
            const chaserPos = chaser.components.get(MovementStateComponent)!.position;
            unreachableOre.components.get(MovementStateComponent)!.position = new Position(
                chaserPos.x,
                chaserPos.y - 500,
            );
            await sim.step(1);
            if (chaserBrain.ignoredOreUuid === 'unreachable-ore') {
                abandoned = true;
                break;
            }
        }
        expect(abandoned).toBeTrue();

        // 5. Attack-mode guard: a bot fighting a winnable enemy at 700u (<= 900u) MUST NOT drop
        //    target lock to chase a nearby jackpot drop!
        solWorld.entities.delete('chaser');
        solWorld.entities.delete('unreachable-ore');
        const fighter = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-7',
                callsign: 'Focused Fighter',
                archetype: 'striker',
                personality: 'raider',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 3,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, 0),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const preyAt700 = spawnConquestBotEntity(
            sim.gameData,
            solBudget,
            {
                botId: 'ffa-8',
                callsign: 'Active Prey',
                archetype: 'interceptor',
                personality: 'curious',
                mode: 'gather',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: sim.nowMs,
                upgradePending: false,
            },
            new Position(0, -700),
            new Angle(0),
            new Vector(0, 0),
        )!;
        const distractingJackpot = makeOre(
            'nova:140',
            'Salvage Core',
            3,
            new Position(250, 0),
            new Vector(0, 0),
            0,
            'jackpot',
        );
        solWorld.entities.set('fighter', fighter);
        solWorld.entities.set('prey-700', preyAt700);
        solWorld.entities.set('distracting-jackpot', distractingJackpot);
        await sim.flushAsync();

        await sim.step(2);
        expect(fighter.components.get(ConquestBotComponent)!.mode).toBe('attack');
        expect(fighter.components.get(TargetComponent)?.target).toBe('prey-700');
    });
});
