import { fnv1a32 } from '../common/hash';

export type ServerLogLevel = 'warn' | 'error';

export interface ServerLogEntry {
    ts: string;
    level: ServerLogLevel;
    source: string;
    message: string;
}

export const SERVER_LOG_BUFFER_CAPACITY = 200;
const MAX_LOG_MESSAGE_LENGTH = 2000;

const ringBuffer: ServerLogEntry[] = [];
let consoleHookUninstall: (() => void) | undefined;
let capturingConsole = false;

export function redactPilotToken(token: string): string {
    return `pilot#${fnv1a32(token).toString(16).padStart(8, '0')}`;
}

export function redactSensitiveTokens(text: string): string {
    return text
        .replace(/([?&](?:token|playerToken|debug|debugToken)=)[^&\s"'`]+/gi, '$1***')
        .replace(/("(?:token|playerToken|debugToken|x-nova-debug-token|x-nova-player-token|authorization)"\s*:\s*")[^"]*(")/gi, '$1***$2')
        .replace(/(\b(?:x-nova-debug-token|x-nova-player-token|authorization)\s*:\s*(?:Bearer\s+)?)[^\s"'`,;{}]+/gi, '$1***')
        .replace(/(\bBearer\s+)[^\s"'`,;{}]+/gi, '$1***');
}

function formatLogArg(arg: unknown): string {
    if (typeof arg === 'string') {
        return arg;
    }
    if (arg instanceof Error) {
        return arg.stack ?? `${arg.name}: ${arg.message}`;
    }
    if (
        arg === null
        || arg === undefined
        || typeof arg === 'number'
        || typeof arg === 'boolean'
        || typeof arg === 'symbol'
        || typeof arg === 'bigint'
        || typeof arg === 'function'
    ) {
        return String(arg);
    }
    try {
        const json = JSON.stringify(arg);
        if (json !== undefined) {
            return json;
        }
    } catch {
        // Fall through to safe String conversion below.
    }
    try {
        return String(arg);
    } catch {
        return '[Unserializable]';
    }
}

export function recordServerLog(
    level: ServerLogLevel,
    source: string,
    message: string,
    ts: string = new Date().toISOString(),
): void {
    const cleanSource = source.trim() || 'server';
    let cleanMessage = redactSensitiveTokens(String(message));
    if (cleanMessage.length > MAX_LOG_MESSAGE_LENGTH) {
        cleanMessage = `${cleanMessage.slice(0, MAX_LOG_MESSAGE_LENGTH - 1)}…`;
    }
    ringBuffer.push({
        ts,
        level,
        source: cleanSource,
        message: cleanMessage,
    });
    if (ringBuffer.length > SERVER_LOG_BUFFER_CAPACITY) {
        ringBuffer.splice(0, ringBuffer.length - SERVER_LOG_BUFFER_CAPACITY);
    }
}

export function getServerLogs(limit = SERVER_LOG_BUFFER_CAPACITY): ServerLogEntry[] {
    const safeLimit = Number.isFinite(limit)
        ? Math.max(1, Math.min(SERVER_LOG_BUFFER_CAPACITY, Math.floor(limit)))
        : SERVER_LOG_BUFFER_CAPACITY;
    const start = Math.max(0, ringBuffer.length - safeLimit);
    return ringBuffer.slice(start).map(entry => ({ ...entry }));
}

export function clearServerLogs(): void {
    ringBuffer.length = 0;
}

/**
 * Hooks `console.warn` and `console.error` once per process so server warnings
 * and errors are captured into the bounded ring buffer for `GET /debug/logs`.
 */
export function installConsoleLogCapture(): () => void {
    if (consoleHookUninstall) {
        return consoleHookUninstall;
    }
    const originalWarn = console.warn.bind(console);
    const originalError = console.error.bind(console);

    const wrap = (
        level: ServerLogLevel,
        original: (...args: unknown[]) => void,
    ) => (...args: unknown[]): void => {
        if (!capturingConsole) {
            capturingConsole = true;
            try {
                const formatted = args.map(formatLogArg).join(' ');
                // Avoid double-recording structured client-error posts that
                // already call recordServerLog(..., 'client-error', ...).
                if (!formatted.startsWith('[CLIENT TELEMETRY]')) {
                    recordServerLog(level, 'console', formatted);
                }
            } catch {
                // Never break console output on exotic arguments.
            } finally {
                capturingConsole = false;
            }
        }
        original(...args);
    };

    console.warn = wrap('warn', originalWarn);
    console.error = wrap('error', originalError);

    consoleHookUninstall = () => {
        console.warn = originalWarn;
        console.error = originalError;
        consoleHookUninstall = undefined;
    };
    return consoleHookUninstall;
}
