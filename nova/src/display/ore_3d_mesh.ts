export type OreShapeKind =
    | 'ice_shard'
    | 'ore_nugget'
    | 'alloy_crate'
    | 'fuel_cell'
    | 'crystal_cluster'
    | 'salvage_core';

export interface OreMeshPalette {
    readonly shape: OreShapeKind;
    readonly primaryColor: number;
    readonly secondaryColor: number;
    readonly highlightColor: number;
    readonly shadowColor: number;
    readonly glowColor: number;
    readonly ringColor: number;
}

type Vec3 = readonly [number, number, number];
type FaceColorSlot = 'primary' | 'secondary' | 'highlight' | 'shadow' | 'metal' | 'rock' | 'core';

interface MeshFace {
    readonly indices: readonly number[];
    readonly slot: FaceColorSlot;
    readonly emissive?: number;
    readonly shininess?: number;
    readonly specStrength?: number;
}

interface Ore3DMesh {
    readonly vertices: readonly Vec3[];
    readonly faces: readonly MeshFace[];
    readonly basePitch: number;
    readonly baseRoll: number;
    readonly scale: number;
}

interface MutableMeshBuilder {
    vertices: Vec3[];
    faces: MeshFace[];
}

function addVertex(b: MutableMeshBuilder, x: number, y: number, z: number): number {
    const idx = b.vertices.length;
    b.vertices.push([x, y, z]);
    return idx;
}

/**
 * Adds a polygon face oriented outward relative to `center`. Guarantees
 * outward-facing CCW winding in right-handed coordinates `(x right, y down, z toward camera)`.
 */
function addOutwardFace(
    b: MutableMeshBuilder,
    indices: readonly number[],
    center: Vec3,
    slot: FaceColorSlot,
    opts?: { emissive?: number; shininess?: number; specStrength?: number },
): void {
    if (indices.length < 3) return;
    const v0 = b.vertices[indices[0]!]!;
    const v1 = b.vertices[indices[1]!]!;
    const v2 = b.vertices[indices[2]!]!;
    const e1x = v1[0] - v0[0];
    const e1y = v1[1] - v0[1];
    const e1z = v1[2] - v0[2];
    const e2x = v2[0] - v0[0];
    const e2y = v2[1] - v0[1];
    const e2z = v2[2] - v0[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let i = 0; i < indices.length; i++) {
        const v = b.vertices[indices[i]!]!;
        cx += v[0];
        cy += v[1];
        cz += v[2];
    }
    const inv = 1 / indices.length;
    const outX = cx * inv - center[0];
    const outY = cy * inv - center[1];
    const outZ = cz * inv - center[2];
    const dot = nx * outX + ny * outY + nz * outZ;
    const oriented = dot >= 0 ? [...indices] : [...indices].reverse();
    b.faces.push({
        indices: oriented,
        slot,
        ...(opts?.emissive !== undefined ? { emissive: opts.emissive } : {}),
        ...(opts?.shininess !== undefined ? { shininess: opts.shininess } : {}),
        ...(opts?.specStrength !== undefined ? { specStrength: opts.specStrength } : {}),
    });
}

