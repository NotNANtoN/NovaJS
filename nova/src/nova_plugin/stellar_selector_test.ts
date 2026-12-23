import {
    getStellarSelectorCandidates,
    getSystemSelectorCandidates,
    matchesStellarSelector,
    resolveStellarSelector,
    resolveSystemSelector,
    StellarSelectorContext,
} from './stellar_selector';

const context: StellarSelectorContext = {
    planets: [
        { id: 'nova:128', inhabited: true, government: 128, systemId: 'nova:128' },
        { id: 'nova:129', inhabited: true, government: 129, systemId: 'nova:129' },
        { id: 'nova:130', inhabited: true, government: 130, systemId: 'nova:130' },
        { id: 'nova:131', inhabited: false, government: -1, systemId: 'nova:131' },
        { id: 'nova:132', inhabited: true, government: 132, systemId: 'nova:132' },
    ],
    systems: [
        {
            id: 'nova:128',
            government: 128,
            links: ['nova:129'],
            planets: ['nova:128'],
        },
        {
            id: 'nova:129',
            government: 129,
            links: ['nova:128', 'nova:130'],
            planets: ['nova:129'],
        },
        {
            id: 'nova:130',
            government: 130,
            links: ['nova:129'],
            planets: ['nova:130'],
        },
        {
            id: 'nova:131',
            government: -1,
            links: ['nova:130'],
            planets: ['nova:131'],
        },
        {
            id: 'nova:132',
            government: 132,
            links: [],
            planets: ['nova:132'],
        },
    ],
    governments: [
        { index: 0, classes: [7], allies: [8], enemies: [9] },
        { index: 1, classes: [7, 8], allies: [7], enemies: [9] },
        { index: 2, classes: [9], allies: [], enemies: [7] },
    ],
    currentPlanetId: 'nova:128',
    currentSystemId: 'nova:128',
    initialPlanetId: 'nova:128',
    initialSystemId: 'nova:128',
    travelPlanetId: 'nova:129',
    returnPlanetId: 'nova:130',
    random: () => 0.99,
};

function sorted(values: string[]) {
    return [...values].sort();
}

