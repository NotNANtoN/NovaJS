import 'jasmine';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { ArmorComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import {
    createInitialPlayerState,
    PilotDirectoryEntry,
    PlayerStateComponent,
} from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { Stat } from '../nova_plugin/stat';
import {
    buildDirectoryWingInvite,
    formatPilotDirectoryRow,
    isSelfDirectoryPilot,
    pilotDirectoryUrl,
    resolvePilotDirectoryRows,
} from '../spaceport/player_directory_dialog';
import {
    collectWingHudMembers,
    OpenPilotDirectoryEvent,
    PILOT_ROSTER_KEY,
    plotJumpRouteToSystem,
    shouldOpenPilotRosterKey,
    WingHudPlugin,
    WingHudSummaryResource,
} from './wing_hud_plugin';
import { World } from 'nova_ecs/world';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { installFakeDom } from '../ui/dom_test_harness';
import { domModalManager } from '../ui/dom_modal_manager';
import * as PIXI from 'pixi.js';
import { Stage } from './stage_resource';
import { STAGE_Z } from './stage_layers';

function createMockCatalog(): GameDataInterface {
    const systems = new Map([
        ['nova:130', { ...getDefaultSystemData(), id: 'nova:130', name: 'Sol', links: ['nova:131'] }],
        ['nova:131', { ...getDefaultSystemData(), id: 'nova:131', name: 'Alpha Centauri', links: ['nova:130', 'nova:132'] }],
        ['nova:132', { ...getDefaultSystemData(), id: 'nova:132', name: 'Vega', links: ['nova:131'] }],
    ]);
    const planets = new Map([
        ['nova:128', { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth' }],
        ['nova:129', { ...getDefaultPlanetData(), id: 'nova:129', name: 'Luna' }],
    ]);
    return {
        ids: Promise.resolve({
            System: [...systems.keys()],
            Planet: [...planets.keys()],
        }),
        data: {
            System: {
                get: async (id: string) => {
                    const s = systems.get(id);
                    if (!s) throw new Error('missing');
                    return s;
                },
                getCached: (id: string) => systems.get(id),
            },
            Planet: {
                get: async (id: string) => {
                    const p = planets.get(id);
                    if (!p) throw new Error('missing');
                    return p;
                },
                getCached: (id: string) => planets.get(id),
            },
        },
    } as unknown as GameDataInterface;
}

describe('Co-op Wing HUD & Pilot Directory', () => {
    it('builds realm-scoped pilot directory URLs', () => {
        expect(pilotDirectoryUrl('story')).toBe('/api/galaxy/pilots?gameMode=story');
        expect(pilotDirectoryUrl('conquest')).toBe('/api/galaxy/pilots?gameMode=conquest');
        expect(pilotDirectoryUrl(undefined)).toBe('/api/galaxy/pilots');
    });

    it('resolves real system and planet names from GameData and sorts online pilots first', async () => {
        const gameData = createMockCatalog();
        const pilots: PilotDirectoryEntry[] = [
            {
                pilotId: 't-offline',
                pilotName: 'Trader Bob',
                shipName: 'Shuttle',
                shipId: 'nova:128',
                currentSystem: 'nova:130',
                lastLandedPlanet: 'nova:128',
                lastLandedSystem: 'nova:130',
                kills: 2,
                credits: 5_000,
                savedAt: 1_000,
                isOnline: false,
                gameMode: 'story',
            },
            {
                pilotId: 't-online-1',
                pilotName: 'Ace Vega',
                shipName: 'Valkyrie',
                shipId: 'nova:137',
                currentSystem: 'nova:132',
                kills: 24,
                credits: 90_000,
                isOnline: true,
                gameMode: 'story',
                wingId: 'wing:shared',
            },
            {
                pilotId: 't-online-2',
                pilotName: 'Scout Luna',
                shipName: 'Starbridge',
                shipId: 'nova:133',
                currentSystem: 'nova:131',
                kills: 8,
                credits: 40_000,
                isOnline: true,
                gameMode: 'story',
            },
        ];

        const rows = await resolvePilotDirectoryRows(pilots, gameData);
        expect(rows.map(r => r.entry.pilotName)).toEqual(['Ace Vega', 'Scout Luna', 'Trader Bob']);
        expect(rows[0].systemName).toBe('Vega');
        expect(rows[1].systemName).toBe('Alpha Centauri');
        expect(rows[2].lastPlanetName).toBe('Earth');
        expect(rows[2].lastSystemName).toBe('Sol');

        const selectedText = formatPilotDirectoryRow(rows[0], true, 'wing:shared');
        expect(selectedText).toContain('▶');
        expect(selectedText).toContain('Vega');
        expect(selectedText).toContain('[WING]');

        const offlineText = formatPilotDirectoryRow(rows[2], false, 'wing:shared');
        expect(offlineText).toContain('Earth (Sol)');
    });

    it('derives shared Wing invites from directory entries', () => {
        const myState = createInitialPlayerState();
        myState.pilotName = 'Commander';

        const created = buildDirectoryWingInvite(myState, 'peer-a', {
            pilotId: 'peer-b',
            pilotName: 'Scout Luna',
        });
        expect(created.joinedExisting).toBeFalse();
        expect(created.wingId).toBe('wing:peer-a:peer-b');
        expect(created.message).toContain('Scout Luna');

        const joined = buildDirectoryWingInvite(myState, 'peer-a', {
            pilotId: 'peer-c',
            pilotName: 'Ace Vega',
            wingId: 'wing:alpha-squad',
        });
        expect(joined.joinedExisting).toBeTrue();
        expect(joined.wingId).toBe('wing:alpha-squad');
    });

    it('collects in-system wingmates with live shield/armor ratios and out-of-system directory wingmates', () => {
        const gameData = createMockCatalog();
        const myState = createInitialPlayerState();
        myState.pilotName = 'Flagship';
        myState.wingId = 'wing:alpha';
        myState.currentSystem = 'nova:130';

        const mateState = createInitialPlayerState();
        mateState.pilotName = 'Escort One';
        mateState.wingId = 'wing:alpha';
        mateState.currentSystem = 'nova:130';

        const mateEntity = new Entity('Escort One')
            .addComponent(MultiplayerData, { owner: 'peer-2' })
            .addComponent(PlayerStateComponent, mateState)
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), name: 'Valkyrie' })
            .addComponent(ShieldComponent, new Stat({ max: 200, current: 100, recharge: 10 }))
            .addComponent(ArmorComponent, new Stat({ max: 100, current: 75, recharge: 0 }));

        const strangerState = createInitialPlayerState();
        strangerState.pilotName = 'Random Pilot';
        const strangerEntity = new Entity('Stranger')
            .addComponent(MultiplayerData, { owner: 'peer-3' })
            .addComponent(PlayerStateComponent, strangerState);

        const entities = new Map<string, Entity>([
            ['me', new Entity('Me')],
            ['mate-1', mateEntity],
            ['stranger', strangerEntity],
        ]);

        const directoryPilots: PilotDirectoryEntry[] = [
            {
                pilotId: 'pid-remote',
                pilotName: 'Remote Wingman',
                shipName: 'Starbridge',
                shipId: 'nova:133',
                currentSystem: 'nova:132',
                kills: 15,
                credits: 50_000,
                isOnline: true,
                gameMode: 'story',
                wingId: 'wing:alpha',
            },
        ];

        const summary = collectWingHudMembers({
            myUuid: 'me',
            myState,
            currentSystemId: 'nova:130',
            inSystemEntities: entities.entries(),
            directoryPilots,
            gameData,
        });

        expect(summary.wingId).toBe('wing:alpha');
        expect(summary.members.length).toBe(2);
        const inSys = summary.members.find(m => m.pilotName === 'Escort One');
        expect(inSys?.inSystem).toBeTrue();
        expect(inSys?.entityUuid).toBe('mate-1');
        expect(inSys?.shieldRatio).toBeCloseTo(0.5, 4);
        expect(inSys?.armorRatio).toBeCloseTo(0.75, 4);
        expect(inSys?.systemName).toBe('Sol');

        const remote = summary.members.find(m => m.pilotName === 'Remote Wingman');
        expect(remote?.inSystem).toBeFalse();
        expect(remote?.systemName).toBe('Vega');
        expect(summary.needsJumpToWing).toBeTrue();
        expect(summary.leaderSystemId).toBe('nova:132');
    });

    it('plots multi-hop jump routes to wingmates or directory pilots', async () => {
        const gameData = createMockCatalog();
        const route = await plotJumpRouteToSystem(gameData, 'nova:130', 'nova:132');
        expect(route).toEqual(['nova:131', 'nova:132']);
    });

    it('identifies self by pilotId in directory and preserves wingmates who share the default name Captain', () => {
        const gameData = createMockCatalog();
        const myState = createInitialPlayerState();
        myState.pilotName = 'Captain';
        myState.wingId = 'wing:captains';
        myState.currentSystem = 'nova:130';

        const selfEntry: PilotDirectoryEntry = {
            pilotId: 'pilot-self-111',
            pilotName: 'Captain',
            shipName: 'Nova',
            shipId: 'nova:128',
            currentSystem: 'nova:130',
            kills: 1,
            credits: 10_000,
            isOnline: true,
            gameMode: 'story',
            wingId: 'wing:captains',
        };
        const wingmateEntry: PilotDirectoryEntry = {
            pilotId: 'pilot-mate-222',
            pilotName: 'Captain',
            shipName: 'Starbridge',
            shipId: 'nova:133',
            currentSystem: 'nova:132',
            kills: 8,
            credits: 40_000,
            isOnline: true,
            gameMode: 'story',
            wingId: 'wing:captains',
        };

        expect(isSelfDirectoryPilot(selfEntry, 'pilot-self-111')).toBeTrue();
        expect(isSelfDirectoryPilot(wingmateEntry, 'pilot-self-111')).toBeFalse();

        const selfRow = formatPilotDirectoryRow(
            { entry: selfEntry, systemName: 'Sol' },
            true,
            'wing:captains',
            'pilot-self-111',
        );
        expect(selfRow).toContain('Captain (YOU)');

        const summary = collectWingHudMembers({
            myUuid: 'me',
            myPilotId: 'pilot-self-111',
            myState,
            currentSystemId: 'nova:130',
            inSystemEntities: new Map([['me', new Entity('Me')]]).entries(),
            directoryPilots: [selfEntry, wingmateEntry],
            gameData,
        });

        expect(summary.members.length).toBe(1);
        expect(summary.members[0].id).toBe('pilot-mate-222');
        expect(summary.members[0].pilotName).toBe('Captain');
        expect(summary.members[0].systemId).toBe('nova:132');
        expect(summary.needsJumpToWing).toBeTrue();
    });

    it('mounts zero floating DOM pills, feeds WingHudSummaryResource for the Sidebar Aux CRT, and opens Pilot Roster on F3', async () => {
        const dom = installFakeDom();
        try {
            const gameData = createMockCatalog();
            const world = new World('wing-hud-no-dom-test');
            world.resources.set(GameDataResource, gameData);
            await world.addPlugin(WingHudPlugin);

            // Must NOT mount any persistent floating PILOTS / WING DOM element!
            expect(dom.document.getElementById('nova-wing-hud')).toBeNull();

            const myState = createInitialPlayerState();
            myState.pilotName = 'Commander';
            myState.wingId = 'wing:alpha';
            myState.currentSystem = 'nova:130';
            world.entities.set('me', new Entity('me')
                .addComponent(PlayerShipSelector, undefined)
                .addComponent(PlayerStateComponent, myState));
            world.step();

            expect(world.resources.get(WingHudSummaryResource)?.wingId).toBe('wing:alpha');

            let opened = 0;
            world.events.get(OpenPilotDirectoryEvent).subscribe(() => { opened++; });
            expect(PILOT_ROSTER_KEY).toBe('F3');
            expect(shouldOpenPilotRosterKey({
                key: 'F3', code: 'F3', repeat: false, defaultPrevented: false,
                ctrlKey: false, altKey: false, metaKey: false,
            }, null, false)).toBeTrue();

            dom.dispatchKey('keydown', { key: 'F3', code: 'F3' });
            expect(opened).toBe(1);

            // Pressing F3 while a non-blocking modal (like [F2] Standings) is open closes it first
            let scoreboardClosed = false;
            domModalManager.open({
                id: 'nova-conquest-scoreboard',
                blockFlightKeys: false,
                onEscape: () => {
                    scoreboardClosed = true;
                    domModalManager.close('nova-conquest-scoreboard');
                },
            });
            dom.dispatchKey('keydown', { key: 'F3', code: 'F3' });
            expect(scoreboardClosed).toBeTrue();
            expect(domModalManager.hasOpenModal()).toBeFalse();
            expect(opened).toBe(2);

            // Pressing F3 while a Pixi pilot dialog is visible on Stage is ignored
            const stage = new PIXI.Container();
            const fakeDialog = new PIXI.Container();
            fakeDialog.zIndex = STAGE_Z.MODALS;
            fakeDialog.visible = true;
            stage.addChild(fakeDialog);
            world.resources.set(Stage, stage);
            dom.dispatchKey('keydown', { key: 'F3', code: 'F3' });
            expect(opened).toBe(2);

            await world.removePlugin(WingHudPlugin);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });
});
