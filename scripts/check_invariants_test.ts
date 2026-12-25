import 'jasmine';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    checkBrowserImportBoundary,
    checkMacIntoshTextDecoder,
    checkNoImmer,
    checkNumericDebugIds,
    checkServerImportBoundary,
    checkSingletonStepSystems,
    checkTsSuppressions,
    Violation,
} from './check_invariants';

function makeTempTree(): string {
    return mkdtempSync(path.join(tmpdir(), 'novajs-invariants-'));
}

function writeFixture(root: string, relPath: string, content: string): string {
    const full = path.join(root, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    return full;
}

describe('check_invariants', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = makeTempTree();
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    describe('ecs-singleton-step-system', () => {
        it('catches StepEvent System/AsyncSystem/Provide/ProvideAsync without entity filter', () => {
            const defs = writeFixture(tempDir, 'nova/src/defs.ts', `
                export const FooResource = new Resource('Foo');
                export const CompA = new Component('A');
                export const CompB = new Component('B');
                export const CustomEvent = new EcsEvent('Custom');
            `);
            const bad = writeFixture(tempDir, 'nova/src/bad.ts', `
                import { FooResource, CompA, CustomEvent } from './defs';
                const STEP_EVENTS = [StepEvent] as const;
                const MIXED_FIRST = [FooResource, CompA] as const;

                const s1 = new System({
                    name: 'NoFilter',
                    args: [FooResource, Entities, Optional(CompA), Without(CompA)] as const,
                    step() {},
                });
                const s2 = new System({
                    name: 'UndefinedEvents',
                    events: undefined,
                    args: [FooResource] as const,
                    step() {},
                });
                const s3 = new System({
                    name: 'AliasedStepEvent',
                    events: STEP_EVENTS,
                    args: [FooResource] as const,
                    step() {},
                });
                const s4 = new AsyncSystem({
                    name: 'AsyncNoFilter',
                    args: [FooResource] as const,
                    async step() {},
                });
                const s5 = new System({
                    name: 'BadFirstAvailableMixed',
                    args: [FirstAvailable(MIXED_FIRST)] as const,
                    step() {},
                });
                const s6 = new System({
                    name: 'BadFirstAvailableEmpty',
                    args: [FirstAvailable([])] as const,
                    step() {},
                });
                const s7 = new System({
                    name: 'BadFirstAvailableSpread',
                    args: [FirstAvailable([...MIXED_FIRST])] as const,
                    step() {},
                });
                const p1 = Provide({
                    name: 'BadProvide',
                    provided: CompA,
                    args: [FooResource] as const,
                    factory() { return 1; },
                });
                const p2 = ProvideAsync({
                    name: 'BadProvideAsync',
                    provided: CompA,
                    args: [FooResource] as const,
                    async factory() { return 1; },
                });
                void [s1, s2, s3, s4, s5, s6, s7, p1, p2, CustomEvent];
            `);

            const violations: Violation[] = [];
            checkSingletonStepSystems([defs, bad], violations, {
                root: tempDir,
                provideAllowlist: new Set(),
            });

            expect(violations.map(v => v.message)).toEqual([
                jasmine.stringContaining('"NoFilter"'),
                jasmine.stringContaining('"UndefinedEvents"'),
                jasmine.stringContaining('"AliasedStepEvent"'),
                jasmine.stringContaining('"AsyncNoFilter"'),
                jasmine.stringContaining('"BadFirstAvailableMixed"'),
                jasmine.stringContaining('"BadFirstAvailableEmpty"'),
                jasmine.stringContaining('"BadFirstAvailableSpread"'),
                jasmine.stringContaining('"BadProvide"'),
                jasmine.stringContaining('"BadProvideAsync"'),
            ]);
        });

        it('allows SingletonComponent, component filters, pure-component FirstAvailable, and event-only systems', () => {
            const defs = writeFixture(tempDir, 'nova/src/defs.ts', `
                export const FooResource = new Resource('Foo');
                export const CompA = new Component('A');
                export const CompB = new Component('B');
                export const CustomEvent = new EcsEvent('Custom');
            `);
            const good = writeFixture(tempDir, 'nova/src/good.ts', `
                import { FooResource, CompA, CompB, CustomEvent } from './defs';
                const ONLY_CUSTOM = [CustomEvent] as const;
                const BOTH_COMPS = [CompA, CompB] as const;

                const s1 = new System({
                    name: 'SingletonOk',
                    args: [SingletonComponent, FooResource] as const,
                    step() {},
                });
                const s2 = new System({
                    name: 'ComponentOk',
                    args: [CompA, FooResource] as const,
                    step() {},
                });
                const s3 = new System({
                    name: 'EventOnlyOk',
                    events: ONLY_CUSTOM,
                    args: [FooResource] as const,
                    step() {},
                });
                const s4 = new System({
                    name: 'FirstAvailableComponentsOk',
                    args: [FirstAvailable(BOTH_COMPS)] as const,
                    step() {},
                });
                const p1 = Provide({
                    name: 'GoodProvide',
                    provided: CompB,
                    args: [CompA, FooResource] as const,
                    factory() { return 1; },
                });
                const p2 = Provide({
                    name: 'AllowedGlobalProvide',
                    provided: CompA,
                    args: [FooResource] as const,
                    factory() { return 1; },
                });
                void [s1, s2, s3, s4, p1, p2];
            `);

            const violations: Violation[] = [];
            checkSingletonStepSystems([defs, good], violations, {
                root: tempDir,
                provideAllowlist: new Set(['nova/src/good.ts:AllowedGlobalProvide']),
            });

            expect(violations).toEqual([]);
        });
    });

    describe('server-import-boundary', () => {
        it('catches direct, dynamic, require, and transitive imports from nova/server.ts and nova/src/server/', () => {
            const serverEntry = writeFixture(tempDir, 'nova/server.ts', `
                import { helper } from './src/nova_plugin/helper';
                const sound = require('@pixi/sound');
                void [helper, sound];
            `);
            const serverMod = writeFixture(tempDir, 'nova/src/server/route.ts', `
                import * as PIXI from 'pixi.js';
                export async function load() {
                    return import('../client/ui');
                }
                void PIXI;
            `);
            const sharedHelper = writeFixture(tempDir, 'nova/src/nova_plugin/helper.ts', `
                import type { Dialog } from '../spaceport/dialog';
                import { bad } from '../display/renderer';
                export const helper: Dialog | undefined = bad as unknown as Dialog;
            `);
            writeFixture(tempDir, 'nova/src/display/renderer.ts', 'export const bad = 1;');
            writeFixture(tempDir, 'nova/src/spaceport/dialog.ts', 'export interface Dialog { ok: boolean; }');

            const violations: Violation[] = [];
            checkServerImportBoundary([serverEntry, serverMod, sharedHelper], violations, {
                root: tempDir,
                allowlist: new Map(),
            });

            const specs = violations.map(v => `${v.file}:${v.message}`);
            expect(specs.some(s => s.includes('nova/server.ts') && s.includes('@pixi/sound'))).toBeTrue();
            expect(specs.some(s => s.includes('nova/src/server/route.ts') && s.includes('pixi.js'))).toBeTrue();
            expect(specs.some(s => s.includes('nova/src/server/route.ts') && s.includes('../client/ui'))).toBeTrue();
            expect(specs.some(s => s.includes('nova/src/nova_plugin/helper.ts') && s.includes('../display/renderer'))).toBeTrue();
            // Erased type-only import on a transitive shared file is allowed.
            expect(specs.some(s => s.includes('../spaceport/dialog'))).toBeFalse();
        });

        it('passes clean server graphs and respects explicit allowlist entries', () => {
            const serverEntry = writeFixture(tempDir, 'nova/server.ts', `
                import { clean } from './src/nova_plugin/clean';
                void clean;
            `);
            const clean = writeFixture(tempDir, 'nova/src/nova_plugin/clean.ts', `
                import { legacy } from '../spaceport/availability';
                export const clean = legacy;
            `);

            const violations: Violation[] = [];
            checkServerImportBoundary([serverEntry, clean], violations, {
                root: tempDir,
                allowlist: new Map([
                    ['nova/src/nova_plugin/clean.ts', new Set(['../spaceport/availability'])],
                ]),
            });

            expect(violations).toEqual([]);
        });

        it('resolves TypeScript ESM .js/.mjs/.cjs imports to .ts/.tsx files across server boundaries', () => {
            const serverEntry = writeFixture(tempDir, 'nova/server.ts', `
                import { a } from './src/nova_plugin/esm_helper.js';
                import { b } from './src/nova_plugin/mjs_helper.mjs';
                import { c } from './src/nova_plugin/cjs_helper.cjs';
                void [a, b, c];
            `);
            const esmHelper = writeFixture(tempDir, 'nova/src/nova_plugin/esm_helper.ts', `
                import { view } from '../client/widget.js';
                export const a = view;
            `);
            const mjsHelper = writeFixture(tempDir, 'nova/src/nova_plugin/mjs_helper.ts', `
                import * as PIXI from 'pixi.js';
                export const b = PIXI;
            `);
            const cjsHelper = writeFixture(tempDir, 'nova/src/nova_plugin/cjs_helper.tsx', `
                import { bad } from '../display/overlay.js';
                export const c = bad;
            `);
            writeFixture(tempDir, 'nova/src/client/widget.tsx', 'export const view = 1;');
            writeFixture(tempDir, 'nova/src/display/overlay.ts', 'export const bad = 2;');

            const violations: Violation[] = [];
            checkServerImportBoundary([serverEntry, esmHelper, mjsHelper, cjsHelper], violations, {
                root: tempDir,
                allowlist: new Map(),
            });

            const specs = violations.map(v => `${v.file}:${v.message}`);
            expect(specs.some(s => s.includes('nova/src/nova_plugin/esm_helper.ts') && s.includes('../client/widget.js'))).toBeTrue();
            expect(specs.some(s => s.includes('nova/src/nova_plugin/mjs_helper.ts') && s.includes('pixi.js'))).toBeTrue();
            expect(specs.some(s => s.includes('nova/src/nova_plugin/cjs_helper.tsx') && s.includes('../display/overlay.js'))).toBeTrue();
        });
    });

    describe('browser-import-boundary', () => {
        it('catches direct and transitive imports of server-only AI and RL weight modules from browser roots', () => {
            const clientSystem = writeFixture(tempDir, 'nova/src/nova_plugin/client_system_plugin.ts', `
                import { BayFighterAIPlugin } from './npc_fighter_ai';
                import { helper } from './shared_helper';
                void [BayFighterAIPlugin, helper];
            `);
            const sharedHelper = writeFixture(tempDir, 'nova/src/nova_plugin/shared_helper.ts', `
                import { makeNpc } from './npc_plugin';
                export const helper = makeNpc;
            `);
            const displayMod = writeFixture(tempDir, 'nova/src/display/hud.ts', `
                import { evalDogfightPolicy } from '../nova_plugin/conquest/dogfight_mlp';
                export const hud = evalDogfightPolicy;
            `);
            const spaceportMod = writeFixture(tempDir, 'nova/src/spaceport/bar.ts', `
                import { evalMiner } from '../nova_plugin/conquest/miner_mlp';
                export const bar = evalMiner;
            `);
            const browserEntry = writeFixture(tempDir, 'nova/src/browser.ts', `
                import { evalMacro } from './nova_plugin/conquest/macro_policy_mlp';
                void evalMacro;
            `);
            writeFixture(tempDir, 'nova/src/nova_plugin/npc_fighter_ai.ts', 'export const BayFighterAIPlugin = {};');
            writeFixture(tempDir, 'nova/src/nova_plugin/npc_plugin.ts', 'export const makeNpc = () => ({});');
            writeFixture(tempDir, 'nova/src/nova_plugin/conquest/dogfight_mlp.ts', 'export const evalDogfightPolicy = () => {};');
            writeFixture(tempDir, 'nova/src/nova_plugin/conquest/miner_mlp.ts', 'export const evalMiner = () => {};');
            writeFixture(tempDir, 'nova/src/nova_plugin/conquest/macro_policy_mlp.ts', 'export const evalMacro = () => {};');

            const violations: Violation[] = [];
            checkBrowserImportBoundary(
                [clientSystem, sharedHelper, displayMod, spaceportMod, browserEntry],
                violations,
                { root: tempDir, allowlist: new Map() },
            );

            const specs = violations.map(v => `${v.file}:${v.message}`);
            expect(specs.some(s => s.includes('client_system_plugin.ts') && s.includes('./npc_fighter_ai'))).toBeTrue();
            expect(specs.some(s => s.includes('shared_helper.ts') && s.includes('./npc_plugin'))).toBeTrue();
            expect(specs.some(s => s.includes('display/hud.ts') && s.includes('dogfight_mlp'))).toBeTrue();
            expect(specs.some(s => s.includes('spaceport/bar.ts') && s.includes('miner_mlp'))).toBeTrue();
            expect(specs.some(s => s.includes('nova/src/browser.ts') && s.includes('macro_policy_mlp'))).toBeTrue();
            expect(violations.every(v => v.rule === 'browser-import-boundary')).toBeTrue();
        });

        it('allows clean browser graphs importing browser-safe bay_fighter_ai and npc_components', () => {
            const clientSystem = writeFixture(tempDir, 'nova/src/nova_plugin/client_system_plugin.ts', `
                import { BayFighterAIPlugin } from './bay_fighter_ai';
                import { GovtComponent } from './npc_components';
                void [BayFighterAIPlugin, GovtComponent];
            `);
            const bayAi = writeFixture(tempDir, 'nova/src/nova_plugin/bay_fighter_ai.ts', `
                export const BayFighterAIPlugin = {};
            `);
            const npcComponents = writeFixture(tempDir, 'nova/src/nova_plugin/npc_components.ts', `
                export const GovtComponent = {};
            `);

            const violations: Violation[] = [];
            checkBrowserImportBoundary([clientSystem, bayAi, npcComponents], violations, {
                root: tempDir,
                allowlist: new Map(),
            });

            expect(violations).toEqual([]);
        });
    });

    describe('no-numeric-debug-id', () => {
        it('catches encoded, unencoded, and JSON numeric debug IDs while allowing non-numeric debug IDs', () => {
            writeFixture(tempDir, 'nova/objects/Weapon/debug%3A128.json', '{"id":"debug:planetbuster"}');
            writeFixture(tempDir, 'nova/objects/Outfit/debug:42.json', '{"id":"debug:ok"}');
            writeFixture(tempDir, 'nova/objects/Weapon/debug%3Acustom.json', '{"id":"debug:999"}');
            writeFixture(tempDir, 'nova/objects/Weapon/debug%3Aplanetbuster.json', '{"id":"debug:planetbuster"}');
            writeFixture(tempDir, 'nova/objects/Weapon/debug%3A2fast.json', '{"id":"debug:2fast"}');

            const violations: Violation[] = [];
            checkNumericDebugIds(violations, { root: tempDir });

            expect(violations.length).toBe(3);
            expect(violations.some(v => v.file.endsWith('debug%3A128.json'))).toBeTrue();
            expect(violations.some(v => v.file.endsWith('debug:42.json'))).toBeTrue();
            expect(violations.some(v => v.file.endsWith('debug%3Acustom.json') && v.line === 1)).toBeTrue();
        });
    });

    describe('no-macintosh-text-decoder', () => {
        it('catches WHATWG MacRoman aliases with options, casing, and template literals while ignoring comments', () => {
            const fixture = writeFixture(tempDir, 'novaparse/sample.ts', `
                // new TextDecoder('macintosh') in comment should be ignored
                /* new TextDecoder("x-mac-roman") also ignored */
                const ok1 = new TextDecoder();
                const ok2 = new TextDecoder('utf-8', { fatal: true });
                const bad1 = new TextDecoder('macintosh');
                const bad2 = new TextDecoder("MACINTOSH", { fatal: true });
                const bad3 = new TextDecoder(\`x-mac-roman\`);
                const bad4 = new TextDecoder('mac');
                const bad5 = new globalThis.TextDecoder('csMacintosh');
                void [ok1, ok2, bad1, bad2, bad3, bad4, bad5];
            `);

            const violations: Violation[] = [];
            checkMacIntoshTextDecoder(violations, { root: tempDir, files: [fixture] });

            expect(violations.length).toBe(5);
            expect(violations.map(v => v.line)).toEqual([6, 7, 8, 9, 10]);
        });
    });

    describe('no-ts-suppression', () => {
        it('catches @ts-ignore, @ts-expect-error, and @ts-nocheck comments while ignoring strings', () => {
            const fixture = writeFixture(tempDir, 'nova/src/sample.ts', `
                // @ts-nocheck
                const msg = "@ts-ignore inside string literal is fine";
                // @ts-ignore
                const a = 1;
                /* @ts-expect-error */
                const b = 2;
                void [msg, a, b];
            `);

            const violations: Violation[] = [];
            checkTsSuppressions([fixture], violations, { root: tempDir });

            expect(violations.length).toBe(3);
            expect(violations.map(v => v.line)).toEqual([2, 4, 6]);
        });

        it('handles template expressions, template tails, and regex literals without desynchronizing', () => {
            const fixture = writeFixture(tempDir, 'nova/src/template_regex.ts', `
                const x = 42;
                const tplTail = \`\${x} // @ts-ignore\`;
                const re = /https:\\/\\/@ts-ignore/;
                const afterTpl = \`\${x}\`;
                // @ts-ignore
                const caughtNextLine = 1;
                const caughtSameLine = \`\${x}\`; // @ts-ignore
                void [tplTail, re, afterTpl, caughtNextLine, caughtSameLine];
            `);

            const violations: Violation[] = [];
            checkTsSuppressions([fixture], violations, { root: tempDir });

            expect(violations.length).toBe(2);
            expect(violations.map(v => v.line)).toEqual([6, 8]);
        });
    });

    describe('no-immer', () => {
        it('catches immer imports and Symbol.for("immer-state") while ignoring comments and unrelated strings', () => {
            const fixture = writeFixture(tempDir, 'nova_ecs/sample.ts', `
                // import { produce } from 'immer';
                import { createDraft } from 'immer';
                const s = Symbol.for('immer-state');
                const ok = 'shimmering light';
                const okSym = Symbol.for('other-key');
                void [createDraft, s, ok, okSym];
            `);

            const violations: Violation[] = [];
            checkNoImmer([fixture], violations, { root: tempDir });

            expect(violations.length).toBe(2);
            expect(violations.map(v => v.rule)).toEqual(['no-immer', 'no-immer']);
            expect(violations.map(v => v.line)).toEqual([3, 4]);
        });

        it('catches require, dynamic import, import type, import() types, import = require, and template literals', () => {
            const fixture = writeFixture(tempDir, 'nova_ecs/variants.ts', `
                import type { Patch } from 'immer';
                type DynPatch = import('immer').Patch;
                import immerEq = require('immer');
                const req = require('immer');
                const reqTpl = require(\`immer/dist/immer\`);
                const dyn = import('immer');
                const dynTpl = import(\`immer\`);
                export type { Patch, DynPatch };
                void [immerEq, req, reqTpl, dyn, dynTpl];
            `);

            const violations: Violation[] = [];
            checkNoImmer([fixture], violations, { root: tempDir });

            expect(violations.length).toBe(7);
            expect(violations.every(v => v.rule === 'no-immer')).toBeTrue();
            expect(violations.map(v => v.line)).toEqual([2, 3, 4, 5, 6, 7, 8]);
        });
    });
});
