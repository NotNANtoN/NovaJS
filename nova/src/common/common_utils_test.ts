import 'jasmine';
import { fnv1a32, fnv1aPercent } from './hash';
import { bareResourceId, numericResourceId, resourceId, sameResourceId } from './resource_id';

describe('common/resource_id', () => {
    it('strips namespace prefixes with bareResourceId', () => {
        expect(bareResourceId('nova:128')).toBe('128');
        expect(bareResourceId('conquest:vellos_dart')).toBe('vellos_dart');
        expect(bareResourceId('128')).toBe('128');
        expect(bareResourceId(128)).toBe('128');
    });

    it('parses numeric suffixes with numericResourceId', () => {
        expect(numericResourceId('nova:128')).toBe(128);
        expect(numericResourceId('42')).toBe(42);
        expect(Number.isNaN(numericResourceId('conquest:foo'))).toBeTrue();
    });

    it('matches namespaced, bare, and numeric ids with sameResourceId', () => {
        expect(sameResourceId('nova:128', '128')).toBeTrue();
        expect(sameResourceId('nova:128', 128)).toBeTrue();
        expect(sameResourceId('nova:128', 'nova:128')).toBeTrue();
        expect(sameResourceId('nova:128', 'nova:129')).toBeFalse();
        expect(sameResourceId(undefined, 'nova:128')).toBeFalse();
        expect(sameResourceId('', 'nova:128')).toBeFalse();
        expect(resourceId(128)).toBe('nova:128');
    });
});

describe('common/hash', () => {
    it('computes deterministic unsigned 32-bit FNV-1a hashes and percent buckets', () => {
        expect(fnv1a32('')).toBe(2166136261);
        expect(fnv1a32('nova:128')).toBe(fnv1a32('nova:128'));
        expect(fnv1a32('nova:128')).not.toBe(fnv1a32('nova:129'));
        const pct = fnv1aPercent('nova:128:100:nova:135');
        expect(pct).toBeGreaterThanOrEqual(0);
        expect(pct).toBeLessThan(100);
    });
});
