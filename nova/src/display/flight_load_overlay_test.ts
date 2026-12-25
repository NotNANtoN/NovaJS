import 'jasmine';
import {
    formatEnteringSystemTitle,
    hideEnteringOverlay,
    setEnteringProgress,
    showEnteringOverlay,
    showFlightLoadError,
} from './flight_load_overlay';
import { FakeDomEnv, FakeElement, installFakeDom } from '../ui/dom_test_harness';

describe('flight load overlay', () => {
    let dom: FakeDomEnv;

    beforeEach(() => {
        dom = installFakeDom();
        hideEnteringOverlay();
    });

    afterEach(() => {
        hideEnteringOverlay();
        dom.cleanup();
    });

    it('never formats placeholder "default" as a destination name', () => {
        expect(formatEnteringSystemTitle('default')).toBe('Entering Star System');
        expect(formatEnteringSystemTitle('DEFAULT', 'conquest')).toBe('Entering Conquest Sector');
        expect(formatEnteringSystemTitle(undefined, 'story')).toBe('Entering Star System');
        expect(formatEnteringSystemTitle('Sol', 'story')).toBe('Entering Sol');
    });

    it('creates an overlay with a native EV Nova crimson <progress> console and status text', () => {
        showEnteringOverlay('Entering Sol', 25, 'Loading textures (10/40)');
        const overlay = dom.document.querySelector('[data-nova-overlay="entering"]') as FakeElement;
        expect(overlay).toBeTruthy();

        const status = overlay.querySelector('span') as FakeElement;
        expect(status.textContent).toContain('Entering Sol');

        const fill = overlay.querySelector('[data-nova-progress-bar="fill"]') as FakeElement;
        expect(fill).toBeTruthy();
        expect(fill.tagName).toBe('PROGRESS');
        expect(Number(fill.max)).toBe(100);
        expect(Number(fill.value)).toBe(25);
        expect(fill.getAttribute('value')).toBe('25');

        expect(overlay.textContent).toContain('25%');
        expect(overlay.textContent).toContain('Loading textures (10/40)');

        const styleEl = dom.head.querySelector('#nova-start-menu-styles')!;
        expect(styleEl.textContent).toContain('/assets/evn_ui_loading_frame.webp');
        expect(styleEl.textContent).toContain('.nova-load-progress::-webkit-progress-value');
        expect(styleEl.textContent).toContain('.nova-load-progress::-moz-progress-bar');
        expect(styleEl.textContent).not.toMatch(/::-webkit-progress-value\s*,\s*[^{]*::-moz-progress-bar/);
        expect(styleEl.textContent).not.toContain('#8eeaff');
        expect(styleEl.textContent).not.toContain('#00a8d6');
    });

    it('updates progress and clamps percentages to 0-100%', () => {
        showEnteringOverlay('Entering System');
        setEnteringProgress(150, 'Finished');
        const overlay = dom.document.querySelector('[data-nova-overlay="entering"]') as FakeElement;
        expect(overlay.textContent).toContain('100%');

        setEnteringProgress(-20, 'Rewind');
        expect(overlay.textContent).toContain('0%');

        setEnteringProgress(78, 'Almost ready');
        expect(overlay.textContent).toContain('78%');
        expect(overlay.textContent).toContain('Almost ready');
    });

    it('reveals a styled Cancel / Return to Menu button so stalled handshakes never trap the player', () => {
        let cancelled = false;
        showEnteringOverlay('Entering Sol', 10, 'Awaiting server handshake...', {
            onCancel: () => { cancelled = true; },
            cancelDelayMs: 0,
        });
        const cancelBtn = dom.document.querySelector('[data-nova-overlay-cancel]') as FakeElement;
        expect(cancelBtn).toBeTruthy();
        expect(cancelBtn.className).toContain('nova-btn');
        expect(cancelBtn.parentElement?.style.display).toBe('flex');

        cancelBtn.click();
        expect(cancelled).toBeTrue();
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeNull();
    });

    it('hides progress bar and shows styled error panel when flight load fails', async () => {
        showEnteringOverlay('Entering Sol', 50);
        const errorPromise = showFlightLoadError(new Error('Network timeout during asset download'));
        const overlay = dom.document.querySelector('[data-nova-overlay="entering"]') as FakeElement;
        expect(overlay.textContent).toContain('Unable to Enter System');
        expect(overlay.textContent).toContain('Network timeout during asset download');

        const buttons = overlay.querySelectorAll('button');
        const returnBtn = buttons.find(b => b.textContent === 'Return to Menu')!;
        expect(returnBtn).toBeTruthy();
        expect(returnBtn.className).toContain('nova-btn');

        returnBtn.click();
        await errorPromise;
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeNull();
    });

    it('completely removes overlay on hide and ignores subsequent setEnteringProgress calls', () => {
        showEnteringOverlay('Entering Sol', 80);
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeTruthy();
        hideEnteringOverlay();
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeNull();

        setEnteringProgress(95, 'Late progress tick');
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeNull();
    });

    it('does not resurrect the overlay when setEnteringProgress runs after Cancel', () => {
        let cancelled = false;
        showEnteringOverlay('Entering Sol', 20, 'Loading...', {
            onCancel: () => { cancelled = true; },
            cancelDelayMs: 0,
        });
        const cancelBtn = dom.document.querySelector('[data-nova-overlay-cancel]') as FakeElement;
        cancelBtn.click();
        expect(cancelled).toBeTrue();
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeNull();

        setEnteringProgress(94, 'Receiving sector snapshot...');
        expect(dom.document.querySelector('[data-nova-overlay="entering"]')).toBeNull();
    });

    it('applies .is-error on load error, ignores late setEnteringProgress ticks, and clears .is-error on re-show', () => {
        showEnteringOverlay('Entering Sol', 40, 'Downloading sector...');
        void showFlightLoadError(new Error('Handshake timed out'));

        const overlay = dom.document.querySelector('[data-nova-overlay="entering"]') as FakeElement;
        const frame = overlay.querySelector('.nova-load-frame') as FakeElement;
        const gaugeSlot = overlay.querySelector('.nova-load-gauge-slot') as FakeElement;
        const metaRow = overlay.querySelector('.nova-load-meta-row') as FakeElement;
        expect(frame.classList.contains('is-error')).toBeTrue();
        expect(gaugeSlot.style.display).toBe('none');
        expect(metaRow.style.display).toBe('none');

        // Late async progress tick during error state must NOT unhide gauge or meta row
        setEnteringProgress(90, 'late');
        expect(frame.classList.contains('is-error')).toBeTrue();
        expect(gaugeSlot.style.display).toBe('none');
        expect(metaRow.style.display).toBe('none');

        // Re-showing the entering overlay clears .is-error and restores progress slots
        showEnteringOverlay('Entering Sol', 15, 'Retrying...');
        expect(frame.classList.contains('is-error')).toBeFalse();
        expect(gaugeSlot.style.display).toBe('flex');
        expect(metaRow.style.display).toBe('flex');
        const fill = overlay.querySelector('[data-nova-progress-bar="fill"]') as FakeElement;
        expect(Number(fill.value)).toBe(15);
    });
});
