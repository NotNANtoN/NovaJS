import type * as PIXI from 'pixi.js';
import {
    beginPriorityWarmup,
    warmFlightAssets,
} from '../display/flight_asset_warmup';
import { texturesFromFrames } from '../display/textures_from_frames';
import { conquestLinksFor } from '../nova_plugin/conquest_config';
import type { GameData } from './gamedata/GameData';
import { LoadCancelledError, raceCancel } from './load_cancellation';

export { LoadCancelledError, raceCancel };

/**
 * Coordinates background and priority asset warmup for linked and jump-targeted
 * star systems, using generation counters to cancel stale preload passes when
 * the pilot leaves or changes destination.
 */
export class SystemPreloader {
    private readonly warmedSystems = new Set<string>();
    private readonly inFlightNeighbors = new Map<string, Promise<void>>();
    private readonly inFlightSelected = new Map<string, Promise<void>>();
    private preloadGeneration = 0;
    private selectedJumpPreloadGeneration = 0;

    constructor(
        private readonly gameData: GameData,
        private readonly app: PIXI.Application,
    ) {}

    bumpGenerations(): void {
        this.preloadGeneration++;
        this.selectedJumpPreloadGeneration++;
    }

    isWarmed(systemId: string): boolean {
        return this.warmedSystems.has(systemId);
    }

    markWarmed(systemId: string): void {
        this.warmedSystems.add(systemId);
    }

    getPendingSelectedWarmup(systemId: string): Promise<void> | undefined {
        return this.inFlightSelected.get(systemId);
    }

    warmSystemInBackground(
        systemId: string,
        mode: 'selected' | 'neighbor' = 'neighbor',
        generation = mode === 'selected'
            ? this.selectedJumpPreloadGeneration
            : this.preloadGeneration,
    ): Promise<void> {
        if (!systemId || this.warmedSystems.has(systemId)) {
            return Promise.resolve();
        }
        if (mode === 'selected') {
            const existingSelected = this.inFlightSelected.get(systemId);
            if (existingSelected) {
                return existingSelected;
            }
            const releasePriority = beginPriorityWarmup();
            const promise = warmFlightAssets({
                gameData: this.gameData,
                systemId,
                preloadAll: false,
                priority: 5,
                concurrency: 6,
                yieldMs: 0,
                bestEffort: true,
                shouldAbort: () => generation !== this.selectedJumpPreloadGeneration,
                loadSound: id => this.gameData.data.Sound.get(id),
                loadFrames: async frames => {
                    const textures = await texturesFromFrames(frames);
                    await this.app.renderer.prepare.upload(textures);
                },
            }).then(() => {
                if (generation === this.selectedJumpPreloadGeneration) {
                    this.warmedSystems.add(systemId);
                }
            }).catch(e => {
                console.warn('Priority preload for selected system ' + systemId + ' deferred', e);
            }).finally(() => {
                releasePriority();
                this.inFlightSelected.delete(systemId);
            });
            this.inFlightSelected.set(systemId, promise);
            return promise;
        }

        const existing = this.inFlightSelected.get(systemId) ?? this.inFlightNeighbors.get(systemId);
        if (existing) {
            return existing;
        }
        const promise = warmFlightAssets({
            gameData: this.gameData,
            systemId,
            preloadAll: false,
            priority: -10,
            concurrency: 2,
            yieldMs: 16,
            bestEffort: true,
            shouldAbort: () => generation !== this.preloadGeneration,
            loadSound: id => this.gameData.data.Sound.get(id),
            loadFrames: async frames => {
                const textures = await texturesFromFrames(frames);
                await this.app.renderer.prepare.upload(textures);
            },
        }).then(() => {
            if (generation === this.preloadGeneration) {
                this.warmedSystems.add(systemId);
            }
        }).catch(e => {
            console.warn('Background warmup for system ' + systemId + ' deferred', e);
        }).finally(() => {
            this.inFlightNeighbors.delete(systemId);
        });
        this.inFlightNeighbors.set(systemId, promise);
        return promise;
    }

    preloadJumpRoute(route: readonly string[]): void {
        const nextHop = route[0];
        if (!nextHop) {
            return;
        }
        const secondHop = route[1];
        const gen = ++this.selectedJumpPreloadGeneration;
        void (async () => {
            await this.warmSystemInBackground(nextHop, 'selected', gen);
            if (secondHop && gen === this.selectedJumpPreloadGeneration) {
                await this.warmSystemInBackground(secondHop, 'selected', gen);
            }
        })();
    }

    async preloadNeighboringSystems(currentSystemId: string): Promise<void> {
        const gen = ++this.preloadGeneration;
        try {
            const currentSystem = await this.gameData.data.System.get(currentSystemId);
            if (gen !== this.preloadGeneration) {
                return;
            }
            const conquestNeighbors = conquestLinksFor(currentSystemId);
            const neighborIds = new Set<string>([
                ...(currentSystem?.links ?? []),
                ...conquestNeighbors,
            ]);
            // Warm adjacent systems sequentially at low priority so all linked
            // systems become ready without flooding HTTP connections or starving UI.
            for (const neighborId of neighborIds) {
                if (gen !== this.preloadGeneration) {
                    return;
                }
                await this.warmSystemInBackground(neighborId, 'neighbor', gen);
            }
        } catch (e) {
            console.warn('Failed to scan neighboring systems for preloading', e);
        }
    }
}
