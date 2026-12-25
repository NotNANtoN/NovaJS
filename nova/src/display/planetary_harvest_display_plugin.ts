import { Entities } from 'nova_ecs/arg_types';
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
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { oreVisualSpec } from './ore_display_plugin';
import { ScreenSize } from './screen_size_plugin';
import { Space } from './space_resource';
import { Stage } from './stage_resource';
import { STAGE_Z } from './stage_layers';
import { StatusBarResource } from './status_bar';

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
    hudContainer?: PIXI.Container;
    hudBg?: PIXI.Graphics;
    hudText?: PIXI.Text;
    hudProgressBar?: PIXI.Graphics;
    lastHudText: string;
    lastProgress: number;
    lastWidth: number;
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
    args: [
        SingletonComponent,
        ActiveHarvestBeamsQuery,
        HarvestPlanetsQuery,
        Entities,
        TimeResource,
        HarvestDisplayResource,
    ] as const,
    step(_singleton, beams, planets, entities, time, display) {
        const g = display.beamLayer;
        if (g.destroyed) {
            return;
        }
        if (beams.length === 0) {
            if (display.hadBeams) {
                g.clear();
                display.hadBeams = false;
            }
            return;
        }

        g.clear();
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

        display.hadBeams = drewAny;
    },
});

const HarvestPromptHudSystem = new System({
    name: 'HarvestPromptHud',
    args: [
        SingletonComponent,
        LocalHarvestPlayerQuery,
        HarvestPlanetsQuery,
        Stage,
        HarvestDisplayResource,
        Optional(ScreenSize),
        Optional(StatusBarResource),
        Optional(SystemIdResource),
    ] as const,
    step(
        _singleton,
        localPlayers,
        planets,
        stage,
        display,
        screenSize,
        statusBar,
        systemId,
    ) {
        let promptText = '';
        let progress = -1;
        let accentColor = 0x55ddff;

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

            if (
                playerState
                && isArenaMode(playerState)
                && !destructionStarted
                && !playerDeath
                && !cloak?.cloaked
                && !jump
            ) {
                const used = cargoTons(playerState);
                const cap = playerState.cargoCapacity;
                const free = getFreeSpace(playerState);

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
                    accentColor = beamState.veinState === 'depleted'
                        ? 0xff7755
                        : beamState.veinState === 'strained'
                            ? 0xffbb55
                            : oreVisualSpec(beamState.commodity, beamState.rarity).glowColor;
                } else {
                    const candidate = findHarvestablePlanet(
                        movement.position,
                        planets,
                        playerState,
                        systemId,
                    );
                    if (candidate) {
                        accentColor = oreVisualSpec(candidate.spec.name, candidate.spec.rarity).glowColor;
                        const speed = Math.hypot(movement.velocity.x, movement.velocity.y);
                        const localHubPortName = isFfaMegaMode(playerState)
                            ? findLocalHubPortName(candidate.planet.id, candidate.planetName, planets)
                            : undefined;
                        if (free <= 0) {
                            promptText = 'Cargo hold full — land at a planet to sell';
                            accentColor = 0xffaa44;
                        } else if (speed >= HARVEST_MAX_SPEED) {
                            promptText = `Slow down (< ${HARVEST_MAX_SPEED} u/s) to harvest ${candidate.spec.name} (${candidate.planetName})`;
                        } else {
                            const routeHint = localHubPortName ? ` (export past ${localHubPortName})` : '';
                            promptText = `Press G to harvest ${candidate.spec.name} (${candidate.planetName})${routeHint}`;
                        }
                    }
                }
            }
        }

        if (!promptText) {
            if (display.hudContainer) {
                display.hudContainer.visible = false;
            }
            return;
        }

        if (!display.hudContainer) {
            const container = new PIXI.Container();
            container.label = 'PlanetaryHarvestPrompt';
            container.zIndex = STAGE_Z.HUD;
            const bg = new PIXI.Graphics();
            const text = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                    fontSize: 11,
                    fontWeight: 'bold',
                    fill: 0xeaf7ff,
                    letterSpacing: 0.4,
                },
            });
            text.position.set(12, 7);
            const bar = new PIXI.Graphics();
            bar.position.set(12, 24);
            container.addChild(bg, text, bar);
            stage.addChild(container);
            display.hudContainer = container;
            display.hudBg = bg;
            display.hudText = text;
            display.hudProgressBar = bar;
        }

        display.hudContainer.visible = true;
        const textChanged = promptText !== display.lastHudText;
        if (textChanged) {
            display.lastHudText = promptText;
            display.hudText!.text = promptText;
        }

        const measuredTextWidth = typeof document !== 'undefined'
            ? display.hudText!.width
            : promptText.length * 7;
        const pillWidth = Math.max(220, Math.round(measuredTextWidth + 24));
        const pillHeight = progress >= 0 ? 34 : 28;
        if (textChanged || pillWidth !== display.lastWidth || (progress >= 0) !== (display.lastProgress >= 0)) {
            display.lastWidth = pillWidth;
            const bg = display.hudBg!;
            bg.clear();
            bg.roundRect(0, 0, pillWidth, pillHeight, 6)
                .fill({ color: 0x07101a, alpha: 0.82 })
                .stroke({ width: 1.2, color: accentColor, alpha: 0.78 });
        }

        if (progress !== display.lastProgress || textChanged) {
            display.lastProgress = progress;
            const bar = display.hudProgressBar!;
            bar.clear();
            if (progress >= 0) {
                const barW = pillWidth - 24;
                bar.rect(0, 0, barW, 4).fill({ color: 0x162638, alpha: 0.95 });
                bar.rect(0, 0, Math.max(2, barW * Math.min(1, progress)), 4)
                    .fill({ color: accentColor, alpha: 0.95 });
            }
        }

        const viewW = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
        const viewH = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
        const playW = Math.max(240, viewW - (statusBar?.width ?? 0));
        display.hudContainer.position.set(
            Math.round((playW - pillWidth) / 2),
            Math.max(48, viewH - 72),
        );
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
            lastHudText: '',
            lastProgress: -1,
            lastWidth: 0,
        });
        world.addSystem(HarvestBeamRenderSystem);
        world.addSystem(HarvestPromptHudSystem);
    },
    remove(world) {
        world.removeSystem(HarvestBeamRenderSystem);
        world.removeSystem(HarvestPromptHudSystem);
        const display = world.resources.get(HarvestDisplayResource);
        if (display) {
            if (!display.beamLayer.destroyed) {
                display.beamLayer.removeFromParent();
                display.beamLayer.destroy();
            }
            if (display.hudContainer && !display.hudContainer.destroyed) {
                display.hudContainer.removeFromParent();
                display.hudContainer.destroy({ children: true });
            }
        }
        world.resources.delete(HarvestDisplayResource);
    },
};
