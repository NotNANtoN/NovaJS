import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { multiplayer, MultiplayerData, Message, Comms, ReplicationMergeContext, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { OutfitsStateComponent, OutfitPlugin } from './outfit_plugin';
import { GameDataResource } from './game_data_resource';
import { PersistentPlayerStateCodec, PlayerState, PlayerStateComponent, PlayerStateCodec, PlayerStatePlugin, PlayerStorePort, createInitialPlayerState } from './player_state';
import { CombatAuthority, CombatAuthorityComponent, CombatLedger, CombatResources, MAX_SHOP_BATCH_QUANTITY, applyCombatReceipt, bindCombatOwner, canPay, consumeShot,
    copyCombatResources, mergeCombatPlayerState, mergeCombatOutfits, withCost, fetchCombatShop, combatShopTransaction,
    grantedShipChange, noteServerMissionBits, noteServerStellarChanges, requestShipGrant } from './combat_resources';
import { getDefaultMissionData } from 'novadatainterface/MissionData';
import {
    ArmorComponent,
    computeLandedRepairedHealth,
    IonizationComponent,
    LANDED_REPAIR_RATE_PER_SEC,
    ShieldComponent,
} from './health_plugin';
import { Stat } from './stat';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

const ownerContext: ReplicationMergeContext = {
    source: 'player', owner: 'player', localUuid: 'server', localIsAdmin: true, peerIsAdmin: false,
};

async function setup() {
    const gameData = new MockGameData();
    gameData.data.Weapon.map.set('weapon', { ...getDefaultProjectileWeaponData(), id: 'weapon', ammoType: ['outfit', 'ammo'] });
    gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300, cost: 1000, outfits: { ammo: 3 } });
    gameData.data.Ship.map.set('upgrade', { ...getDefaultShipData(), id: 'upgrade', fuelCapacity: 200, cost: 2000, outfits: { ammo: 5 }, displayWeight: 1, buyRandom: 100, techLevel: 0 });
    gameData.data.Planet.map.set('port', { ...getDefaultPlanetData(), id: 'port', canLand: true, inhabited: true, hasOutfitter: true, hasShipyard: true, techLevel: 100, position: [0, 0] });
    gameData.data.Outfit.map.set('ammo', { ...getDefaultOutfitData(), id: 'ammo', price: 20, max: 10, techLevel: 0, displayWeight: 1, availabilityNCB: '' });
    gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: ['port'] });
    const saved: unknown[] = [];
    const store = {
        get: async () => ({ ...createInitialPlayerState(), fuel: 150 }),
        saveCombatResources: (_token: string, balance: unknown) => saved.push(balance),
    } as unknown as PlayerStorePort;
    const ledger = new CombatLedger(store, gameData);
    const authority = await ledger.get('pilot');
    authority.position = [0, 0];
    authority.system = 'nova:130';
    const entity = new Entity()
        .addComponent(PlayerStateComponent, createInitialPlayerState())
        .addComponent(OutfitsStateComponent, new Map([['ammo', { count: 999 }]]))
        .addComponent(CombatAuthorityComponent, authority);
    authority.project(entity);
    bindCombatOwner('player', authority);
    return { ledger, authority, entity, saved, gameData };
}

