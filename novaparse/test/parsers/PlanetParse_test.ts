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
    it('resolves default PICT (spob.graphic + 8000) when CustPicID is -1 or 0', async () => {
        const warnings: string[] = [];
        for (const landingPictID of [-1, 0]) {
            const spob = makeSpob({ landingPictID, graphic: 2006 });
            const planet = await PlanetParse(spob, m => warnings.push(m));
            expect(planet.landingPict).toBe('nova:10006');
            expect(planet.hasCustomLandingPict).toBeTrue();
        }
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

    it('falls back silently to default when no PICT exists for spob.graphic + 8000 (e.g. wormhole 2058)', async () => {
        const warnings: string[] = [];
        const spob = makeSpob({ landingPictID: -1, graphic: 2058 });
        const planet = await PlanetParse(spob, m => warnings.push(m));
        expect(planet.landingPict).toBe('default');
        expect(planet.hasCustomLandingPict).toBeFalse();
        expect(warnings).toEqual([]);
    });

    it('warns and falls back to default when an explicit CustPicID >= 128 is missing', async () => {
        const warnings: string[] = [];
        const spob = makeSpob({ landingPictID: 11999, graphic: 2006 });
        const planet = await PlanetParse(spob, m => warnings.push(m));
        expect(planet.landingPict).toBe('default');
        expect(planet.hasCustomLandingPict).toBeFalse();
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('No matching PICT for spöb');
    });
});
