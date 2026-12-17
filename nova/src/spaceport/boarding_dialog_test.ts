import 'jasmine';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { domModalManager } from '../ui/dom_modal_manager';
import { installFakeDom } from '../ui/dom_test_harness';
import {
    BoardingDialog,
    BoardingTargetInfo,
    PLUNDER_BACKGROUND,
} from './boarding_dialog';

describe('BoardingDialog specs and DOM modal', () => {
    it('uses retail PICT 8515 Plunder background', () => {
        expect(PLUNDER_BACKGROUND).toBe('nova:8515');
    });

    it('renders boarding target stats and resolves chosen action on button click', async () => {
        const dom = installFakeDom();
        try {
            const gameData = new MockGameData();
            const controlEvents = new Subject<ControlEvent>();
            const actions: string[] = [];
            const dialog = new BoardingDialog(
                gameData as any,
                controlEvents,
                result => actions.push(`${result.action}:${result.targetUuid}`),
            );

            const target: BoardingTargetInfo = {
                uuid: 'victim-123',
                shipName: 'Star Corsair',
                shipType: 'Valkyrie',
                credits: 15400,
                cargoTons: 45,
                crew: 8,
                isDerelict: false,
                captureOddsPercent: 42,
            };

            const showing = dialog.show(target);
            const modal = dom.body.querySelector('[data-nova-dialog="boarding"]')!;
            expect(modal).toBeTruthy();
            expect(modal.textContent).toContain('Star Corsair');
            expect(modal.textContent).toContain('15,400 cr');
            expect(modal.textContent).toContain('45 tons');
            expect(modal.textContent).toContain('42%');

            modal.querySelector('[data-test-id="boarding-plunder"]')!.click();
            await showing;
            expect(dialog.getSelectedAction()).toBe('plunder');
            expect(actions).toEqual(['plunder:victim-123']);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('handles derelict targets and defaults to leave on Escape', async () => {
        const dom = installFakeDom();
        try {
            const gameData = new MockGameData();
            const controlEvents = new Subject<ControlEvent>();
            const dialog = new BoardingDialog(gameData as any, controlEvents);
            const derelict: BoardingTargetInfo = {
                uuid: 'derelict-456',
                shipName: 'Ancient Hulk',
                shipType: 'Leviathan',
                credits: 0,
                cargoTons: 120,
                crew: 0,
                isDerelict: true,
            };

            const showing = dialog.show(derelict);
            const modal = dom.body.querySelector('[data-nova-dialog="boarding"]')!;
            expect(modal.textContent).toContain('Abandoned Derelict');

            dom.dispatchKey('keydown', { key: 'Escape' });
            await showing;
            expect(dialog.getSelectedAction()).toBe('leave');
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });
});
