import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { OreComponent } from './asteroid_plugin';
import { isPurchaseAvailable } from './availability_core';
import { BoardingNoticeComponent } from './boarding_notice';
import {
    AURORAN_GOVT,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    FEDERATION_GOVT,
    applyConquestPocketSystems,
    conquestLinksFor,
    ensureConquestPocketState,
} from './conquest_config';
import { selectBotLaunchPlanet } from './conquest/bot_spawning';
import { createHeadlessConquestSim } from './conquest_sim_harness';
import { ControlStateEvent } from './control_state_event';
import { DeathEvent, DisabledComponent, LastAttackerComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    JumpRefusal,
    JumpRefusedEvent,
    JumpRouteComponent,
    JumpStateComponent,
} from './jump_plugin';
import { makeShip } from './make_ship';
import {
    MEGA_GUARDIAN_BOUNTY_CREDITS,
    MEGA_GUARDIAN_RADIUS,
    MEGA_RETREAT_SAFE_RADIUS,
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
    megaSystemPlanetOrbitPosition,
    resolveMegaSystemOrbitPositions,
} from './mega_system_layout';
import {
    ALIEN_GUARDIAN_PRIMARY_HULLS,
    AlienGuardianComponent,
    selectAlienGuardianSpec,
} from './mega_system_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlanetComponent } from './planet_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { ShipComponent } from './ship_plugin';
import { Stat } from './stat';
import { TargetComponent } from './target_component';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';

function withSeededRandom<T>(seed: number, fn: () => Promise<T>): Promise<T> {
    const origRandom = Math.random;
    let s = seed >>> 0;
    Math.random = () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return fn().finally(() => {
        Math.random = origRandom;
    });
}