function addBox(
    b: MutableMeshBuilder,
    cx: number,
    cy: number,
    cz: number,
    hx: number,
    hy: number,
    hz: number,
    slot: FaceColorSlot,
    opts?: {
        topSlot?: FaceColorSlot;
        sideSlot?: FaceColorSlot;
        emissive?: number;
        shininess?: number;
        specStrength?: number;
    },
): void {
    const i000 = addVertex(b, cx - hx, cy - hy, cz - hz);
    const i100 = addVertex(b, cx + hx, cy - hy, cz - hz);
    const i110 = addVertex(b, cx + hx, cy + hy, cz - hz);
    const i010 = addVertex(b, cx - hx, cy + hy, cz - hz);
    const i001 = addVertex(b, cx - hx, cy - hy, cz + hz);
    const i101 = addVertex(b, cx + hx, cy - hy, cz + hz);
    const i111 = addVertex(b, cx + hx, cy + hy, cz + hz);
    const i011 = addVertex(b, cx - hx, cy + hy, cz + hz);
    const center: Vec3 = [cx, cy, cz];
    const topSlot = opts?.topSlot ?? slot;
    const sideSlot = opts?.sideSlot ?? slot;
    addOutwardFace(b, [i001, i101, i111, i011], center, slot, opts); // +z
    addOutwardFace(b, [i100, i000, i010, i110], center, slot, opts); // -z
    addOutwardFace(b, [i000, i100, i101, i001], center, topSlot, opts); // -y (top)
    addOutwardFace(b, [i011, i111, i110, i010], center, topSlot, opts); // +y (bottom)
    addOutwardFace(b, [i101, i100, i110, i111], center, sideSlot, opts); // +x
    addOutwardFace(b, [i000, i001, i011, i010], center, sideSlot, opts); // -x
}

function addPrismSegment(
    b: MutableMeshBuilder,
    sides: number,
    r0: number,
    y0: number,
    r1: number,
    y1: number,
    slot: FaceColorSlot,
    opts?: {
        cap0Slot?: FaceColorSlot;
        cap1Slot?: FaceColorSlot;
        offsetX?: number;
        offsetZ?: number;
        tiltX?: number;
        tiltZ?: number;
        axis?: 'y' | 'x';
        angleOffset?: number;
        emissive?: number;
        shininess?: number;
        specStrength?: number;
    },
): void {
    const ox = opts?.offsetX ?? 0;
    const oz = opts?.offsetZ ?? 0;
    const tiltX = opts?.tiltX ?? 0;
    const tiltZ = opts?.tiltZ ?? 0;
    const axis = opts?.axis ?? 'y';
    const angleOffset = opts?.angleOffset ?? 0;
    const ring0: number[] = [];
    const ring1: number[] = [];

    const transformPt = (r: number, y: number, a: number): Vec3 => {
        const lx = Math.cos(a) * r;
        const lz = Math.sin(a) * r;
        if (axis === 'x') {
            return [y + ox, lx, lz + oz];
        }
        // Apply simple shear/tilt for angled crystal spires
        return [
            lx + ox + y * tiltX,
            y,
            lz + oz + y * tiltZ,
        ];
    };

    for (let i = 0; i < sides; i++) {
        const a = angleOffset + (i / sides) * Math.PI * 2;
        const p0 = transformPt(r0, y0, a);
        const p1 = transformPt(r1, y1, a);
        ring0.push(addVertex(b, p0[0], p0[1], p0[2]));
        ring1.push(addVertex(b, p1[0], p1[1], p1[2]));
    }

    const midY = (y0 + y1) * 0.5;
    const center: Vec3 = axis === 'x'
        ? [midY + ox, 0, oz]
        : [ox + midY * tiltX, midY, oz + midY * tiltZ];

    for (let i = 0; i < sides; i++) {
        const next = (i + 1) % sides;
        addOutwardFace(b, [ring0[i]!, ring0[next]!, ring1[next]!, ring1[i]!], center, slot, opts);
    }

    if (opts?.cap0Slot) {
        addOutwardFace(b, ring0, center, opts.cap0Slot, opts);
    }
    if (opts?.cap1Slot) {
        addOutwardFace(b, ring1, center, opts.cap1Slot, opts);
    }
}

