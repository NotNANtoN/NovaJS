import 'jasmine';
import { PlanetParse } from '../../src/parsers/PlanetParse';
import { getEmptyNovaResources } from '../../src/resource_parsers/ResourceHolderBase';
import { SpobResource } from '../../src/resource_parsers/SpobResource';

function makeSpob(overrides: Partial<SpobResource>): SpobResource {
    const idSpace = getEmptyNovaResources();
    idSpace.dësc[128] = {
        id: 128,
        globalID: 'nova:128',
        name: 'Test Desc',
        prefix: 'nova',
        text: 'Landing description',
    } as never;
    idSpace.rlëD[2006] = {
        id: 2006,
        globalID: 'nova:2006',
        name: 'Planet 6',
        prefix: 'nova',
    } as never;
    idSpace.rlëD[2058] = {
        id: 2058,
        globalID: 'nova:2058',
        name: 'Wormhole',
        prefix: 'nova',
    } as never;
    idSpace.PICT[10006] = {
        id: 10006,
        globalID: 'nova:10006',
        name: 'Default Landscape 6',
        prefix: 'nova',
    } as never;
    idSpace.PICT[10059] = {
        id: 10059,
        globalID: 'nova:10059',
        name: 'Station 59',
        prefix: 'nova',
    } as never;
    idSpace.PICT[11017] = {
        id: 11017,
        globalID: 'nova:11017',
        name: 'Custom Landscape',
        prefix: 'nova',
    } as never;

    return {
        id: 128,
        globalID: 'nova:128',
        name: 'New England',
        prefix: 'nova',
        position: [0, 0],
        graphic: 2006,
        flags: 0x0001,
        flags2: 0,
        tribute: 0,
        techLevel: 1,
        specialTech: [-1, -1, -1],
        government: -1,
        landingPictID: -1,
        landingDescID: 128,
        ambientSoundID: -1,
        defDude: -1,
        defCount: 0,
        tradeCommodities: [],
        onDominate: '',
        onRelease: '',
        onDestroy: '',
        onRegen: '',
        strength: 0,
        deadType: -1,
        deadTime: -1,
        explodType: -1,
        idSpace,
        ...overrides,
    } as unknown as SpobResource;
}

describe('PlanetParse default and custom landing PICTs', () => {
    it('resolves default PICT (spob.graphic + 8000) when CustPicID is -1 or 0 on landable stellars', async () => {
        const warnings: string[] = [];
        for (const landingPictID of [-1, 0]) {
            const spob = makeSpob({ landingPictID, graphic: 2006, flags: 0x0001 });
            const planet = await PlanetParse(spob, m => warnings.push(m));
            expect(planet.landingPict).toBe('nova:10006');
            expect(planet.hasCustomLandingPict).toBeTrue();
        }
        // Uninhabited landable worlds (flags 0x0021) also receive their default landscape
        const uninhabitedLandable = makeSpob({ landingPictID: -1, graphic: 2006, flags: 0x0021 });
        const uninhabitedPlanet = await PlanetParse(uninhabitedLandable, m => warnings.push(m));
        expect(uninhabitedPlanet.landingPict).toBe('nova:10006');
        expect(uninhabitedPlanet.hasCustomLandingPict).toBeTrue();
        expect(warnings).toEqual([]);
    });

    it('keeps unlandable stellars (flags without 0x0001) on default even when PICT[graphic + 8000] exists', async () => {
        const warnings: string[] = [];
        const spob = makeSpob({ landingPictID: -1, graphic: 2006, flags: 0x0020 });
        const planet = await PlanetParse(spob, m => warnings.push(m));
        expect(planet.canLand).toBeFalse();
        expect(planet.landingPict).toBe('default');
        expect(planet.hasCustomLandingPict).toBeFalse();
        expect(warnings).toEqual([]);
    });

    it('prefers explicit CustPicID >= 128 over default graphic landscape', async () => {
        const warnings: string[] = [];
        const spob = makeSpob({ landingPictID: 11017, graphic: 2006 });
        const planet = await PlanetParse(spob, m => warnings.push(m));
        expect(planet.landingPict).toBe('nova:11017');
        expect(planet.hasCustomLandingPict).toBeTrue();
        expect(warnings).toEqual([]);
    });

    it('excludes hypergates (flags2 0x1000) and wormholes (flags2 0x2000) from landing PICTs without warnings', async () => {
        const warnings: string[] = [];
        // Hypergate with transition frame CustPicID=37 or >=128 (11017) and colliding graphic 2006
        for (const landingPictID of [37, 11017, 11999]) {
            const gate = makeSpob({ landingPictID, graphic: 2006, flags: 0x0001, flags2: 0x1000 });
            const parsedGate = await PlanetParse(gate, m => warnings.push(m));
            expect(parsedGate.landingPict).toBe('default');
            expect(parsedGate.hasCustomLandingPict).toBeFalse();
        }
        // Wormhole even when PICT[graphic + 8000] exists
        const wormhole = makeSpob({ landingPictID: -1, graphic: 2006, flags: 0x0001, flags2: 0x2000 });
        const parsedWormhole = await PlanetParse(wormhole, m => warnings.push(m));
        expect(parsedWormhole.landingPict).toBe('default');
        expect(parsedWormhole.hasCustomLandingPict).toBeFalse();
        expect(warnings).toEqual([]);
    });

    it('falls back silently to default when spob.graphic is out of 2000..2255 range or has no PICT', async () => {
        const warnings: string[] = [];
        // Missing PICT for graphic 2058
        const missing = makeSpob({ landingPictID: -1, graphic: 2058, flags: 0x0001 });
        const parsedMissing = await PlanetParse(missing, m => warnings.push(m));
        expect(parsedMissing.landingPict).toBe('default');
        expect(parsedMissing.hasCustomLandingPict).toBeFalse();

        // Out-of-range graphic below 2000 and above 2255 (3017 + 8000 = 11017 must NOT bleed into custom PICT 11017)
        for (const graphic of [1999, 3017]) {
            const spob = makeSpob({ landingPictID: -1, graphic, flags: 0x0001 });
            spob.idSpace.rlëD[graphic] = { id: graphic, globalID: `nova:${graphic}`, name: 'OOB', prefix: 'nova' } as never;
            const parsed = await PlanetParse(spob, m => warnings.push(m));
            expect(parsed.landingPict).toBe('default');
            expect(parsed.hasCustomLandingPict).toBeFalse();
        }
        expect(warnings).toEqual([]);
    });

    it('warns and falls back to default when an explicit CustPicID >= 128 is missing on a non-gate stellar', async () => {
        const warnings: string[] = [];
        const spob = makeSpob({ landingPictID: 11999, graphic: 2006 });
        const planet = await PlanetParse(spob, m => warnings.push(m));
        expect(planet.landingPict).toBe('default');
        expect(planet.hasCustomLandingPict).toBeFalse();
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('No matching PICT for spöb');
    });
});