describe('authoritative combat resources', () => {
    it('fails closed before initialization, including unlimited player shots', () => {
        const entity = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState());
        expect(canPay(entity, ['energy', 1])).toBeFalse();
        expect(consumeShot(entity, ['outfit', 'ammo'])).toBeFalse();
        expect(canPay(entity, 'unlimited')).toBeFalse();
    });

    it('seeds from server stock, charges fuel units, and persists detached ammo-only changes', async () => {
        const { entity, authority, saved } = await setup();
        expect(authority.balance.ammo.ammo).toBe(3);
        expect(consumeShot(entity, ['outfit', 'ammo'])).toBeTrue();
        const snapshot = saved.at(-1) as { ammo: Record<string, number> };
        expect(snapshot.ammo.ammo).toBe(2);
        expect(consumeShot(entity, ['energy', 50])).toBeTrue();
        expect(entity.components.get(PlayerStateComponent)!.fuel).toBe(100);
        expect(consumeShot(entity, ['energy', 101])).toBeFalse();
        expect(consumeShot(entity, ['energy', -1])).toBeFalse();
        expect(consumeShot(entity, ['energy', NaN])).toBeFalse();
        consumeShot(entity, ['outfit', 'ammo']);
        expect(snapshot.ammo.ammo).toBe(2);
    });

    it('does not revalidate the entire pilot record during hot firing checks', async () => {
        const { entity, authority } = await setup();
        const decode = spyOn(PersistentPlayerStateCodec, 'decode').and.callThrough();
        const state = entity.components.get(PlayerStateComponent)!;
        state.credits = 9000;
        state.missionBits[7] = true;
        for (let i = 0; i < 60; i++) expect(canPay(entity, 'unlimited')).toBeTrue();
        expect(withCost(entity, ['energy', 10], () => true)).toBeTrue();
        expect(authority.balance.fuel).toBe(140);
        expect(authority.state.credits).toBe(9000);
        expect(decode).not.toHaveBeenCalled();
        authority.capture(entity);
        expect(decode).toHaveBeenCalledTimes(1);
        expect(authority.state.missionBits[7]).toBeTrue();
    });

    it('uses one available alternative ammunition outfit and stops when all are empty', async () => {
        const { entity, authority } = await setup();
        authority.balance.ammo.ammo = 1;
        authority.balance.ammo.alternative = 2;
        authority.commit();
        authority.project(entity);
        const cost: ['outfits', string[]] = ['outfits', ['ammo', 'alternative']];
        expect(consumeShot(entity, cost)).toBeTrue();
        expect(authority.balance.ammo.ammo).toBe(0);
        expect(authority.balance.ammo.alternative).toBe(2);
        expect(consumeShot(entity, cost)).toBeTrue();
        expect(consumeShot(entity, cost)).toBeTrue();
        expect(authority.balance.ammo.alternative).toBe(0);
        expect(consumeShot(entity, cost)).toBeFalse();
    });

    it('does not debit failed spawns or execute an unaffordable callback', async () => {
        const { entity, authority } = await setup();
        expect(withCost(entity, ['energy', 20], () => undefined)).toBeUndefined();
        expect(authority.balance.fuel).toBe(150);
        const fire = jasmine.createSpy('fire').and.returnValue({ spawned: true });
        expect(withCost(entity, ['energy', 151], fire)).toBeUndefined();
        expect(fire).not.toHaveBeenCalled();
        expect(withCost(entity, ['energy', 20], fire)).toEqual({ spawned: true });
        expect(authority.balance.fuel).toBe(130);
    });

    it('protects ammo additions/removals but preserves non-ammo shop state', async () => {
        await setup();
        const local = new Map([['ammo', { count: 2 }]]);
        const remote = new Map([['ammo', { count: 999 }], ['engine', { count: 2 }]]);
        expect(mergeCombatOutfits(local, remote, ownerContext).get('ammo')?.count).toBe(2);
        expect(mergeCombatOutfits(local, remote, ownerContext).get('engine')?.count).toBe(2);
        expect(mergeCombatOutfits(local, new Map(), ownerContext).get('ammo')?.count).toBe(2);
        expect(mergeCombatOutfits(new Map(), remote, ownerContext).has('ammo')).toBeFalse();
    });

    it('applies a delayed jump debit once without rolling back server fuel gains', async () => {
        const { authority, entity } = await setup();
        const remote = { ...entity.components.get(PlayerStateComponent)!, fuel: 50,
            combatResources: copyCombatResources(authority.balance) };
        // Assistance or another player's transfer happens before this intent arrives.
        entity.components.get(PlayerStateComponent)!.fuel = 250;
        authority.capture(entity);
        const context = { ...ownerContext, localEntity: entity };
        const merged = mergeCombatPlayerState(entity.components.get(PlayerStateComponent)!, remote, context);
        expect(merged.fuel).toBe(150);
        entity.components.set(PlayerStateComponent, merged);
        authority.capture(entity);
        expect(mergeCombatPlayerState(merged, remote, context).fuel).toBe(150);
        expect(mergeCombatPlayerState(merged, { ...remote, fuel: 10000, shipId: 'forged' }, context).shipId).toBe('nova:128');
        expect(authority.balance.fuel).toBe(150);
    });

    it('does not refill from a stale second entity or a stock provider refresh', async () => {
        const { authority, entity } = await setup();
        const second = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(OutfitsStateComponent, new Map([['ammo', { count: 3 }]]));
        authority.project(second);
        consumeShot(entity, ['outfit', 'ammo']);
        consumeShot(entity, ['energy', 50]);
        authority.capture(second);
        expect(authority.balance.fuel).toBe(100);
        expect(authority.balance.ammo.ammo).toBe(2);
        entity.components.get(OutfitsStateComponent)!.set('ammo', { count: 999 });
        authority.capture(entity);
        expect(entity.components.get(OutfitsStateComponent)!.get('ammo')?.count).toBe(2);
    });

    it('honors consecutive jump fuel consumption down to zero even without prior issued basis', async () => {
        const { authority, entity } = await setup();
        expect(authority.balance.fuel).toBe(150);

        // Jump 1: client spends 100 fuel -> 50 remaining, arrival state carries no combatResources revision
        const jump1 = { ...entity.components.get(PlayerStateComponent)!, fuel: 50, combatResources: undefined };
        const debit1 = authority.acceptOwnerFuel(jump1);
        expect(debit1).toBe(100);
        authority.balance.fuel = Math.max(0, authority.balance.fuel - debit1);
        authority.commit();
        expect(authority.balance.fuel).toBe(50);

        // Jump 2: client spends remaining 50 fuel -> 0 remaining
        const jump2 = { ...entity.components.get(PlayerStateComponent)!, fuel: 0, combatResources: undefined };
        const debit2 = authority.acceptOwnerFuel(jump2);
        expect(debit2).toBe(50);
        authority.balance.fuel = Math.max(0, authority.balance.fuel - debit2);
        authority.commit();
        expect(authority.balance.fuel).toBe(0);
    });

    it('authorizes landed refuel, ammo buy/sell and hull stock once per revision', async () => {
        const { ledger, authority, entity } = await setup();
        const state = entity.components.get(PlayerStateComponent)!;
        const base = () => ({ planet: 'port', state, revision: authority.balance.revision });
        await expectAsync(ledger.transact('pilot', { ...base(), action: 'buy', item: 'ammo' })).toBeRejected();
        await ledger.transact('pilot', { ...base(), action: 'open' });
        expect(canPay(entity, ['energy', 1])).toBeFalse();
        const buy = { ...base(), action: 'buy' as const, item: 'ammo' };
        const receipt = await ledger.transact('pilot', buy);
        expect(receipt.balance.ammo.ammo).toBe(4);
        expect(receipt.credits).toBe(9980);
        expect(await ledger.transact('pilot', buy)).toEqual(receipt);
        expect(authority.balance.ammo.ammo).toBe(4);
        await expectAsync(ledger.transact('pilot', { ...buy, action: 'sell' })).toBeRejected();
        const sold = await ledger.transact('pilot', { ...base(), action: 'sell', item: 'ammo' });
        expect(sold.balance.ammo.ammo).toBe(3);
        expect(sold.credits).toBe(9985);
        const refuel = await ledger.transact('pilot', { ...base(), action: 'refuel' });
        expect(refuel.balance.fuel).toBe(300);
        expect(refuel.credits).toBe(9785);
        const ship = await ledger.transact('pilot', { ...base(), action: 'ship', item: 'upgrade' });
        expect(ship.balance.shipId).toBe('upgrade');
        expect(ship.balance.ammo.ammo).toBe(5);
        expect(ship.balance.fuel).toBe(200);
        await ledger.transact('pilot', { ...base(), action: 'close' });
        expect(authority.landed).toBeUndefined();
    });

    it('rejects hulls and ammo whose Require the pilot does not Contribute', async () => {
        const { ledger, authority, entity, gameData } = await setup();
        const state = entity.components.get(PlayerStateComponent)!;
        const base = () => ({ planet: 'port', state, revision: authority.balance.revision });
        gameData.data.Ship.map.set('licensed', { ...getDefaultShipData(), id: 'licensed',
            cost: 1000, displayWeight: 1, buyRandom: 100, techLevel: 0, require: [0x40, 0] });
        gameData.data.Outfit.map.set('ammo', { ...getDefaultOutfitData(), id: 'ammo',
            price: 20, max: 10, techLevel: 0, displayWeight: 1, availabilityNCB: '',
            require: [0, 1] });
        gameData.data.Outfit.map.set('license', { ...getDefaultOutfitData(), id: 'license',
            contribute: [0x40, 0] });
        await ledger.transact('pilot', { ...base(), action: 'open' });
        // The default hull contributes nothing, so ammo requiring low bit 1 fails.
        await expectAsync(ledger.transact('pilot', { ...base(), action: 'buy', item: 'ammo' }))
            .toBeRejectedWithError(/Ammo unavailable/);
        await expectAsync(ledger.transact('pilot', { ...base(), action: 'ship', item: 'licensed' }))
            .toBeRejectedWithError(/Ship unavailable/);
        const ship = await ledger.transact('pilot',
            { ...base(), action: 'ship', item: 'licensed', outfits: [['license', 1]] });
        expect(ship.balance.shipId).toBe('licensed');
    });

    it('authorizes open landing when planet is in a storyline variant of the current system', async () => {
        const { ledger, authority, entity, gameData } = await setup();
        // Setup variant systems: nova:761 is the player's current system, nova:759 contains Brass (nova:503)
        gameData.data.System.map.set('nova:761', {
            id: 'nova:761', name: 'Glimmer', planets: ['nova:505'], position: [-60, -80], links: []
        } as any);
        gameData.data.System.map.set('nova:759', {
            id: 'nova:759', name: 'Glimmer', planets: ['nova:503'], position: [-60, -80], links: []
        } as any);
        gameData.data.Planet.map.set('nova:503', {
            id: 'nova:503', name: 'Brass', canLand: true, position: [0, 0]
        } as any);
        authority.system = 'nova:761';
        authority.state.currentSystem = 'nova:761';
        authority.position = [10, 10];

        const state = entity.components.get(PlayerStateComponent)!;
        const openRequest = {
            action: 'open' as const, planet: 'nova:503', state, revision: authority.balance.revision
        };
        const receipt = await ledger.transact('pilot', openRequest);
        expect(receipt.landed).toBe('nova:503');
        expect(authority.landed).toBe('nova:503');
    });

    it('does not reland when a duplicate open resumes after close at the final catalog await', async () => {
        const { ledger, authority, entity, gameData } = await setup();
        const entered = deferred<void>();
        const release = deferred<void>();
        const system = await gameData.data.System.get('nova:130');
        let reads = 0;
        spyOn(gameData.data.System, 'get').and.callFake(async () => {
            if (++reads === 1) { entered.resolve(); await release.promise; }
            return system;
        });
        const open = { action: 'open' as const, planet: 'port', revision: authority.balance.revision,
            state: entity.components.get(PlayerStateComponent)! };
        const delayed = ledger.transact('pilot', open);
        await entered.promise;
        const receipt = await ledger.transact('pilot', open);
        await ledger.transact('pilot', { ...open, action: 'close', revision: authority.balance.revision });
        const closedRevision = authority.balance.revision;
        release.resolve();
        expect(await delayed).toEqual(receipt);
        expect(authority.landed).toBeUndefined();
        expect(authority.balance.revision).toBe(closedRevision);
    });

    it('refuses to open a spaceport on a stellar this pilot destroyed', async () => {
        const { ledger, authority, entity } = await setup();
        const state = entity.components.get(PlayerStateComponent)!;
        const open = () => ({ action: 'open' as const, planet: 'port',
            revision: authority.balance.revision, state });
        state.destroyedStellars = ['port'];
        await expectAsync(ledger.transact('pilot', open())).toBeRejectedWithError(/destroyed/);
        // A server-recorded destruction the owner has not seen yet also counts.
        state.destroyedStellars = [];
        noteServerStellarChanges('player', [{ id: 'port', destroyed: true }], ledger.reconciliation, authority);
        await expectAsync(ledger.transact('pilot', open())).toBeRejectedWithError(/destroyed/);
        noteServerStellarChanges('player', [{ id: 'port', destroyed: false }], ledger.reconciliation, authority);
        await expectAsync(ledger.transact('pilot', open())).toBeResolved();
    });

    it('fences an unresolved open before flight recovery, including late delivery', async () => {
        const { ledger, authority, entity, gameData } = await setup();
        const entered = deferred<void>();
        const release = deferred<void>();
        const system = await gameData.data.System.get('nova:130');
        spyOn(gameData.data.System, 'get').and.callFake(async () => {
            entered.resolve(); await release.promise; return system;
        });
        const open = { action: 'open' as const, planet: 'port', revision: authority.balance.revision,
            state: entity.components.get(PlayerStateComponent)! };
        const delayed = ledger.transact('pilot', open);
        await entered.promise;
        const recovery = await ledger.transact('pilot', { ...open, action: 'recover' });
        expect(recovery.landed).toBeNull();
        const rejection = expectAsync(delayed).toBeRejectedWithError('Stale combat transaction');
        release.resolve();
        await rejection;
        await expectAsync(ledger.transact('pilot', open)).toBeRejectedWithError('Stale combat transaction');
        expect(authority.landed).toBeUndefined();
    });

    it('rechecks authority identity after the final open await', async () => {
        const { ledger, authority, entity, gameData } = await setup();
        const entered = deferred<void>();
        const release = deferred<void>();
        const system = await gameData.data.System.get('nova:130');
        spyOn(gameData.data.System, 'get').and.callFake(async () => {
            entered.resolve(); await release.promise; return system;
        });
        const state = entity.components.get(PlayerStateComponent)!;
        const delayed = ledger.transact('pilot', { action: 'open', planet: 'port', revision: authority.balance.revision, state });
        await entered.promise;
        const replacement = new CombatAuthority(ledger, 'pilot', copyCombatResources(authority.balance), state);
        ledger.records.set('pilot', replacement);
        const rejected = expectAsync(delayed).toBeRejectedWithError('Pilot session replaced');
        release.resolve();
        await rejected;
        expect(authority.landed).toBeUndefined();
        expect(replacement.landed).toBeUndefined();
    });

    it('reconciles a committed purchase after both responses are lost without charging twice', async () => {
        const { ledger, authority, entity } = await setup();
        const state = entity.components.get(PlayerStateComponent)!;
        await ledger.transact('pilot', { action: 'open', planet: 'port', revision: authority.balance.revision, state });
        authority.project(entity);
        const actions: string[] = [];
        spyOn(globalThis, 'fetch').and.callFake(async (_url, options) => {
            const request = JSON.parse(String(options?.body));
            actions.push(request.action);
            const result = await ledger.transact('pilot', request);
            if (request.action === 'buy') throw new Error('Lost purchase response');
            return new Response(JSON.stringify(result));
        });
        const receipt = await combatShopTransaction(state, 'port', 'buy', 'ammo');
        expect(actions).toEqual(['buy', 'buy', 'sync']);
        expect(receipt.resolved).toBeTrue();
        expect(state.credits).toBe(9980);
        expect(authority.balance.ammo.ammo).toBe(4);
        authority.capture(entity);
        expect(authority.state.credits).toBe(9980);
    });

    it('automatically synchronizes and completes open when initial open is stale', async () => {
        const { ledger, authority, entity } = await setup();
        const state = entity.components.get(PlayerStateComponent)!;
        authority.commit();
        const actions: string[] = [];
        spyOn(globalThis, 'fetch').and.callFake(async (_url, options) => {
            const request = JSON.parse(String(options?.body));
            actions.push(request.action);
            try {
                const result = await ledger.transact('pilot', request);
                return new Response(JSON.stringify(result));
            } catch (err: any) {
                return new Response(err.message, { status: 409 });
            }
        });
        const receipt = await combatShopTransaction(state, 'port', 'open');
        expect(actions).toEqual(['open', 'sync', 'open']);
        expect(receipt.balance.revision).toBe(authority.balance.revision);
        expect(authority.landed).toBe('port');
    });

    it('bounds HTTP header and body waits even when fetch ignores abort', async () => {
        const fetchSpy = spyOn(globalThis, 'fetch').and.callFake(() => new Promise<Response>(() => {}));
        await expectAsync(fetchCombatShop('{}', 5)).toBeRejectedWithError(/timed out/);
        const signal = fetchSpy.calls.mostRecent().args[1]?.signal;
        expect(signal?.aborted).toBeTrue();
        fetchSpy.and.resolveTo({ ok: true, json: () => new Promise(() => {}) } as Response);
        await expectAsync(fetchCombatShop('{}', 5)).toBeRejectedWithError(/timed out/);
    });

    it('retires old flight handles when explicitly creating a new pilot', async () => {
        const { ledger, authority, entity } = await setup();
        consumeShot(entity, ['energy', 100]);
        const oldState = { ...entity.components.get(PlayerStateComponent)!, fuel: 0 };
        Object.assign(ledger.store, {
            startNewPilot: async () => {},
            get: async () => createInitialPlayerState(),
        });
        await ledger.startNewPilot('pilot', { pilotName: 'New', shipName: 'New Ship', gender: 'female' });
        const fresh = await ledger.get('pilot');
        expect(authority.retired).toBeTrue();
        expect(canPay(entity, 'unlimited')).toBeFalse();
        expect(fresh.balance.fuel).toBe(300);
        expect(fresh.balance.ammo.ammo).toBe(3);
        expect(fresh.acceptOwnerFuel(oldState)).toBe(0);
    });

    describe('control-bit ship grants', () => {
        async function grantSetup() {
            const context = await setup();
            const { gameData } = context;
            gameData.data.Ship.map.set('nova:381', { ...getDefaultShipData(), id: 'nova:381', name: 'Vell-os Dart',
                fuelCapacity: 100, cost: 900_000, outfits: { ammo: 1 } });
            gameData.data.Ship.map.set('nova:382', { ...getDefaultShipData(), id: 'nova:382', fuelCapacity: 400, outfits: {} });
            // Retail mïsn 197 grants the Dart from OnAccept.
            gameData.data.Mission!.map.set('nova:197', { ...getDefaultMissionData(), id: 'nova:197',
                onAccept: 'b300 H381 !b301' });
            gameData.data.Mission!.map.set('nova:198', { ...getDefaultMissionData(), id: 'nova:198', onAccept: 'b1' });
            gameData.data.Outfit.map.set('nova:314', { ...getDefaultOutfitData(), id: 'nova:314', onPurchase: 'E382' });
            return context;
        }
        const grant = (state: ReturnType<typeof createInitialPlayerState>, revision: number,
            item: string, source: { kind: 'mission' | 'outfit'; id: string }) =>
            ({ action: 'grant' as const, planet: 'port', item, source, state, revision });

        it('accepts H381 from an active mission 197 without charging, clamping fuel and resetting ammo', async () => {
            const { ledger, authority, entity } = await grantSetup();
            const state = entity.components.get(PlayerStateComponent)!;
            state.activeMissions = [{ missionId: 'nova:197', state: 'active' }];
            const credits = state.credits;
            const receipt = await ledger.transact('pilot',
                grant(state, authority.balance.revision, 'nova:381', { kind: 'mission', id: 'nova:197' }));
            expect(receipt.balance.shipId).toBe('nova:381');
            expect(receipt.credits).toBe(credits);
            expect(receipt.balance.fuel).toBe(100);
            expect(receipt.balance.ammo.ammo).toBe(1);
            authority.project(entity);
            expect(entity.components.get(PlayerStateComponent)!.shipId).toBe('nova:381');
        });

        it('rejects a hull the source does not grant, a wrong source, and an inactive mission in flight', async () => {
            const { ledger, authority, entity } = await grantSetup();
            const state = entity.components.get(PlayerStateComponent)!;
            state.activeMissions = [{ missionId: 'nova:197', state: 'active' },
                { missionId: 'nova:198', state: 'active' }];
            const revision = authority.balance.revision;
            await expectAsync(ledger.transact('pilot', grant(state, revision, 'nova:382',
                { kind: 'mission', id: 'nova:197' }))).toBeRejectedWithError(/not granted/);
            await expectAsync(ledger.transact('pilot', grant(state, revision, 'nova:381',
                { kind: 'mission', id: 'nova:198' }))).toBeRejectedWithError(/not granted/);
            state.activeMissions = [];
            await expectAsync(ledger.transact('pilot', grant(state, revision, 'nova:381',
                { kind: 'mission', id: 'nova:197' }))).toBeRejectedWithError(/not active/);
            // An outfit purchase only happens while landed.
            await expectAsync(ledger.transact('pilot', grant(state, revision, 'nova:382',
                { kind: 'outfit', id: 'nova:314' }))).toBeRejectedWithError(/Not landed/);
            expect(authority.balance.shipId).toBe('nova:128');
            expect(authority.balance.revision).toBe(revision);
        });

        it('accepts a just-completed mission and an outfit OnPurchase while landed', async () => {
            const { ledger, authority, entity } = await grantSetup();
            const state = entity.components.get(PlayerStateComponent)!;
            await ledger.transact('pilot', { action: 'open', planet: 'port', revision: authority.balance.revision, state });
            const dart = await ledger.transact('pilot', grant(state, authority.balance.revision, 'nova:381',
                { kind: 'mission', id: 'nova:197' }));
            expect(dart.balance.shipId).toBe('nova:381');
            // E keeps current ammo and adds the (empty) defaults; fuel is not raised.
            const bought = await ledger.transact('pilot', grant(state, authority.balance.revision, 'nova:382',
                { kind: 'outfit', id: 'nova:314' }));
            expect(bought.balance.shipId).toBe('nova:382');
            expect(bought.balance.fuel).toBe(100);
            expect(bought.balance.ammo.ammo).toBe(1);
        });

        it('requests a grant over HTTP and resyncs once when the ledger moved on', async () => {
            const { ledger, authority, entity } = await grantSetup();
            const state = entity.components.get(PlayerStateComponent)!;
            state.activeMissions = [{ missionId: 'nova:197', state: 'active' }];
            authority.commit(); // a shot or jump debit the client has not seen
            const actions: string[] = [];
            spyOn(globalThis, 'fetch').and.callFake(async (_url, options) => {
                const request = JSON.parse(String(options?.body));
                actions.push(request.action);
                try {
                    return new Response(JSON.stringify(await ledger.transact('pilot', request)));
                } catch (error: any) {
                    return new Response(error.message, { status: 409 });
                }
            });
            await requestShipGrant(state, 'nova:381', { kind: 'mission', id: 'nova:197' });
            expect(actions).toEqual(['grant', 'sync', 'grant']);
            expect(state.shipId).toBe('nova:381');
            expect(state.combatResources?.revision).toBe(authority.balance.revision);
        });

        it('finds grants inside random choices and matches unprefixed ids', () => {
            expect(grantedShipChange(['R50 b1', '(C381 | b2)'], 'nova:381')?.includeDefaults).toBeFalse();
            expect(grantedShipChange(['H381'], '381')?.resetNonPersistent).toBeTrue();
            expect(grantedShipChange(['b381', 'G381'], 'nova:381')).toBeUndefined();
        });
    });

    describe('server-recorded mission progress', () => {
        const progress = (destroyed: number) => ({ goal: 0, total: 2, destroyed, disabled: 0, boarded: 0,
            observed: 0, lost: 0, completed: destroyed >= 2, shipDoneApplied: false });

        it('keeps the larger goal counters and server-set bits against a stale owner write', async () => {
            await setup();
            const local = createInitialPlayerState();
            local.activeMissions = [{ missionId: 'nova:9', missionUuid: 'm', state: 'active', shipGoalProgress: progress(2) }];
            local.missionBits[40] = true;
            noteServerMissionBits('stale-owner', [[40, true]]);
            const remote = createInitialPlayerState();
            remote.credits = 77;
            remote.activeMissions = [{ missionId: 'nova:9', missionUuid: 'm', state: 'active', shipGoalProgress: progress(1) }];
            const context = { ...ownerContext, source: 'stale-owner', owner: 'stale-owner' };
            const merged = mergeCombatPlayerState(local, remote, context);
            expect(merged.credits).toBe(77);
            expect(merged.activeMissions[0].shipGoalProgress?.destroyed).toBe(2);
            expect(merged.activeMissions[0].shipGoalProgress?.completed).toBeTrue();
            expect(merged.missionBits[40]).toBeTrue();
            expect(typeof merged.freeSpace).toBe('number');
            // Once the owner echoes the bit it is no longer forced.
            remote.missionBits[40] = true;
            mergeCombatPlayerState(merged, remote, context);
            remote.missionBits[40] = false;
            expect(mergeCombatPlayerState(merged, remote, context).missionBits[40]).toBeFalse();
        });

        it('lets the owner remove a completed mission entry', async () => {
            await setup();
            const local = createInitialPlayerState();
            local.activeMissions = [{ missionId: 'nova:9', missionUuid: 'm', state: 'active', shipGoalProgress: progress(2) }];
            const remote = createInitialPlayerState();
            expect(mergeCombatPlayerState(local, remote, ownerContext).activeMissions).toEqual([]);
        });
    });

    it('keeps protected components on owner removal and applies protection to codec deltas', async () => {
        const { authority, entity, gameData } = await setup();
        const world = new World();
        world.resources.set(GameDataResource, gameData);
        const communicator = new MockCommunicator('server');
        await world.addPlugin(multiplayer(communicator));
        world.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
        await world.addPlugin(PlayerStatePlugin);
        await world.addPlugin(OutfitPlugin);
        entity.components.set(MultiplayerData, { owner: 'player' });
        world.entities.set('player', entity);
        world.step();
        expect(replicationPolicies.get(PlayerStateComponent.name)?.allowOwnerRemoval).toBeFalse();
        expect(replicationPolicies.get(OutfitsStateComponent.name)?.allowOwnerRemoval).toBeFalse();
        const delta = world.resources.get(DeltaResource)!;
        delta.applyRemoteDelta(entity, {
            componentStates: new Map([['OutfitsStateComponent', [['ammo', { count: 999 }]]]]),
        }, (component, local, remote) => replicationPolicies.get(component.name)?.merge?.(local, remote, ownerContext) ?? remote);
        authority.capture(entity);
        expect(entity.components.get(OutfitsStateComponent)!.get('ammo')?.count).toBe(3);
        const forged = { ...createInitialPlayerState(), fuel: 9999, shipId: 'forged',
            combatResources: { ...copyCombatResources(authority.balance), fuel: 9999 } };
        const send = (message: Parameters<typeof Message.encode>[0]) => {
            communicator.messages.next({ source: 'player', message: Message.encode(message) });
            world.step();
        };
        send({ state: new Map([['player', { components: [
            [MultiplayerData.name, { owner: 'player' }],
            [PlayerStateComponent.name, PlayerStateCodec.encode(forged)],
            [OutfitsStateComponent.name, [['ammo', { count: 999 }]]],
        ] }]]) });
        send({ delta: new Map([['player', { componentDeltas: new Map([
            [PlayerStateComponent.name, [{ op: 'replace', path: ['fuel'], value: 8888 }]],
            [OutfitsStateComponent.name, [{ op: 'replace', path: ['ammo', 'count'], value: 8888 }]],
        ]) }]]) });
        send({ delta: new Map([['player', { removeComponents: new Set([
            PlayerStateComponent.name, OutfitsStateComponent.name,
        ]) }]]) });
        const protectedEntity = world.entities.get('player')!;
        expect(protectedEntity.components.get(PlayerStateComponent)!.fuel).toBe(150);
        expect(protectedEntity.components.get(PlayerStateComponent)!.shipId).toBe('nova:128');
        expect(protectedEntity.components.get(OutfitsStateComponent)!.get('ammo')?.count).toBe(3);
    });

    describe('gradual landed healing', () => {
        it('repairs shield and armor at 25%/s and clears ionization at 50%/s via computeLandedRepairedHealth', () => {
            expect(LANDED_REPAIR_RATE_PER_SEC).toBe(0.25);

            const after1s = computeLandedRepairedHealth({
                shield: 0,
                maxShield: 100,
                armor: 10,
                maxArmor: 100,
                ionization: 100,
                maxIonization: 100,
                elapsedSec: 1,
            });
            expect(after1s.shield).toBeCloseTo(25, 6);
            expect(after1s.armor).toBeCloseTo(35, 6);
            expect(after1s.ionization).toBeCloseTo(50, 6);
            expect(after1s.complete).toBeFalse();

            const after2sFromHalf = computeLandedRepairedHealth({
                shield: 50,
                maxShield: 100,
                armor: 50,
                maxArmor: 100,
                ionization: 100,
                maxIonization: 100,
                elapsedSec: 2,
            });
            expect(after2sFromHalf.shield).toBe(100);
            expect(after2sFromHalf.armor).toBe(100);
            expect(after2sFromHalf.ionization).toBe(0);
            expect(after2sFromHalf.complete).toBeTrue();

            const after4sFromEmpty = computeLandedRepairedHealth({
                shield: 0,
                maxShield: 100,
                armor: 0,
                maxArmor: 100,
                ionization: 0,
                elapsedSec: 4,
            });
            expect(after4sFromEmpty.shield).toBe(100);
            expect(after4sFromEmpty.armor).toBe(100);
            expect(after4sFromEmpty.complete).toBeTrue();
        });

        it('enforces partial landed repair on early undock and full repair after 4s server-authoritatively', async () => {
            const { ledger, authority, entity, gameData } = await setup();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cost: 1000,
                outfits: { ammo: 3 },
                physics: { ...getDefaultShipData().physics, shield: 100, armor: 100, ionization: 100 },
            });
            entity.components.set(ShieldComponent, new Stat({ current: 0, max: 100, recharge: 0 }));
            entity.components.set(ArmorComponent, new Stat({ current: 10, max: 100, recharge: 0 }));
            entity.components.set(IonizationComponent, new Stat({ current: 80, max: 100, recharge: 0 }));
            authority.capture(entity);

            const state = entity.components.get(PlayerStateComponent)!;
            let fakeNow = 100_000;
            spyOn(Date, 'now').and.callFake(() => fakeNow);

            const openReceipt = await ledger.transact('pilot', {
                action: 'open',
                planet: 'port',
                state,
                revision: authority.balance.revision,
            });
            expect(authority.shield).toBe(0);
            expect(authority.armor).toBe(10);
            expect(authority.ionization).toBe(80);
            expect(authority.landedAt).toBe(100_000);
            expect(openReceipt.repairedHealth).toEqual({ shield: 0, armor: 10, ionization: 80 });

            // Early undock after 1s -> 25 shield, 35 armor, 30 ionization (partial!)
            fakeNow = 101_000;
            const earlyClose = await ledger.transact('pilot', {
                action: 'close',
                planet: 'port',
                state,
                revision: authority.balance.revision,
            });
            expect(earlyClose.repairedHealth?.complete).toBeFalse();
            expect(earlyClose.repairedHealth?.shield).toBeCloseTo(25, 6);
            expect(earlyClose.repairedHealth?.armor).toBeCloseTo(35, 6);
            expect(earlyClose.repairedHealth?.ionization).toBeCloseTo(30, 6);
            expect(authority.landedAt).toBeUndefined();
            expect(authority.shield).toBeCloseTo(25, 6);
            expect(authority.armor).toBeCloseTo(35, 6);
            expect(authority.ionization).toBeCloseTo(30, 6);

            // Spoofed client entity re-entering space at full health is clamped by server projection!
            const spoofedEntity = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
                .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
                .addComponent(IonizationComponent, new Stat({ current: 0, max: 100, recharge: 0 }));
            authority.project(spoofedEntity);
            expect(spoofedEntity.components.get(ShieldComponent)!.current).toBeCloseTo(25, 6);
            expect(spoofedEntity.components.get(ArmorComponent)!.current).toBeCloseTo(35, 6);
            expect(spoofedEntity.components.get(IonizationComponent)!.current).toBeCloseTo(30, 6);

            // Land again and wait 4s -> full repair!
            fakeNow = 110_000;
            await ledger.transact('pilot', {
                action: 'open',
                planet: 'port',
                state,
                revision: authority.balance.revision,
            });
            fakeNow = 114_000;
            const fullClose = await ledger.transact('pilot', {
                action: 'close',
                planet: 'port',
                state,
                revision: authority.balance.revision,
            });
            expect(fullClose.repairedHealth).toEqual({
                shield: 100,
                armor: 100,
                ionization: 0,
                complete: true,
            });
            expect(authority.shield).toBeUndefined();
            expect(authority.armor).toBeUndefined();
            expect(authority.ionization).toBeUndefined();
        });

        it('restores full health immediately when purchasing a new hull while landed', async () => {
            const { ledger, authority, entity, gameData } = await setup();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cost: 1000,
                outfits: { ammo: 3 },
                physics: { ...getDefaultShipData().physics, shield: 100, armor: 100, ionization: 100 },
            });
            entity.components.set(ShieldComponent, new Stat({ current: 5, max: 100, recharge: 0 }));
            entity.components.set(ArmorComponent, new Stat({ current: 5, max: 100, recharge: 0 }));
            authority.capture(entity);

            const state = entity.components.get(PlayerStateComponent)!;
            await ledger.transact('pilot', {
                action: 'open',
                planet: 'port',
                state,
                revision: authority.balance.revision,
            });
            await ledger.transact('pilot', {
                action: 'ship',
                planet: 'port',
                item: 'upgrade',
                state,
                revision: authority.balance.revision,
            });
            expect(authority.landedHullReplaced).toBeTrue();
            expect(authority.shield).toBeUndefined();
            expect(authority.armor).toBeUndefined();

            const closeReceipt = await ledger.transact('pilot', {
                action: 'close',
                planet: 'port',
                state,
                revision: authority.balance.revision,
            });
            expect(closeReceipt.repairedHealth).toBeUndefined();
            expect(authority.shield).toBeUndefined();
            expect(authority.armor).toBeUndefined();
        });

        it('bounds close repair rate & final health by Math.min(landedMax, currentValidatedCap) and clamps forged outfits', async () => {
            const { ledger, authority, entity, gameData } = await setup();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cost: 1000,
                cargoCapacity: 10,
                outfits: { ammo: 3 },
                physics: {
                    ...getDefaultShipData().physics,
                    shield: 100,
                    armor: 100,
                    ionization: 100,
                    freeMass: 10,
                    freeCargo: 10,
                },
            });
            gameData.data.Outfit.map.set('shield_buffer', {
                ...getDefaultOutfitData(),
                id: 'shield_buffer',
                max: 4,
                physics: { freeMass: 5, shield: 100 },
            });
            // Forged 99999x Shield Buffer on a hull with 10 freeMass and max=4 can at most fit 2 (10 / 5 = 2 -> +200 shield)
            const hull = await gameData.data.Ship.get('nova:128');
            const clampedCaps = await ledger.loadHealthCaps(hull, [['shield_buffer', 99_999]]);
            expect(clampedCaps.shield).toBe(300);

            // Sell-to-heal prevention: ship landed with Shield Buffer (max 200) at 10/200 shield,
            // sold Shield Buffer while landed (current validated cap drops to 100), and undocked after 1s.
            // Repair rate must use Math.min(200, 100) = 100 (+25/s -> 35 shield), NOT 200 (+50/s -> 60 shield).
            entity.components.set(ShieldComponent, new Stat({ current: 10, max: 200, recharge: 0 }));
            entity.components.set(ArmorComponent, new Stat({ current: 10, max: 100, recharge: 0 }));
            authority.capture(entity);

            const state = entity.components.get(PlayerStateComponent)!;
            let fakeNow = 200_000;
            spyOn(Date, 'now').and.callFake(() => fakeNow);

            await ledger.transact('pilot', {
                action: 'open',
                planet: 'port',
                state,
                revision: authority.balance.revision,
                outfits: [['shield_buffer', 1]],
            });
            expect(authority.landedMaxShield).toBe(200);

            fakeNow = 201_000;
            const sellClose = await ledger.transact('pilot', {
                action: 'close',
                planet: 'port',
                state,
                revision: authority.balance.revision,
                outfits: [],
            });
            expect(sellClose.repairedHealth?.complete).toBeFalse();
            expect(sellClose.repairedHealth?.shield).toBeCloseTo(35, 6);
            expect(sellClose.repairedHealth?.armor).toBeCloseTo(35, 6);
            expect(authority.shield).toBeCloseTo(35, 6);

            // Buying a Shield Buffer while landed (landed at 10/100 -> buys 1x Shield Buffer -> cap 200):
            // repair rate stays bounded by Math.min(landedMax=100, currentCap=200) = 100 (+25/s -> 35 shield after 1s).
            authority.project(entity);
            entity.components.set(ShieldComponent, new Stat({ current: 10, max: 100, recharge: 0 }));
            entity.components.set(ArmorComponent, new Stat({ current: 10, max: 100, recharge: 0 }));
            authority.clearPendingHealthProjection();
            authority.capture(entity);
            fakeNow = 210_000;
            await ledger.transact('pilot', {
                action: 'open',
                planet: 'port',
                state,
                revision: authority.balance.revision,
                outfits: [],
            });
            fakeNow = 211_000;
            const buyClose = await ledger.transact('pilot', {
                action: 'close',
                planet: 'port',
                state,
                revision: authority.balance.revision,
                outfits: [['shield_buffer', 1]],
            });
            expect(buyClose.repairedHealth?.complete).toBeFalse();
            expect(buyClose.repairedHealth?.shield).toBeCloseTo(35, 6);
            expect(authority.pendingShieldProjection).toBeTrue();
        });
    });

    describe('VellosFuelRegenSystem transactional isolation & throttling', () => {
        it('regenerates fuel continuously without bumping balance.revision, throttles PlayerState writes, skips while landed, and preserves Spaceport/Story/PlayerStore credits', async () => {
            const fs = await import('fs/promises');
            const os = await import('os');
            const path = await import('path');
            const { TimePlugin, TimeResource } = await import('nova_ecs/plugins/time_plugin');
            const { ShipComponent, ShipDataComponent, ShipPhysicsComponent } = await import('./ship_plugin');
            const { PlatformResource } = await import('./platform_plugin');
            const { PlayerStore } = await import('../server/player_store');
            const { toPersistentPlayerState } = await import('./player_state');
            const {
                FuelRegenPlugin,
                effectiveFuelCapacity,
            } = await import('./fuel_regen_plugin');

            const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-fuel-regen-isolation-'));
            const store = new PlayerStore(path.join(tmpDir, 'players.json'));
            try {
                const gameData = new MockGameData();
                const dartShip = {
                    ...getDefaultShipData(),
                    id: 'nova:173',
                    name: 'Vell-os Dart',
                    fuelCapacity: 500,
                    cost: 1000,
                    outfits: {},
                    physics: {
                        ...getDefaultShipData().physics,
                        armor: 1,
                        shield: 200,
                        energy: 0,
                        energyRecharge: 0,
                    },
                };
                // Shared effectiveFuelCapacity falls back to 500 for armorless/0-capacity Vell-os hulls
                expect(effectiveFuelCapacity({ ...dartShip, fuelCapacity: 0 }, undefined)).toBe(500);
                expect(effectiveFuelCapacity({ ...dartShip, fuelCapacity: 250 }, { energy: 400 } as never)).toBe(400);

                gameData.data.Weapon.map.set('weapon', {
                    ...getDefaultProjectileWeaponData(),
                    id: 'weapon',
                    ammoType: ['outfit', 'ammo'],
                });
                gameData.data.Ship.map.set(dartShip.id, dartShip);
                gameData.data.Planet.map.set('port', {
                    ...getDefaultPlanetData(),
                    id: 'port',
                    canLand: true,
                    inhabited: true,
                    hasOutfitter: true,
                    hasShipyard: true,
                    techLevel: 100,
                    position: [0, 0],
                });
                gameData.data.Outfit.map.set('ammo', {
                    ...getDefaultOutfitData(),
                    id: 'ammo',
                    price: 20,
                    max: 10,
                    techLevel: 0,
                    displayWeight: 1,
                    availabilityNCB: '',
                });
                gameData.data.System.map.set('nova:130', {
                    ...getDefaultSystemData(),
                    id: 'nova:130',
                    planets: ['port'],
                });

                const initial = createInitialPlayerState();
                initial.gameMode = 'story';
                initial.shipId = dartShip.id;
                initial.credits = 10_000;
                initial.fuel = 100;
                initial.currentSystem = 'nova:130';
                await store.save('pilot-vellos', toPersistentPlayerState(initial));

                const ledger = new CombatLedger(store, gameData);
                await ledger.ready;
                const authority = await ledger.get('pilot-vellos');
                authority.position = [0, 0];
                authority.system = 'nova:130';
                const revisionBeforeRegen = authority.balance.revision;

                const world = new World('fuel-regen-isolation');
                world.resources.set(PlatformResource, 'node');
                world.resources.set(GameDataResource, gameData);
                world.addPlugin(TimePlugin);
                world.addPlugin(FuelRegenPlugin);

                const time = world.resources.get(TimeResource)!;
                time.fixedDelta_ms = 16;
                const playerEntity = new Entity('pilot-entity')
                    .addComponent(ShipComponent, { id: dartShip.id })
                    .addComponent(ShipDataComponent, dartShip)
                    .addComponent(ShipPhysicsComponent, dartShip.physics)
                    .addComponent(PlayerStateComponent, createInitialPlayerState())
                    .addComponent(OutfitsStateComponent, new Map())
                    .addComponent(CombatAuthorityComponent, authority);
                authority.project(playerEntity);
                bindCombatOwner('pilot-peer', authority);
                world.entities.set('pilot-entity', playerEntity);

                // Step 5 ticks at 60 Hz (80ms total -> +0.4 fuel at retail 5/s) while calling
                // capture(entity, false) + canPay on EVERY tick (mirroring InitializeCombatResourcesSystem
                // + PersistPlayerStateSystem). Continuous regen must NOT be erased by capture(),
                // balance.revision must NOT change, and PlayerState writes must stay throttled!
                const stateBeforeTicks = playerEntity.components.get(PlayerStateComponent)!;
                const startFuel = stateBeforeTicks.fuel ?? 0;
                let stateFuelWrites = 0;
                let lastObservedStateFuel = startFuel;
                for (let i = 1; i <= 5; i++) {
                    world.step();
                    authority.capture(playerEntity, false);
                    expect(canPay(playerEntity, ['energy', 1])).toBeTrue();
                    const curStateFuel = playerEntity.components.get(PlayerStateComponent)!.fuel ?? 0;
                    if (curStateFuel !== lastObservedStateFuel) {
                        stateFuelWrites++;
                        lastObservedStateFuel = curStateFuel;
                    }
                }
                expect(authority.balance.fuel).toBeCloseTo(startFuel + 0.4, 5);
                expect(authority.publishedFuel).toBe(startFuel);
                expect(stateFuelWrites).toBe(0);
                expect(authority.balance.revision).toBe(revisionBeforeRegen);

                // Advance until the 200ms throttle window triggers its first publish without bumping balance.revision!
                let publishTicks = 0;
                for (let i = 0; i < 15; i++) {
                    world.step();
                    authority.capture(playerEntity, false);
                    expect(canPay(playerEntity, ['energy', 1])).toBeTrue();
                    publishTicks++;
                    if ((authority.balance.fuelRevision ?? 0) > 0) {
                        break;
                    }
                }
                expect(publishTicks).toBeLessThanOrEqual(15);
                const syncedState = playerEntity.components.get(PlayerStateComponent)!;
                expect(syncedState.fuel).toBeCloseTo(authority.balance.fuel, 5);
                expect(syncedState.combatResources?.fuel).toBeCloseTo(authority.balance.fuel, 5);
                expect(authority.publishedFuel).toBeCloseTo(authority.balance.fuel, 5);
                expect(authority.balance.revision).toBe(revisionBeforeRegen);
                expect(authority.balance.fuelRevision ?? 0).toBe(1);

                // 1. Story Co-op mergeCombatPlayerState MUST keep client-earned Story credits (no rollback!)
                const storyRemote = {
                    ...createInitialPlayerState(),
                    gameMode: 'story' as const,
                    shipId: dartShip.id,
                    credits: 15_000,
                    fuel: startFuel,
                    combatResources: {
                        ...copyCombatResources(authority.balance),
                        revision: revisionBeforeRegen,
                        fuelRevision: 0,
                        fuel: startFuel,
                    },
                };
                const merged = mergeCombatPlayerState(syncedState, storyRemote, {
                    ...ownerContext,
                    source: 'pilot-peer',
                    owner: 'pilot-peer',
                });
                expect(merged.credits).toBe(15_000);
                expect(merged.combatResources?.revision).toBe(revisionBeforeRegen);

                // 2. PlayerStore.saveFlightState MUST NOT drop Story credits during active fuel regen!
                await store.saveFlightState('pilot-vellos', toPersistentPlayerState(storyRemote));
                const persistedAfterFlight = await store.get('pilot-vellos');
                expect(persistedAfterFlight?.credits).toBe(15_000);

                // 3. Spaceport CombatLedger.transact('open' | 'buy' | 'close') using pre-regen revision
                //    MUST succeed without HTTP 409!
                const openReceipt = await ledger.transact('pilot-vellos', {
                    action: 'open',
                    planet: 'port',
                    state: syncedState,
                    revision: revisionBeforeRegen,
                });
                expect(authority.landed).toBe('port');

                // While landed, VellosFuelRegenSystem MUST NOT regenerate fuel!
                const fuelWhileLanded = authority.balance.fuel;
                time.time = 1_500;
                time.delta_ms = 500;
                time.delta_s = 0.5;
                world.step();
                expect(authority.balance.fuel).toBe(fuelWhileLanded);

                const buyReceipt = await ledger.transact('pilot-vellos', {
                    action: 'buy',
                    planet: 'port',
                    item: 'ammo',
                    state: syncedState,
                    revision: openReceipt.balance.revision,
                });
                expect(buyReceipt.balance.ammo.ammo).toBe(1);

                const closeReceipt = await ledger.transact('pilot-vellos', {
                    action: 'close',
                    planet: 'port',
                    state: syncedState,
                    revision: buyReceipt.balance.revision,
                });
                expect(authority.landed).toBeUndefined();
                expect(closeReceipt.balance.revision).toBeGreaterThan(revisionBeforeRegen);

                // 4. Genuine external server fuel transfer (e.g. refuel/energy transfer mutating state.fuel)
                //    MUST still be captured and committed cleanly by authority.capture(entity)!
                authority.project(playerEntity);
                const liveState = playerEntity.components.get(PlayerStateComponent)!;
                const revBeforeTransfer = authority.balance.revision;
                liveState.fuel = 250;
                authority.capture(playerEntity);
                expect(authority.balance.fuel).toBe(250);
                expect(authority.publishedFuel).toBe(250);
                expect(authority.balance.revision).toBe(revBeforeTransfer + 1);
                expect(liveState.fuel).toBe(250);
                expect(liveState.combatResources?.fuel).toBe(250);
            } finally {
                await store.flush();
                await fs.rm(tmpDir, { recursive: true, force: true });
            }
        });
    });

    it('rejects opening uninhabited planets in Conquest/FFA mode and skips free repair on uninhabited close in Story mode', async () => {
        const { ledger, authority, gameData } = await setup();
        gameData.data.Planet.map.set('rock', {
            ...getDefaultPlanetData(),
            id: 'rock',
            name: 'Barren Rock',
            canLand: true,
            inhabited: false,
            flags: 0x0021,
            position: [0, 0],
        });
        gameData.data.System.map.set('sol', {
            id: 'sol', name: 'Sol', planets: ['port', 'rock'], links: [], position: [0, 0],
            government: 128, interference: 0, asteroids: [], message: '',
        } as any);
        authority.system = 'sol';

        // Story mode: open succeeds, but close does NOT repair damage on an uninhabited rock.
        const storyState = createInitialPlayerState();
        authority.shield = 10;
        authority.armor = 20;
        authority.ionization = 5;
        const openStory = await ledger.transact('pilot', {
            action: 'open', planet: 'rock', state: storyState, revision: authority.balance.revision,
        });
        authority.landedAt = Date.now() - 60_000;
        const closeStory = await ledger.transact('pilot', {
            action: 'close', planet: 'rock', state: storyState, revision: openStory.balance.revision,
        });
        expect(closeStory.repairedHealth).toBeUndefined();
        expect(authority.shield).toBe(10);
        expect(authority.armor).toBe(20);
        expect(authority.ionization).toBe(5);

        // Conquest mode: server rejects opening an uninhabited planet.
        authority.state.gameMode = 'conquest';
        const conquestState = { ...createInitialPlayerState(), gameMode: 'conquest' as const };
        await expectAsync(ledger.transact('pilot', {
            action: 'open', planet: 'rock', state: conquestState, revision: closeStory.balance.revision,
        })).toBeRejectedWithError(/no usable spaceport/);

        // High-equipment-price inhabited port (spöb flags 0x0401) MUST still be landable in Conquest mode.
        gameData.data.Planet.map.set('expensive-port', {
            ...getDefaultPlanetData(),
            id: 'expensive-port',
            name: 'High-Cost Port',
            canLand: true,
            inhabited: true,
            flags: 0x0401,
            position: [0, 0],
        });
        gameData.data.System.map.set('sol', {
            id: 'sol', name: 'Sol', planets: ['port', 'rock', 'expensive-port'], links: [], position: [0, 0],
            government: 128, interference: 0, asteroids: [], message: '',
        } as any);
        const openExpensive = await ledger.transact('pilot', {
            action: 'open', planet: 'expensive-port', state: conquestState, revision: closeStory.balance.revision,
        });
        expect(authority.landed).toBe('expensive-port');
        await ledger.transact('pilot', {
            action: 'close', planet: 'expensive-port', state: conquestState, revision: openExpensive.balance.revision,
        });
    });

    it('never promotes uninhabited rocks to ffa_mega stations and repairs cleanly on close for a promoted inhabited station', async () => {
        const { ledger, authority, gameData } = await setup();
        // Uninhabited bodies (such as retail Jupiter nova:159) must NEVER be promoted into stations.
        gameData.data.Planet.map.set('mega-gas-giant', {
            ...getDefaultPlanetData(),
            id: 'mega-gas-giant',
            name: 'Jupiter',
            canLand: false,
            inhabited: false,
            flags: 0x0020,
            position: [0, 0],
        });
        for (const [id, name] of [['mega-port-a', 'Mars'], ['mega-port-b', 'Europa']] as const) {
            gameData.data.Planet.map.set(id, {
                ...getDefaultPlanetData(),
                id,
                name,
                canLand: true,
                inhabited: true,
                flags: 0x0001,
                position: [0, 0],
            });
        }
        gameData.data.System.map.set('nova:128', {
            id: 'nova:128', name: 'Sol', planets: ['mega-gas-giant', 'mega-port-a', 'mega-port-b'], links: [], position: [0, 0],
            government: 128, interference: 0, asteroids: [], message: '',
        } as any);
        authority.system = 'nova:128';
        authority.position = undefined;
        authority.shield = 10;
        authority.armor = 20;
        authority.ionization = 0;
        authority.state.gameMode = 'ffa_mega';
        const megaState = { ...createInitialPlayerState(), gameMode: 'ffa_mega' as const, currentSystem: 'nova:128' };
        // Opening uninhabited gas giant is rejected cleanly.
        await expectAsync(ledger.transact('pilot', {
            action: 'open', planet: 'mega-gas-giant', state: megaState, revision: authority.balance.revision,
        })).toBeRejectedWithError(/Not at this spaceport|no usable spaceport/);
        // Already-inhabited non-Earth port promoted to Trade Station opens and repairs cleanly on close.
        const openMega = await ledger.transact('pilot', {
            action: 'open', planet: 'mega-port-b', state: megaState, revision: authority.balance.revision,
        });
        authority.landedAt = Date.now() - 60_000;
        const closeMega = await ledger.transact('pilot', {
            action: 'close', planet: 'mega-port-b', state: megaState, revision: openMega.balance.revision,
        });
        expect(closeMega.repairedHealth?.complete).toBeTrue();
        expect(authority.shield).toBeUndefined();
        expect(authority.armor).toBeUndefined();
    });

    it('spends strictly against authoritative server credits in transact, ignoring forged client credits', async () => {
        const { ledger, authority, entity } = await setup();
        authority.state.credits = 100;
        const forgedState = {
            ...entity.components.get(PlayerStateComponent)!,
            credits: 999_999_999,
        };
        const open = await ledger.transact('pilot', {
            action: 'open',
            planet: 'port',
            state: forgedState,
            revision: authority.balance.revision,
        });
        expect(open.credits).toBe(100);
        // Ship upgrade costs 2000 - 800 = 1200; must fail even with forged 999M client credits.
        await expectAsync(ledger.transact('pilot', {
            action: 'ship',
            planet: 'port',
            item: 'upgrade',
            state: forgedState,
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Insufficient credits/);
        // Legitimate affordable ammo purchase (20 cr) debits authoritative 100 -> 80.
        const bought = await ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'ammo',
            state: forgedState,
            revision: authority.balance.revision,
        });
        expect(bought.credits).toBe(80);
        expect(authority.state.credits).toBe(80);
    });

    it('protects Arena credits unconditionally and blocks blatant Story credit minting in mergeCombatPlayerState', async () => {
        const { authority, entity } = await setup();
        // Arena mode: client-forged credits are unconditionally rejected even on matching revision.
        authority.state.gameMode = 'ffa';
        authority.state.credits = 5_000;
        const localArena = {
            ...entity.components.get(PlayerStateComponent)!,
            gameMode: 'ffa' as const,
            credits: 5_000,
            combatResources: copyCombatResources(authority.balance),
        };
        const forgedArena = { ...localArena, credits: 50_000 };
        const mergedArena = mergeCombatPlayerState(localArena, forgedArena, {
            ...ownerContext,
            localEntity: entity,
        });
        expect(mergedArena.credits).toBe(5_000);

        // Story mode: legitimate mission/trade increase passes, blatant single-tick minting is rejected.
        authority.state.gameMode = 'story';
        authority.state.credits = 10_000;
        const localStory = {
            ...entity.components.get(PlayerStateComponent)!,
            gameMode: 'story' as const,
            credits: 10_000,
            combatResources: copyCombatResources(authority.balance),
        };
        const legitStory = mergeCombatPlayerState(localStory, { ...localStory, credits: 50_000 }, {
            ...ownerContext,
            localEntity: entity,
        });
        expect(legitStory.credits).toBe(50_000);

        const mintedStory = mergeCombatPlayerState(localStory, { ...localStory, credits: 500_000_000 }, {
            ...ownerContext,
            localEntity: entity,
        });
        expect(mintedStory.credits).toBe(10_000);
    });

    it('isolates FFA and FFA Mega market multipliers from the Conquest match controller', async () => {
        const { ConquestMatchController } = await import('./conquest_match');
        const { ledger, authority } = await setup();
        const conquestCtrl = new ConquestMatchController({ ruleset: 'conquest' });
        const ffaCtrl = new ConquestMatchController({ ruleset: 'ffa' });
        const ffaMegaCtrl = new ConquestMatchController({ ruleset: 'ffa_mega' });
        ledger.setArenaMatchController('conquest', conquestCtrl);
        ledger.setArenaMatchController('ffa', ffaCtrl);
        ledger.setArenaMatchController('ffa_mega', ffaMegaCtrl);

        authority.position = undefined;
        authority.state.gameMode = 'ffa_mega';
        authority.state.holds = [{ commodity: 'Silicates', tons: 50, isMissionCargo: false }];
        const ffaState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            currentSystem: 'nova:130',
            holds: [{ commodity: 'Silicates', tons: 50, isMissionCargo: false }],
        };
        const now = Date.now();
        const beforeConquestMult = conquestCtrl.getMarketMultiplier('port', 'Silicates', now);
        const beforeMegaMult = ffaMegaCtrl.getMarketMultiplier('port', 'Silicates', now);

        await ledger.transact('pilot', {
            action: 'open',
            planet: 'port',
            state: ffaState,
            revision: authority.balance.revision,
        });

        const afterConquestMult = conquestCtrl.getMarketMultiplier('port', 'Silicates', Date.now());
        const afterMegaMult = ffaMegaCtrl.getMarketMultiplier('port', 'Silicates', Date.now());
        expect(afterMegaMult).toBeLessThan(beforeMegaMult);
        expect(afterConquestMult).toBe(beforeConquestMult);
    });

    it('preserves bounded Story landed trade/bar credit deltas across transact() while rejecting any Arena credit tamper', async () => {
        const { ledger, authority, entity } = await setup();
        authority.state.gameMode = 'story';
        authority.state.credits = 1_000;
        const baseState = {
            ...entity.components.get(PlayerStateComponent)!,
            gameMode: 'story' as const,
            credits: 1_000,
            combatResources: copyCombatResources(authority.balance),
        };

        // Open spaceport in Story mode
        const opened = await ledger.transact('pilot', {
            action: 'open',
            planet: 'port',
            state: baseState,
            revision: authority.balance.revision,
        });

        // Player earns 25,000 cr from Trade Center / Story mission while landed, then buys 20 cr ammo:
        // Story credit gain must NOT be erased back to 1,000!
        const bought = await ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'ammo',
            state: { ...baseState, credits: opened.credits + 25_000, combatResources: opened.balance },
            revision: authority.balance.revision,
        });
        expect(bought.credits).toBe(25_980);

        // Player spends 5,000 cr in Bar/Trade Center before Take Off ('close'):
        // Must persist 20,980 (NOT refund back to 25,980!).
        const closed = await ledger.transact('pilot', {
            action: 'close',
            planet: 'port',
            state: { ...baseState, credits: bought.credits - 5_000, combatResources: bought.balance },
            revision: authority.balance.revision,
        });
        expect(closed.credits).toBe(20_980);
        expect(authority.state.credits).toBe(20_980);

        // Arena mode: even a small +500 client credit tamper is unconditionally ignored in transact().
        authority.position = undefined;
        authority.state.gameMode = 'ffa_mega';
        authority.state.credits = 500;
        const openedArena = await ledger.transact('pilot', {
            action: 'open',
            planet: 'port',
            state: {
                ...baseState,
                gameMode: 'ffa_mega',
                credits: 1_000,
                combatResources: copyCombatResources(authority.balance),
            },
            revision: authority.balance.revision,
        });
        expect(openedArena.credits).toBe(500);
        const boughtArena = await ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'ammo',
            state: { ...baseState, gameMode: 'ffa_mega', credits: 1_000, combatResources: openedArena.balance },
            revision: authority.balance.revision,
        });
        expect(boughtArena.credits).toBe(480);
        expect(authority.state.credits).toBe(480);
    });

    it('authorizes Arena/Conquest non-ammo buy, sell, re-buy, and cargo capacity recomputation while rejecting forged sells', async () => {
        const { ledger, authority, gameData } = await setup();
        gameData.data.Outfit.map.set('nova:134', {
            ...getDefaultOutfitData(),
            id: 'nova:134',
            name: 'IR Missile Launcher',
            price: 20_000,
            max: 2,
            flags: 0,
            displayWeight: 10,
            physics: { freeMass: 5 },
        });
        gameData.data.Outfit.map.set('nova:cargo-exp', {
            ...getDefaultOutfitData(),
            id: 'nova:cargo-exp',
            name: 'Cargo Expansion',
            price: 10_000,
            max: 4,
            flags: 0,
            displayWeight: 10,
            physics: { freeMass: 5, freeCargo: 10 },
        });
        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            cargoCapacity: 25,
            fuelCapacity: 300,
            cost: 1000,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 20, freeCargo: 25 },
        });
        authority.position = undefined;
        authority.state.gameMode = 'ffa_mega';
        authority.state.credits = 30_000;

        const baseState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            shipId: 'nova:128',
            credits: 30_000,
            combatResources: copyCombatResources(authority.balance),
        };
        const opened = await ledger.transact('pilot', {
            action: 'open',
            planet: 'port',
            state: baseState,
            revision: authority.balance.revision,
        });
        expect(authority.bayResetEpoch).toBeGreaterThanOrEqual(1);

        // Forged sell of an unowned outfit MUST be rejected even when client claims ownership in request.outfits!
        await expectAsync(ledger.transact('pilot', {
            action: 'sell',
            planet: 'port',
            item: 'nova:134',
            outfits: [['nova:134', 5]],
            state: { ...baseState, credits: opened.credits, combatResources: opened.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Cannot sell outfit/);
        expect(authority.state.credits).toBe(30_000);

        // Buy IR Missile Launcher (20,000 cr) -> credits 30,000 -> 10,000
        const bought = await ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'nova:134',
            outfits: [],
            state: { ...baseState, credits: opened.credits, combatResources: opened.balance },
            revision: authority.balance.revision,
        });
        expect(bought.credits).toBe(10_000);
        expect(authority.state.credits).toBe(10_000);
        expect(authority.installedOutfits.get('nova:134')).toBe(1);

        // Buy Cargo Expansion (10,000 cr, +10 cargo) -> credits 0, cargoCapacity 25 -> 35 immediately!
        const boughtCargo = await ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'nova:cargo-exp',
            outfits: [['nova:134', 1]],
            state: { ...baseState, credits: bought.credits, combatResources: bought.balance },
            revision: authority.balance.revision,
        });
        expect(boughtCargo.credits).toBe(0);
        expect(boughtCargo.cargoCapacity).toBe(35);
        expect(authority.state.cargoCapacity).toBe(35);

        // Sell Cargo Expansion (+2,500 cr refund) -> cargoCapacity immediately drops 35 -> 25!
        const soldCargo = await ledger.transact('pilot', {
            action: 'sell',
            planet: 'port',
            item: 'nova:cargo-exp',
            outfits: [['nova:134', 1], ['nova:cargo-exp', 1]],
            state: { ...baseState, credits: boughtCargo.credits, combatResources: boughtCargo.balance },
            revision: authority.balance.revision,
        });
        expect(soldCargo.credits).toBe(2_500);
        expect(soldCargo.cargoCapacity).toBe(25);
        expect(authority.state.credits).toBe(2_500);
        expect(authority.installedOutfits.has('nova:cargo-exp')).toBeFalse();

        // Sell IR Missile Launcher (+5,000 cr refund -> 7,500 cr total), then second sell MUST fail (0 owned)!
        const soldLauncher = await ledger.transact('pilot', {
            action: 'sell',
            planet: 'port',
            item: 'nova:134',
            outfits: [['nova:134', 1]],
            state: { ...baseState, credits: soldCargo.credits, combatResources: soldCargo.balance },
            revision: authority.balance.revision,
        });
        expect(soldLauncher.credits).toBe(7_500);
        expect(authority.state.credits).toBe(7_500);
        expect(authority.installedOutfits.has('nova:134')).toBeFalse();

        await expectAsync(ledger.transact('pilot', {
            action: 'sell',
            planet: 'port',
            item: 'nova:134',
            outfits: [['nova:134', 2]],
            state: { ...baseState, credits: soldLauncher.credits, combatResources: soldLauncher.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Cannot sell outfit/);

        // Re-buy Cargo Expansion after earning enough credits -> works cleanly and updates capacity again!
        authority.state.credits = 15_000;
        const reboughtCargo = await ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'nova:cargo-exp',
            outfits: [],
            state: { ...baseState, credits: 15_000, combatResources: soldLauncher.balance },
            revision: authority.balance.revision,
        });
        expect(reboughtCargo.credits).toBe(5_000);
        expect(reboughtCargo.cargoCapacity).toBe(35);

        // Insufficient credits for launcher (needs 20,000, has 5,000) -> rejected even with forged client credits!
        await expectAsync(ledger.transact('pilot', {
            action: 'buy',
            planet: 'port',
            item: 'nova:134',
            outfits: [['nova:cargo-exp', 1]],
            state: { ...baseState, credits: 999_999, combatResources: reboughtCargo.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Insufficient credits/);
    });

    it('keeps installedOutfits empty on reconnect when saved ship explicitly has zero outfits', async () => {
        const { gameData } = await setup();
        gameData.data.Outfit.map.set('nova:134', {
            ...getDefaultOutfitData(),
            id: 'nova:134',
            name: 'Stock Launcher',
            price: 10_000,
            max: 2,
            flags: 0,
            physics: { freeMass: 5 },
        });
        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            cargoCapacity: 25,
            fuelCapacity: 300,
            cost: 1000,
            outfits: { 'nova:134': 1 },
            physics: { ...getDefaultShipData().physics, freeMass: 20, freeCargo: 25 },
        });

        const emptyShipState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            shipId: 'nova:128',
            credits: 10_000,
            ship: {
                name: 'Shuttle',
                components: [['OutfitsStateComponent', []] as [string, unknown]],
            },
        };
        const emptyStore = {
            get: async () => emptyShipState,
            saveCombatResources: () => undefined,
        } as unknown as PlayerStorePort;

        const freshLedger = new CombatLedger(emptyStore, gameData);
        const reconnected = await freshLedger.get('empty-pilot');
        expect(reconnected.installedOutfits.size).toBe(0);

        reconnected.position = undefined;
        const opened = await freshLedger.transact('empty-pilot', {
            action: 'open',
            planet: 'port',
            state: reconnected.state,
            revision: reconnected.balance.revision,
        });
        await expectAsync(freshLedger.transact('empty-pilot', {
            action: 'sell',
            planet: 'port',
            item: 'nova:134',
            outfits: [['nova:134', 1]],
            state: { ...reconnected.state, credits: opened.credits, combatResources: opened.balance },
            revision: reconnected.balance.revision,
        })).toBeRejectedWithError(/Cannot sell outfit/);
    });

    it('enforces authoritative Vell-os attunement licenses across hull swaps, outfitter trades, and respawn', async () => {
        const { gameData } = await setup();
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cost: 10_000,
            fuelCapacity: 300,
            cargoCapacity: 20,
            outfits: { 'nova:128': 1 },
            physics: { ...getDefaultShipData().physics, freeMass: 20, freeCargo: 20 },
        };
        const javelin = {
            ...getDefaultShipData(),
            id: 'nova:175',
            name: 'Vell-os Javelin',
            cost: 0,
            fuelCapacity: 500,
            cargoCapacity: 5,
            outfits: { 'nova:175': 1 },
            physics: { ...getDefaultShipData().physics, freeMass: 10, freeCargo: 5 },
        };
        const earthPort = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasShipyard: true,
            hasOutfitter: true,
            techLevel: 10,
            flags: 0x0000_0001 | 0x0000_0002 | 0x0000_0010,
        };
        gameData.data.Ship.map.set('nova:128', shuttle);
        gameData.data.Ship.map.set('nova:175', javelin);
        gameData.data.Planet.map.set('nova:128', earthPort);
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Sol',
            planets: ['nova:128'],
        });
        gameData.data.Outfit.map.set('nova:128', {
            ...getDefaultOutfitData(),
            id: 'nova:128',
            name: 'Light Blaster',
            price: 1000,
            max: 2,
            flags: 0,
            physics: { freeMass: 1 },
        });
        gameData.data.Outfit.map.set('nova:175', {
            ...getDefaultOutfitData(),
            id: 'nova:175',
            name: 'Flowing Thought',
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        });
        gameData.data.Outfit.map.set('nova:224', {
            ...getDefaultOutfitData(),
            id: 'nova:224',
            name: 'Winter Tempest',
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        });
        gameData.data.Outfit.map.set('nova:336', {
            ...getDefaultOutfitData(),
            id: 'nova:336',
            name: 'Vell-os T1 Strength',
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        });
        gameData.data.Outfit.map.set('nova:226', {
            ...getDefaultOutfitData(),
            id: 'nova:226',
            name: 'Dart',
            price: 0,
            max: 6,
            flags: 0,
            physics: { freeMass: 0 },
        });
        gameData.data.Outfit.map.set('conquest:vellos_dart_license', {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_dart_license',
            name: 'Vell-os T3 Attunement (Dart)',
            price: 450_000,
            max: 1,
            flags: 0,
            physics: { freeMass: 0 },
        });
        gameData.data.Outfit.map.set('conquest:vellos_javelin_license', {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_javelin_license',
            name: 'Vell-os T1 Attunement (Javelin)',
            price: 950_000,
            max: 1,
            flags: 0,
            physics: { freeMass: 0 },
        });
        gameData.data.Outfit.map.set('conquest:hull_nanites', {
            ...getDefaultOutfitData(),
            id: 'conquest:hull_nanites',
            name: 'Nano-Armor Plating',
            price: 40_000,
            max: 2,
            flags: 0,
            physics: { freeMass: 5, armor: 220 },
        });
        gameData.data.Outfit.map.set('nova:188', {
            ...getDefaultOutfitData(),
            id: 'nova:188',
            name: 'Escape Pod',
            price: 10_000,
            max: 1,
            flags: 0,
            isEscapePod: true,
            physics: { freeMass: 1 },
        });

        const initial = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            currentSystem: 'nova:130',
            shipId: 'nova:128',
            credits: 2_000_000,
        };
        const vellosStore = {
            get: async () => initial,
            saveCombatResources: () => undefined,
        } as unknown as PlayerStorePort;
        const vellosLedger = new CombatLedger(vellosStore, gameData);
        const authority = await vellosLedger.get('vellos-pilot', 'ffa_mega');
        authority.position = undefined;

        const opened = await vellosLedger.transact('vellos-pilot', {
            action: 'open',
            planet: 'nova:128',
            state: authority.state,
            revision: authority.balance.revision,
        });

        // 1) Spoofing conquest:vellos_javelin_license in client outfits without owning it must be rejected.
        await expectAsync(vellosLedger.transact('vellos-pilot', {
            action: 'ship',
            planet: 'nova:128',
            item: 'nova:175',
            outfits: [['conquest:vellos_javelin_license', 1]],
            state: { ...authority.state, credits: opened.credits, combatResources: opened.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Ship unavailable/);

        // 2) Legitimately buy the T1 Javelin attunement license on Earth.
        const boughtLicense = await vellosLedger.transact('vellos-pilot', {
            action: 'buy',
            planet: 'nova:128',
            item: 'conquest:vellos_javelin_license',
            outfits: [],
            state: { ...authority.state, credits: opened.credits, combatResources: opened.balance },
            revision: authority.balance.revision,
        });
        expect(boughtLicense.credits).toBe(1_050_000);
        expect(authority.installedOutfits.get('conquest:vellos_javelin_license')).toBe(1);

        // 3) Manifesting the Javelin succeeds even with empty client outfits, preserves the license,
        // and seeds Javelin built-in telepathic weave + Dart escorts in server state.
        const boughtJavelin = await vellosLedger.transact('vellos-pilot', {
            action: 'ship',
            planet: 'nova:128',
            item: 'nova:175',
            outfits: [],
            state: { ...authority.state, credits: boughtLicense.credits, combatResources: boughtLicense.balance },
            revision: authority.balance.revision,
        });
        expect(boughtJavelin.balance.shipId).toBe('nova:175');
        expect(authority.installedOutfits.get('conquest:vellos_javelin_license')).toBe(1);
        expect(authority.installedOutfits.get('nova:224')).toBe(1);
        expect(authority.installedOutfits.get('nova:336')).toBe(1);
        expect(authority.balance.ammo['nova:226']).toBe(3);

        // 3b) Vell-os psychic projections must reject physical ship hardware (weapons, armor, Escape Pods)
        // in Arena modes, while still permitting conquest:vellos_* attunement licenses!
        for (const hardwareId of ['nova:128', 'conquest:hull_nanites', 'nova:188']) {
            await expectAsync(vellosLedger.transact('vellos-pilot', {
                action: 'buy',
                planet: 'nova:128',
                item: hardwareId,
                outfits: [],
                state: { ...authority.state, credits: boughtJavelin.credits, combatResources: boughtJavelin.balance },
                revision: authority.balance.revision,
            })).toBeRejectedWithError(/Vell-os psychic projections cannot mount physical ship hardware/);
        }
        const boughtDartLicenseOnJavelin = await vellosLedger.transact('vellos-pilot', {
            action: 'buy',
            planet: 'nova:128',
            item: 'conquest:vellos_dart_license',
            outfits: [],
            state: { ...authority.state, credits: boughtJavelin.credits, combatResources: boughtJavelin.balance },
            revision: authority.balance.revision,
        });
        expect(authority.installedOutfits.get('conquest:vellos_dart_license')).toBe(1);

        // 4) Duplicate purchase of the max:1 license must remain rejected after hull swap.
        await expectAsync(vellosLedger.transact('vellos-pilot', {
            action: 'buy',
            planet: 'nova:128',
            item: 'conquest:vellos_javelin_license',
            outfits: [],
            state: { ...authority.state, credits: boughtDartLicenseOnJavelin.credits, combatResources: boughtDartLicenseOnJavelin.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Outfit unavailable/);

        // 5) Escape-pod / death respawn replaceHull preserves server-owned Vell-os licenses while resetting hull gear.
        authority.clearLandingState();
        authority.replaceHull(shuttle, {
            cargoCapacity: shuttle.cargoCapacity,
            holds: [],
            fuel: shuttle.fuelCapacity,
            activeMissions: [],
        });
        expect(authority.balance.shipId).toBe('nova:128');
        expect(authority.installedOutfits.get('conquest:vellos_javelin_license')).toBe(1);
        expect(authority.installedOutfits.has('nova:224')).toBeFalse();
        expect(authority.installedOutfits.has('nova:336')).toBeFalse();

        // 6) Re-landing on Earth still allows re-manifesting the Javelin, and selling the license revokes access.
        const reopened = await vellosLedger.transact('vellos-pilot', {
            action: 'open',
            planet: 'nova:128',
            state: authority.state,
            revision: authority.balance.revision,
        });
        const soldLicense = await vellosLedger.transact('vellos-pilot', {
            action: 'sell',
            planet: 'nova:128',
            item: 'conquest:vellos_javelin_license',
            outfits: [],
            state: { ...authority.state, credits: reopened.credits, combatResources: reopened.balance },
            revision: authority.balance.revision,
        });
        expect(authority.installedOutfits.has('conquest:vellos_javelin_license')).toBeFalse();
        await expectAsync(vellosLedger.transact('vellos-pilot', {
            action: 'ship',
            planet: 'nova:128',
            item: 'nova:175',
            outfits: [['conquest:vellos_javelin_license', 1]],
            state: { ...authority.state, credits: soldLicense.credits, combatResources: soldLicense.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Ship unavailable/);
    });

    it('hires bar escorts authoritatively, increases fleet cargoCapacity across shops/reload, and blocks forged escorts', async () => {
        const gameData = new MockGameData();
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cargoCapacity: 10,
            fuelCapacity: 300,
            cost: 10_000,
            displayWeight: 1,
            hireRandom: 0,
            techLevel: 0,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 20, freeCargo: 10 },
        };
        const cargoDrone = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Cargo Drone',
            cargoCapacity: 10,
            fuelCapacity: 200,
            cost: 2_000, // Floored to 10,000 -> hirePrice 1,000 cr, dailyPay 100 cr
            displayWeight: 2,
            hireRandom: 100,
            techLevel: 0,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeCargo: 10 },
        };
        const starbridge = {
            ...getDefaultShipData(),
            id: 'nova:135',
            name: 'Starbridge',
            cargoCapacity: 25,
            fuelCapacity: 400,
            cost: 50_000,
            displayWeight: 3,
            buyRandom: 100,
            hireRandom: 0,
            techLevel: 0,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 40, freeCargo: 25 },
        };
        const unofferedCarrier = {
            ...getDefaultShipData(),
            id: 'nova:999',
            name: 'Secret Carrier',
            cargoCapacity: 500,
            cost: 9_000_000,
            displayWeight: 0,
            hireRandom: 0,
            techLevel: 99,
            outfits: {},
        };
        const cargoExp = {
            ...getDefaultOutfitData(),
            id: 'nova:cargo-exp',
            name: 'Cargo Expansion',
            price: 5_000,
            max: 5,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            flags: 0,
            physics: { freeMass: 5, freeCargo: 10 },
        };
        const earth = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasBar: true,
            hasOutfitter: true,
            hasShipyard: true,
            techLevel: 10,
            position: [0, 0] as [number, number],
        };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(cargoDrone.id, cargoDrone);
        gameData.data.Ship.map.set(starbridge.id, starbridge);
        gameData.data.Ship.map.set(unofferedCarrier.id, unofferedCarrier);
        gameData.data.Outfit.map.set(cargoExp.id, cargoExp);
        gameData.data.Planet.map.set(earth.id, earth);
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            planets: [earth.id],
        });

        let storedState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            shipId: shuttle.id,
            currentSystem: 'nova:130',
            credits: 100_000,
            cargoCapacity: 10,
            gameDate: 10,
        };
        const store = {
            get: async () => structuredClone(storedState),
            saveCombatResources: (
                _token: string,
                balance: typeof storedState.combatResources,
                credits?: number,
                holds?: typeof storedState.holds,
                _hangar?: unknown,
                _gameMode?: unknown,
                escorts?: typeof storedState.escorts,
                cargoCapacity?: number,
            ) => {
                storedState = {
                    ...storedState,
                    combatResources: balance ? copyCombatResources(balance) : storedState.combatResources,
                    shipId: balance?.shipId ?? storedState.shipId,
                    fuel: balance?.fuel ?? storedState.fuel,
                    credits: credits ?? storedState.credits,
                    holds: holds ?? storedState.holds,
                    ...(escorts !== undefined ? { escorts: escorts.map(e => ({ ...e })) } : {}),
                    ...(cargoCapacity !== undefined ? { cargoCapacity } : {}),
                };
                return 1;
            },
        } as unknown as PlayerStorePort;

        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('escort-pilot', 'ffa_mega');
        authority.position = undefined;
        authority.system = 'nova:130';
        expect(authority.state.cargoCapacity).toBe(10);

        const clientState = {
            ...structuredClone(storedState),
            combatResources: copyCombatResources(authority.balance),
        };
        const opened = await ledger.transact('escort-pilot', {
            action: 'open',
            planet: earth.id,
            state: clientState,
            revision: authority.balance.revision,
        });
        applyCombatReceipt(clientState, opened);
        // Server authoritatively incremented Arena gameDate on landing 'open' (10 -> 11)
        expect(opened.gameDate).toBe(11);
        expect(clientState.gameDate).toBe(11);

        // Hire 1st Cargo Drone -> credits 100,000 -> 99,000; cargoCapacity 10 -> 20
        const hire1Revision = clientState.combatResources!.revision;
        const hired1 = await ledger.transact('escort-pilot', {
            action: 'hire_escort',
            planet: earth.id,
            item: cargoDrone.id,
            state: clientState,
            revision: hire1Revision,
        });
        expect(hired1.credits).toBe(99_000);
        expect(hired1.escorts?.length).toBe(1);
        expect(hired1.escorts?.[0]?.shipId).toBe(cargoDrone.id);
        expect(hired1.cargoCapacity).toBe(20);

        // Retrying the exact same hire_escort revision is idempotent (no double-charge or double-hire)
        const hired1Retry = await ledger.transact('escort-pilot', {
            action: 'hire_escort',
            planet: earth.id,
            item: cargoDrone.id,
            state: clientState,
            revision: hire1Revision,
        });
        expect(hired1Retry.credits).toBe(99_000);
        expect(hired1Retry.escorts?.length).toBe(1);
        expect(hired1Retry.cargoCapacity).toBe(20);
        applyCombatReceipt(clientState, hired1);
        expect(clientState.cargoCapacity).toBe(20);
        expect(clientState.escorts?.length).toBe(1);

        // Hire 2nd Cargo Drone -> credits 99,000 -> 98,000; cargoCapacity 20 -> 30
        const hired2 = await ledger.transact('escort-pilot', {
            action: 'hire_escort',
            planet: earth.id,
            item: cargoDrone.id,
            state: clientState,
            revision: clientState.combatResources!.revision,
        });
        expect(hired2.credits).toBe(98_000);
        expect(hired2.escorts?.length).toBe(2);
        expect(hired2.cargoCapacity).toBe(30);
        applyCombatReceipt(clientState, hired2);

        // Buy Cargo Expansion (+10t) -> cargoCapacity 30 -> 40 (preserves both drones!)
        const boughtExp = await ledger.transact('escort-pilot', {
            action: 'buy',
            planet: earth.id,
            item: cargoExp.id,
            outfits: [],
            state: clientState,
            revision: clientState.combatResources!.revision,
        });
        expect(boughtExp.cargoCapacity).toBe(40);
        applyCombatReceipt(clientState, boughtExp);

        // Buy Starbridge (25t hull) -> cargoCapacity 25 + 20 (two drones) = 45!
        const boughtShip = await ledger.transact('escort-pilot', {
            action: 'ship',
            planet: earth.id,
            item: starbridge.id,
            outfits: [[cargoExp.id, 1]],
            state: clientState,
            revision: clientState.combatResources!.revision,
        });
        expect(boughtShip.cargoCapacity).toBe(45);
        expect(boughtShip.escorts?.length).toBe(2);
        applyCombatReceipt(clientState, boughtShip);

        // Unoffered ship MUST be rejected
        await expectAsync(ledger.transact('escort-pilot', {
            action: 'hire_escort',
            planet: earth.id,
            item: unofferedCarrier.id,
            state: clientState,
            revision: clientState.combatResources!.revision,
        })).toBeRejectedWithError(/Escort unavailable/);

        // Hire 3rd & 4th drones -> 5th MUST be rejected (MAXIMUM_ESCORTS = 4)
        for (let expectedCount = 3; expectedCount <= 4; expectedCount++) {
            const hiredMore = await ledger.transact('escort-pilot', {
                action: 'hire_escort',
                planet: earth.id,
                item: cargoDrone.id,
                state: clientState,
                revision: clientState.combatResources!.revision,
            });
            expect(hiredMore.escorts?.length).toBe(expectedCount);
            expect(hiredMore.cargoCapacity).toBe(25 + expectedCount * 10);
            applyCombatReceipt(clientState, hiredMore);
        }
        await expectAsync(ledger.transact('escort-pilot', {
            action: 'hire_escort',
            planet: earth.id,
            item: cargoDrone.id,
            state: clientState,
            revision: clientState.combatResources!.revision,
        })).toBeRejectedWithError(/Escort fleet is full/);

        // Close spaceport preserves all 4 drones and 65t cargoCapacity
        const closed = await ledger.transact('escort-pilot', {
            action: 'close',
            planet: earth.id,
            state: clientState,
            revision: clientState.combatResources!.revision,
        });
        expect(closed.escorts?.length).toBe(4);
        expect(closed.cargoCapacity).toBe(65);
        applyCombatReceipt(clientState, closed);

        // Forged client delta trying to inject a 500t carrier or spoof cargoCapacity=999 is rejected!
        const liveEntity = new Entity('escort-pilot')
            .addComponent(PlayerStateComponent, structuredClone(clientState))
            .addComponent(CombatAuthorityComponent, authority);
        bindCombatOwner('peer-escort', authority);
        const merged = mergeCombatPlayerState(
            liveEntity.components.get(PlayerStateComponent)!,
            {
                ...structuredClone(clientState),
                escorts: [{ id: 'fake', shipId: unofferedCarrier.id, dailyPay: 0 }],
                cargoCapacity: 999,
            },
            {
                source: 'peer-escort',
                owner: 'peer-escort',
                localUuid: 'server',
                localIsAdmin: true,
                peerIsAdmin: false,
                localEntity: liveEntity,
            },
        );
        expect(merged.escorts?.length).toBe(4);
        expect(merged.cargoCapacity).toBe(65);

        // Reloading into a fresh CombatLedger restores exact escorts & 65t fleet cargoCapacity!
        const reloadedLedger = new CombatLedger(store, gameData);
        const reloadedAuth = await reloadedLedger.get('escort-pilot', 'ffa_mega');
        expect(reloadedAuth.state.escorts?.length).toBe(4);
        expect(reloadedAuth.state.cargoCapacity).toBe(65);
    });

    it('blocks Arena cargo/gameDate forgery via forged outfits, OutfitsStateComponent capture, and mismatched stored ship; preserves Story refuel Cargo Expansions', async () => {
        const gameData = new MockGameData();
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cargoCapacity: 10,
            fuelCapacity: 300,
            cost: 10_000,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 20, freeCargo: 10 },
        };
        const starbridge = {
            ...getDefaultShipData(),
            id: 'nova:135',
            name: 'Starbridge',
            cargoCapacity: 25,
            fuelCapacity: 400,
            cost: 50_000,
            outfits: {},
            physics: { ...getDefaultShipData().physics, freeMass: 40, freeCargo: 25 },
        };
        const drone = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Cargo Drone',
            cargoCapacity: 10,
            cost: 2_000,
            hireRandom: 100,
            displayWeight: 2,
            techLevel: 0,
            outfits: {},
        };
        const cargoExp = {
            ...getDefaultOutfitData(),
            id: 'nova:cargo-exp',
            name: 'Cargo Expansion',
            price: 5_000,
            max: 10,
            flags: 0,
            physics: { freeMass: 5, freeCargo: 10 },
        };
        const earth = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasBar: true,
            hasOutfitter: true,
            hasShipyard: true,
            techLevel: 10,
            position: [0, 0] as [number, number],
        };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(starbridge.id, starbridge);
        gameData.data.Ship.map.set(drone.id, drone);
        gameData.data.Outfit.map.set(cargoExp.id, cargoExp);
        gameData.data.Planet.map.set(earth.id, earth);
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            planets: [earth.id],
        });
        await Promise.all([
            gameData.data.Ship.get(shuttle.id),
            gameData.data.Ship.get(starbridge.id),
            gameData.data.Ship.get(drone.id),
            gameData.data.Outfit.get(cargoExp.id),
        ]);

        // 1) Arena: forged request.outfits on open/refuel/close AND forged OutfitsStateComponent in capture() MUST NOT mint cargo,
        //    and spoofed gameDate MUST NOT advance Arena authority.state.gameDate.
        const arenaInitial = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            shipId: shuttle.id,
            currentSystem: 'nova:130',
            credits: 50_000,
            cargoCapacity: 10,
            gameDate: 5,
            fuel: 100,
        };
        const arenaStore = {
            get: async () => structuredClone(arenaInitial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const arenaLedger = new CombatLedger(arenaStore, gameData);
        const arenaAuth = await arenaLedger.get('arena-attacker', 'ffa_mega');
        arenaAuth.position = undefined;
        arenaAuth.system = 'nova:130';

        const forgedState = {
            ...structuredClone(arenaInitial),
            gameDate: 9_999,
            combatResources: copyCombatResources(arenaAuth.balance),
        };
        const forgedOpen = await arenaLedger.transact('arena-attacker', {
            action: 'open',
            planet: earth.id,
            outfits: [[cargoExp.id, 100]],
            state: forgedState,
            revision: arenaAuth.balance.revision,
        });
        expect(forgedOpen.cargoCapacity).toBe(10);
        expect(forgedOpen.gameDate).toBe(6); // Server incremented 5 -> 6, ignoring spoofed 9999!

        const forgedRefuel = await arenaLedger.transact('arena-attacker', {
            action: 'refuel',
            planet: earth.id,
            outfits: [[cargoExp.id, 100]],
            state: { ...forgedState, gameDate: 77_777, combatResources: forgedOpen.balance },
            revision: arenaAuth.balance.revision,
        });
        expect(forgedRefuel.cargoCapacity).toBe(10);
        expect(forgedRefuel.gameDate).toBe(6);

        const forgedClose = await arenaLedger.transact('arena-attacker', {
            action: 'close',
            planet: earth.id,
            outfits: [[cargoExp.id, 100]],
            state: { ...forgedState, gameDate: 88_888, combatResources: forgedRefuel.balance },
            revision: arenaAuth.balance.revision,
        });
        expect(forgedClose.cargoCapacity).toBe(10);
        expect(forgedClose.gameDate).toBe(6);

        // Forged client-writable OutfitsStateComponent + spoofed gameDate in flight capture() are ignored!
        const liveArenaEntity = new Entity('arena-attacker')
            .addComponent(PlayerStateComponent, {
                ...structuredClone(arenaInitial),
                gameDate: 42_000,
                cargoCapacity: 999,
                combatResources: copyCombatResources(arenaAuth.balance),
            })
            .addComponent(OutfitsStateComponent, new Map([[cargoExp.id, { count: 50 }]]))
            .addComponent(CombatAuthorityComponent, arenaAuth);
        arenaAuth.capture(liveArenaEntity, true);
        expect(arenaAuth.state.cargoCapacity).toBe(10);
        expect(arenaAuth.state.gameDate).toBe(6);
        expect(liveArenaEntity.components.get(PlayerStateComponent)?.cargoCapacity).toBe(10);
        expect(liveArenaEntity.components.get(PlayerStateComponent)?.gameDate).toBe(6);

        // 2) Story Co-op: refuel with outfits omitted while carrying Cargo Expansion + escort MUST NOT wipe Cargo Expansion capacity!
        const storyInitial = {
            ...createInitialPlayerState(),
            gameMode: 'story' as const,
            shipId: shuttle.id,
            currentSystem: 'nova:130',
            credits: 10_000,
            fuel: 100,
            cargoCapacity: 30, // 10t Shuttle + 10t Cargo Exp + 10t Cargo Drone
            escorts: [{ id: 'd1', shipId: drone.id, dailyPay: 100 }],
        };
        const storyStore = {
            get: async () => structuredClone(storyInitial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const storyLedger = new CombatLedger(storyStore, gameData);
        const storyAuth = await storyLedger.get('story-pilot', 'story');
        storyAuth.position = undefined;
        storyAuth.system = 'nova:130';

        const storyClient = {
            ...structuredClone(storyInitial),
            combatResources: copyCombatResources(storyAuth.balance),
        };
        const storyOpen = await storyLedger.transact('story-pilot', {
            action: 'open',
            planet: earth.id,
            outfits: [[cargoExp.id, 1]],
            state: storyClient,
            revision: storyAuth.balance.revision,
        });
        applyCombatReceipt(storyClient, storyOpen);
        expect(storyClient.cargoCapacity).toBe(30);

        // Refuel with outfits omitted MUST NOT clobber Story Co-op cargoCapacity back to 20!
        const storyRefuel = await storyLedger.transact('story-pilot', {
            action: 'refuel',
            planet: earth.id,
            state: storyClient,
            revision: storyClient.combatResources!.revision,
        });
        expect(storyRefuel.cargoCapacity).toBeUndefined();
        applyCombatReceipt(storyClient, storyRefuel);
        expect(storyClient.cargoCapacity).toBe(30);

        // 3) CombatLedger.initialize ignores mismatched stored.ship outfits after a hull swap + restart!
        const mismatchedStored = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega' as const,
            shipId: starbridge.id,
            combatResources: { shipId: starbridge.id, fuel: 400, ammo: {}, revision: 5 },
            escorts: [{ id: 'd1', shipId: drone.id, dailyPay: 100 }],
            // Stale stored ship from previous Shuttle carrying 5x Cargo Expansions
            ship: {
                name: 'Shuttle',
                components: [
                    ['Ship', { id: shuttle.id }] as [string, unknown],
                    ['OutfitsStateComponent', [[cargoExp.id, { count: 5 }]]] as [string, unknown],
                ],
            },
        };
        const mismatchedStore = {
            get: async () => structuredClone(mismatchedStored),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const mismatchLedger = new CombatLedger(mismatchedStore, gameData);
        const mismatchAuth = await mismatchLedger.get('mismatch-pilot', 'ffa_mega');
        // Must be Starbridge (25t) + Cargo Drone (10t) = 35t, NOT +50t from stale Shuttle's Cargo Expansions!
        expect(mismatchAuth.state.cargoCapacity).toBe(35);
        expect(mismatchAuth.installedOutfits.has(cargoExp.id)).toBeFalse();
    });

    it('supports atomic bulk buy and sell quantities while enforcing max, mass, mount, credit, and discount invariants', async () => {
        const gameData = new MockGameData();
        const planet = {
            ...getDefaultPlanetData(),
            id: 'bulk-port',
            name: 'Bulk Test Port',
            canLand: true,
            inhabited: true,
            hasOutfitter: true,
            techLevel: 10,
        };
        const hull = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Carrier',
            fuelCapacity: 500,
            maxGuns: 2,
            maxTurrets: 1,
            physics: { ...getDefaultShipData().physics, freeMass: 100 },
            outfits: {},
        };
        const missileWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'Missile',
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        const missileAmmo = {
            ...getDefaultOutfitData(),
            id: 'nova:135',
            name: 'Missiles',
            price: 100,
            max: 60,
            flags: 0,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 1 },
        };
        const heavyGun = {
            ...getDefaultOutfitData(),
            id: 'nova:129',
            name: 'Heavy Gun',
            price: 1_000,
            max: 4,
            flags: 1, // fixed gun mount
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 5 },
        };
        const oneTimePermit = {
            ...getDefaultOutfitData(),
            id: 'nova:180',
            name: 'Permit',
            price: 500,
            max: 10,
            flags: 0x0010, // remove-after-buy
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 0 },
        };
        const cloakOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:268',
            name: 'Cloaking Device',
            price: 10_000,
            max: 5,
            flags: 0,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 0 },
            cloak: true,
        };
        const system = { ...getDefaultSystemData(), id: 'nova:130', planets: [planet.id] };
        gameData.data.Planet.map.set(planet.id, planet);
        gameData.data.Ship.map.set(hull.id, hull);
        gameData.data.Weapon.map.set(missileWeapon.id, missileWeapon);
        gameData.data.Outfit.map.set(missileAmmo.id, missileAmmo);
        gameData.data.Outfit.map.set(heavyGun.id, heavyGun);
        gameData.data.Outfit.map.set(oneTimePermit.id, oneTimePermit);
        gameData.data.Outfit.map.set(cloakOutfit.id, cloakOutfit);
        gameData.data.System.map.set(system.id, system);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            get: async () => ({
                ...await baseIds.call(gameData),
                Planet: [planet.id],
                Ship: [hull.id],
                Weapon: [missileWeapon.id],
                Outfit: [missileAmmo.id, heavyGun.id, oneTimePermit.id, cloakOutfit.id],
                System: [system.id],
            }),
        });

        const initial = {
            ...createInitialPlayerState(),
            gameMode: 'conquest' as const,
            shipId: hull.id,
            credits: 50_000,
            fuel: 500,
        };
        const store = {
            get: async () => structuredClone(initial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('bulk-pilot', 'conquest');
        authority.position = undefined;
        authority.system = system.id;

        const state = {
            ...structuredClone(initial),
            combatResources: copyCombatResources(authority.balance),
        };
        const openRes = await ledger.transact('bulk-pilot', {
            action: 'open',
            planet: planet.id,
            state,
            revision: authority.balance.revision,
        });
        applyCombatReceipt(state, openRes);

        // 1) Atomic bulk buy of 50 missiles in 1 transaction (bumps revision once, charges 50 * 100 = 5,000)
        const preBuyRev = state.combatResources!.revision;
        const bulkBuy = await ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 50,
            state,
            revision: preBuyRev,
        });
        applyCombatReceipt(state, bulkBuy);
        expect(state.combatResources!.ammo[missileAmmo.id]).toBe(50);
        expect(state.credits).toBe(45_000);
        expect(state.combatResources!.revision).toBe(preBuyRev + 1);

        // 2) Rejects exceeding outfit.max (50 + 11 > 60)
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 11,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Ammo unavailable');

        // 3) Rejects invalid quantities (0, -1, non-integer, > MAX_SHOP_BATCH_QUANTITY)
        for (const badQty of [0, -2, 1.5, MAX_SHOP_BATCH_QUANTITY + 1]) {
            await expectAsync(ledger.transact('bulk-pilot', {
                action: 'buy',
                planet: planet.id,
                item: missileAmmo.id,
                quantity: badQty,
                state,
                revision: state.combatResources!.revision,
            })).toBeRejectedWithError('Invalid quantity');
        }

        // 4) Rejects exceeding gun mount cap on bulk buy (maxGuns = 2, buying 3)
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: heavyGun.id,
            quantity: 3,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('No outfit capacity');

        // 5) Rejects bulk buy of remove-after-buy permits and cloaks
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: oneTimePermit.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Cannot bulk purchase one-time outfit');
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: cloakOutfit.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Cannot bulk purchase cloaking device');

        // 6) Rejects bulk buy exceeding freeMass (currently 50t used of 100t freeMass; 10x 5t guns fits, 11x wouldn't, test with zero-mount 10t ammo)
        missileAmmo.max = 200;
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 51, // 50 + 51 = 101 > 100 freeMass
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('No outfit capacity');

        // 7) Rejects bulk buy exceeding credits
        missileAmmo.price = 10_000;
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 5, // 50,000 > 45,000 credits
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Insufficient credits');
        missileAmmo.price = 100;

        // 8) Atomic bulk sell of 20 missiles refunds 20 * floor(100 * 0.25) = 500
        const bulkSell = await ledger.transact('bulk-pilot', {
            action: 'sell',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 20,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, bulkSell);
        expect(state.combatResources!.ammo[missileAmmo.id]).toBe(30);
        expect(state.credits).toBe(45_500);

        // 9) Rejects bulk sell exceeding held quantity
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'sell',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 31,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Cannot sell ammo');

        // 10) Idempotency retry & sync resolution include quantity, and mismatched quantity at committed revision is stale
        const idempRev = state.combatResources!.revision;
        const firstBulk = await ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 10,
            state,
            revision: idempRev,
        });
        const replayBulk = await ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 10,
            state,
            revision: idempRev,
        });
        expect(replayBulk.balance.ammo[missileAmmo.id]).toBe(40);
        expect(replayBulk.credits).toBe(firstBulk.credits);

        const syncMatched = await ledger.transact('bulk-pilot', {
            action: 'sync',
            resolveAction: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 10,
            state,
            revision: idempRev,
        });
        expect(syncMatched.resolved).toBeTrue();

        const syncMismatched = await ledger.transact('bulk-pilot', {
            action: 'sync',
            resolveAction: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 25,
            state,
            revision: idempRev,
        });
        expect(syncMismatched.resolved).toBeFalse();

        // Stale request with DIFFERENT quantity at already-committed revision must be rejected, not replayed!
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: missileAmmo.id,
            quantity: 25,
            state,
            revision: idempRev,
        })).toBeRejectedWithError('Stale combat transaction');
        applyCombatReceipt(state, syncMismatched);

        // 11) Non-ammo Arena bulk buy (maxGuns=2) -> installedOutfits=2, then full bulk sell deletes key from installedOutfits
        const gunBuy = await ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: heavyGun.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, gunBuy);
        expect(authority.installedOutfits.get(heavyGun.id)).toBe(2);
        expect(gunBuy.installedOutfits?.[heavyGun.id]).toBe(2);

        const gunSell = await ledger.transact('bulk-pilot', {
            action: 'sell',
            planet: planet.id,
            item: heavyGun.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, gunSell);
        expect(authority.installedOutfits.has(heavyGun.id)).toBeFalse();
        expect(gunSell.installedOutfits?.[heavyGun.id]).toBeUndefined();

        // 12) Rejects bulk buy exceeding maxTurrets (maxTurrets=1)
        const turretOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:130',
            name: 'Heavy Turret',
            price: 1_000,
            max: 4,
            flags: 2, // turret mount
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 5 },
        };
        gameData.data.Outfit.map.set(turretOutfit.id, turretOutfit);
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: turretOutfit.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('No outfit capacity');

        // 13) Rejects bulk sell of unsellable (0x0008) outfit
        const unsellableOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:132',
            name: 'Bound Armor',
            price: 500,
            max: 5,
            flags: 0x0008,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 1 },
        };
        gameData.data.Outfit.map.set(unsellableOutfit.id, unsellableOutfit);
        const boundBuy = await ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: unsellableOutfit.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, boundBuy);
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'sell',
            planet: planet.id,
            item: unsellableOutfit.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Cannot sell outfit');

        // 14) Rejects bulk buy of hangar-discounted outfit (discount only applies to single-unit buys)
        const discountedWeapon = {
            ...getDefaultOutfitData(),
            id: 'nova:131',
            name: 'Heavy Railgun',
            price: 100_000,
            max: 4,
            flags: 0,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            weapons: { 'nova:134': 1 },
            physics: { freeMass: 2 },
        };
        gameData.data.Outfit.map.set(discountedWeapon.id, discountedWeapon);
        authority.state.credits = 500_000;
        authority.state.planetHangar = { [planet.id]: { 'Salvage Core': 10 } };
        state.credits = 500_000;
        await expectAsync(ledger.transact('bulk-pilot', {
            action: 'buy',
            planet: planet.id,
            item: discountedWeapon.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        })).toBeRejectedWithError('Cannot bulk purchase discounted outfit');

        // 15) Rejects Story Co-op bulk buy of !O<self> availabilityNCB ammo when held === 0
        const storySelfAmmo = {
            ...getDefaultOutfitData(),
            id: 'nova:135',
            name: 'Unique Missile',
            price: 100,
            max: 10,
            flags: 0,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '!O135',
            physics: { freeMass: 1 },
        };
        const storyGameData = new MockGameData();
        storyGameData.data.Planet.map.set(planet.id, planet);
        storyGameData.data.Ship.map.set(hull.id, hull);
        storyGameData.data.Weapon.map.set(missileWeapon.id, missileWeapon);
        storyGameData.data.Outfit.map.set(storySelfAmmo.id, storySelfAmmo);
        storyGameData.data.System.map.set(system.id, system);
        const storyBaseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(storyGameData), 'ids')!.get!;
        Object.defineProperty(storyGameData, 'ids', {
            get: async () => ({
                ...await storyBaseIds.call(storyGameData),
                Planet: [planet.id],
                Ship: [hull.id],
                Weapon: [missileWeapon.id],
                Outfit: [storySelfAmmo.id],
                System: [system.id],
            }),
        });
        const storyInitial = {
            ...createInitialPlayerState(),
            gameMode: 'story' as const,
            shipId: hull.id,
            credits: 10_000,
            fuel: 500,
        };
        const storyStore = {
            get: async () => structuredClone(storyInitial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const storyLedger = new CombatLedger(storyStore, storyGameData);
        const storyAuth = await storyLedger.get('story-bulk', 'story');
        storyAuth.position = undefined;
        storyAuth.system = system.id;
        const storyState = {
            ...structuredClone(storyInitial),
            combatResources: copyCombatResources(storyAuth.balance),
        };
        const storyOpen = await storyLedger.transact('story-bulk', {
            action: 'open',
            planet: planet.id,
            state: storyState,
            revision: storyAuth.balance.revision,
        });
        applyCombatReceipt(storyState, storyOpen);
        await expectAsync(storyLedger.transact('story-bulk', {
            action: 'buy',
            planet: planet.id,
            item: storySelfAmmo.id,
            quantity: 3,
            state: storyState,
            revision: storyState.combatResources!.revision,
        })).toBeRejectedWithError('Ammo unavailable');
        // Buying 1 still succeeds
        const storyOne = await storyLedger.transact('story-bulk', {
            action: 'buy',
            planet: planet.id,
            item: storySelfAmmo.id,
            quantity: 1,
            state: storyState,
            revision: storyState.combatResources!.revision,
        });
        expect(storyOne.balance.ammo[storySelfAmmo.id]).toBe(1);
    });

    it('refuels Vell-os Javelin to 100% of outfit-boosted effective capacity, clamps on sell, and preserves fuel across reload', async () => {
        const gameData = new MockGameData();
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cost: 10_000,
            fuelCapacity: 300,
            cargoCapacity: 10,
            outfits: {},
            physics: { ...getDefaultShipData().physics, energy: 300, freeMass: 10, freeCargo: 10 },
        };
        const javelin = {
            ...getDefaultShipData(),
            id: 'nova:175',
            name: 'Vell-os Javelin',
            cost: 0,
            fuelCapacity: 600,
            cargoCapacity: 5,
            outfits: { 'nova:223': 1 },
            physics: { ...getDefaultShipData().physics, energy: 600, freeMass: 50, freeCargo: 5 },
        };
        const t1Strength = {
            ...getDefaultOutfitData(),
            id: 'nova:336',
            name: 'Vell-os T1 Strength',
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0, energy: 150 },
        };
        const clarity = {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_shield_clarity',
            name: 'Conclave Clarity Focus',
            price: 95_000,
            max: 4,
            flags: 0,
            techLevel: 0,
            displayWeight: 1,
            physics: { freeMass: 5, shield: 120, energy: 100 },
        };
        const javelinLicense = {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_javelin_license',
            name: 'Vell-os T1 Attunement (Javelin)',
            price: 0,
            max: 1,
            flags: 0,
            physics: { freeMass: 0 },
        };
        const autumnPetal = {
            ...getDefaultOutfitData(),
            id: 'nova:223',
            name: 'Autumn Petal',
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        };
        const winterTempest = {
            ...getDefaultOutfitData(),
            id: 'nova:224',
            name: 'Winter Tempest',
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        };
        const dartAmmo = {
            ...getDefaultOutfitData(),
            id: 'nova:226',
            name: 'Dart',
            price: 0,
            max: 6,
            flags: 0,
            physics: { freeMass: 0 },
        };
        const earth = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasShipyard: true,
            hasOutfitter: true,
            techLevel: 10,
            flags: 0x0000_0001 | 0x0000_0002 | 0x0000_0010,
        };
        const sol = {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Sol',
            planets: ['nova:128'],
        };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(javelin.id, javelin);
        for (const o of [t1Strength, clarity, javelinLicense, autumnPetal, winterTempest, dartAmmo]) {
            gameData.data.Outfit.map.set(o.id, o);
        }
        gameData.data.Planet.map.set(earth.id, earth);
        gameData.data.System.map.set(sol.id, sol);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            get: async () => ({
                ...await baseIds.call(gameData),
                Planet: [earth.id],
                Ship: [shuttle.id, javelin.id],
                Outfit: [t1Strength.id, clarity.id, javelinLicense.id, autumnPetal.id, winterTempest.id, dartAmmo.id],
                System: [sol.id],
            }),
        });

        let savedRecord: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            currentSystem: sol.id,
            shipId: shuttle.id,
            credits: 1_000_000,
            fuel: 300,
            installedOutfits: { 'conquest:vellos_javelin_license': 1 },
        };
        const store = {
            get: async () => structuredClone(savedRecord),
            saveCombatResources: (
                _token: string,
                balance: CombatResources,
                credits: number,
                _holds?: unknown,
                _hangar?: unknown,
                _mode?: unknown,
                _escorts?: unknown,
                _cargoCap?: unknown,
                _gameDate?: unknown,
                installedOutfits?: Record<string, number>,
            ) => {
                savedRecord = {
                    ...savedRecord,
                    shipId: balance.shipId,
                    fuel: balance.fuel,
                    credits,
                    combatResources: copyCombatResources(balance),
                    ...(installedOutfits ? { installedOutfits: { ...installedOutfits } } : {}),
                };
                return balance.revision;
            },
        } as unknown as PlayerStorePort;

        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('javelin-pilot', 'ffa_mega');
        authority.position = undefined;
        authority.system = sol.id;
        const state: PlayerState = {
            ...structuredClone(savedRecord),
            combatResources: copyCombatResources(authority.balance),
        };

        // 1) Open spaceport and manifest Javelin: built-in nova:336 (+150) brings stock capacity to 750 (non-multiple of 100)
        const open1 = await ledger.transact('javelin-pilot', {
            action: 'open',
            planet: earth.id,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, open1);

        const boughtShip = await ledger.transact('javelin-pilot', {
            action: 'ship',
            planet: earth.id,
            item: javelin.id,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, boughtShip);
        expect(boughtShip.balance.shipId).toBe('nova:175');
        expect(boughtShip.balance.fuel).toBe(750);

        // 2) Buy 2x Clarity Focus (+200 energy) -> effective capacity becomes 950
        const boughtClarity = await ledger.transact('javelin-pilot', {
            action: 'buy',
            planet: earth.id,
            item: clarity.id,
            quantity: 2,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, boughtClarity);

        // Drain fuel to 600 (exact base fuelCapacity, ~2/3 of 950) and refuel:
        // server MUST refuel all the way to 950 (4 jumps = 400 cr), NOT stop at base 600!
        authority.balance.fuel = 600;
        authority.commit();
        state.combatResources = copyCombatResources(authority.balance);
        state.fuel = 600;
        const creditsBeforeRefuel = authority.state.credits;
        const refueled = await ledger.transact('javelin-pilot', {
            action: 'refuel',
            planet: earth.id,
            // Even if client sends forged extra Clarity outfits, Arena ignores client outfits!
            outfits: [[clarity.id, 4], [t1Strength.id, 1]],
            state,
            revision: state.combatResources.revision,
        });
        applyCombatReceipt(state, refueled);
        expect(refueled.balance.fuel).toBe(950);
        expect(refueled.credits).toBe(creditsBeforeRefuel - 400);

        // 3) Selling 1x Clarity Focus drops effective capacity from 950 to 850 and clamps fuel cleanly to 850
        const soldClarity = await ledger.transact('javelin-pilot', {
            action: 'sell',
            planet: earth.id,
            item: clarity.id,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, soldClarity);
        expect(soldClarity.balance.fuel).toBe(850);

        // 3b) Departing and re-landing with fuel (850) > base fuelCapacity (600) MUST NOT clamp fuel down to 600!
        const closed = await ledger.transact('javelin-pilot', {
            action: 'close',
            planet: earth.id,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, closed);
        expect(closed.balance.fuel).toBe(850);

        const reopened = await ledger.transact('javelin-pilot', {
            action: 'open',
            planet: earth.id,
            state,
            revision: state.combatResources!.revision,
        });
        applyCombatReceipt(state, reopened);
        expect(reopened.balance.fuel).toBe(850);

        // 4) Reloading persisted PlayerState (even without saved combatResources) MUST NOT truncate 850 down to base 600!
        const legacyReloadStore = {
            get: async () => ({
                ...structuredClone(savedRecord),
                combatResources: undefined,
                fuel: 850,
            }),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const reloadedLedger = new CombatLedger(legacyReloadStore, gameData);
        const reloadedAuth = await reloadedLedger.get('javelin-pilot', 'ffa_mega');
        expect(reloadedAuth.balance.fuel).toBe(850);

        // 5) Story Co-op refuel: legitimate Fuel Tank boosts capacity, while forged 99x Fuel Tank is bounded by freeMass
        const fuelTank = {
            ...getDefaultOutfitData(),
            id: 'nova:187',
            name: 'Fuel Tank',
            price: 5_000,
            max: 10,
            flags: 0,
            physics: { freeMass: 5, energy: 100 },
        };
        gameData.data.Outfit.map.set(fuelTank.id, fuelTank);
        const storyInit: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'story',
            currentSystem: sol.id,
            shipId: shuttle.id,
            credits: 10_000,
            fuel: 300,
        };
        const storyStore = {
            get: async () => structuredClone(storyInit),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const storyLedger = new CombatLedger(storyStore, gameData);
        const storyAuth = await storyLedger.get('story-fuel-pilot', 'story');
        storyAuth.position = undefined;
        storyAuth.system = sol.id;
        const storyState: PlayerState = {
            ...structuredClone(storyInit),
            combatResources: copyCombatResources(storyAuth.balance),
        };
        const storyOpen = await storyLedger.transact('story-fuel-pilot', {
            action: 'open',
            planet: earth.id,
            state: storyState,
            revision: storyState.combatResources!.revision,
        });
        applyCombatReceipt(storyState, storyOpen);
        // Shuttle has 10t freeMass -> at most 2x 5t Fuel Tanks (+200) => cap 500 even if client claims 99
        const storyRefuel = await storyLedger.transact('story-fuel-pilot', {
            action: 'refuel',
            planet: earth.id,
            outfits: [[fuelTank.id, 99]],
            state: storyState,
            revision: storyState.combatResources!.revision,
        });
        applyCombatReceipt(storyState, storyRefuel);
        expect(storyRefuel.balance.fuel).toBe(500);
        expect(storyRefuel.credits).toBe(9_800);

        // Departing (action: 'close') in Story Co-op after selling Fuel Tanks MUST clamp balance.fuel back to base 300!
        const storyCloseAfterSell = await storyLedger.transact('story-fuel-pilot', {
            action: 'close',
            planet: earth.id,
            outfits: [],
            state: storyState,
            revision: storyState.combatResources!.revision,
        });
        applyCombatReceipt(storyState, storyCloseAfterSell);
        expect(storyCloseAfterSell.balance.fuel).toBe(300);
    });
});
