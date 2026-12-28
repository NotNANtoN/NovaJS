import { Emit, Entities } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import { sameResourceId } from '../common/resource_id';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import { isSpaceStationStellar, isStellarInhabited } from '../nova_plugin/conquest_cargo';
import { isArenaMode, isFfaMegaMode } from '../nova_plugin/conquest_config';
import { PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../nova_plugin/destruction_state';
import { JumpStateComponent } from '../nova_plugin/jump_plugin';
import { resolveMegaPlanetaryHubKey } from '../nova_plugin/mega_system_layout';
import {
    findHarvestablePlanet,
    HARVEST_MAX_SPEED,
    HarvestBeamStateComponent,
    HarvestPlanetsQuery,
    HarvestVeinState,
} from '../nova_plugin/planetary_harvest_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { cargoTons, getFreeSpace, PlayerStateComponent } from '../nova_plugin/player_state';
import { SoundEvent } from '../nova_plugin/sound_event';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { ObjectDrawSystem } from './animation_graphic_plugin';
import {
    COMM_COLOR_HARVEST,
    COMM_COLOR_HAZARD,
    CommStatusBarResource,
} from './comm_status_bar_plugin';
import { oreVisualSpec } from './ore_display_plugin';
import { Space } from './space_resource';
import { isSegmentInViewport, ViewportBoundsResource } from './viewport_culling';

const ActiveHarvestBeamsQuery = new Query([
    HarvestBeamStateComponent,
    MovementStateComponent,
] as const, 'ActiveHarvestBeams');

const LocalHarvestPlayerQuery = new Query([
    PlayerShipSelector,
    MovementStateComponent,
    Optional(PlayerStateComponent),
    Optional(HarvestBeamStateComponent),
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
    Optional(CloakStateComponent),
    Optional(JumpStateComponent),
] as const, 'LocalHarvestPlayer');

interface HarvestDisplayState {
    beamLayer: PIXI.Graphics;
    hadBeams: boolean;
    wasLocalHarvesting: boolean;
    lastLocalExtractedTons: number;
}

const HarvestDisplayResource = new Resource<HarvestDisplayState>('HarvestDisplayState');

export function formatActiveHarvestHudText(params: {
    commodity: string;
    usedTons: number;
    capacityTons: number;
    veinState?: HarvestVeinState;
    localHubPortName?: string;
}): string {
    const veinTag = params.veinState === 'depleted'
        ? '  |  Vein: Depleted'
        : params.veinState === 'strained'
            ? '  |  Vein: Strained'
            : '';
    const routeHint = params.localHubPortName
        ? `  |  Export past ${params.localHubPortName} for full value`
        : '';
    return `HARVESTING ${params.commodity}: ${params.usedTons}/${params.capacityTons}t${veinTag}${routeHint}  [G to stop]`;
}

export function findLocalHubPortName(
    harvestPlanetId: string,
    harvestPlanetName: string | undefined,
    planets: ReadonlyArray<readonly [
        string,
        { id: string; name?: string; flags?: number; flags2?: number; inhabited?: boolean },
        unknown,
        { name?: string; flags?: number; flags2?: number; inhabited?: boolean } | undefined,
        unknown,
    ]>,
): string | undefined {
    let resolvedHarvestName = harvestPlanetName;
    if (!resolvedHarvestName) {
        for (let i = 0; i < planets.length; i++) {
            const [, planet, , planetData] = planets[i]!;
            if (sameResourceId(planet.id, harvestPlanetId)) {
                resolvedHarvestName = planet.name ?? planetData?.name;
                break;
            }
        }
    }
    const harvestHub = resolveMegaPlanetaryHubKey(harvestPlanetId, resolvedHarvestName);
    if (!harvestHub) {
        return undefined;
    }
    for (let i = 0; i < planets.length; i++) {
        const [, planet, , planetData] = planets[i]!;
        if (sameResourceId(planet.id, harvestPlanetId)) {
            continue;
        }
        const name = planet.name ?? planetData?.name ?? planet.id;
        const meta = {
            flags: planet.flags ?? planetData?.flags,
            flags2: planet.flags2 ?? planetData?.flags2,
            inhabited: planet.inhabited ?? planetData?.inhabited,
            name,
        };
        if (!isSpaceStationStellar(meta) && !isStellarInhabited(meta)) {
            continue;
        }
        if (resolveMegaPlanetaryHubKey(planet.id, name) === harvestHub) {
            return name;
        }
    }
    return undefined;
}

const HarvestBeamRenderSystem = new System({
    name: 'HarvestBeamRender',
    after: [ObjectDrawSystem],
    args: [
        SingletonComponent,
        ActiveHarvestBeamsQuery,
        HarvestPlanetsQuery,
        Entities,
        TimeResource,
        HarvestDisplayResource,
        Optional(ViewportBoundsResource),
    ] as const,
    step(_singleton, beams, planets, entities, time, display, viewport) {
        const g = display.beamLayer;
        if (g.destroyed) {
            return;
        }
        if (beams.length === 0) {
            if (display.hadBeams) {
                g.clear();
                g.visible = false;
                display.hadBeams = false;
            }
            return;
        }

        let cleared = false;
        let drewAny = false;
        const tSec = time.time * 0.001;

        for (let i = 0; i < beams.length; i++) {
            const [beam, shipMov] = beams[i]!;
            if (!beam.active) {
                continue;
            }
            let planetPos = entities.get(beam.planetUuid)
                ?.components.get(MovementStateComponent)?.position;
            if (!planetPos) {
                for (let p = 0; p < planets.length; p++) {
                    const [, planetComp, pMov] = planets[p]!;
                    if (sameResourceId(planetComp.id, beam.planetId)) {
                        planetPos = pMov.position;
                        break;
                    }
                }
            }
            if (!planetPos) {
                continue;
            }

            const sx = shipMov.position.x;
            const sy = shipMov.position.y;
            const px = planetPos.x;
            const py = planetPos.y;
            if (!isSegmentInViewport(viewport, px, py, sx, sy, 100)) {
                continue;
            }
            if (!cleared) {
                g.clear();
                g.visible = true;
                cleared = true;
            }
            const spec = oreVisualSpec(beam.commodity, beam.rarity);
            const pulse = 0.65 + 0.35 * Math.sin(tSec * 7.0);

            // Outer tether aura
            g.moveTo(px, py);
            g.lineTo(sx, sy);
            g.stroke({ width: 7, color: spec.glowColor, alpha: 0.24 * pulse });

            // Core extraction beam
            g.moveTo(px, py);
            g.lineTo(sx, sy);
            g.stroke({ width: 2.2, color: spec.ringColor, alpha: 0.85 * pulse });

            // Animated resource packets streaming from planet to ship
            for (let node = 0; node < 4; node++) {
                const frac = (tSec * 0.9 + node * 0.25) % 1;
                const nx = px + (sx - px) * frac;
                const ny = py + (sy - py) * frac;
                g.circle(nx, ny, 3.2).fill({ color: spec.ringColor, alpha: 0.9 });
            }

            // Planetary extraction lock ring
            const ringR = 16 + 4 * Math.sin(tSec * 5.0);
            g.circle(px, py, ringR).stroke({ width: 1.5, color: spec.glowColor, alpha: 0.55 });
            drewAny = true;
        }

        if (!drewAny && display.hadBeams) {
            g.clear();
            g.visible = false;
        }
        display.hadBeams = drewAny;
    },
});

const HarvestPromptHudSystem = new System({
    name: 'HarvestPromptHud',
    args: [
        SingletonComponent,
        LocalHarvestPlayerQuery,
        HarvestPlanetsQuery,
        Optional(CommStatusBarResource),
        Optional(SystemIdResource),
        Optional(HarvestDisplayResource),
        Emit,
    ] as const,
    step(
        _singleton,
        localPlayers,
        planets,
        commBar,
        systemId,
        display,
        emit,
    ) {
        let promptText = '';
        let progress: number | undefined;
        let color = COMM_COLOR_HARVEST;

        const row = localPlayers[0];
        if (row) {
            const [
                _player,
                movement,
                playerState,
                beamState,
                destructionStarted,
                playerDeath,
                cloak,
                jump,
            ] = row;

            const free = playerState ? getFreeSpace(playerState) : 0;
            const used = playerState ? cargoTons(playerState) : 0;
            if (display) {
                if (beamState?.active) {
                    if (display.wasLocalHarvesting && used > display.lastLocalExtractedTons) {
                        emit(SoundEvent, { id: 'nova:150' });
                    }
                    display.wasLocalHarvesting = true;
                    display.lastLocalExtractedTons = used;
                } else if (display.wasLocalHarvesting) {
                    if (playerState && free <= 0 && !destructionStarted && !playerDeath) {
                        emit(SoundEvent, { id: 'nova:153' });
                    }
                    display.wasLocalHarvesting = false;
                    display.lastLocalExtractedTons = used;
                }
            }

            if (
                playerState
                && isArenaMode(playerState)
                && !destructionStarted
                && !playerDeath
                && !cloak?.cloaked
                && !jump
            ) {
                const cap = playerState.cargoCapacity;

                if (beamState?.active) {
                    const localHubPortName = isFfaMegaMode(playerState)
                        ? findLocalHubPortName(beamState.planetId, undefined, planets)
                        : undefined;
                    promptText = formatActiveHarvestHudText({
                        commodity: beamState.commodity,
                        usedTons: used,
                        capacityTons: cap,
                        veinState: beamState.veinState,
                        localHubPortName,
                    });
                    progress = beamState.progress;
                    color = beamState.veinState === 'depleted'
                        ? COMM_COLOR_HAZARD
                        : COMM_COLOR_HARVEST;
                } else {
                    const candidate = findHarvestablePlanet(
                        movement.position,
                        planets,
                        playerState,
                        systemId,
                    );
                    if (candidate) {
                        const speed = Math.hypot(movement.velocity.x, movement.velocity.y);
                        const localHubPortName = isFfaMegaMode(playerState)
                            ? findLocalHubPortName(candidate.planet.id, candidate.planetName, planets)
                            : undefined;
                        if (free <= 0) {
                            promptText = 'Cargo hold full — land at a planet to sell';
                            color = COMM_COLOR_HARVEST;
                        } else if (speed >= HARVEST_MAX_SPEED) {
                            promptText = `Slow down (< ${HARVEST_MAX_SPEED} u/s) to harvest ${candidate.spec.name} (${candidate.planetName})`;
                        } else {
                            const routeHint = localHubPortName ? ` (export past ${localHubPortName})` : '';
                            promptText = `Press G to harvest ${candidate.spec.name} (${candidate.planetName})${routeHint}`;
                        }
                    }
                }
            }
        } else if (display) {
            display.wasLocalHarvesting = false;
            display.lastLocalExtractedTons = 0;
        }

        if (!commBar) {
            return;
        }
        if (!promptText) {
            commBar.setHarvest(undefined);
            return;
        }
        commBar.setHarvest({
            text: promptText,
            progress,
            color,
        });
    },
});

export const PlanetaryHarvestDisplayPlugin: Plugin = {
    name: 'PlanetaryHarvestDisplayPlugin',
    build(world) {
        const space = world.resources.get(Space);
        const beamLayer = new PIXI.Graphics();
        beamLayer.label = 'PlanetaryHarvestBeams';
        beamLayer.zIndex = 7;
        space?.addChild(beamLayer);
        world.resources.set(HarvestDisplayResource, {
            beamLayer,
            hadBeams: false,
            wasLocalHarvesting: false,
            lastLocalExtractedTons: 0,
        });
        world.addSystem(HarvestBeamRenderSystem);
        world.addSystem(HarvestPromptHudSystem);
    },
    remove(world) {
        world.removeSystem(HarvestBeamRenderSystem);
        world.removeSystem(HarvestPromptHudSystem);
        world.resources.get(CommStatusBarResource)?.setHarvest(undefined);
        const display = world.resources.get(HarvestDisplayResource);
        if (display && !display.beamLayer.destroyed) {
            display.beamLayer.removeFromParent();
            display.beamLayer.destroy();
        }
        world.resources.delete(HarvestDisplayResource);
    },
};
