import { decodeMacRoman } from "resource_fork";

/**
 * Reads a null-terminated MacRoman C-string from `data` starting at `offset`,
 * bounded by `maxLength` (defaults to the remainder of `data`).
 */
export function readMacRomanCString(
    data: DataView,
    offset: number,
    maxLength: number = data.byteLength - offset,
): string {
    if (offset >= data.byteLength || maxLength <= 0) {
        return "";
    }
    const end = Math.min(data.byteLength, offset + maxLength);
    let terminator = end;
    for (let i = offset; i < end; i++) {
        if (data.getUint8(i) === 0) {
            terminator = i;
            break;
        }
    }
    if (terminator <= offset) {
        return "";
    }
    return decodeMacRoman(
        new Uint8Array(data.buffer, data.byteOffset + offset, terminator - offset),
    );
}

/**
 * Reads a Classic Mac `STR#` Pascal string list (uint16 count followed by
 * length-prefixed MacRoman strings) from `data`.
 */
export function readMacRomanStringList(data: DataView): string[] {
    const strings: string[] = [];
    if (data.byteLength < 2) {
        return strings;
    }
    const count = data.getUint16(0);
    let offset = 2;
    for (let index = 0; index < count; index++) {
        if (offset >= data.byteLength) {
            break;
        }
        const length = data.getUint8(offset);
        offset++;
        const readableLength = Math.min(length, data.byteLength - offset);
        const bytes = new Uint8Array(
            data.buffer,
            data.byteOffset + offset,
            readableLength,
        );
        strings.push(decodeMacRoman(bytes));
        offset += length;
    }
    return strings;
}