function addCrystalSpire(
    b: MutableMeshBuilder,
    opts: {
        baseX: number;
        baseY: number;
        baseZ: number;
        height: number;
        radius: number;
        tiltX: number;
        tiltZ: number;
        sides?: number;
        slot: FaceColorSlot;
        tipSlot: FaceColorSlot;
    },
): void {
    const sides = opts.sides ?? 6;
    const shaftH = opts.height * 0.68;
    const baseRing: number[] = [];
    const shoulderRing: number[] = [];

    for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2 + 0.25;
        const cos = Math.cos(a);
        const sin = Math.sin(a);
        baseRing.push(addVertex(
            b,
            opts.baseX + cos * opts.radius,
            opts.baseY,
            opts.baseZ + sin * opts.radius,
        ));
        shoulderRing.push(addVertex(
            b,
            opts.baseX + cos * (opts.radius * 0.82) + shaftH * opts.tiltX,
            opts.baseY - shaftH,
            opts.baseZ + sin * (opts.radius * 0.82) + shaftH * opts.tiltZ,
        ));
    }
    const tip = addVertex(
        b,
        opts.baseX + opts.height * opts.tiltX,
        opts.baseY - opts.height,
        opts.baseZ + opts.height * opts.tiltZ,
    );

    const center: Vec3 = [
        opts.baseX + shaftH * 0.5 * opts.tiltX,
        opts.baseY - shaftH * 0.5,
        opts.baseZ + shaftH * 0.5 * opts.tiltZ,
    ];
    for (let i = 0; i < sides; i++) {
        const next = (i + 1) % sides;
        addOutwardFace(
            b,
            [baseRing[i]!, baseRing[next]!, shoulderRing[next]!, shoulderRing[i]!],
            center,
            opts.slot,
            { shininess: 26, specStrength: 0.72, emissive: 0.14 },
        );
        addOutwardFace(
            b,
            [shoulderRing[i]!, shoulderRing[next]!, tip],
            center,
            opts.tipSlot,
            { shininess: 32, specStrength: 0.85, emissive: 0.2 },
        );
    }
    addOutwardFace(b, baseRing, center, 'secondary', { shininess: 14, specStrength: 0.3 });
}

