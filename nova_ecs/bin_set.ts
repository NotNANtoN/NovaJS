import { DefaultMap } from "./utils";

export class BinSet<T> {
    bits: number[] = [];

    constructor(readonly binSetCollection: BinSetCollection<T>) { }

    add(val: T) {
        this.binSetCollection.add(this, val);
    }

    delete(val: T) {
        this.binSetCollection.delete(this, val);
    }

    toSet(): Set<T> {
        return this.binSetCollection.toSet(this);
    }

    isSubsetOf(other: BinSet<T>) {
        return this.binSetCollection.subset(this, other);
    }
};

// JavaScript treats all numbers as 32 bit integers for bitwise ops.
const BITS_PER_NUMBER = 32;

export class BinSetCollection<T> {
    private bitMap: DefaultMap<T, number>;
    private currentBit = 0;

    constructor() {
        this.bitMap = new DefaultMap(() => this.currentBit++);
    }

    of(s: ReadonlySet<T>): BinSet<T> {
        const binSet = new BinSet(this);
        for (const val of s) {
            binSet.add(val);
        }

        return binSet;
    }

    add(s: BinSet<T>, val: T) {
        const bit = this.bitMap.get(val);
        s.bits[bit >>> 5] |= 1 << (bit & 31);
    }

    delete(s: BinSet<T>, val: T) {
        const bit = this.bitMap.get(val);
        s.bits[bit >>> 5] &= ~(1 << (bit & 31));
    }

    toSet(binSet: BinSet<T>): Set<T> {
        const s = new Set<T>();
        for (const [val, bit] of this.bitMap) {
            if (binSet.bits[bit >>> 5] & (1 << (bit & 31))) {
                s.add(val);
            }
        }
        return s;
    }

    subset(a: BinSet<T>, b: BinSet<T>): boolean {
        if (a.binSetCollection !== b.binSetCollection) {
            throw new Error('Cannot compare BinSetVals across BinSets');
        }

        const aBits = a.bits;
        const bBits = b.bits;
        const len = aBits.length;
        for (let i = 0; i < len; i++) {
            const av = aBits[i] | 0;
            if ((av & (bBits[i] | 0)) !== av) {
                return false;
            }
        }
        return true;
    }
}

export const BinSetC = new BinSetCollection<any>();
