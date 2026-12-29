/**
 * Minimal ambient type declarations for Bun's built-in `bun:sqlite` module.
 * Keeps TypeScript strict without pulling `@types/bun` globals that conflict
 * with the shared browser DOM `lib` in tsconfig.json.
 */
declare module 'bun:sqlite' {
    export type SQLQueryBindings =
        | string
        | bigint
        | number
        | boolean
        | Uint8Array
        | null
        | Record<string, string | bigint | number | boolean | Uint8Array | null>;

    export interface DatabaseOptions {
        readonly?: boolean;
        create?: boolean;
        readwrite?: boolean;
        safeIntegers?: boolean;
        strict?: boolean;
    }

    export interface Changes {
        changes: number;
        lastInsertRowid: number | bigint;
    }

    export interface Statement<
        ReturnType = unknown,
        ParamsType extends SQLQueryBindings[] = SQLQueryBindings[],
    > {
        all(...params: ParamsType): ReturnType[];
        get(...params: ParamsType): ReturnType | null;
        run(...params: ParamsType): Changes;
        values(...params: ParamsType): unknown[][];
        finalize(): void;
    }

    export interface Transaction<Args extends unknown[], Result> {
        (...args: Args): Result;
        deferred(...args: Args): Result;
        immediate(...args: Args): Result;
        exclusive(...args: Args): Result;
    }

    export class Database {
        constructor(filename?: string, options?: number | DatabaseOptions);
        readonly filename: string;
        readonly handle: number;
        readonly inTransaction: boolean;
        exec(sql: string): void;
        run(sql: string, ...params: SQLQueryBindings[]): Changes;
        query<
            ReturnType = unknown,
            ParamsType extends SQLQueryBindings[] = SQLQueryBindings[],
        >(sql: string): Statement<ReturnType, ParamsType>;
        prepare<
            ReturnType = unknown,
            ParamsType extends SQLQueryBindings[] = SQLQueryBindings[],
        >(sql: string): Statement<ReturnType, ParamsType>;
        transaction<Args extends unknown[], Result>(
            fn: (...args: Args) => Result,
        ): Transaction<Args, Result>;
        close(throwOnError?: boolean): void;
    }
}
