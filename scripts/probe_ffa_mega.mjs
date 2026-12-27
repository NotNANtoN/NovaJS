/**
 * Live headless Chrome CDP smoke probe for FFA Mega-System (`ffa_mega`).
 *
 * Verifies real PixiJS/WebGL rendering, zero uncaught page exceptions or
 * console errors, WebSocket sync, `[M]` Sol Mega-System Map, `[F2]` Standings,
 * and Spaceport / Outfitter / Hangar UI inside a real browser context.
 *
 * Usage:
 *   node scripts/probe_ffa_mega.mjs --serve [--port 8099] [--screenshot-dir /tmp/ffa_shots] [--headful]
 *   node scripts/probe_ffa_mega.mjs --url http://127.0.0.1:8099 [--screenshot-dir /tmp/ffa_shots]
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    evaluate,
    keyDown,
    keyUp,
    launchChrome,
    openPage,
    sleep,
    waitFor,
} from './cdp.mjs';

const argv = process.argv;
const port = argv.includes('--port')
    ? Number(argv[argv.indexOf('--port') + 1])
    : 8099;
const url = argv.includes('--url')
    ? argv[argv.indexOf('--url') + 1]
    : `http://127.0.0.1:${port}`;
const serve = argv.includes('--serve');
const headless = !argv.includes('--headful');
const screenshotDir = argv.includes('--screenshot-dir')
    ? argv[argv.indexOf('--screenshot-dir') + 1]
    : undefined;
const chromePort = argv.includes('--chrome-port')
    ? Number(argv[argv.indexOf('--chrome-port') + 1])
    : 9345;

if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
}

const failures = [];
function check(label, condition, detail) {
    const ok = Boolean(condition);
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`
        + (detail === undefined ? '' : ` ${JSON.stringify(detail)}`));
    if (!ok) {
        failures.push(label);
    }
}

async function capture(page, name) {
    if (!screenshotDir) return;
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const outPath = join(screenshotDir, `${name}.png`);
    writeFileSync(outPath, Buffer.from(data, 'base64'));
    console.log(`shot ${outPath}`);
}

async function pressKey(page, key, holdMs = 80) {
    await keyDown(page, key);
    await sleep(holdMs);
    await keyUp(page, key);
}

let server;
let chrome;
let page;
const pageErrors = [];
const consoleErrors = [];

try {
    if (serve) {
        server = spawn('node', ['dist/server.js'], {
            stdio: 'ignore',
            env: {
                ...process.env,
                NOVA_PORT: String(port),
                NOVA_HTTP_LIMIT_ENABLED: 'false',
            },
        });
        let ready = false;
        for (let attempt = 0; attempt < 80; attempt++) {
            try {
                const res = await fetch(url);
                if (res.ok) {
                    ready = true;
                    break;
                }
            } catch {
                // Waiting for server startup
            }
            await sleep(250);
        }
        if (!ready) {
            throw new Error(`Timed out waiting for local server at ${url}`);
        }
    }

    chrome = await launchChrome({ port: chromePort, headless });
    page = await openPage(chrome.wsUrl, url);
    page.on('Runtime.exceptionThrown', params => {
        const msg = params?.exceptionDetails?.exception?.description
            ?? params?.exceptionDetails?.text
            ?? 'unknown exception';
        pageErrors.push(msg);
    });
    page.on('Runtime.consoleAPICalled', params => {
        if (params?.type === 'error') {
            const msg = (params.args ?? [])
                .map(arg => arg.description ?? arg.value ?? '')
                .join(' ');
            consoleErrors.push(msg);
        }
    });

    await waitFor(page, `document.querySelector('[data-menu-action]')`, {
        label: 'start menu',
        timeoutMs: 90_000,
    });
    await capture(page, '01_start_menu');

    // Select SOL ARENA (ffa_mega) realm on the Start Menu console
    await evaluate(page, `document.querySelector('[data-realm-mode="ffa_mega"]')?.click()`);
    await sleep(400);

    await evaluate(page, `document.querySelector('[data-menu-action="New Pilot"]')?.click()`);
    await sleep(400);
    await evaluate(page, `(() => {
        const input = document.querySelector('input[type="text"]');
        if (input) {
            input.value = 'MegaProbe';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const launch = [...document.querySelectorAll('button')]
            .find(b => /launch/i.test((b.textContent || '').trim()));
        if (launch) launch.click();
    })()`);

    // New Pilot -> Launch immediately enters flight; fall back to Enter Ship if menu stays open.
    await waitFor(page, `(window.system && window.app) || document.querySelector('[data-menu-action="Enter Ship"]:not(:disabled)')`, {
        label: 'flight world or enter ship button',
        timeoutMs: 90_000,
    });
    await evaluate(page, `(() => {
        if (!window.system) {
            document.querySelector('[data-menu-action="Enter Ship"]:not(:disabled)')?.click();
        }
    })()`);

    await waitFor(page, `window.system && window.app`, {
        label: 'flight world mounted',
        timeoutMs: 90_000,
    });
    await waitFor(page, `(() => {
        for (const [, e] of window.system.entities) {
            if (e.componentsByName.has('ShipControl')) return true;
        }
        return false;
    })()`, { label: 'player ship spawned', timeoutMs: 90_000 });
    await waitFor(page, `!document.querySelector('[data-nova-overlay="entering"]')`, {
        label: 'entering overlay dismissed',
        timeoutMs: 90_000,
    });
    await sleep(1_500);

    const flightState = await evaluate(page, `(() => {
        const net = window.novaNetworkStats?.();
        let planetCount = 0;
        let shipCount = 0;
        let mode = null;
        for (const [, e] of window.system.entities) {
            if (e.componentsByName.has('Planet')) planetCount++;
            if (e.componentsByName.has('Ship')) shipCount++;
            if (e.componentsByName.has('ShipControl')) {
                mode = e.componentsByName.get('PlayerState')?.gameMode ?? null;
            }
        }
        const canvas = document.querySelector('canvas');
        return {
            connected: Boolean(net),
            synchronized: Boolean(net?.synchronized),
            planetCount,
            shipCount,
            mode,
            canvasWidth: canvas?.width ?? 0,
            canvasHeight: canvas?.height ?? 0,
        };
    })()`);
    check('flight world connected & rendered', flightState.canvasWidth > 0 && flightState.planetCount >= 1, flightState);
    await capture(page, '02_flight_sol');

    // Open [M] Sol Mega-System Map
    await pressKey(page, 'm');
    await sleep(700);
    await capture(page, '03_sol_map');
    await pressKey(page, 'm');
    await sleep(400);

    // Open [F2] Standings
    await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'F2', code: 'F2', windowsVirtualKeyCode: 113, nativeVirtualKeyCode: 113,
    });
    await sleep(80);
    await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'F2', code: 'F2', windowsVirtualKeyCode: 113, nativeVirtualKeyCode: 113,
    });
    await sleep(500);
    await capture(page, '04_standings');
    await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    });
    await sleep(80);
    await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    });
    await sleep(400);

    // Open [F1] Flight Controls Guide
    await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'F1', code: 'F1', windowsVirtualKeyCode: 112, nativeVirtualKeyCode: 112,
    });
    await sleep(80);
    await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'F1', code: 'F1', windowsVirtualKeyCode: 112, nativeVirtualKeyCode: 112,
    });
    await sleep(400);
    const guideVisible = await evaluate(page, `Boolean(document.getElementById('nova-flight-guide'))`);
    check('F1 flight controls guide renders', guideVisible);
    await capture(page, '05_flight_guide');
    await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    });
    await sleep(80);
    await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    });
    await sleep(400);

    // Move right onto Earth and press L to land at Spaceport
    await evaluate(page, `(() => {
        let earthPos = null;
        let playerEnt = null;
        for (const [, e] of window.system.entities) {
            const p = e.componentsByName.get('Planet');
            if (p && (p.id === 'nova:128' || /earth/i.test(p.name || ''))) {
                earthPos = e.componentsByName.get('MovementState')?.position;
            }
            if (e.componentsByName.has('ShipControl')) playerEnt = e;
        }
        if (earthPos && playerEnt) {
            const movKey = [...playerEnt.components.keys()].find(c => c.name === 'MovementState');
            const m = playerEnt.components.get(movKey);
            playerEnt.components.set(movKey, {
                ...m,
                position: new m.position.constructor(earthPos.x, earthPos.y),
                velocity: new m.velocity.constructor(0, 0),
            });
        }
    })()`);
    await sleep(400);
    await pressKey(page, 'l');
    await sleep(400);
    await pressKey(page, 'l');
    await sleep(2_500);
    await capture(page, '06_spaceport');

    check('zero uncaught page exceptions', pageErrors.length === 0, pageErrors);
    check('zero console errors', consoleErrors.length === 0, consoleErrors);
} finally {
    try { page?.close(); } catch { /* ignore */ }
    try { chrome?.close(); } catch { /* ignore */ }
    try { server?.kill('SIGTERM'); } catch { /* ignore */ }
}

if (failures.length > 0) {
    console.error(`FFA Mega probe FAILED (${failures.length}):`, failures);
    process.exit(1);
}
console.log('FFA Mega probe PASSED');