function addIcosahedron(
    b: MutableMeshBuilder,
    radius: number,
    slot: FaceColorSlot,
    opts?: {
        perturb?: (idx: number) => number;
        veinSlot?: FaceColorSlot;
        emissive?: number;
        shininess?: number;
        specStrength?: number;
    },
): void {
    const t = (1 + Math.sqrt(5)) / 2;
    const raw: Vec3[] = [
        [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
        [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
        [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
    ];
    const startIdx = b.vertices.length;
    for (let i = 0; i < raw.length; i++) {
        const [x, y, z] = raw[i]!;
        const len = Math.hypot(x, y, z);
        const r = radius * (opts?.perturb ? opts.perturb(i) : 1);
        addVertex(b, (x / len) * r, (y / len) * r, (z / len) * r);
    }
    const tris: readonly (readonly [number, number, number])[] = [
        [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
        [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
        [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
        [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
    ];
    const center: Vec3 = [0, 0, 0];
    for (let i = 0; i < tris.length; i++) {
        const [a, c, d] = tris[i]!;
        const faceSlot = opts?.veinSlot && (i % 5 === 1 || i % 7 === 0) ? opts.veinSlot : slot;
        addOutwardFace(
            b,
            [startIdx + a, startIdx + c, startIdx + d],
            center,
            faceSlot,
            opts,
        );
    }
}

function buildIceShardMesh(): Ore3DMesh {
    const b: MutableMeshBuilder = { vertices: [], faces: [] };
    const sides = 6;
    const upperRing: number[] = [];
    const lowerRing: number[] = [];
    for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2;
        const radialMod = i % 2 === 0 ? 1.0 : 0.84;
        upperRing.push(addVertex(b, Math.cos(a) * 0.52 * radialMod, -0.34, Math.sin(a) * 0.44 * radialMod));
        lowerRing.push(addVertex(b, Math.cos(a + 0.14) * 0.44 * radialMod, 0.36, Math.sin(a + 0.14) * 0.38 * radialMod));
    }
    const topApex = addVertex(b, 0.05, -0.96, -0.04);
    const botApex = addVertex(b, -0.06, 0.94, 0.05);
    const center: Vec3 = [0, 0, 0];

    for (let i = 0; i < sides; i++) {
        const next = (i + 1) % sides;
        addOutwardFace(b, [upperRing[i]!, upperRing[next]!, topApex], center, 'highlight', {
            shininess: 36, specStrength: 0.9, emissive: 0.16,
        });
        addOutwardFace(b, [upperRing[i]!, upperRing[next]!, lowerRing[next]!, lowerRing[i]!], center, i % 2 === 0 ? 'primary' : 'secondary', {
            shininess: 28, specStrength: 0.78, emissive: 0.1,
        });
        addOutwardFace(b, [lowerRing[i]!, lowerRing[next]!, botApex], center, 'secondary', {
            shininess: 24, specStrength: 0.65, emissive: 0.06,
        });
    }

    return { vertices: b.vertices, faces: b.faces, basePitch: 0.34, baseRoll: 0.28, scale: 0.92 };
}

function buildOreNuggetMesh(): Ore3DMesh {
    const b: MutableMeshBuilder = { vertices: [], faces: [] };
    const factors = [1.08, 0.82, 0.96, 1.12, 0.78, 1.04, 0.86, 1.02, 0.90, 1.10, 0.80, 0.95];
    addIcosahedron(b, 0.84, 'primary', {
        perturb: i => factors[i % factors.length]!,
        veinSlot: 'highlight',
        shininess: 18,
        specStrength: 0.55,
        emissive: 0.04,
    });
    return { vertices: b.vertices, faces: b.faces, basePitch: 0.42, baseRoll: -0.24, scale: 0.92 };
}

function buildAlloyCrateMesh(): Ore3DMesh {
    const b: MutableMeshBuilder = { vertices: [], faces: [] };
    // Main armored cargo body
    addBox(b, 0, 0, 0, 0.76, 0.54, 0.54, 'primary', {
        topSlot: 'highlight',
        sideSlot: 'secondary',
        shininess: 22,
        specStrength: 0.65,
        emissive: 0.05,
    });
    // Two raised forged metallic strapping bands around the crate
    for (const bx of [-0.36, 0.36]) {
        addBox(b, bx, 0, 0, 0.12, 0.59, 0.59, 'metal', {
            shininess: 32,
            specStrength: 0.82,
            emissive: 0.06,
        });
    }
    return { vertices: b.vertices, faces: b.faces, basePitch: 0.46, baseRoll: -0.22, scale: 0.86 };
}

function buildFuelCellMesh(): Ore3DMesh {
    const b: MutableMeshBuilder = { vertices: [], faces: [] };
    const sides = 10;
    // Pressurized glowing central isotope core chamber
    addPrismSegment(b, sides, 0.42, -0.40, 0.42, 0.40, 'core', {
        axis: 'x',
        emissive: 0.38,
        shininess: 36,
        specStrength: 0.85,
    });
    // Two raised steel collar rings flanking the glass chamber
    addPrismSegment(b, sides, 0.49, -0.56, 0.49, -0.38, 'metal', {
        axis: 'x',
        cap0Slot: 'metal',
        cap1Slot: 'metal',
        shininess: 34,
        specStrength: 0.82,
    });
    addPrismSegment(b, sides, 0.49, 0.38, 0.49, 0.56, 'metal', {
        axis: 'x',
        cap0Slot: 'metal',
        cap1Slot: 'metal',
        shininess: 34,
        specStrength: 0.82,
    });
    // Tapered metallic end-cap domes
    addPrismSegment(b, sides, 0.28, -0.84, 0.46, -0.56, 'secondary', {
        axis: 'x',
        cap0Slot: 'metal',
        shininess: 28,
        specStrength: 0.72,
    });
    addPrismSegment(b, sides, 0.46, 0.56, 0.28, 0.84, 'secondary', {
        axis: 'x',
        cap1Slot: 'metal',
        shininess: 28,
        specStrength: 0.72,
    });
    return { vertices: b.vertices, faces: b.faces, basePitch: 0.38, baseRoll: -0.34, scale: 0.90 };
}

function buildCrystalClusterMesh(): Ore3DMesh {
    const b: MutableMeshBuilder = { vertices: [], faces: [] };
    // Dark faceted rocky mineral matrix grounding the cluster
    addPrismSegment(b, 7, 0.64, 0.42, 0.46, 0.74, 'rock', {
        cap0Slot: 'rock',
        cap1Slot: 'rock',
        shininess: 8,
        specStrength: 0.22,
    });
    // Tall central hexagonal crystal spire
    addCrystalSpire(b, {
        baseX: 0,
        baseY: 0.44,
        baseZ: 0,
        height: 1.32,
        radius: 0.27,
        tiltX: 0.04,
        tiltZ: -0.05,
        sides: 6,
        slot: 'primary',
        tipSlot: 'highlight',
    });
    // Angled right side crystal spire
    addCrystalSpire(b, {
        baseX: 0.24,
        baseY: 0.44,
        baseZ: 0.14,
        height: 0.96,
        radius: 0.20,
        tiltX: 0.36,
        tiltZ: 0.18,
        sides: 5,
        slot: 'primary',
        tipSlot: 'highlight',
    });
    // Angled left-back crystal spire
    addCrystalSpire(b, {
        baseX: -0.24,
        baseY: 0.46,
        baseZ: -0.14,
        height: 0.82,
        radius: 0.18,
        tiltX: -0.34,
        tiltZ: -0.24,
        sides: 5,
        slot: 'secondary',
        tipSlot: 'primary',
    });
    return { vertices: b.vertices, faces: b.faces, basePitch: 0.30, baseRoll: 0.12, scale: 0.86 };
}

function buildSalvageCoreMesh(): Ore3DMesh {
    const b: MutableMeshBuilder = { vertices: [], faces: [] };
    // Outer beveled octagonal gunmetal armor housing
    addPrismSegment(b, 8, 0.76, -0.34, 0.88, -0.18, 'metal', {
        cap0Slot: 'primary',
        angleOffset: Math.PI / 8,
        shininess: 30,
        specStrength: 0.80,
    });
    addPrismSegment(b, 8, 0.88, -0.18, 0.88, 0.18, 'secondary', {
        angleOffset: Math.PI / 8,
        shininess: 24,
        specStrength: 0.65,
    });
    addPrismSegment(b, 8, 0.88, 0.18, 0.76, 0.34, 'metal', {
        cap1Slot: 'primary',
        angleOffset: Math.PI / 8,
        shininess: 30,
        specStrength: 0.80,
    });
    // Central glowing gilded reactor sphere protruding slightly from both poles
    addIcosahedron(b, 0.56, 'core', {
        emissive: 0.48,
        shininess: 40,
        specStrength: 0.95,
    });
    return { vertices: b.vertices, faces: b.faces, basePitch: 0.52, baseRoll: 0.22, scale: 0.88 };
}

const MESH_CACHE = new Map<OreShapeKind, Ore3DMesh>();

export function getOre3DMesh(shape: OreShapeKind): Ore3DMesh {
    let mesh = MESH_CACHE.get(shape);
    if (!mesh) {
        switch (shape) {
            case 'ice_shard': mesh = buildIceShardMesh(); break;
            case 'ore_nugget': mesh = buildOreNuggetMesh(); break;
            case 'alloy_crate': mesh = buildAlloyCrateMesh(); break;
            case 'fuel_cell': mesh = buildFuelCellMesh(); break;
            case 'crystal_cluster': mesh = buildCrystalClusterMesh(); break;
            case 'salvage_core': mesh = buildSalvageCoreMesh(); break;
        }
        MESH_CACHE.set(shape, mesh);
    }
    return mesh;
}

function rgbFromHex(hex: number): readonly [number, number, number] {
    return [(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff];
}

function slotBaseColor(slot: FaceColorSlot, palette: OreMeshPalette): number {
    switch (slot) {
        case 'primary': return palette.primaryColor;
        case 'secondary': return palette.secondaryColor;
        case 'highlight': return palette.highlightColor;
        case 'shadow': return palette.shadowColor;
        case 'metal': return 0xb9c7d6;
        case 'rock': return 0x4b5563;
        case 'core': return palette.primaryColor;
    }
}

// Normalized fixed directional key light (top-left-front) + cool rim fill (bottom-right)
const KEY_LEN = Math.hypot(-0.52, -0.62, 0.82);
const KEY_X = -0.52 / KEY_LEN;
const KEY_Y = -0.62 / KEY_LEN;
const KEY_Z = 0.82 / KEY_LEN;

const RIM_LEN = Math.hypot(0.65, 0.52, 0.34);
const RIM_X = 0.65 / RIM_LEN;
const RIM_Y = 0.52 / RIM_LEN;
const RIM_Z = 0.34 / RIM_LEN;

// Half-vector between key light and camera view vector (0, 0, 1)
const HALF_LEN = Math.hypot(KEY_X, KEY_Y, KEY_Z + 1);
const HALF_X = KEY_X / HALF_LEN;
const HALF_Y = KEY_Y / HALF_LEN;
const HALF_Z = (KEY_Z + 1) / HALF_LEN;

interface ProjectedFace {
    readonly pts: readonly (readonly [number, number])[];
    readonly avgZ: number;
    readonly fillCss: string;
    readonly strokeCss: string;
}

/**
 * Projects and shades a true 3D tumbling collectible mesh onto a 2D canvas at
 * any target resolution (`size` x `size`), with perspective projection, back-face
 * culling, painter's depth sorting, Lambertian + rim lighting, and Blinn-Phong
 * specular facet glints.
 */
export function renderOre3DToCanvas(
    ctx: CanvasRenderingContext2D,
    size: number,
    palette: OreMeshPalette,
    yaw: number,
    pitchOffset = 0,
    rollOffset = 0,
): void {
    const mesh = getOre3DMesh(palette.shape);
    const pitch = mesh.basePitch + pitchOffset;
    const roll = mesh.baseRoll + rollOffset;

    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cx = Math.cos(pitch);
    const sx = Math.sin(pitch);
    const cz = Math.cos(roll);
    const sz = Math.sin(roll);

    const half = size * 0.5;
    const fov = 3.1;
    const camZ = 3.6;
    const scalePx = half * mesh.scale * 0.92;

    const verts = mesh.vertices;
    const rx = new Float32Array(verts.length);
    const ry = new Float32Array(verts.length);
    const rz = new Float32Array(verts.length);
    const px = new Float32Array(verts.length);
    const py = new Float32Array(verts.length);

    for (let i = 0; i < verts.length; i++) {
        const [vx, vy, vz] = verts[i]!;
        // 1. Yaw around Y axis
        const x1 = vx * cy + vz * sy;
        const z1 = -vx * sy + vz * cy;
        const y1 = vy;
        // 2. Pitch around X axis
        const y2 = y1 * cx - z1 * sx;
        const z2 = y1 * sx + z1 * cx;
        const x2 = x1;
        // 3. Roll around Z axis
        const x3 = x2 * cz - y2 * sz;
        const y3 = x2 * sz + y2 * cz;
        const z3 = z2;

        rx[i] = x3;
        ry[i] = y3;
        rz[i] = z3;

        const persp = fov / (camZ - z3);
        px[i] = half + x3 * persp * scalePx;
        py[i] = half + y3 * persp * scalePx;
    }

    const [hiR, hiG, hiB] = rgbFromHex(palette.highlightColor);
    const [shR, shG, shB] = rgbFromHex(palette.shadowColor);
    const drawn: ProjectedFace[] = [];

    for (let f = 0; f < mesh.faces.length; f++) {
        const face = mesh.faces[f]!;
        const idx = face.indices;
        const i0 = idx[0]!;
        const i1 = idx[1]!;
        const i2 = idx[2]!;

        // 3D outward face normal in view space
        const e1x = rx[i1]! - rx[i0]!;
        const e1y = ry[i1]! - ry[i0]!;
        const e1z = rz[i1]! - rz[i0]!;
        const e2x = rx[i2]! - rx[i0]!;
        const e2y = ry[i2]! - ry[i0]!;
        const e2z = rz[i2]! - rz[i0]!;
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen < 1e-6) continue;
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;

        // Perspective-correct view vector from face centroid to camera `(0, 0, camZ)`
        let avgX = 0;
        let avgY = 0;
        let avgZ = 0;
        const pts: [number, number][] = [];
        for (let k = 0; k < idx.length; k++) {
            const vi = idx[k]!;
            avgX += rx[vi]!;
            avgY += ry[vi]!;
            avgZ += rz[vi]!;
            pts.push([px[vi]!, py[vi]!]);
        }
        const invN = 1 / idx.length;
        avgX *= invN;
        avgY *= invN;
        avgZ *= invN;

        const viewDot = nx * (-avgX) + ny * (-avgY) + nz * (camZ - avgZ);
        if (viewDot <= 0) continue;

        const diffKey = Math.max(0, nx * KEY_X + ny * KEY_Y + nz * KEY_Z);
        const diffRim = Math.max(0, nx * RIM_X + ny * RIM_Y + nz * RIM_Z);
        const halfDot = Math.max(0, nx * HALF_X + ny * HALF_Y + nz * HALF_Z);
        const spec = Math.pow(halfDot, face.shininess ?? 24) * (face.specStrength ?? 0.6);
        const emissive = face.emissive ?? 0.05;

        const [baseR, baseG, baseB] = rgbFromHex(slotBaseColor(face.slot, palette));
        const shade = Math.min(1.28, 0.24 + emissive + diffKey * 0.78 + diffRim * 0.22);

        // Blend shadow tint in dark areas and bright highlight tint on specular peaks
        const shadowMix = Math.max(0, 0.42 - diffKey * 0.42) * (1 - emissive);
        const r = Math.min(255, Math.max(0, Math.round(
            (baseR * (1 - shadowMix) + shR * shadowMix) * shade + (hiR * 0.55 + 255 * 0.45) * spec,
        )));
        const g = Math.min(255, Math.max(0, Math.round(
            (baseG * (1 - shadowMix) + shG * shadowMix) * shade + (hiG * 0.55 + 255 * 0.45) * spec,
        )));
        const bl = Math.min(255, Math.max(0, Math.round(
            (baseB * (1 - shadowMix) + shB * shadowMix) * shade + (hiB * 0.55 + 255 * 0.45) * spec,
        )));

        const edgeAlpha = size >= 100 ? 0.58 : 0.72;
        drawn.push({
            pts,
            avgZ,
            fillCss: `rgb(${r},${g},${bl})`,
            strokeCss: `rgba(${Math.round(shR * 0.45)},${Math.round(shG * 0.45)},${Math.round(shB * 0.45)},${edgeAlpha})`,
        });
    }

    // Painter's depth sort: draw back faces first, closest faces last
    drawn.sort((a, b) => a.avgZ - b.avgZ);

    ctx.clearRect(0, 0, size, size);
    const strokeWidth = Math.max(0.8, size / 56);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (let i = 0; i < drawn.length; i++) {
        const face = drawn[i]!;
        ctx.beginPath();
        ctx.moveTo(face.pts[0]![0], face.pts[0]![1]);
        for (let k = 1; k < face.pts.length; k++) {
            ctx.lineTo(face.pts[k]![0], face.pts[k]![1]);
        }
        ctx.closePath();
        ctx.fillStyle = face.fillCss;
        ctx.fill();
        ctx.strokeStyle = face.strokeCss;
        ctx.lineWidth = strokeWidth;
        ctx.stroke();
    }
}
