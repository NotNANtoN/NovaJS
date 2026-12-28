import 'jasmine';
import {
    escortOrderModeTag,
    pickHostileShipAtPoint,
    resolveRightClickEscortOrder,
    screenToWorldCoords,
    selectOwnedEscortsInBox,
    worldToScreenCoords,
} from './escort_rts_plugin';
import { resolveEffectiveEscortOrder } from '../nova_plugin/escort_plugin';

describe('Milestone 2B: Client RTS Escort Box-Select & Right-Click Orders', () => {
    it('converts cleanly between screen and world coordinates', () => {
        const [wx, wy] = screenToWorldCoords(500, 320, { left: 20, top: 10 }, 100, -50);
        expect(wx).toBe(380);
        expect(wy).toBe(360);
        const [sx, sy] = worldToScreenCoords(wx, wy, 100, -50);
        expect(sx).toBe(480);
        expect(sy).toBe(310);
    });

    it('box-selects owned escorts regardless of drag direction and supports additive Shift selection', () => {
        const escorts = [
            { uuid: 'e1', contractId: 'c1', screenX: 260, screenY: 380, worldX: 100, worldY: 100 },
            { uuid: 'e2', contractId: 'c2', screenX: 350, screenY: 500, worldX: 190, worldY: 220 },
            { uuid: 'e3', contractId: 'c3', screenX: 600, screenY: 120, worldX: 440, worldY: -160 },
        ];

        // Bottom-right to top-left reverse drag selects c1 & c2, excludes c3
        const sel = selectOwnedEscortsInBox(escorts, { x1: 380, y1: 520, x2: 240, y2: 360 });
        expect(sel).toEqual(['c1', 'c2']);

        // Additive Shift-drag adds c3 without losing c1 & c2
        const merged = selectOwnedEscortsInBox(
            escorts,
            { x1: 580, y1: 100, x2: 640, y2: 160 },
            sel,
            true,
        );
        expect(merged).toEqual(['c1', 'c2', 'c3']);
    });

    it('picks the nearest hostile ship within right-click hit radius', () => {
        const hostiles = [
            { uuid: 'enemy-far', worldX: 250, worldY: 100, name: 'Raider A' },
            { uuid: 'enemy-near', worldX: 112, worldY: 94, name: 'Raider B' },
        ];
        const hit = pickHostileShipAtPoint(hostiles, 100, 100, 44);
        expect(hit?.uuid).toBe('enemy-near');
        expect(pickHostileShipAtPoint(hostiles, 400, 400, 44)).toBeUndefined();
    });

    it('issues per-escort move and attack overrides only for selected escorts without disturbing unselected wingmates', () => {
        // Initial fleet order: defend
        const baseOrder = { mode: 'defend' as const, sequence: 1 };

        // Right-click empty space with only c1 selected -> c1 gets move waypoint, c2 stays defend!
        const moveRes = resolveRightClickEscortOrder({
            currentOrder: baseOrder,
            selectedContractIds: ['c1'],
            totalOwnedEscorts: 2,
            worldX: 420.4,
            worldY: -180.6,
        });
        expect(moveRes.kind).toBe('move');
        expect(moveRes.noticeText).toBe('Escorts (1): Moving to waypoint');
        expect(resolveEffectiveEscortOrder(moveRes.nextOrder, 'c1')).toEqual({
            mode: 'move',
            targetUuid: undefined,
            waypoint: [420, -181],
            formationShape: 'wedge',
        });
        expect(resolveEffectiveEscortOrder(moveRes.nextOrder, 'c2').mode).toBe('defend');

        // Right-click hostile ship with only c2 selected -> c2 gets focused attack, c1 keeps move!
        const atkRes = resolveRightClickEscortOrder({
            currentOrder: moveRes.nextOrder,
            selectedContractIds: ['c2'],
            totalOwnedEscorts: 2,
            worldX: 900,
            worldY: 300,
            hostileTarget: { uuid: 'pirate-99', worldX: 900, worldY: 300, name: 'Corsair' },
        });
        expect(atkRes.kind).toBe('attack');
        expect(atkRes.noticeText).toBe('Escorts (1): Focus fire on Corsair');
        expect(resolveEffectiveEscortOrder(atkRes.nextOrder, 'c2')).toEqual({
            mode: 'attack',
            targetUuid: 'pirate-99',
            waypoint: undefined,
            formationShape: 'wedge',
        });
        expect(resolveEffectiveEscortOrder(atkRes.nextOrder, 'c1').mode).toBe('move');

        // Right-click with no selection orders the whole fleet cleanly
        const fleetMove = resolveRightClickEscortOrder({
            currentOrder: atkRes.nextOrder,
            selectedContractIds: [],
            totalOwnedEscorts: 2,
            worldX: 0,
            worldY: -500,
        });
        expect(fleetMove.noticeText).toBe('Escorts: Moving to waypoint');
        expect(resolveEffectiveEscortOrder(fleetMove.nextOrder, 'c1').mode).toBe('move');
        expect(resolveEffectiveEscortOrder(fleetMove.nextOrder, 'c2').mode).toBe('move');
    });

    it('maps all escort modes to crisp short tactical HUD tags', () => {
        expect(escortOrderModeTag('attack')).toBe('ATK');
        expect(escortOrderModeTag('defend')).toBe('DEF');
        expect(escortOrderModeTag('hold')).toBe('HOLD');
        expect(escortOrderModeTag('move')).toBe('MOVE');
        expect(escortOrderModeTag('formation')).toBe('FORM');
    });
});