describe('stellar selector', () => {
    it('resolves specific stellar IDs in the documented range', () => {
        expect(getStellarSelectorCandidates(129, context))
            .toEqual(['nova:129']);
        expect(matchesStellarSelector(
            129, context.planets![1]!, context, 'availability')).toBeTrue();
        expect(getStellarSelectorCandidates(2175, context)).toEqual([]);
    });

    it('resolves AvailStel adjacent-system selectors 5000-7047', () => {
        // System resource 129 has zero-based index 1.
        expect(sorted(getStellarSelectorCandidates(
            5001, context, 'availability')))
            .toEqual(['nova:128', 'nova:130']);
        expect(matchesStellarSelector(
            5001, context.planets![0]!, context, 'availability')).toBeTrue();
        expect(matchesStellarSelector(
            5001, context.planets![1]!, context, 'availability')).toBeFalse();
    });

    it('decodes the zero-based system index used by retail AvailStel 5016', () => {
        const retailContext: StellarSelectorContext = {
            planets: [
                { id: 'nova:200', inhabited: true, systemId: 'nova:144' },
                { id: 'nova:201', inhabited: true, systemId: 'nova:145' },
            ],
            systems: [
                { id: 'nova:144', links: ['nova:145'], planets: ['nova:200'] },
                { id: 'nova:145', links: ['nova:144'], planets: ['nova:201'] },
            ],
        };
        expect(getStellarSelectorCandidates(
            5016, retailContext, 'availability'))
            .toEqual(['nova:201']);
    });

    it('resolves any and random stellar selectors', () => {
        expect(sorted(getStellarSelectorCandidates(
            -1, context))).toEqual([
            'nova:128', 'nova:129', 'nova:130', 'nova:131', 'nova:132',
        ]);
        expect(resolveStellarSelector(-1, context).wildcard).toBeTrue();
        expect(resolveStellarSelector(-2, context).selected).toBe('nova:132');
        expect(resolveStellarSelector(-3, context).selected).toBe('nova:131');
        expect(resolveStellarSelector(9999, context).selected).toBe('nova:132');
    });

    it('resolves each government relationship range', () => {
        expect(getStellarSelectorCandidates(10000, context))
            .toEqual(['nova:128']);
        expect(getStellarSelectorCandidates(15000, context))
            .toEqual(['nova:129']);
        expect(sorted(getStellarSelectorCandidates(20000, context)))
            .toEqual(['nova:129', 'nova:130', 'nova:131', 'nova:132']);
        expect(getStellarSelectorCandidates(25000, context))
            .toEqual(['nova:130']);
        expect(sorted(getStellarSelectorCandidates(30000, context)))
            .toEqual(['nova:128', 'nova:129']);
        expect(sorted(getStellarSelectorCandidates(31000, context)))
            .toEqual(['nova:130', 'nova:131', 'nova:132']);
    });

    it('resolves ReturnStel -4 to the initial stellar', () => {
        expect(resolveStellarSelector(-4, context).selected)
            .toBe('nova:128');
    });

    it('resolves ShipSyst special values and specific systems', () => {
        expect(getSystemSelectorCandidates(-1, context)).toEqual(['nova:128']);
        expect(resolveSystemSelector(-2, context).selected).toBe('nova:132');
        expect(getSystemSelectorCandidates(-3, context)).toEqual(['nova:129']);
        expect(getSystemSelectorCandidates(-4, context)).toEqual(['nova:130']);
        expect(getSystemSelectorCandidates(-5, context)).toEqual(['nova:129']);
        expect(getSystemSelectorCandidates(-6, context)).toEqual(['nova:128']);
        expect(getSystemSelectorCandidates(130, context)).toEqual(['nova:130']);
    });

    it('resolves government-based ShipSyst ranges', () => {
        expect(getSystemSelectorCandidates(10000, context))
            .toEqual(['nova:128']);
        expect(getSystemSelectorCandidates(15000, context))
            .toEqual(['nova:129']);
        expect(sorted(getSystemSelectorCandidates(20000, context)))
            .toEqual(['nova:129', 'nova:130', 'nova:131', 'nova:132']);
        expect(getSystemSelectorCandidates(25000, context))
            .toEqual(['nova:130']);
        expect(sorted(getSystemSelectorCandidates(30000, context)))
            .toEqual(['nova:128', 'nova:129']);
        expect(sorted(getSystemSelectorCandidates(31000, context)))
            .toEqual(['nova:130', 'nova:131', 'nova:132']);
    });

    it('never picks a hypergate or wormhole as a random or ranged destination (gatedest)', () => {
        const gateContext: StellarSelectorContext = {
            ...context,
            planets: [
                { id: 'nova:150', inhabited: true, government: 128, systemId: 'nova:128' },
                { id: 'nova:151', inhabited: true, government: 128, systemId: 'nova:128', gate: true },
                { id: 'nova:152', inhabited: true, government: 128, systemId: 'nova:128', flags2: 0x1000 },
                { id: 'nova:153', inhabited: false, government: -1, systemId: 'nova:128' },
                { id: 'nova:154', inhabited: false, government: -1, systemId: 'nova:128', flags2: 0x2000 },
            ],
        };
        expect(getStellarSelectorCandidates(-2, gateContext)).toEqual(['nova:150']);
        expect(getStellarSelectorCandidates(-3, gateContext)).toEqual(['nova:153']);
        expect(getStellarSelectorCandidates(9999, gateContext)).toEqual(['nova:150']);
        expect(getStellarSelectorCandidates(10000, gateContext)).toEqual(['nova:150']);
        // 20001 matches every non-gate stellar whose government is not index 1
        // (including non-gate uninhabited nova:153, per existing selector contract).
        expect(sorted(getStellarSelectorCandidates(20001, gateContext)))
            .toEqual(['nova:150', 'nova:153']);

        // A mission whose government owns only a gate has no random candidates.
        const gateOnlyContext: StellarSelectorContext = {
            ...context,
            planets: [
                { id: 'nova:160', inhabited: true, government: 128, systemId: 'nova:128', flags2: 0x1000 },
            ],
        };
        expect(getStellarSelectorCandidates(10000, gateOnlyContext)).toEqual([]);
        expect(resolveStellarSelector(10000, gateOnlyContext).selected).toBeUndefined();

        // Availability domain still matches gate stellars.
        expect(getStellarSelectorCandidates(10000, gateOnlyContext, 'availability'))
            .toEqual(['nova:160']);
    });

    it('loadMissionWorld maps spöb flags2 0x1000/0x2000 to gate: true', async () => {
        const { loadMissionWorld } = await import('../spaceport/mission_bbs');
        const mockGameData = {
            preloadData: Promise.resolve({
                System: {
                    'nova:128': { id: 'nova:128', name: 'Sys', planets: ['nova:200', 'nova:201', 'nova:202'], links: [] },
                },
                Planet: {
                    'nova:200': { id: 'nova:200', name: 'Port', inhabited: true, government: 128, flags2: 0 },
                    'nova:201': { id: 'nova:201', name: 'Gate', inhabited: true, government: 128, flags2: 0x1000 },
                    'nova:202': { id: 'nova:202', name: 'Worm', inhabited: false, government: -1, flags2: 0x2000 },
                },
                Govt: {},
            }),
        } as any;
        const world = await loadMissionWorld(mockGameData);
        const byId = new Map(world.planets.map(p => [p.id, p]));
        expect(byId.get('nova:200')?.gate).toBeUndefined();
        expect(byId.get('nova:201')?.gate).toBeTrue();
        expect(byId.get('nova:202')?.gate).toBeTrue();
    });
});
