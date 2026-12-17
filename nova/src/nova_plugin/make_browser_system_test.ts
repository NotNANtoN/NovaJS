import 'jasmine';
import { Component } from 'nova_ecs/component';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Gettable } from 'novadatainterface/Gettable';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { ConquestBotComponent } from './conquest_config';
import { ConquestWorldStateComponent } from './conquest_match';
import { ControlsSubject } from './controls_plugin';
import { DerelictComponent } from './derelict_component';
import { EntityBudgetResource } from './entity_budget';
import { FireSubs, WeaponEntries } from './fire_weapon_plugin';
import { FleetMemberComponent } from './fleet_component';
import { GameDataResource } from './game_data_resource';
import {
    GovernmentRelationResource,
    GovernmentRelationStore,
} from './govt_relations';
import { makeBrowserSystem } from './make_browser_system';
import { MissionRuntimeResource, NcbRuntimeResource } from './mission_plugin';
import { GovtComponent } from './npc_components';
import { ProvocationResource } from './npc_hostility';
import {
    PersComponent,
    PersLinkAcceptedRequestComponent,
} from './pers_components';
import { PlatformResource } from './platform_plugin';
import { SystemIdResource } from './system_id_resource';

function makeStubGameData(): GameDataInterface {
    const emptyGettable = <T>(fallback: () => T) =>
        new Gettable<T>(async () => fallback());
    return {
        ids: Promise.resolve({
            Govt: [],
            System: ['nova:130'],
            Planet: [],
            Ship: [],
            Weapon: [],
            Outfit: [],
            Pict: [],
            PictImage: [],
            Cicn: [],
            CicnImage: [],
            SpriteSheet: [],
            SpriteSheetImage: [],
            SpriteSheetFrames: [],
            StatusBar: [],
            TargetCorners: [],
            Explosion: [],
            Sound: [],
            SoundFile: [],
            Mission: [],
            Dude: [],
            Fleet: [],
            Pers: [],
            Desc: [],
            Char: [],
            Cron: [],
            Asteroid: [],
            Nebula: [],
            Colr: [],
            Str: [],
            StrList: [],
            Junk: [],
        }),
        data: {
            System: emptyGettable(() => ({
                ...getDefaultSystemData(),
                id: 'nova:130',
                name: 'Sol',
                planets: [],
                links: [],
            })),
            Planet: emptyGettable(() => ({} as never)),
            Ship: emptyGettable(() => ({} as never)),
            Weapon: emptyGettable(() => ({} as never)),
            Outfit: emptyGettable(() => ({} as never)),
            Govt: emptyGettable(() => ({} as never)),
            Dude: emptyGettable(() => ({} as never)),
            Mission: emptyGettable(() => ({} as never)),
            Pict: emptyGettable(() => ({} as never)),
            Sound: emptyGettable(() => ({} as never)),
        },
        getSettings: async () => ({}),
    } as unknown as GameDataInterface;
}

describe('makeBrowserSystem', () => {
    it('registers every client plugin and required shared resource without rejections', async () => {
        const rejections: unknown[] = [];
        const onRejection = (reason: unknown) => {
            rejections.push(reason);
        };
        process.on('unhandledRejection', onRejection);
        try {
            const world = makeBrowserSystem('nova:130', makeStubGameData());
            await new Promise(resolve => setTimeout(resolve, 25));

            expect(rejections).toEqual([]);

            // Resources previously owned by server-only NpcPlugin that are
            // required by client gameplay and DisplayPlugin systems (e.g.
            // DrawStatusBarTarget, BoardingSetupSystem, DominationRequestSystem,
            // PlayerCrimeDamage).
            expect(world.resources.get(GovernmentRelationResource))
                .toEqual(jasmine.any(GovernmentRelationStore));
            expect(world.resources.get(ProvocationResource)).toBeDefined();

            // Core shared resources required by client gameplay & DisplayPlugin.
            const requiredResources: readonly Resource<any>[] = [
                GameDataResource,
                SystemIdResource,
                EntityBudgetResource,
                TimeResource,
                PlatformResource,
                SerializerResource,
                DeltaResource,
                ControlsSubject,
                WeaponEntries,
                FireSubs,
                MissionRuntimeResource,
                NcbRuntimeResource,
                GovernmentRelationResource,
                ProvocationResource,
            ];
            for (const resource of requiredResources) {
                expect(world.resources.has(resource))
                    .withContext(`Missing resource ${resource.name}`)
                    .toBeTrue();
            }

            // Every registered system must have all of its required resources.
            const systems = (world as unknown as { systems: readonly System[] }).systems;
            const systemNames = new Set(systems.map(system => system.name));
            for (const system of systems) {
                for (const resource of system.query.resources) {
                    expect(world.resources.has(resource))
                        .withContext(`Missing ${resource} for ${system}`)
                        .toBeTrue();
                }
            }

            // Systems that depend on GovernmentRelationResource / ProvocationResource
            // must actually be registered (not silently dropped by a rejected addPlugin).
            expect(systemNames.has('BoardingSetupSystem')).toBeTrue();
            expect(systemNames.has('DominationRequestSystem')).toBeTrue();
            expect(systemNames.has('PlayerCrimeDamage')).toBeTrue();

            // Client-safe bay fighter AI runs in the browser world.
            expect(systemNames.has('FollowAndShootAI')).toBeTrue();
            expect(systemNames.has('ShootAllWeaponsAI')).toBeTrue();
            expect(systemNames.has('DeathAISystem')).toBeTrue();

            // Server-only AI and fuel regeneration systems stay out of the browser world.
            expect(systemNames.has('VellosFuelRegen')).toBeFalse();
            expect(systemNames.has('NpcWanderAI')).toBeFalse();
            expect(systemNames.has('ChooseRandomTarget')).toBeFalse();
            expect(systemNames.has('NpcPurposeAI')).toBeFalse();

            // Stepping the world must succeed cleanly.
            expect(() => world.step()).not.toThrow();
        } finally {
            process.off('unhandledRejection', onRejection);
        }
    });

    it('registers replicated component codecs for server-authored entities', () => {
        const world = makeBrowserSystem('nova:130', makeStubGameData());
        const deltaMaker = world.resources.get(DeltaResource);
        expect(deltaMaker).toBeDefined();

        const replicatedComponents: readonly Component<any>[] = [
            GovtComponent,
            ConquestBotComponent,
            ConquestWorldStateComponent,
            FleetMemberComponent,
            DerelictComponent,
            PersComponent,
            PersLinkAcceptedRequestComponent,
        ];
        for (const component of replicatedComponents) {
            expect(deltaMaker?.componentDeltas.get(component))
                .withContext(`Missing delta codec for ${component.name}`)
                .toBeDefined();
        }
    });
});
