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

function copyFunctionDescriptors(target, source) {
    const descriptors = Object.getOwnPropertyDescriptors(source);
    delete descriptors.length;
    delete descriptors.name;
    delete descriptors.prototype;
    for (const key of Reflect.ownKeys(descriptors)) {
        try {
            Object.defineProperty(target, key, descriptors[key]);
        } catch {}
    }
    return target;
}

function captureDescriptors(obj, keys) {
    const saved = new Map();
    for (const key of keys) {
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (desc) {
            saved.set(key, desc);
        }
    }
    return saved;
}

function restoreDescriptors(obj, saved) {
    for (const [key, desc] of saved) {
        try {
            Object.defineProperty(obj, key, desc);
        } catch {}
    }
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
    const realSetImmediate = globalThis.setImmediate;
    const realClearImmediate = globalThis.clearImmediate;
    const realDate = globalThis.Date;
    const realPerformance = globalThis.performance;
    const realConsole = globalThis.console;
    const defaultTimeoutInterval = jasmineCore.jasmine?.DEFAULT_TIMEOUT_INTERVAL ?? 5000;

    const baseGlobalKeys = new Set(Object.getOwnPropertyNames(globalThis));
    const baseGlobalDescriptors = captureDescriptors(globalThis, [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'fetch',
        'Date',
        'performance',
        'console',
    ]);
    const baseMathDescriptors = captureDescriptors(Math, ['random']);
    const baseDateDescriptors = captureDescriptors(realDate, ['now']);
    const basePerformanceDescriptors = realPerformance
        ? captureDescriptors(realPerformance, ['now'])
        : new Map();
    const baseConsoleDescriptors = captureDescriptors(realConsole, [
        'log',
        'warn',
        'error',
        'info',
        'debug',
    ]);
    const baseEnv = { ...process.env };

    process.on('message', async (msg) => {
        if (!msg || typeof msg.file !== 'string') {
            return;
        }
        const activeTimeouts = new Set();
        const activeIntervals = new Set();
        const activeImmediates = new Set();
        const failures = [];
        const prevRejectionListeners = new Set(process.listeners('unhandledRejection'));
        const prevExceptionListeners = new Set(process.listeners('uncaughtException'));

        globalThis.setTimeout = copyFunctionDescriptors((fn, delay, ...args) => {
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

        globalThis.setInterval = copyFunctionDescriptors((fn, delay, ...args) => {
            const id = realSetInterval(fn, delay, ...args);
            activeIntervals.add(id);
            return id;
        }, realSetInterval);

        globalThis.clearInterval = (id) => {
            activeIntervals.delete(id);
            return realClearInterval(id);
        };

        if (typeof realSetImmediate === 'function' && typeof realClearImmediate === 'function') {
            globalThis.setImmediate = copyFunctionDescriptors((fn, ...args) => {
                const id = realSetImmediate((...cbArgs) => {
                    activeImmediates.delete(id);
                    if (typeof fn === 'function') {
                        fn(...cbArgs);
                    }
                }, ...args);
                activeImmediates.add(id);
                return id;
            }, realSetImmediate);

            globalThis.clearImmediate = (id) => {
                activeImmediates.delete(id);
                return realClearImmediate(id);
            };
        }

        let ok = false;
        let specs = 0;
        try {
            jasmineCore.reset();
            if (jasmineCore.jasmine) {
                jasmineCore.jasmine.DEFAULT_TIMEOUT_INTERVAL = defaultTimeoutInterval;
            }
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
                const reason = result.overallStatus === 'incomplete' && result.incompleteReason
                    ? ` (${result.incompleteReason})`
                    : '';
                failures.push(
                    `Jasmine finished with overallStatus=${result.overallStatus}${reason}`,
                );
            }
        } catch (err) {
            ok = false;
            failures.push(String(err?.stack ?? err));
        } finally {
            try {
                globalThis.jasmine?.clock?.().uninstall();
            } catch {}
            try {
                if (jasmineCore.jasmine) {
                    jasmineCore.jasmine.DEFAULT_TIMEOUT_INTERVAL = defaultTimeoutInterval;
                }
            } catch {}
            for (const id of activeIntervals) {
                try {
                    realClearInterval(id);
                } catch {}
            }
            for (const id of activeTimeouts) {
                try {
                    realClearTimeout(id);
                } catch {}
            }
            if (typeof realClearImmediate === 'function') {
                for (const id of activeImmediates) {
                    try {
                        realClearImmediate(id);
                    } catch {}
                }
            }
            restoreDescriptors(globalThis, baseGlobalDescriptors);
            restoreDescriptors(Math, baseMathDescriptors);
            restoreDescriptors(realDate, baseDateDescriptors);
            if (realPerformance) {
                restoreDescriptors(realPerformance, basePerformanceDescriptors);
            }
            restoreDescriptors(realConsole, baseConsoleDescriptors);
            for (const key of Object.getOwnPropertyNames(globalThis)) {
                if (!baseGlobalKeys.has(key)) {
                    try {
                        delete globalThis[key];
                    } catch {}
                }
            }
            for (const key of Object.keys(process.env)) {
                if (!(key in baseEnv)) {
                    try {
                        delete process.env[key];
                    } catch {}
                }
            }
            for (const [key, value] of Object.entries(baseEnv)) {
                if (process.env[key] !== value) {
                    try {
                        process.env[key] = value;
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
