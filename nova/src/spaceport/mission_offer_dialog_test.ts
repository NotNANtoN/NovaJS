import 'jasmine';
import { Subject } from 'rxjs';
import { MissionData, MissionOfferLocation } from 'novadatainterface/MissionData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { domModalManager } from '../ui/dom_modal_manager';
import { installFakeDom } from '../ui/dom_test_harness';
import {
    MISSION_OFFER_FRAME,
    MissionOfferDialog,
    MissionOfferPrompt,
} from './mission_offer_dialog';

describe('MissionOfferDialog DOM modal and configuration', () => {
    const mockMission: MissionData = {
        id: 'nova:150',
        prefix: 'nova',
        name: 'Classified Delivery',
        availLoc: MissionOfferLocation.MainSpaceport,
        availStel: 128,
        availRecord: 0,
        availRating: 0,
        availRandom: 100,
        travelStel: 130,
        returnStel: -1,
        destination: 130,
        returnDestination: -1,
        cargoType: -1,
        cargoQty: 0,
        cargo: null,
        pickupMode: 0,
        dropOffMode: 0,
        scanMask: 0,
        payVal: 25000,
        pay: 25000,
        shipCount: 0,
        shipSyst: -1,
        shipDude: -1,
        shipGoal: -1,
        shipBehav: 0,
        shipNameID: -1,
        shipStart: 0,
        compGovt: -1,
        compReward: 0,
        shipSubtitle: -1,
        briefTextID: 150,
        quickBriefID: -1,
        loadCargTextID: -1,
        dumpCargoTextID: -1,
        compTextID: -1,
        failTextID: -1,
        shipDoneTextID: -1,
        refuseTextID: -1,
        offerText: 'An operative hands you a sealed data chip.',
        briefText: 'Deliver this to Tau Ceti.',
        quickBrief: '',
        loadCargText: '',
        dumpCargoText: '',
        compText: 'Delivery confirmed.',
        failText: 'You lost the data.',
        shipDoneText: '',
        refuseText: 'Very well, we will find someone else.',
        timeLimit: 14,
        canAbort: true,
        auxShipCount: 0,
        auxShipDude: -1,
        auxShipSyst: -1,
        flags: 0,
        flags2: 0,
        availShipType: -1,
        availBits: '',
        onAccept: 'b150!',
        onRefuse: '',
        onSuccess: 'b151! & S151',
        onFailure: '',
        onAbort: '',
        onShipDone: '',
        require: [],
        datePostInc: 0,
        acceptButton: 'Take Job',
        refuseButton: 'Decline',
        displayWeight: 100,
    };

    it('renders briefing, payment, and resolves accepted state via DOM buttons', async () => {
        const dom = installFakeDom();
        try {
            const dialog = new MissionOfferDialog(new MockGameData() as any, new Subject<ControlEvent>());
            const prompt: MissionOfferPrompt = {
                mission: mockMission,
                title: mockMission.name,
                text: mockMission.offerText,
                payText: '25,000 cr',
                acceptLabel: mockMission.acceptButton,
                refuseLabel: mockMission.refuseButton,
                canRefuse: true,
            };

            const showing = dialog.show(prompt);
            const modal = dom.body.querySelector('[data-nova-dialog="mission-offer"]')!;
            expect(modal.textContent).toContain('Classified Delivery');
            expect(modal.textContent).toContain('sealed data chip');
            expect(modal.textContent).toContain('25,000 cr');

            const acceptBtn = modal.querySelector('[data-test-id="mission-offer-accept"]')!;
            expect(acceptBtn.textContent).toBe('Take Job');
            acceptBtn.click();

            const result = await showing;
            expect(result.accepted).toBeTrue();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('hides refuse button when canRefuse is false', async () => {
        const dom = installFakeDom();
        try {
            const dialog = new MissionOfferDialog(new MockGameData() as any, new Subject<ControlEvent>());
            const showing = dialog.show({
                mission: mockMission,
                title: 'Mandatory Briefing',
                text: 'You must proceed immediately.',
                canRefuse: false,
            });
            const modal = dom.body.querySelector('[data-nova-dialog="mission-offer"]')!;
            const refuseBtn = modal.querySelector('[data-test-id="mission-offer-refuse"]')!;
            expect(refuseBtn.style.display).toBe('none');

            dom.dispatchKey('keydown', { key: 'Escape' });
            const result = await showing;
            expect(result.accepted).toBeTrue();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('preserves authentic retail 3-part mission offer frame geometry constants (441x414)', () => {
        expect(MISSION_OFFER_FRAME.width).toBe(441);
        expect(MISSION_OFFER_FRAME.height).toBe(414);
        expect(MISSION_OFFER_FRAME.topHeight + MISSION_OFFER_FRAME.middleHeight + MISSION_OFFER_FRAME.bottomHeight)
            .toBe(MISSION_OFFER_FRAME.height);
    });
});
