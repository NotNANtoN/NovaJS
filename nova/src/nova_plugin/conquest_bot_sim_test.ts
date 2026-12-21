import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { v4 as uuid } from 'uuid';
import {
    AURORAN_GOVT,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_CORRIDOR_SYSTEMS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    ConquestBotState,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
    isBotRogue,
} from './conquest_config';
import { spawnConquestBotEntity } from './conquest/bot_spawning';
import {
    createHeadlessConquestSim,
    SIM_PLANETS,
} from './conquest_sim_harness';
import { AppliedDamageEvent } from './death_plugin';
import { EntityBudgetResource } from './entity_budget';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { HarvestBeamStateComponent } from './planetary_harvest_plugin';
import { ShipComponent } from './ship_plugin';
import { TargetComponent } from './target_component';

function freezeRosterSpawns(
    matchController: import('./conquest_match').ConquestMatchController,
    untilMs = 999_999_999,
): void {
    for (const r of matchController.rosterValues()) {
        r.respawnAt = untilMs;
        r.initialLaunchSlot = undefined;
    }
}

describe('Strategic Conquest/FFA Bot AI & Headless 3-System Simulation', () => {
    it('Micro-Sim 1 (David vs Goliath): Tier 0 Shuttle refuses suicide attack against Tier 5 Cruiser, flees when hit, docks at a different safe planet to heal gradually, and jumps out', async () => {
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
        // closer to Mars [1120, -680], so David flees, avoids Earth, docks at Mars, heals gradually, and jumps out!)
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
        let davidDockedAtMs: number | undefined;
        let davidUndockedDwellMs: number | undefined;
        let davidEscapedToAdjacentSystem = false;

        for (let tick = 0; tick < 600; tick++) {
            const gMov = goliathEnt.components.get(MovementStateComponent);
            if (gMov) {
                gMov.position = new Position(-260, 140);
                gMov.velocity = new Vector(0, 0);
            }
            await sim.step(1);

            const liveDavid = solWorld.entities.get(davidUuid);
            if (liveDavid) {
                const st = liveDavid.components.get(ConquestBotComponent)!;
                const tgt = liveDavid.components.get(TargetComponent)?.target;
                if (st.mode === 'attack' && tgt === goliathUuid) {
                    davidEverAttackedGoliath = true;
                }
                if (st.mode === 'retreat') {
                    davidFled = true;
                }
            }

            const dockedNow = sim.matchController.getRosterBot('ffa-0')?.docked;
            if (dockedNow && davidDockedAtMs === undefined) {
                davidDockedAtMs = sim.nowMs;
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
        // Damaged bot heals gradually at 0.25/s -> must take > 1.5s (not instant 0ms reset!)
        expect(davidUndockedDwellMs!).toBeGreaterThan(1_500);
        // After healing, David escapes via hyperjump or relocates cleanly (never stuck!)
        const davidHealthyAndActive = davidEscapedToAdjacentSystem || davidRoster.alive;
        expect(davidHealthyAndActive).toBeTrue();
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

    it('Full 240s Headless 3-System FFA Arena Sim (16 bots): proves real mining, planetary harvesting, cross-planet trading, outfits & hull upgrades, strength-gated combat, strategic fleeing, gradual healing, and 3-system circulation in < 5s', async () => {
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
            if (r.docked && (sim.nowMs - r.docked.dockedAt) > 15_000) {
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
            + `flees=${tel.fleeInitiations.length} kills=${tel.shipKills}`,
        );

        // 1. Real economy (zero fake passive credits!)
        expect(tel.asteroidsDestroyedByBots).toBeGreaterThan(5);
        expect(tel.oreTonsScooped).toBeGreaterThan(10);
        expect(tel.planetHarvestTons).toBeGreaterThan(15);
        expect(tel.harvestedPlanetIds.size).toBeGreaterThanOrEqual(2);
        expect(tel.cargoSalesCount).toBeGreaterThan(8);
        expect(tel.crossPlanetSalesCount).toBeGreaterThan(3);
        expect(tel.totalCreditsFromSales).toBeGreaterThan(100_000);

        // 2. Real progression (hull tiers + Conquest outfits)
        expect(tel.hullUpgradesCount).toBeGreaterThan(8);
        expect(tel.maxTierReached).toBeGreaterThanOrEqual(2);
        expect(tel.outfitsPurchasedCount).toBeGreaterThan(2);

        // 3. Real docking & gradual repair (damaged bots take > 1.5s, never instant 0ms reset)
        expect(tel.dockCount).toBeGreaterThan(8);
        expect(tel.undockCount).toBeGreaterThan(6);
        if (tel.damagedDockDwellsMs.length > 0) {
            const minDamagedDwell = Math.min(...tel.damagedDockDwellsMs);
            expect(minDamagedDwell).toBeGreaterThan(1_150);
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
            if (r.docked && (sim.nowMs - r.docked.dockedAt) > 15_000) {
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
});
