import 'jasmine';
import {
    SERVICE_COLUMN,
    SPACEPORT_LAYOUT,
    SPACEPORT_SERVICE_COLUMNS,
    SPACEPORT_SERVICES,
    SPACEPORT_FRAME,
    spaceportButtonColumn,
    SpaceportService,
} from './spaceport_layout';

// Button adds a 13px cap on either side of its tiled middle.
const BUTTON_CAPS = 2 * 13;

describe('spaceportButtonColumn', () => {
    it('stacks every offered service evenly', () => {
        const column = spaceportButtonColumn(SPACEPORT_SERVICES);
        const ys = SPACEPORT_SERVICES.map(service => column.get(service)!);
        expect(ys[0]).toEqual(SPACEPORT_LAYOUT.buttons.firstY);
        const gap = ys[1] - ys[0];
        for (let index = 1; index < ys.length; index++) {
            expect(ys[index] - ys[index - 1]).toEqual(gap);
        }
    });

    it("keeps retail's pitch for a stellar the strip has room for", () => {
        const column = spaceportButtonColumn(
            ['shipyard', 'outfitter', 'tradeCenter', 'bar', 'missionBBS']);
        expect(column.get('outfitter')! - column.get('shipyard')!)
            .toEqual(SPACEPORT_LAYOUT.buttons.pitch);
    });

    it('moves later services up when one is not offered', () => {
        const column = spaceportButtonColumn<SpaceportService>(
            ['bar', 'missionBBS']);
        expect(column.get('bar')).toEqual(SPACEPORT_LAYOUT.buttons.firstY);
        expect(column.get('missionBBS')).toEqual(
            SPACEPORT_LAYOUT.buttons.firstY + SPACEPORT_LAYOUT.buttons.pitch);
        expect(column.has('tradeCenter')).toBeFalse();
    });

    it('keeps a maximally stacked column and Leave within the frame', () => {
        const column = spaceportButtonColumn(SPACEPORT_SERVICES);
        const lowest = Math.max(...column.values()) + 25;
        expect(lowest).toBeLessThan(SPACEPORT_LAYOUT.buttons.leaveY);
        // The strip runs to y=517 in a frame centered on 258.5.
        expect(SPACEPORT_LAYOUT.buttons.leaveY + 25)
            .toBeLessThan(517 - 258.5);
    });

    it('assigns retail services to the correct strip in display order', () => {
        expect(SPACEPORT_SERVICE_COLUMNS.left).toEqual([
            'bar', 'missionBBS', 'tradeCenter']);
        expect(SPACEPORT_SERVICE_COLUMNS.right).toEqual([
            'shipyard', 'outfitter', 'fleet', 'recharge']);
        for (const service of SPACEPORT_SERVICE_COLUMNS.left) {
            expect(SERVICE_COLUMN[service]).toBe('left');
        }
        for (const service of SPACEPORT_SERVICE_COLUMNS.right) {
            expect(SERVICE_COLUMN[service]).toBe('right');
        }
    });

    it('compacts each strip independently when one service is absent', () => {
        const left = spaceportButtonColumn(SPACEPORT_SERVICE_COLUMNS.left);
        const right = spaceportButtonColumn(['outfitter', 'recharge']);

        expect(left.get('bar')).toEqual(SPACEPORT_LAYOUT.buttons.firstY);
        expect(left.get('missionBBS')).toEqual(
            SPACEPORT_LAYOUT.buttons.firstY + SPACEPORT_LAYOUT.buttons.pitch);
        expect(left.get('tradeCenter')).toEqual(
            SPACEPORT_LAYOUT.buttons.firstY
            + 2 * SPACEPORT_LAYOUT.buttons.pitch);
        expect(right.get('outfitter')).toEqual(
            SPACEPORT_LAYOUT.buttons.firstY);
        expect(right.get('recharge')).toEqual(
            SPACEPORT_LAYOUT.buttons.firstY + SPACEPORT_LAYOUT.buttons.pitch);
    });

    it('fits both complete service columns inside their measured strips', () => {
        for (const column of ['left', 'right'] as const) {
            const positions = spaceportButtonColumn(
                SPACEPORT_SERVICE_COLUMNS[column]);
            const layout = SPACEPORT_LAYOUT.buttons[column];
            const absoluteX = SPACEPORT_FRAME.width / 2 + layout.x;
            const lowest = Math.max(...positions.values())
                + SPACEPORT_LAYOUT.buttons.height;
            const stripStart = column === 'left' ? 3 : 463;
            const buttonStart = column === 'left' ? 3 : 469;
            const stripEnd = column === 'left' ? 141 : 615;

            expect(absoluteX).toEqual(buttonStart);
            expect(absoluteX).toBeGreaterThanOrEqual(stripStart);
            expect(absoluteX + layout.width + BUTTON_CAPS)
                .toEqual(stripEnd);
            expect(lowest).toBeLessThanOrEqual(
                SPACEPORT_LAYOUT.buttons.leaveY);
        }
    });

    it('keeps Leave separate from the complete service columns', () => {
        for (const column of ['left', 'right'] as const) {
            const positions = spaceportButtonColumn(
                SPACEPORT_SERVICE_COLUMNS[column]);
            const lowest = Math.max(...positions.values())
                + SPACEPORT_LAYOUT.buttons.height;

            expect(lowest).toBeLessThanOrEqual(
                SPACEPORT_LAYOUT.buttons.leaveY);
        }
        expect(
            SPACEPORT_LAYOUT.buttons.leaveY
            + SPACEPORT_LAYOUT.buttons.height)
            .toBeLessThan(SPACEPORT_FRAME.height - SPACEPORT_FRAME.height / 2);
        const rightStart = SPACEPORT_FRAME.width / 2
            + SPACEPORT_LAYOUT.buttons.right.x;
        expect(rightStart).toEqual(469);
        expect(rightStart + SPACEPORT_LAYOUT.buttons.right.width + BUTTON_CAPS)
            .toEqual(615);
    });

    it('uses retail service slots plus Fleet Command cleanly in each column when all are present', () => {
        const left = spaceportButtonColumn(SPACEPORT_SERVICE_COLUMNS.left);
        const right = spaceportButtonColumn(SPACEPORT_SERVICE_COLUMNS.right);

        expect(left.size).toBe(3);
        expect(right.size).toBe(4);
        expect([...left.values()]).toEqual([
            SPACEPORT_LAYOUT.buttons.firstY,
            SPACEPORT_LAYOUT.buttons.firstY + SPACEPORT_LAYOUT.buttons.pitch,
            SPACEPORT_LAYOUT.buttons.firstY
            + 2 * SPACEPORT_LAYOUT.buttons.pitch,
        ]);
        expect([...right.values()]).toEqual([
            SPACEPORT_LAYOUT.buttons.firstY,
            SPACEPORT_LAYOUT.buttons.firstY + SPACEPORT_LAYOUT.buttons.pitch,
            SPACEPORT_LAYOUT.buttons.firstY + 2 * SPACEPORT_LAYOUT.buttons.pitch,
            SPACEPORT_LAYOUT.buttons.firstY + 3 * SPACEPORT_LAYOUT.buttons.pitch,
        ]);
    });

    it('keeps Mission BBS available in Conquest spaceports for War Contracts', async () => {
        const { getDefaultPlanetData } = await import('novadatainterface/PlanetData');
        const { isSpaceportServiceAvailable } = await import('./spaceport');

        const inhabitedPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            inhabited: true,
            canLand: true,
            flags: 0x0000_0001, // has spaceport
        };
        const uninhabitedPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:999',
            name: 'Barren Rock',
            inhabited: false,
            canLand: true,
            flags: 0,
        };

        expect(isSpaceportServiceAvailable('missionBBS', inhabitedPlanet, { gameMode: 'conquest' }, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('missionBBS', uninhabitedPlanet, { gameMode: 'conquest' }, false)).toBeFalse();
        expect(isSpaceportServiceAvailable('missionBBS', inhabitedPlanet, { gameMode: 'story' }, false)).toBeFalse();

        // Retail EV Nova (upstream bbb49a5 / uninhab): uninhabited stellars
        // (Flags 0x20) hide Mission BBS and Recharge even with bar/outfitter/shipyard flags.
        const flaggedUninhabited = {
            ...getDefaultPlanetData(),
            id: 'nova:187',
            name: 'Hourglass',
            inhabited: false,
            canLand: true,
            hasBar: true,
            hasOutfitter: true,
            hasShipyard: true,
            flags: 0x0000_006f,
        };
        expect(isSpaceportServiceAvailable('missionBBS', flaggedUninhabited, { gameMode: 'story' }, true)).toBeFalse();
        expect(isSpaceportServiceAvailable('missionBBS', flaggedUninhabited, { gameMode: 'conquest' }, true)).toBeFalse();
        expect(isSpaceportServiceAvailable('recharge', flaggedUninhabited, { gameMode: 'story' }, true)).toBeFalse();
        expect(isSpaceportServiceAvailable('bar', flaggedUninhabited, { gameMode: 'story' }, true)).toBeTrue();
        expect(isSpaceportServiceAvailable('outfitter', flaggedUninhabited, { gameMode: 'story' }, true)).toBeTrue();
        expect(isSpaceportServiceAvailable('shipyard', flaggedUninhabited, { gameMode: 'story' }, true)).toBeTrue();

        // Conquest auto-sells cargo on landing and hides Trade Center; Story keeps Trade Center intact.
        expect(isSpaceportServiceAvailable('tradeCenter', inhabitedPlanet, { gameMode: 'conquest' }, true)).toBeFalse();
        expect(isSpaceportServiceAvailable('tradeCenter', inhabitedPlanet, { gameMode: 'story' }, true)).toBeTrue();
        expect(isSpaceportServiceAvailable('tradeCenter', inhabitedPlanet, { gameMode: 'story' }, false)).toBeFalse();

        // FFA & Conquest split Outfitter into dedicated Weapons and Upgrades buttons, keeping Bar open on inhabited ports.
        expect(isSpaceportServiceAvailable('outfitter', inhabitedPlanet, { gameMode: 'ffa' }, false)).toBeFalse();
        expect(isSpaceportServiceAvailable('weapons', inhabitedPlanet, { gameMode: 'ffa' }, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('upgrades', inhabitedPlanet, { gameMode: 'ffa' }, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('bar', inhabitedPlanet, { gameMode: 'ffa' }, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('missionBBS', inhabitedPlanet, { gameMode: 'ffa' }, false)).toBeFalse();

        // Story retains monolithic Outfitter and hides split Weapons/Upgrades buttons.
        expect(isSpaceportServiceAvailable('weapons', inhabitedPlanet, { gameMode: 'story' }, false)).toBeFalse();
        expect(isSpaceportServiceAvailable('upgrades', inhabitedPlanet, { gameMode: 'story' }, false)).toBeFalse();

        const {
            classifyWeaponSubcategory,
            classifyUpgradeSubcategory,
        } = await import('./availability');
        expect(classifyWeaponSubcategory({ id: 'nova:128', name: 'Light Blaster', techLevel: 1, availabilityNCB: '' })).toBe('blasters');
        expect(classifyWeaponSubcategory({ id: 'nova:134', name: 'IR Missile Launcher', techLevel: 1, availabilityNCB: '' })).toBe('missiles');
        expect(classifyWeaponSubcategory({ id: 'nova:131', name: 'Light Blaster Turret', techLevel: 1, availabilityNCB: '' })).toBe('turrets');
        expect(classifyWeaponSubcategory({ id: 'nova:157', name: 'Viper Bay', techLevel: 1, availabilityNCB: '' })).toBe('bays');
        expect(classifyWeaponSubcategory({ id: 'nova:270', name: 'Asteroid Mining Laser', techLevel: 1, availabilityNCB: '' })).toBe('mining');

        expect(classifyUpgradeSubcategory({ id: 'conquest:shield_overcharger', name: 'Aegis Shield Matrix', techLevel: 1, availabilityNCB: '' })).toBe('defenses');
        expect(classifyUpgradeSubcategory({ id: 'conquest:hyperthrusters', name: 'Overdrive Thruster Pack', techLevel: 1, availabilityNCB: '' })).toBe('systems');
        expect(classifyUpgradeSubcategory({ id: 'conquest:mining_tractor', name: 'Magnetic Ore Attractor', techLevel: 1, availabilityNCB: '' })).toBe('mining');
        expect(classifyUpgradeSubcategory({ id: 'conquest:vellos_dart_license', name: 'Vell-os T3 Attunement (Dart)', techLevel: 1, availabilityNCB: '' })).toBe('licenses');
    });

    it('constrains Spaceport notices inside the center description pane, removes repairBanner box, and uses ffa_mega fuel copy', async () => {
        const PIXI = await import('pixi.js');
        const { EMPTY } = await import('rxjs');
        const { Entity } = await import('nova_ecs/entity');
        const { MockGameData } = await import('novadatainterface/MockGameData');
        const { getDefaultPlanetData } = await import('novadatainterface/PlanetData');
        const { getDefaultShipData } = await import('novadatainterface/ShipData');
        const { createInitialPlayerState, PlayerStateComponent } = await import('../nova_plugin/player_state');
        const { ShipDataComponent } = await import('../nova_plugin/ship_plugin');
        const {
            formatSpaceportRechargeReceipt,
            Spaceport,
            SPACEPORT_NOTICE_LAYOUT,
        } = await import('./spaceport');

        // Every notice sits strictly inside PICT 8500's center description well (x in [-162, +148], wrap <= 306)
        for (const region of Object.values(SPACEPORT_NOTICE_LAYOUT)) {
            expect(region.x).toBeGreaterThanOrEqual(-162);
            expect(region.wordWrapWidth).toBeLessThanOrEqual(306);
            expect(region.x + region.wordWrapWidth).toBeLessThanOrEqual(148);
        }

        // Recharge copy differentiates ffa_mega fuel reserves vs hyperspace jumps
        expect(formatSpaceportRechargeReceipt({
            buyer: 'Recharged',
            purchasedJumps: 2,
            fuelUnitsAdded: 200,
            creditsSpent: 200,
            isFfaMega: true,
        })).toBe('Recharged 200 fuel units (cloak & thruster reserves) for 200 cr.');
        expect(formatSpaceportRechargeReceipt({
            buyer: 'Recharged',
            purchasedJumps: 2,
            fuelUnitsAdded: 200,
            creditsSpent: 200,
            isFfaMega: false,
        })).toBe('Recharged 2 jumps for 200 cr.');

        // Verify live Spaceport build places notices inside center well without a procedural repairBannerBg box
        const gameData = new MockGameData();
        (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (gameData as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        const planet = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', inhabited: true, canLand: true };
        gameData.data.Planet.map.set(planet.id, planet);

        const spaceport = new Spaceport(gameData as any, planet, EMPTY, true);
        await spaceport.buildPromise;
        expect((spaceport as any).repairBannerBg).toBeUndefined();
        expect((spaceport as any).missionNotice.position.x).toBe(SPACEPORT_NOTICE_LAYOUT.missionNotice.x);
        expect((spaceport as any).rechargeNotice.position.x).toBe(SPACEPORT_NOTICE_LAYOUT.rechargeNotice.x);
        expect((spaceport as any).repairNotice.position.x).toBe(SPACEPORT_NOTICE_LAYOUT.repairNotice.x);
        expect((spaceport as any).missionNotice.style.wordWrapWidth).toBeLessThanOrEqual(306);
        expect((spaceport as any).rechargeNotice.style.wordWrapWidth).toBeLessThanOrEqual(306);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        state.fuel = 100;
        state.credits = 1_000;
        const ship = new Entity('ship')
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), fuelCapacity: 300 });
        (spaceport as any).setInput(ship);
        await (spaceport as any).recharge(ship);
        expect((spaceport as any).rechargeNotice.text)
            .toBe('Recharged 200 fuel units (cloak & thruster reserves) for 200 cr.');
        spaceport.destroy();
    });
});
