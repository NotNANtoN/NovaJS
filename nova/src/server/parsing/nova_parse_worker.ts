import * as Comlink from "comlink";
import nodeEndpoint from "comlink/dist/esm/node-adapter";
import { NovaParse } from "novaparse/NovaParse";
import { parentPort } from "worker_threads";

const api: { init(path: string): void; novaParse: NovaParse | undefined } = {
    init(path: string) {
        this.novaParse = Comlink.proxy(new NovaParse(path, false));
    },
    novaParse: undefined,
};

export type NovaParseWorkerApi = typeof api;

if (!parentPort) {
    throw new Error('Missing parent port');
}

Comlink.expose(api, nodeEndpoint(parentPort));
