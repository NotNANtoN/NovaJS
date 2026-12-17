import { bufferToArrayBuffer, isRez, readResourceFork, readRez, ResourceMap } from "resource_fork";
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fixturePath } from "../test/fixture_path";


function testResourceFork(getResources: () => Promise<ResourceMap>) {
    describe('reading resource fork data', () => {
        let resources: ResourceMap
        beforeEach(async () => {
            resources = await getResources();
        });

        it('gets the types of resources', () => {
            expect(resources.hasOwnProperty('wëap')).toBeTrue();
        });

        it('stores resources in plain objects rather than sparse arrays', () => {
            expect(Array.isArray(resources['wëap'])).toBeFalse();
        });

        it('gets the names of resources', () => {
            expect(resources['wëap'][128].name).toEqual('blaster');;
        });

        it("gets data from resources", () => {
            const data = 'ff ff 00 1e 00 ea 00 7b ff ff 00 01 ff ff ff ff 00 00 ff ff 01 59 ff ff 00 00 00 00 00 00 00 00 ff ff 00 00 ff ff ff ff ff ff ff ff 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 ff ff 00 00 00 00 ff ff 00 00 00 00 ff ff ff ff ff ff 00 00 00 00 00 00 ff ff ff ff ff ff 00 00 00 00 00 00 00 00 00 00 00 00 00 00 ff ff 00 00 ff ff 00 00 00 00 ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff';
            expect(resources['wëap'][128].hexString).toEqual(data);
        });
    });
}

describe("resourceFork", function() {
    describe("readResourceFork", () => {
        describe("reading .ndat", () => {
            testResourceFork(() => {
                // pretend data fork is resource fork for compatability with other OSes
                const dataPath = fixturePath('resource_fork/test.ndat');
                return readResourceFork(dataPath, false);
            });
        })
        describe("reading .rez", () => {
            testResourceFork(() => {
                const dataPath = fixturePath('resource_fork/test.rez');
                return readResourceFork(dataPath, false);
            });
        });

        it("throws an Error instance for an invalid resource fork file", async () => {
            const tmpFile = path.join(os.tmpdir(), `novajs-invalid-rf-${process.pid}-${Date.now()}.ndat`);
            const invalid = Buffer.alloc(64, 0);
            // Header claims o_data=256, o_map=16, l_data=0, l_map=0, while bytes at o_map (16..31) are all 0.
            invalid.writeUInt32BE(256, 0);
            invalid.writeUInt32BE(16, 4);
            await fs.promises.writeFile(tmpFile, invalid);
            try {
                let caught: unknown;
                try {
                    await readResourceFork(tmpFile, false);
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(Error);
                expect((caught as Error).message).toEqual("Not a valid resourceFork file");
            } finally {
                await fs.promises.unlink(tmpFile).catch(() => {});
            }
        });

        it("slices pooled Buffer slices using byteOffset and byteLength", async () => {
            const rezPath = fixturePath('resource_fork/test.rez');
            const raw = await fs.promises.readFile(rezPath);

            // Simulate Node's Buffer pool: file bytes sit at a non-zero offset inside a larger slab
            // with non-zero prefix and suffix garbage.
            const prefixLen = 64;
            const suffixLen = 64;
            const slab = Buffer.alloc(prefixLen + raw.byteLength + suffixLen, 0xaa);
            raw.copy(slab, prefixLen);
            const pooledSlice = slab.subarray(prefixLen, prefixLen + raw.byteLength);
            expect(pooledSlice.byteOffset).toBe(prefixLen);
            expect(pooledSlice.buffer.byteLength).toBeGreaterThan(raw.byteLength);

            const sliced = bufferToArrayBuffer(pooledSlice);
            expect(sliced.byteLength).toBe(raw.byteLength);
            const parsedFromSlice = readRez(new DataView(sliced));
            expect(parsedFromSlice['wëap'][128].name).toEqual('blaster');

            const resources = await readResourceFork(rezPath, false);
            expect(resources['wëap'][128].data.buffer.byteLength).toBe(raw.byteLength);
        });
    });

    describe("isRez", () => {
        it("returns true for rez files", async () => {
            const rezPath = fixturePath('resource_fork/test.rez');
            const rezFile = await fs.promises.readFile(rezPath);
            const rezView = new DataView(rezFile.buffer, rezFile.byteOffset, rezFile.byteLength);
            expect(isRez(rezView)).toBeTrue();
        });

        it("returns false for other files", async () => {
            const filePath = fixturePath('resource_fork/test.ndat');
            const file = await fs.promises.readFile(filePath);
            const dataView = new DataView(file.buffer, file.byteOffset, file.byteLength);
            expect(isRez(dataView)).toBeFalse();
        });
    });

    describe('readRez', () => {
        testResourceFork(async () => {
            const rezPath = fixturePath('resource_fork/test.rez');
            const rezFile = await fs.promises.readFile(rezPath);
            const rezView = new DataView(rezFile.buffer, rezFile.byteOffset, rezFile.byteLength);
            return readRez(rezView);
        });

        it('rejects a rez buffer with an invalid header even when version is 1', () => {
            const buf = new ArrayBuffer(32);
            const view = new DataView(buf);
            // Header 'XXXX', version = 1 (little-endian)
            view.setUint8(0, 'X'.charCodeAt(0));
            view.setUint8(1, 'X'.charCodeAt(0));
            view.setUint8(2, 'X'.charCodeAt(0));
            view.setUint8(3, 'X'.charCodeAt(0));
            view.setUint32(4, 1, true);
            expect(() => readRez(view)).toThrowError('Invalid rez format');
        });

        it('rejects a rez buffer with an invalid version even when header is BRGR', () => {
            const buf = new ArrayBuffer(32);
            const view = new DataView(buf);
            // Header 'BRGR', version = 2 (little-endian)
            view.setUint8(0, 'B'.charCodeAt(0));
            view.setUint8(1, 'R'.charCodeAt(0));
            view.setUint8(2, 'G'.charCodeAt(0));
            view.setUint8(3, 'R'.charCodeAt(0));
            view.setUint32(4, 2, true);
            expect(() => readRez(view)).toThrowError('Invalid rez format');
        });
    });
});
