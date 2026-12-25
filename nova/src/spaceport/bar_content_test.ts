import 'jasmine';
import {
    BAR_BUTTON_STRING_INDEX,
    barRumorText,
    BarRumorContext,
    ESCORT_MESSAGE_STRING_INDEX,
    FACTION_RUMORS,
    GENERIC_RUMORS,
    SOL_CHARTER_RUMORS,
    barButtonLabel,
    barFlavorText,
    retailString,
    wrapBarText,
} from './bar_content';

describe('retail bar content', () => {
    const buttons = Array.from({ length: 61 }, (_, index) => `button ${index + 1}`);
    buttons[10] = 'Gamble';
    buttons[11] = 'Holovid';
    buttons[12] = 'Hire Escort';
    const lists = {
        buttons,
        commercials: ['Commercial one', 'Commercial two'],
        news: ['News one', 'News two', 'News three'],
    };

    it('uses the exact retail STR# 150 button positions', () => {
        expect(BAR_BUTTON_STRING_INDEX.gamble).toBe(11);
        expect(BAR_BUTTON_STRING_INDEX.holovid).toBe(12);
        expect(BAR_BUTTON_STRING_INDEX.hireEscort).toBe(13);
        expect(barButtonLabel(lists, 'gamble')).toBe('Gamble');
        expect(barButtonLabel(lists, 'holovid')).toBe('Holovid');
        expect(barButtonLabel(lists, 'hireEscort')).toBe('Hire Escort');
    });

    it('records the retail escort messages without zero-based drift', () => {
        expect(ESCORT_MESSAGE_STRING_INDEX.noShipsForHire).toBe(224);
        expect(ESCORT_MESSAGE_STRING_INDEX.hiringPrice).toBe(228);
        expect(ESCORT_MESSAGE_STRING_INDEX.pay).toBe(297);
        expect(ESCORT_MESSAGE_STRING_INDEX.oneDefected).toBe(302);
    });

    it('cycles commercials and news independently', () => {
        expect(barFlavorText(lists, 'holovid', 3)).toBe('Commercial two');
        expect(barFlavorText(lists, 'news', -1)).toBe('News three');
    });

    it('returns no invented fallback for missing retail data', () => {
        expect(retailString(undefined, 1)).toBeUndefined();
        expect(retailString([], 1)).toBeUndefined();
        expect(barButtonLabel({}, 'gamble')).toBeUndefined();
        expect(barFlavorText({}, 'news', 0)).toBeUndefined();
    });
});

describe('bar pane wrapping', () => {
    const monospace = (text: string) => text.length;

    it('wraps complete words to the real pane width', () => {
        expect(wrapBarText(
            'The quick brown fox jumps over the lazy dog.',
            15,
            monospace,
        )).toBe('The quick brown\nfox jumps over\nthe lazy dog.');
    });

    it('splits an oversized token instead of truncating it', () => {
        const wrapped = wrapBarText('extraordinary', 5, monospace);
        expect(wrapped).toBe('extra\nordin\nary');
        expect(wrapped.replace(/\n/g, '')).toBe('extraordinary');
    });

    it('preserves paragraph breaks', () => {
        expect(wrapBarText('one two\nthree four', 20, monospace))
            .toBe('one two\nthree four');
    });
});

