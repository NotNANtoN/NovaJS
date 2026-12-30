export class LoadCancelledError extends Error {
    constructor() {
        super('Flight entry cancelled by pilot');
        this.name = 'LoadCancelledError';
    }
}

export function raceCancel<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new LoadCancelledError());
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new LoadCancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            val => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            err => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}