describe('Star-Centered FFA Mega-System (ffa_mega)', () => {
    it('configures a single zero-link Sol Mega-System with orbital spawn & combined multi-faction Arena catalog', () => {
        expect(conquestLinksFor(CONQUEST_SOL_SYSTEM, 'ffa_mega')).toEqual([]);
        expect(conquestLinksFor(CONQUEST_SOL_SYSTEM, 'ffa').length).toBeGreaterThan(0);

        const solSys = {
            ...getDefaultSystemData(),
            id: CONQUEST_SOL_SYSTEM,
            name: 'Sol',
            links: ['nova:129'],
            planets: [CONQUEST_SOL_PLANET, 'nova:1281', 'nova:1282'],
        };
        const megaSystems = applyConquestPocketSystems([solSys], 'ffa_mega');
        expect(megaSystems.length).toBe(1);
        expect(megaSystems[0]!.id).toBe(CONQUEST_SOL_SYSTEM);
        expect(megaSystems[0]!.links).toEqual([]);

        const pState = createInitialPlayerState();
        pState.gameMode = 'ffa_mega';
        ensureConquestPocketState(pState, true);
        expect(pState.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(pState.lastLandedSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(pState.lastLandedPlanet).toBe(CONQUEST_SOL_PLANET);
        expect(pState.lastLandedPosition).toEqual(megaSystemPlanetOrbitPosition(0));
        expect(Math.hypot(pState.lastLandedPosition![0], pState.lastLandedPosition![1]))
            .toBeGreaterThanOrEqual(1_400);

        // Sol Faction Hub specialization: Mars sells Auroran warships (incl. Thunderhead 157),
        // while Earth sells Federation warships (incl. Fed Scout Ship 187)!
        const earthPlanet = { ...getDefaultPlanetData(), id: CONQUEST_SOL_PLANET, techLevel: 100 };
        const marsPlanet = { ...getDefaultPlanetData(), id: 'nova:158', techLevel: 100 };
        const auroranThunderhead = { ...getDefaultShipData(), id: 'nova:157', techLevel: 100, displayWeight: 0 };
        const fedScout = { ...getDefaultShipData(), id: 'nova:187', techLevel: 100 };
        expect(isPurchaseAvailable(auroranThunderhead, marsPlanet, pState)).toBeTrue();
        expect(isPurchaseAvailable(auroranThunderhead, earthPlanet, pState)).toBeFalse();
        expect(isPurchaseAvailable(fedScout, earthPlanet, pState)).toBeTrue();
        expect(isPurchaseAvailable(fedScout, marsPlanet, pState)).toBeFalse();
    });

    it('repositions all planets and moons onto star-centered orbital slots matching resolveMegaSystemOrbitPositions', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 8,
            disableAutoAsteroids: true,
        });
        expect(sim.worlds.size).toBe(1);
        const world = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const sysData = sim.gameData.data.System.getCached(CONQUEST_SOL_SYSTEM)!;

        const planetPositions = new Map<string, [number, number]>();
        const stellars: Array<{ id: string; name?: string }> = [];
        for (const ent of world.entities.values()) {
            const planet = ent.components.get(PlanetComponent);
            const mov = ent.components.get(MovementStateComponent);
            if (planet && mov) {
                planetPositions.set(planet.id, [mov.position.x, mov.position.y]);
                stellars.push({ id: planet.id, name: planet.name });
            }
        }
        expect(planetPositions.size).toBe(sysData.planets.length);

        const expectedOrbits = resolveMegaSystemOrbitPositions(stellars);
        for (const planetId of sysData.planets) {
            const actual = planetPositions.get(planetId)!;
            const expected = expectedOrbits.get(planetId)!;
            expect(actual[0]).toBeCloseTo(expected[0], 1);
            expect(actual[1]).toBeCloseTo(expected[1], 1);
            expect(Math.hypot(actual[0], actual[1])).toBeGreaterThanOrEqual(1_400);
            expect(Math.hypot(actual[0], actual[1])).toBeLessThan(MEGA_SAFE_RADIUS);
        }

        // Luna orbits locally around Earth, pushed well clear of Earth's 220u safe-orbit aura + 170u harvest ring
        const earthPos = planetPositions.get('nova:128')!;
        const lunaPos = planetPositions.get('nova:1282')!;
        const lunaDistFromEarth = Math.hypot(lunaPos[0] - earthPos[0], lunaPos[1] - earthPos[1]);
        expect(lunaDistFromEarth).toBeCloseTo(Math.hypot(440, -250), 1);
        expect(lunaDistFromEarth).toBeGreaterThan(450);
        expect(lunaDistFromEarth).toBeLessThan(600);
    });

    it('refuses hyperjumps with mega_disabled in ffa_mega', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        const world = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const shipData = sim.gameData.data.Ship.getCached('nova:128')!;
        const player = makeShip(shipData);
        const playerState = createInitialPlayerState();
        playerState.gameMode = 'ffa_mega';
        playerState.fuel = 400;
        player.components.set(PlayerStateComponent, playerState);
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(JumpRouteComponent, { route: ['nova:129'] });
        player.components.set(MultiplayerData, { owner: 'peer-mega-jump' });
        player.components.set(MovementStateComponent, {
            position: new Position(2_000, 0),
            rotation: new Angle(0),
            velocity: new Vector(0, 0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('mega-player', player);

        const refusals: JumpRefusal[] = [];
        world.events.get(JumpRefusedEvent).subscribe((r: JumpRefusal) => refusals.push(r));

        const controls = new Map<'hyperjump', 'start'>([['hyperjump', 'start']]);
        world.emit(ControlStateEvent, controls as unknown as Map<never, never>, ['mega-player']);
        await sim.step(2);

        expect(refusals.length).toBeGreaterThanOrEqual(1);
        expect(refusals[0]!.reason).toBe('mega_disabled');
        expect(player.components.has(JumpStateComponent)).toBeFalse();
        expect(player.components.get(JumpRouteComponent)?.route).toEqual([]);
    });

    it('applies solar corona heat damage inside 340u and zero heat damage outside', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        const world = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const shipData = sim.gameData.data.Ship.getCached('nova:128')!;

        const hotShip = makeShip(shipData);
        const hotState = createInitialPlayerState();
        hotState.gameMode = 'ffa_mega';
        hotShip.components.set(PlayerStateComponent, hotState);
        hotShip.components.set(MultiplayerData, { owner: 'peer-hot' });
        hotShip.components.set(MovementStateComponent, {
            position: new Position(MEGA_STAR_CORONA_RADIUS - 120, 0),
            rotation: new Angle(0),
            velocity: new Vector(0, 0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('hot-ship', hotShip);

        const coolShip = makeShip(shipData);
        const coolState = createInitialPlayerState();
        coolState.gameMode = 'ffa_mega';
        coolShip.components.set(PlayerStateComponent, coolState);
        coolShip.components.set(MultiplayerData, { owner: 'peer-cool' });
        coolShip.components.set(MovementStateComponent, {
            position: new Position(2_800, 2_800),
            rotation: new Angle(0),
            velocity: new Vector(0, 0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('cool-ship', coolShip);

        // Let async ship/health providers settle, then pin clean zero-recharge shields for the heat check.
        await sim.step(3);
        hotShip.components.set(ShieldComponent, new Stat({ current: 200, max: 200, recharge: 0 }));
        hotShip.components.set(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }));
        coolShip.components.set(ShieldComponent, new Stat({ current: 200, max: 200, recharge: 0 }));
        coolShip.components.set(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }));

        await sim.stepSeconds(1.5);

        expect(hotShip.components.get(ShieldComponent)!.current).toBeLessThan(185);
        expect(coolShip.components.get(ShieldComponent)!.current).toBe(200);
    });

    it('spawns killable Alien Boundary Guardians past 5,100u, awards 150k bounty + Relic Alloys on kill, and despawns on retreat', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        const world = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const shipData = sim.gameData.data.Ship.getCached('nova:187')!;
        const intruder = makeShip(shipData);
        const intruderState = createInitialPlayerState();
        intruderState.gameMode = 'ffa_mega';
        intruderState.pilotName = 'Void Hunter';
        intruderState.credits = 10_000;
        intruderState.kills = 0;
        intruder.components.set(PlayerStateComponent, intruderState);
        intruder.components.set(MultiplayerData, { owner: 'peer-intruder' });
        intruder.components.set(MovementStateComponent, {
            position: new Position(MEGA_GUARDIAN_RADIUS + 200, 0),
            rotation: new Angle(0),
            velocity: new Vector(0, 0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('intruder-1', intruder);

        await sim.step(3);

        let guardianEntries = [...world.entities.entries()]
            .filter(([, ent]) => ent.components.has(AlienGuardianComponent));
        expect(guardianEntries.length).toBeGreaterThanOrEqual(1);
        const [guardianUuid, guardianEnt] = guardianEntries[0]!;
        expect(guardianEnt.components.get(TargetComponent)?.target).toBe('intruder-1');

        // Confirm guardian is NOT purged by Conquest bot spawning over 10 ticks
        await sim.step(10);
        expect(world.entities.has(guardianUuid)).toBeTrue();

        // Simulate killing the guardian -> step BEFORE deletion so DeathEvent handlers fire!
        guardianEnt.components.set(LastAttackerComponent, 'intruder-1');
        const timeRes = world.resources.get(TimeResource)!;
        world.emit(DeathEvent, timeRes, [guardianUuid]);
        await sim.step(1);
        world.entities.delete(guardianUuid);

        expect(intruderState.credits).toBe(10_000 + MEGA_GUARDIAN_BOUNTY_CREDITS);
        expect(intruderState.kills).toBe(1);
        expect(intruder.components.get(BoardingNoticeComponent)?.text)
            .toBe('ALIEN ENTITY DESTROYED! +150,000 cr — Exotic Matter salvage detected!');
        const relicOres = [...world.entities.values()]
            .map(e => e.components.get(OreComponent))
            .filter(o => o && o.commodity === 'Exotic Matter' && o.rarity === 'jackpot');
        expect(relicOres.length).toBeGreaterThanOrEqual(4);
        expect(sim.matchController.getState().lastAlert).toContain('GUARDIAN SLAIN');

        // Spawn another guardian, then retreat inside MEGA_RETREAT_SAFE_RADIUS -> despawns cleanly after 4s
        await sim.stepSeconds(4);
        guardianEntries = [...world.entities.entries()]
            .filter(([, ent]) => ent.components.has(AlienGuardianComponent));
        expect(guardianEntries.length).toBeGreaterThanOrEqual(1);

        intruder.components.get(MovementStateComponent)!.position =
            new Position(MEGA_RETREAT_SAFE_RADIUS - 600, 0);
        await sim.stepSeconds(5);

        const remainingGuardians = [...world.entities.values()]
            .filter(ent => ent.components.has(AlienGuardianComponent));
        expect(remainingGuardians.length).toBe(0);
    });

    it('spawns deep-space EV Nova Alien void predators (Wraith Adult, Krypt Pod, Wraith Youth) and excludes star-feeding Hyperioid (nova:171) from outer boundary guardians', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        const world = sim.getWorld(CONQUEST_SOL_SYSTEM);

        // Register authentic retail alien hulls with their own alien weapon outfits
        sim.gameData.data.Ship.map.set('nova:168', {
            ...getDefaultShipData(),
            id: 'nova:168',
            name: 'Wraith Adult',
            outfits: { 'nova:231': 1 }, // Wraith Graviton Beam (Adult)
        });
        sim.gameData.data.Ship.map.set('nova:176', {
            ...getDefaultShipData(),
            id: 'nova:176',
            name: 'Krypt Pod',
            outfits: { 'nova:232': 1 }, // Krypt Nanites
        });
        sim.gameData.data.Ship.map.set('nova:169', {
            ...getDefaultShipData(),
            id: 'nova:169',
            name: 'Wraith Youth',
            outfits: { 'nova:234': 1 }, // Wraith Graviton Beam (Youth)
        });
        sim.gameData.data.Ship.map.set('nova:171', {
            ...getDefaultShipData(),
            id: 'nova:171',
            name: 'Hyperioid',
            outfits: { 'nova:233': 1 }, // Solar Lance — star-feeder, never frozen outer Kuiper!
        });

        // Primary outer-boundary roster must exclude Fed Scout Ship (nova:187) and star-feeding Hyperioid (nova:171)
        expect(ALIEN_GUARDIAN_PRIMARY_HULLS.some(h => h.id === 'nova:187')).toBeFalse();
        expect(ALIEN_GUARDIAN_PRIMARY_HULLS.some(h => h.id === 'nova:171')).toBeFalse();
        expect(selectAlienGuardianSpec(sim.gameData, 0, true)?.spec.id).toBe('nova:168');
        expect(selectAlienGuardianSpec(sim.gameData, 1, true)?.spec.id).toBe('nova:176');
        expect(selectAlienGuardianSpec(sim.gameData, 2, true)?.spec.id).toBe('nova:169');
        expect(selectAlienGuardianSpec(sim.gameData, 3, true)?.spec.id).toBe('nova:168');

        const playerShip = makeShip(sim.gameData.data.Ship.getCached('nova:128')!);
        const pState = createInitialPlayerState();
        pState.gameMode = 'ffa_mega';
        playerShip.components.set(PlayerStateComponent, pState);
        playerShip.components.set(MultiplayerData, { owner: 'peer-alien-test' });
        playerShip.components.set(MovementStateComponent, {
            position: new Position(MEGA_GUARDIAN_RADIUS + 300, 0),
            rotation: new Angle(0),
            velocity: new Vector(0, 0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('intruder-alien', playerShip);

        await sim.step(3);

        const spawned = [...world.entities.values()]
            .find(ent => ent.components.has(AlienGuardianComponent));
        expect(spawned).toBeDefined();
        expect(spawned!.components.get(ShipComponent)?.id).toBe('nova:168');
        expect(spawned!.components.get(AlienGuardianComponent)?.callsign).toBe('Void Wraith');
        expect(spawned!.components.get(OutfitsStateComponent)?.get('nova:231')?.count).toBe(1);
    });

    it('launches FFA Mega bots from their faction-matched Sol hub (Federation -> Earth, Auroran -> Mars) with clean fallback', () => {
        const hubs = [
            { id: 'conquest:dwarf_ceres', name: 'Ceres', position: new Position(1_850, 1_360), radius: 80, canLand: true, isStation: false, inhabited: true },
            { id: 'nova:128', name: 'Earth', position: new Position(1_450, 0), radius: 80, canLand: true, isStation: false, inhabited: true },
            { id: 'nova:158', name: 'Mars', position: new Position(900, -1_450), radius: 80, canLand: true, isStation: false, inhabited: true },
            { id: 'nova:160', name: 'Europa', position: new Position(-1_700, -2_520), radius: 80, canLand: true, isStation: true, inhabited: true },
        ];
        expect(selectBotLaunchPlanet(hubs, {
            isFfa: true,
            isMega: true,
            indexSeed: 0,
            factionGovt: FEDERATION_GOVT,
        }).id).toBe('nova:128');
        expect(selectBotLaunchPlanet(hubs, {
            isFfa: true,
            isMega: true,
            indexSeed: 0,
            factionGovt: AURORAN_GOVT,
        }).id).toBe('nova:158');

        // Also supports alias conquest:sol_mars when retail nova:158 is absent
        const aliasHubs = [
            { id: 'nova:128', name: 'Earth', position: new Position(1_450, 0), radius: 80, canLand: true, isStation: false, inhabited: true },
            { id: 'conquest:sol_mars', name: 'Mars', position: new Position(900, -1_450), radius: 80, canLand: true, isStation: false, inhabited: true },
        ];
        expect(selectBotLaunchPlanet(aliasHubs, {
            isFfa: true,
            isMega: true,
            indexSeed: 0,
            factionGovt: AURORAN_GOVT,
        }).id).toBe('conquest:sol_mars');

        // Unmatched faction govt (e.g. Polaris 130) falls through to round-robin indexSeed instead of forcing Earth
        expect(selectBotLaunchPlanet(hubs, {
            isFfa: true,
            isMega: true,
            indexSeed: 3,
            factionGovt: 130,
        }).id).toBe('nova:160');

        // Falls back cleanly to available landable hubs if faction hub is absent
        const fallbackHubs = [
            { id: 'conquest:dwarf_ceres', name: 'Ceres', position: new Position(1_850, 1_360), radius: 80, canLand: true, isStation: false, inhabited: true },
            { id: 'nova:160', name: 'Europa', position: new Position(-1_700, -2_520), radius: 80, canLand: true, isStation: true, inhabited: true },
        ];
        expect(selectBotLaunchPlanet(fallbackHubs, {
            isFfa: true,
            isMega: true,
            indexSeed: 1,
            factionGovt: AURORAN_GOVT,
        }).id).toBe('nova:160');
    });

    it('immediately drops target and never crosses inside MEGA_SAFE_RADIUS when the intruder retreats inside the perimeter', async () => {
        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 0,
            disableAutoAsteroids: true,
        });
        const world = sim.getWorld(CONQUEST_SOL_SYSTEM);
        const shipData = sim.gameData.data.Ship.getCached('nova:128')!;
        const intruder = makeShip(shipData);
        const pState = createInitialPlayerState();
        pState.gameMode = 'ffa_mega';
        intruder.components.set(PlayerStateComponent, pState);
        intruder.components.set(MultiplayerData, { owner: 'peer-perimeter-test' });
        intruder.components.set(MovementStateComponent, {
            position: new Position(MEGA_GUARDIAN_RADIUS + 250, 0),
            rotation: new Angle(0),
            velocity: new Vector(0, 0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('intruder-perimeter', intruder);

        await sim.step(4);
        const guardianEnt = [...world.entities.values()]
            .find(ent => ent.components.has(AlienGuardianComponent));
        expect(guardianEnt).toBeDefined();
        expect(guardianEnt!.components.get(TargetComponent)?.target).toBe('intruder-perimeter');

        // Push the guardian right near the perimeter moving inward, while the player ducks just inside MEGA_SAFE_RADIUS
        const gMov = guardianEnt!.components.get(MovementStateComponent)!;
        gMov.position = new Position(MEGA_SAFE_RADIUS + 15, 0);
        gMov.velocity = new Vector(-250, 0);
        intruder.components.get(MovementStateComponent)!.position = new Position(MEGA_SAFE_RADIUS - 120, 0);

        for (let tick = 0; tick < 20; tick++) {
            await sim.step(1);
            if (![...world.entities.values()].includes(guardianEnt!)) {
                break;
            }
            const curMov = guardianEnt!.components.get(MovementStateComponent)!;
            expect(Math.hypot(curMov.position.x, curMov.position.y))
                .toBeGreaterThanOrEqual(MEGA_SAFE_RADIUS);
            expect(guardianEnt!.components.get(TargetComponent)?.target).toBeUndefined();
        }

        // After 3.5s with everyone inside MEGA_SAFE_RADIUS, all guardians despawn cleanly.
        await sim.stepSeconds(3.5);
        const remaining = [...world.entities.values()]
            .filter(ent => ent.components.has(AlienGuardianComponent));
        expect(remaining.length).toBe(0);
    });

    it('runs a 180s deterministic 16-bot FFA Mega-System simulation with mining, cross-planet trade, upgrades, combat, zero hyperjumps, and perimeter containment', async () => {
        await withSeededRandom(20261222, async () => {
            const sim = await createHeadlessConquestSim({
                ruleset: 'ffa_mega',
                initialAsteroidsPerSystem: 36,
                stepMs: 50,
            });

            await sim.stepSeconds(180);

            const { telemetry } = sim;
            const liveBots = sim.getLiveBots();

            // 1. Single Mega-System: ZERO hyperjumps attempted or completed, zero leaked bots
            const roster = [...sim.matchController.rosterValues()];
            const dockedBots = roster.filter(b => b.alive && Boolean(b.docked)).length;
            const respawningBots = roster.filter(b => !b.alive).length;
            expect(sim.worlds.size).toBe(1);
            expect(telemetry.jumpsCompleted).toBe(0);
            expect(roster.length).toBe(16);
            expect(liveBots.length + dockedBots + respawningBots).toBe(roster.length);
            expect(liveBots.length).toBeGreaterThanOrEqual(2);

            // 2. Active ringed-belt mining, planetary harvesting & cross-planet sales around the star
            expect(telemetry.asteroidsDestroyedByBots + telemetry.planetHarvestEvents)
                .toBeGreaterThanOrEqual(12);
            expect(telemetry.cargoSalesCount).toBeGreaterThanOrEqual(6);
            expect(telemetry.totalCreditsFromSales).toBeGreaterThanOrEqual(30_000);

            // 3. Real hull/outfit upgrades & strength-aware combat
            expect(telemetry.hullUpgradesCount + telemetry.outfitsPurchasedCount)
                .toBeGreaterThanOrEqual(4);
            const extremeSuicides = telemetry.attackInitiations.filter(
                a => a.ratio < 0.35 && a.targetHealthRatio > 0.55,
            );
            expect(extremeSuicides.length).toBe(0);

            // 4. Active bots stay contained inside the Mega-System perimeter (and any bot
            // temporarily pushed/disabled past 5,100u is actively returning inward toward (0, 0)).
            let activeBotsChecked = 0;
            let botsInsideSafe = 0;
            for (const { entity } of liveBots) {
                if (
                    entity.components.has(DisabledComponent)
                    || entity.components.has(DestructionStartedComponent)
                ) {
                    continue;
                }
                const mov = entity.components.get(MovementStateComponent);
                if (!mov) continue;
                activeBotsChecked++;
                const dist = Math.hypot(mov.position.x, mov.position.y);
                if (dist <= MEGA_SAFE_RADIUS) {
                    botsInsideSafe++;
                    continue;
                }
                expect(dist).toBeLessThan(7_500);
                if (dist >= MEGA_GUARDIAN_RADIUS) {
                    const radialVel = (mov.position.x * mov.velocity.x + mov.position.y * mov.velocity.y) / dist;
                    const inwardAngle = new Angle(Math.atan2(-mov.position.x, mov.position.y));
                    const turnToVec = mov.turnTo instanceof Angle ? mov.turnTo.getUnitVector() : undefined;
                    const inwardVec = inwardAngle.getUnitVector();
                    const turningInward = Boolean(
                        turnToVec && (turnToVec.x * inwardVec.x + turnToVec.y * inwardVec.y) > 0.5,
                    );
                    expect(radialVel < 0 || turningInward)
                        .withContext(`bot at dist=${Math.round(dist)} must be returning inward (radialVel=${Math.round(radialVel)})`)
                        .toBeTrue();
                }
            }
            expect(activeBotsChecked).toBeGreaterThanOrEqual(2);
            expect(botsInsideSafe / Math.max(1, activeBotsChecked)).toBeGreaterThanOrEqual(0.8);
        });
    }, 60_000);
});