describe('dynamic bar rumors and faction gossip', () => {
    it('generates generic world rumors by default', () => {
        const text = barRumorText({}, 0);
        expect(typeof text).toBe('string');
        expect(text.length).toBeGreaterThan(10);
    });

    it('reacts to criminal/wanted legal standing with warning barks', () => {
        const text = barRumorText({ legalStanding: -50 }, 0);
        expect(text.toLowerCase()).toContain('security');
    });

    it('reacts to high combat rating with pilot reputation barks', () => {
        const text = barRumorText({ combatRating: 10 }, 0);
        expect(text.toLowerCase()).toContain('commander');
    });

    it('includes government-specific rumors for core factions', () => {
        const fedText = barRumorText({ governmentId: 'nova:federation' }, 0);
        expect(fedText.length).toBeGreaterThan(10);

        const auroranText = barRumorText({ governmentId: 'nova:auroran' }, 0);
        expect(auroranText.length).toBeGreaterThan(10);

        const polarisText = barRumorText({ governmentId: 'nova:polaris' }, 0);
        expect(polarisText.length).toBeGreaterThan(10);
    });

    it('includes NCB bitstring leads when story bits are active', () => {
        const bits = new Set([100]);
        const text = barRumorText({ missionBits: bits }, 0);
        expect(typeof text).toBe('string');
    });

    it('uses canonical EV Nova faction terminology and cleanly gates Sol Charter rumors from Story Co-op', () => {
        const storyText = Object.values(FACTION_RUMORS).flat().join('\n');
        const charterText = Object.values(SOL_CHARTER_RUMORS).flat().join('\n');
        const allText = `${storyText}\n${charterText}`;

        // Zero non-canonical names anywhere
        expect(allText).not.toContain("Mu'ursh");
        expect(allText).not.toContain('Bureau of Internal Security');
        expect(allText).not.toContain('Council on Earth');
        expect(allText.toLowerCase()).not.toMatch(/\bclans?\b/);

        // Story-era FACTION_RUMORS stays faithful to Story canon with zero Sol Charter spoilers
        expect(storyText).toContain("Nil'kemorya");
        expect(storyText).toContain("Mu'hari");
        expect(storyText).toContain('Bureau of Internal Investigation');
        expect(storyText).toContain('Federation Senate');
        expect(storyText).toContain('Auroran Houses');
        expect(storyText).not.toContain('Sol Free-Trade Charter');
        expect(storyText).not.toContain('Sol Charter');
        expect(storyText).not.toContain('Vell-os Conclave');
        expect(storyText).not.toContain('leased under the Sol Charter');
        expect(storyText).not.toContain('+15% station exchange');

        // Story Co-op Mars (nova:158) and Europa (nova:160) NEVER resolve to Auroran/Polaris or leak Sol Charter text
        for (const retailPlanet of ['nova:128', 'nova:158', 'nova:160'] as const) {
            for (let i = 0; i < 8; i++) {
                const storyPlain = barRumorText({ planetName: retailPlanet, gameMode: 'story' }, i);
                expect(GENERIC_RUMORS).toContain(storyPlain);
                const storyFed = barRumorText({
                    planetName: retailPlanet,
                    governmentId: 'nova:federation',
                    gameMode: 'story',
                }, i);
                expect([...FACTION_RUMORS.federation, ...GENERIC_RUMORS]).toContain(storyFed);
                expect(Object.values(SOL_CHARTER_RUMORS).flat()).not.toContain(storyFed);
            }
        }
        // Story Co-op explicitly rejects frontier_outpost Sol Charter rumors
        expect(GENERIC_RUMORS).toContain(
            barRumorText({ governmentId: 'frontier_outpost', gameMode: 'story' }, 0),
        );

        // Sol Mega-System (ffa_mega) resolves all 7 hubs via MEGA_HUB_SPECS to SOL_CHARTER_RUMORS
        const megaHubExpectations: ReadonlyArray<readonly [string, keyof typeof SOL_CHARTER_RUMORS]> = [
            ['nova:128', 'federation'],
            ['nova:158', 'auroran'],
            ['conquest:sol_mars', 'auroran'],
            ['nova:160', 'polaris'],
            ['conquest:dwarf_ceres', 'pirate'],
            ['conquest:moon_titan', 'rebel'],
            ['conquest:sol_venus', 'frontier_outpost'],
            ['conquest:moon_triton', 'frontier_outpost'],
        ];
        for (const [planetId, expectedFaction] of megaHubExpectations) {
            expect(SOL_CHARTER_RUMORS[expectedFaction].length).toBeGreaterThanOrEqual(3);
            const rumor = barRumorText({ planetName: planetId, gameMode: 'ffa_mega' }, 0);
            expect(SOL_CHARTER_RUMORS[expectedFaction]).toContain(rumor);
            // Even if retail Federation govt is passed for Mars/Europa in ffa_mega, MEGA_HUB_SPECS wins!
            const rumorWithRetailGovt = barRumorText({
                planetName: planetId,
                governmentId: 'nova:federation',
                gameMode: 'ffa_mega',
            }, 0);
            expect(SOL_CHARTER_RUMORS[expectedFaction]).toContain(rumorWithRetailGovt);
        }

        // Direct faction keys also resolve in ffa_mega without planetName
        const expectedFactions = [
            'federation',
            'auroran',
            'polaris',
            'pirate',
            'rebel',
            'frontier_outpost',
        ] as const;
        for (const faction of expectedFactions) {
            expect(SOL_CHARTER_RUMORS[faction]).toContain(
                barRumorText({ governmentId: faction, gameMode: 'ffa_mega' }, 0),
            );
            expect(SOL_CHARTER_RUMORS[faction]).toContain(
                barRumorText({ governmentName: faction, gameMode: 'ffa_mega' }, 0),
            );
        }

        // Custom conquest:* Sol hub IDs resolve cleanly even when gameMode is omitted
        expect(SOL_CHARTER_RUMORS.pirate).toContain(barRumorText({ planetName: 'conquest:dwarf_ceres' }, 0));
        expect(SOL_CHARTER_RUMORS.rebel).toContain(barRumorText({ planetName: 'conquest:moon_titan' }, 0));
        expect(SOL_CHARTER_RUMORS.frontier_outpost).toContain(barRumorText({ planetName: 'conquest:sol_venus' }, 0));
        expect(SOL_CHARTER_RUMORS.frontier_outpost).toContain(barRumorText({ planetName: 'conquest:moon_triton' }, 0));
    });
});
