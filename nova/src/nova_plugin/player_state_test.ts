import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin, DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { World } from 'nova_ecs/world';
import {
    createInitialPlayerState,
    decodePlayerState,
    filterPlayerStateDeltaForObserver,
    formatGameDate,
    PlayerStateComponent,
    PlayerStatePlugin,
    projectPlayerStateForObserver,
    setMissionBit,
    toPersistentPlayerState,
} from './player_state';
import { withPlayerStateOverrides } from './server_reconciliation';

describe('toPersistentPlayerState', () => {
    it('detaches persisted data from subsequent mutations on live state', () => {
        const live = createInitialPlayerState();
        live.credits = 12_345;
        live.activeMissions.push({
            missionId: 'nova:test',
            state: 'active',
        });
        const persisted = toPersistentPlayerState(live);
        live.credits = 0;
        live.activeMissions.length = 0;

        expect(persisted.credits).toBe(12_345);
        expect(persisted.activeMissions[0].missionId).toBe('nova:test');
        expect(JSON.stringify(persisted)).toContain('nova:test');
    });

    it('preserves an optional pilot death marker', () => {
        const state = createInitialPlayerState();
        state.diedAt = 12_345;

        expect(toPersistentPlayerState(state).diedAt).toBe(12_345);
        expect(toPersistentPlayerState(createInitialPlayerState()).diedAt)
            .toBeUndefined();
    });
});

describe('player state decoding', () => {
    it('rewrites domination entries keyed by planet entity uuid to spöb ids', () => {
        const state = createInitialPlayerState();
        state.dominatedStellars = ['planet nova:128', 'nova:128', 'planet nova:171'];
        const decoded = decodePlayerState(JSON.parse(JSON.stringify(state)));
        if (decoded._tag === 'Left') throw new Error('decode failed');
        expect(decoded.right.dominatedStellars).toEqual(['nova:128', 'nova:171']);
    });

    it('formats dates before the 18 Oct 1177 epoch', () => {
        expect(formatGameDate(0)).toBe('18 October 1177 NC');
        expect(formatGameDate(-117)).toBe('23 June 1177 NC');
    });
});

describe('PlayerStatePlugin delta replication', () => {
    it('preserves the computed freeSpace getter across applyRemoteDelta and withPlayerStateOverrides', () => {
        const serverWorld = new World();
        serverWorld.addPlugin(DeltaPlugin);
        serverWorld.addPlugin(PlayerStatePlugin);

        const clientWorld = new World();
        clientWorld.addPlugin(DeltaPlugin);
        clientWorld.addPlugin(PlayerStatePlugin);

        const serverDelta = serverWorld.resources.get(DeltaResource)!;
        const clientDelta = clientWorld.resources.get(DeltaResource)!;

        const serverEntity = new Entity().addComponent(
            PlayerStateComponent,
            createInitialPlayerState(),
        );
        const clientEntity = new Entity().addComponent(
            PlayerStateComponent,
            createInitialPlayerState(),
        );
        serverDelta.getDelta(serverEntity);
        serverDelta.clearDirty(serverEntity);
        clientDelta.getDelta(clientEntity);
        clientDelta.clearDirty(clientEntity);

        // Remote updates cargoCapacity and adds cargo holds while local has a pending edit
        // (exercises both the cloneForRemoteBase + merge path and the direct delta path).
        const serverState = serverEntity.components.get(PlayerStateComponent)!;
        serverState.cargoCapacity = 25;
        serverState.holds.push({ commodity: 'nova:128', tons: 7, isMissionCargo: false });
        const remoteDelta = serverDelta.getDelta(serverEntity)!;

        clientDelta.applyRemoteDelta(
            clientEntity,
            remoteDelta,
            (_component, _local, remote) => withPlayerStateOverrides(
                remote as ReturnType<typeof createInitialPlayerState>,
                { credits: 42_000 },
            ),
            () => true,
        );

        const mergedState = clientEntity.components.get(PlayerStateComponent)!;
        expect(mergedState.credits).toBe(42_000);
        expect(mergedState.freeSpace).toBe(18);
        expect(Object.getOwnPropertyDescriptor(mergedState, 'freeSpace')?.enumerable).toBeFalse();

        // Also test direct applyRemoteDelta without merge policy (with pending local edit).
        clientEntity.components.get(PlayerStateComponent)!.credits = 50_000;
        serverState.holds.push({ commodity: 'nova:129', tons: 5, isMissionCargo: false });
        const remoteDelta2 = serverDelta.getDelta(serverEntity)!;
        clientDelta.applyRemoteDelta(clientEntity, remoteDelta2);

        const afterSecond = clientEntity.components.get(PlayerStateComponent)!;
        expect(afterSecond.freeSpace).toBe(13);
    });

    it('emits per-bit missionBits patches in PlayerStateComponent getDelta without trailing falses', () => {
        const world = new World();
        world.addPlugin(DeltaPlugin);
        world.addPlugin(PlayerStatePlugin);
        const deltaMaker = world.resources.get(DeltaResource)!;

        const entity = new Entity().addComponent(
            PlayerStateComponent,
            createInitialPlayerState(),
        );
        deltaMaker.getDelta(entity);
        deltaMaker.clearDirty(entity);

        const state = entity.components.get(PlayerStateComponent)!;
        setMissionBit(state.missionBits, 10, true);
        state.missionBits.push(false, false); // trailing falses must not emit patches

        const delta = deltaMaker.getDelta(entity);
        const patches = delta?.componentDeltas?.get(PlayerStateComponent.name) as Array<{
            op: string;
            path: (string | number)[];
            value?: unknown;
        }>;
        expect(patches).toEqual([
            {
                op: 'replace',
                path: ['missionBits', 10],
                value: true,
            },
        ]);
    });

    it('preserves conquestFaction in observer projections and observer delta filtering', () => {
        const state = {
            ...createInitialPlayerState(),
            gameMode: 'conquest' as const,
            conquestFaction: 'auroran' as const,
            credits: 999_999,
            holds: [{ commodity: 'Silicates', tons: 10, isMissionCargo: false }],
        };
        const projected = projectPlayerStateForObserver(state) as Record<string, unknown>;
        expect(projected.conquestFaction).toBe('auroran');
        expect(projected.gameMode).toBe('conquest');
        expect(projected.credits).toBe(0);
        expect(projected.holds).toEqual([]);

        const filtered = filterPlayerStateDeltaForObserver([
            { op: 'replace', path: ['conquestFaction'], value: 'federation' },
            { op: 'replace', path: ['credits'], value: 123_456 },
        ], undefined) as Array<{ op: string; path: unknown[]; value: unknown }>;
        expect(filtered).toEqual([
            { op: 'replace', path: ['conquestFaction'], value: 'federation' },
        ]);
    });
});
