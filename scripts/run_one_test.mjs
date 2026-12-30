import Jasmine from 'jasmine';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const jasmineCore = createRequire(requireFromHere.resolve('jasmine'))('jasmine-core');

function formatExpectations(expectations) {
    return expectations
        .map(f => {
            const stack = f.stack ? `\n    ${String(f.stack).replace(/\n/g, '\n    ')}` : '';
            return `  Message:\n    ${f.message}${stack}`;
        })
        .join('\n');
}

async function runSingleFile(file) {
    const jasmine = new Jasmine();
    jasmine.exitOnCompletion = false;
    jasmine.loadConfig({
        env: {
            random: false,
            stopSpecOnExpectationFailure: false,
            stopOnSpecFailure: false,
        },
    });
    await import(pathToFileURL(file).href);
    const result = await jasmine.execute();
    process.exitCode = result.overallStatus === 'passed' ? 0 : 1;
}

function runWorkerLoop() {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const realFetch = globalThis.fetch;
    const realRandom = Math.random;
    const realDate = globalThis.Date;
    const realPerformance = globalThis.performance;
    const realConsoleLog = console.log;
    const realConsoleWarn = console.warn;
    const realConsoleError = console.error;
    const baseGlobalKeys = new Set(Object.getOwnPropertyNames(globalThis));

    process.on('message', async (msg) => {
        if (!msg || typeof msg.file !== 'string') {
            return;
        }
        const activeTimeouts = new Set();
        const activeIntervals = new Set();
        const failures = [];
        const prevRejectionListeners = new Set(process.listeners('unhandledRejection'));
        const prevExceptionListeners = new Set(process.listeners('uncaughtException'));

        globalThis.setTimeout = Object.assign((fn, delay, ...args) => {
            const id = realSetTimeout((...cbArgs) => {
                activeTimeouts.delete(id);
                if (typeof fn === 'function') {
                    fn(...cbArgs);
                }
            }, delay, ...args);
            activeTimeouts.add(id);
            return id;
        }, realSetTimeout);

        globalThis.clearTimeout = (id) => {
            activeTimeouts.delete(id);
            return realClearTimeout(id);
        };

        globalThis.setInterval = Object.assign((fn, delay, ...args) => {
            const id = realSetInterval(fn, delay, ...args);
            activeIntervals.add(id);
            return id;
        }, realSetInterval);

        globalThis.clearInterval = (id) => {
            activeIntervals.delete(id);
            return realClearInterval(id);
        };

        let ok = false;
        let specs = 0;
        try {
            jasmineCore.reset();
            const jasmine = new Jasmine();
            jasmine.exitOnCompletion = false;
            jasmine.clearReporters();
            jasmine.addReporter({
                specDone(res) {
                    specs++;
                    if (res.status === 'failed') {
                        failures.push(
                            `${res.fullName}\n${formatExpectations(res.failedExpectations ?? [])}`,
                        );
                    }
                },
                suiteDone(res) {
                    if (res.failedExpectations?.length) {
                        failures.push(
                            `${res.fullName}\n${formatExpectations(res.failedExpectations)}`,
                        );
                    }
                },
                jasmineDone(res) {
                    if (res.failedExpectations?.length) {
                        failures.push(
                            `Top-level failure\n${formatExpectations(res.failedExpectations)}`,
                        );
                    }
                },
            });
            jasmine.loadConfig({
                env: {
                    random: false,
                    stopSpecOnExpectationFailure: false,
                    stopOnSpecFailure: false,
                },
            });
            await import(pathToFileURL(msg.file).href);
            const result = await jasmine.execute();
            ok = result.overallStatus === 'passed';
            if (!ok && failures.length === 0) {
                failures.push(`Jasmine finished with overallStatus=${result.overallStatus}`);
            }
        } catch (err) {
            ok = false;
            failures.push(String(err?.stack ?? err));
        } finally {
            try {
                globalThis.jasmine?.clock?.().uninstall();
            } catch {}
            for (const id of activeIntervals) {
                realClearInterval(id);
            }
            for (const id of activeTimeouts) {
                realClearTimeout(id);
            }
            globalThis.setTimeout = realSetTimeout;
            globalThis.clearTimeout = realClearTimeout;
            globalThis.setInterval = realSetInterval;
            globalThis.clearInterval = realClearInterval;
            globalThis.fetch = realFetch;
            Math.random = realRandom;
            globalThis.Date = realDate;
            globalThis.performance = realPerformance;
            console.log = realConsoleLog;
            console.warn = realConsoleWarn;
            console.error = realConsoleError;
            for (const key of Object.getOwnPropertyNames(globalThis)) {
                if (!baseGlobalKeys.has(key)) {
                    try {
                        delete globalThis[key];
                    } catch {}
                }
            }
            for (const listener of process.listeners('unhandledRejection')) {
                if (!prevRejectionListeners.has(listener)) {
                    process.off('unhandledRejection', listener);
                }
            }
            for (const listener of process.listeners('uncaughtException')) {
                if (!prevExceptionListeners.has(listener)) {
                    process.off('uncaughtException', listener);
                }
            }
            process.exitCode = 0;
        }
        process.send?.({ ok, specs, failures });
    });

    process.send?.({ ready: true });
}

if (process.argv[2] === '--worker') {
    runWorkerLoop();
} else {
    await runSingleFile(process.argv[2]);
}
