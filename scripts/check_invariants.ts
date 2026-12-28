import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROD_TS_ROOTS = [
    'nova',
    'nova_ecs',
    'novaparse',
    'novadatainterface',
    'resource_fork',
];

const ALL_CODE_ROOTS = [
    ...PROD_TS_ROOTS,
    'scripts',
    'tools',
    'test',
];

const IGNORED_DIRS = new Set([
    'node_modules',
    'dist',
    '.git',
    'lamejs',
    '__pycache__',
]);

const NON_COMPONENT_IDENTIFIERS = new Set([
    'Entities',
    'Emit',
    'EmitNow',
    'RunQuery',
    'GetWorld',
    'GetEntity',
    'Components',
    'UUID',
    'GetArg',
    'StepEvent',
    'DeleteEvent',
    'AddEvent',
]);

const SERVER_FORBIDDEN_IMPORTS = [
    /(?:^|\/)client(?:\/|$)/,
    /(?:^|\/)display(?:\/|$)/,
    /(?:^|\/)spaceport(?:\/|$)/,
    /^pixi\.js(?:\/|$)/,
    /^@pixi\/sound(?:\/|$)/,
];

const BROWSER_FORBIDDEN_IMPORTS = [
    /(?:^|\/)npc_plugin(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)npc_fighter_ai(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/dogfight_mlp(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/miner_mlp(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/macro_policy_mlp(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/rl_bot_config(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/escort_brain(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/rl_escort_ai(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/unified_ffa_brain(?:\.(?:[cm]?js|tsx?))?$/,
    /(?:^|\/)conquest\/[^/]*_weights\.json$/,
    /(?:^|\/)server(?:\/|$)/,
];

const BROWSER_FORBIDDEN_RESOLVED_FILES = new Set([
    'nova/server.ts',
    'nova/src/nova_plugin/npc_plugin.ts',
    'nova/src/nova_plugin/npc_fighter_ai.ts',
    'nova/src/nova_plugin/conquest/dogfight_mlp.ts',
    'nova/src/nova_plugin/conquest/miner_mlp.ts',
    'nova/src/nova_plugin/conquest/macro_policy_mlp.ts',
    'nova/src/nova_plugin/conquest/rl_bot_config.ts',
    'nova/src/nova_plugin/conquest/unified_ffa_brain.ts',
]);

const MONOREPO_PREFIXES = [
    'nova/',
    'nova_ecs/',
    'novaparse/',
    'novadatainterface/',
    'resource_fork/',
];

const MACROMAN_ENCODING_ALIASES = /^(?:macintosh|mac|x-mac-roman|csmacintosh)$/i;

/**
 * Zero server -> client/display/spaceport/pixi leaks are permitted.
 */
export const DEFAULT_SERVER_BOUNDARY_ALLOWLIST: ReadonlyMap<string, ReadonlySet<string>> = new Map();

/**
 * Zero browser -> server-only AI / RL weight leaks are permitted.
 */
export const DEFAULT_BROWSER_BOUNDARY_ALLOWLIST: ReadonlyMap<string, ReadonlySet<string>> = new Map();

/**
 * Narrow allowlist for Provide() calls that intentionally attach a component
 * to every entity once (and exclude populated entities via stepExcludeComponent).
 */
export const DEFAULT_PROVIDE_SYSTEM_ALLOWLIST: ReadonlySet<string> = new Set([
    'nova/src/nova_plugin/create_time.ts:CreateTimeProvider',
]);

export interface Violation {
    rule: string;
    file: string;
    line?: number;
    message: string;
}

export interface GlobalSymbols {
    nonComponents: Set<string>;
    components: Set<string>;
}

function normalizeRel(root: string, filePath: string): string {
    return path.relative(root, filePath).split(path.sep).join('/');
}

function walkFiles(
    root: string,
    dir: string,
    predicate: (relPath: string) => boolean,
    out: string[] = [],
): string[] {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) {
            continue;
        }
        const fullPath = path.join(dir, entry.name);
        const relPath = normalizeRel(root, fullPath);
        if (entry.isDirectory()) {
            walkFiles(root, fullPath, predicate, out);
        } else if (entry.isFile() && predicate(relPath)) {
            out.push(fullPath);
        }
    }
    return out;
}

export function isProdTs(relPath: string): boolean {
    if (!relPath.endsWith('.ts') || relPath.endsWith('.d.ts')) {
        return false;
    }
    if (relPath.endsWith('_test.ts')) {
        return false;
    }
    if (relPath.startsWith('nova_ecs/demo/') || relPath.startsWith('novaparse/test/')) {
        return false;
    }
    return true;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
    let current = expr;
    while (
        ts.isAsExpression(current)
        || ts.isSatisfiesExpression(current)
        || ts.isParenthesizedExpression(current)
    ) {
        current = current.expression;
    }
    return current;
}

function isUndefinedExpr(expr: ts.Expression): boolean {
    const unwrapped = unwrapExpression(expr);
    if (ts.isIdentifier(unwrapped) && unwrapped.text === 'undefined') {
        return true;
    }
    if (ts.isVoidExpression(unwrapped)) {
        return true;
    }
    return false;
}

function containsIdentifier(node: ts.Node, target: string): boolean {
    let found = false;
    function visit(n: ts.Node) {
        if (found) return;
        if (ts.isIdentifier(n) && n.text === target) {
            found = true;
            return;
        }
        ts.forEachChild(n, visit);
    }
    visit(node);
    return found;
}

function collectBindingsFromSource(
    sourceFile: ts.SourceFile,
    nonComponents: Set<string>,
    components: Set<string>,
    arrayAliases?: Map<string, ts.ArrayLiteralExpression>,
): void {
    function visit(node: ts.Node) {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            const init = unwrapExpression(node.initializer);
            if (ts.isNewExpression(init)) {
                const exprText = init.expression.getText(sourceFile);
                if (/\b(?:Resource|EcsEvent|Query)$/.test(exprText)) {
                    nonComponents.add(node.name.text);
                } else if (/\bComponent$/.test(exprText)) {
                    components.add(node.name.text);
                }
            } else if (ts.isCallExpression(init)) {
                const callee = init.expression.getText(sourceFile);
                if (callee === 'Optional' || callee === 'Without') {
                    nonComponents.add(node.name.text);
                }
            } else if (arrayAliases && ts.isArrayLiteralExpression(init)) {
                arrayAliases.set(node.name.text, init);
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(sourceFile);
}

function argFiltersEntities(
    arg: ts.Expression,
    sourceFile: ts.SourceFile,
    local: GlobalSymbols,
    globalSymbols: GlobalSymbols,
    arrayAliases: Map<string, ts.ArrayLiteralExpression>,
): boolean {
    const expr = unwrapExpression(arg);

    if (ts.isIdentifier(expr)) {
        const name = expr.text;
        if (name === 'SingletonComponent') {
            return true;
        }
        if (local.components.has(name)) {
            return true;
        }
        if (NON_COMPONENT_IDENTIFIERS.has(name) || local.nonComponents.has(name)) {
            return false;
        }
        if (globalSymbols.components.has(name)) {
            return true;
        }
        if (globalSymbols.nonComponents.has(name)) {
            return false;
        }
        if (/(?:Resource|Event|Query)$/.test(name)) {
            return false;
        }
        return true;
    }

    if (ts.isNewExpression(expr)) {
        const callee = expr.expression.getText(sourceFile);
        if (/\b(?:Query|Resource|EcsEvent)$/.test(callee)) {
            return false;
        }
        return true;
    }

    if (ts.isCallExpression(expr)) {
        const callee = expr.expression.getText(sourceFile);
        if (callee === 'Optional' || callee === 'Without') {
            return false;
        }
        if (callee === 'FirstAvailable') {
            const firstArg = expr.arguments[0];
            if (!firstArg) {
                return false;
            }
            let resolved = unwrapExpression(firstArg);
            if (ts.isIdentifier(resolved) && arrayAliases.has(resolved.text)) {
                resolved = arrayAliases.get(resolved.text)!;
            }
            if (!ts.isArrayLiteralExpression(resolved) || resolved.elements.length === 0) {
                return false;
            }
            return resolved.elements.every(el =>
                !ts.isSpreadElement(el)
                && argFiltersEntities(el, sourceFile, local, globalSymbols, arrayAliases),
            );
        }
        if (/(?:Resource|Event|Query)$/.test(callee)) {
            return false;
        }
        return true;
    }

    if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        if (prop === 'SingletonComponent') {
            return true;
        }
        if (/(?:Resource|Event|Query)$/.test(prop)) {
            return false;
        }
        return true;
    }

    return true;
}

function extractStringName(expr: ts.Expression | undefined, sourceFile: ts.SourceFile): string {
    if (!expr) return '<unnamed>';
    const unwrapped = unwrapExpression(expr);
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
        return unwrapped.text;
    }
    return expr.getText(sourceFile);
}

export function checkSingletonStepSystems(
    prodFiles: string[],
    violations: Violation[],
    options: {
        root?: string;
        provideAllowlist?: ReadonlySet<string>;
    } = {},
): void {
    const root = options.root ?? REPO_ROOT;
    const provideAllowlist = options.provideAllowlist ?? DEFAULT_PROVIDE_SYSTEM_ALLOWLIST;
    const parsedFiles: Array<{ file: string; relPath: string; sourceFile: ts.SourceFile }> = [];
    const globalSymbols: GlobalSymbols = {
        nonComponents: new Set<string>(),
        components: new Set<string>(),
    };

    for (const file of prodFiles) {
        const content = readFileSync(file, 'utf8');
        if (!content.includes('System')
            && !content.includes('Provide')
            && !content.includes('new Resource')
            && !content.includes('new EcsEvent')
            && !content.includes('new Query')
            && !content.includes('new Component')) {
            continue;
        }
        const relPath = normalizeRel(root, file);
        const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
        collectBindingsFromSource(sourceFile, globalSymbols.nonComponents, globalSymbols.components);
        if (content.includes('System') || content.includes('Provide')) {
            parsedFiles.push({ file, relPath, sourceFile });
        }
    }

    for (const { relPath, sourceFile } of parsedFiles) {
        const local: GlobalSymbols = {
            nonComponents: new Set<string>(),
            components: new Set<string>(),
        };
        const arrayAliases = new Map<string, ts.ArrayLiteralExpression>();
        collectBindingsFromSource(sourceFile, local.nonComponents, local.components, arrayAliases);

        function checkArgsArray(
            argsInit: ts.Expression | undefined,
            node: ts.Node,
            kindLabel: string,
            nameText: string,
        ): void {
            if (!argsInit) return;
            let resolved = unwrapExpression(argsInit);
            if (ts.isIdentifier(resolved) && arrayAliases.has(resolved.text)) {
                resolved = arrayAliases.get(resolved.text)!;
            }
            if (!ts.isArrayLiteralExpression(resolved)) {
                return;
            }
            let hasEntityFilter = false;
            for (const elem of resolved.elements) {
                if (ts.isSpreadElement(elem)) {
                    hasEntityFilter = true;
                    break;
                }
                if (argFiltersEntities(elem, sourceFile, local, globalSymbols, arrayAliases)) {
                    hasEntityFilter = true;
                    break;
                }
            }
            if (!hasEntityFilter) {
                const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
                violations.push({
                    rule: 'ecs-singleton-step-system',
                    file: relPath,
                    line: line + 1,
                    message: `StepEvent ${kindLabel} "${nameText}" has no entity component filter and no SingletonComponent`,
                });
            }
        }

        function readConfigProps(config: ts.ObjectLiteralExpression) {
            let nameExpr: ts.Expression | undefined;
            let eventsInit: ts.Expression | undefined;
            let argsInit: ts.Expression | undefined;
            for (const prop of config.properties) {
                if (ts.isPropertyAssignment(prop)) {
                    const key = prop.name.getText(sourceFile);
                    if (key === 'name') {
                        nameExpr = prop.initializer;
                    } else if (key === 'events') {
                        eventsInit = prop.initializer;
                    } else if (key === 'args') {
                        argsInit = prop.initializer;
                    }
                } else if (ts.isShorthandPropertyAssignment(prop)) {
                    const key = prop.name.text;
                    if (key === 'name') {
                        nameExpr = prop.name;
                    } else if (key === 'events') {
                        eventsInit = prop.name;
                    } else if (key === 'args') {
                        argsInit = prop.name;
                    }
                }
            }
            return { nameExpr, eventsInit, argsInit };
        }

        function visit(node: ts.Node) {
            if (ts.isNewExpression(node) && node.arguments && node.arguments.length >= 1) {
                const callee = node.expression.getText(sourceFile);
                if (callee === 'System' || callee === 'AsyncSystem'
                    || callee.endsWith('.System') || callee.endsWith('.AsyncSystem')) {
                    const config = unwrapExpression(node.arguments[0]);
                    if (ts.isObjectLiteralExpression(config)) {
                        const { nameExpr, eventsInit, argsInit } = readConfigProps(config);
                        let listensToStep: boolean;
                        if (!eventsInit || isUndefinedExpr(eventsInit)) {
                            listensToStep = true;
                        } else {
                            let resolvedEvents = unwrapExpression(eventsInit);
                            if (ts.isIdentifier(resolvedEvents) && arrayAliases.has(resolvedEvents.text)) {
                                resolvedEvents = arrayAliases.get(resolvedEvents.text)!;
                            }
                            listensToStep = containsIdentifier(resolvedEvents, 'StepEvent');
                        }
                        if (listensToStep) {
                            checkArgsArray(argsInit, node, callee, extractStringName(nameExpr, sourceFile));
                        }
                    }
                }
            } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
                const callee = node.expression.getText(sourceFile);
                if (callee === 'Provide' || callee === 'ProvideAsync'
                    || callee.endsWith('.Provide') || callee.endsWith('.ProvideAsync')) {
                    const config = unwrapExpression(node.arguments[0]);
                    if (ts.isObjectLiteralExpression(config)) {
                        const { nameExpr, argsInit } = readConfigProps(config);
                        const nameText = extractStringName(nameExpr, sourceFile);
                        if (!provideAllowlist.has(`${relPath}:${nameText}`)) {
                            checkArgsArray(argsInit, node, callee, nameText);
                        }
                    }
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(sourceFile);
    }
}

interface ExtractedImport {
    spec: string;
    line: number;
    isTypeOnly: boolean;
}

function extractModuleImports(sourceFile: ts.SourceFile): ExtractedImport[] {
    const imports: ExtractedImport[] = [];

    function pushSpecifier(specNode: ts.StringLiteralLike, isTypeOnly: boolean) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(specNode.getStart(sourceFile));
        imports.push({
            spec: specNode.text,
            line: line + 1,
            isTypeOnly,
        });
    }

    function visit(node: ts.Node) {
        if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
            const isTypeOnly = Boolean(node.importClause?.isTypeOnly);
            pushSpecifier(node.moduleSpecifier, isTypeOnly);
        } else if (
            ts.isExportDeclaration(node)
            && node.moduleSpecifier
            && ts.isStringLiteralLike(node.moduleSpecifier)
        ) {
            pushSpecifier(node.moduleSpecifier, Boolean(node.isTypeOnly));
        } else if (
            ts.isImportEqualsDeclaration(node)
            && ts.isExternalModuleReference(node.moduleReference)
            && ts.isStringLiteralLike(node.moduleReference.expression)
        ) {
            pushSpecifier(node.moduleReference.expression, Boolean(node.isTypeOnly));
        } else if (
            ts.isImportTypeNode(node)
            && ts.isLiteralTypeNode(node.argument)
            && ts.isStringLiteralLike(node.argument.literal)
        ) {
            pushSpecifier(node.argument.literal, true);
        } else if (
            ts.isCallExpression(node)
            && node.expression.kind === ts.SyntaxKind.ImportKeyword
            && node.arguments.length >= 1
            && (ts.isStringLiteral(node.arguments[0])
                || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
        ) {
            pushSpecifier(node.arguments[0], false);
        } else if (
            ts.isCallExpression(node)
            && ts.isIdentifier(node.expression)
            && node.expression.text === 'require'
            && node.arguments.length >= 1
            && (ts.isStringLiteral(node.arguments[0])
                || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
        ) {
            pushSpecifier(node.arguments[0], false);
        }
        ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return imports;
}

function resolveLocalModule(fromFile: string, spec: string, root: string): string | undefined {
    let basePath: string | undefined;
    if (spec.startsWith('./') || spec.startsWith('../')) {
        basePath = path.resolve(path.dirname(fromFile), spec);
    } else if (MONOREPO_PREFIXES.some(prefix => spec.startsWith(prefix)) || spec === 'resource_fork') {
        basePath = path.resolve(root, spec);
    } else {
        return undefined;
    }

    const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        `${basePath}.mjs`,
        `${basePath}.js`,
        path.join(basePath, 'index.ts'),
        path.join(basePath, 'index.js'),
    ];
    if (/\.(?:m?js|cjs)$/.test(basePath)) {
        candidates.push(
            basePath.replace(/\.(?:m?js|cjs)$/, '.ts'),
            basePath.replace(/\.(?:m?js|cjs)$/, '.tsx'),
        );
    }

    for (const candidate of candidates) {
        try {
            if (existsSync(candidate) && statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Ignore unreadable paths
        }
    }
    return undefined;
}

function isForbiddenServerImport(spec: string, resolvedRel?: string): boolean {
    if (SERVER_FORBIDDEN_IMPORTS.some(pattern => pattern.test(spec))) {
        return true;
    }
    if (resolvedRel) {
        if (
            resolvedRel.startsWith('nova/src/client/')
            || resolvedRel.startsWith('nova/src/display/')
            || resolvedRel.startsWith('nova/src/spaceport/')
        ) {
            return true;
        }
    }
    return false;
}

export function checkServerImportBoundary(
    prodFiles: string[],
    violations: Violation[],
    options: {
        root?: string;
        allowlist?: ReadonlyMap<string, ReadonlySet<string>>;
    } = {},
): void {
    const root = options.root ?? REPO_ROOT;
    const allowlist = options.allowlist ?? DEFAULT_SERVER_BOUNDARY_ALLOWLIST;

    const serverEntryFiles = prodFiles.filter(f => {
        const rel = normalizeRel(root, f);
        return rel === 'nova/server.ts' || rel.startsWith('nova/src/server/');
    });

    const visited = new Set<string>();
    const reportedEdges = new Set<string>();
    const queue: Array<{ file: string; origin: string }> = serverEntryFiles.map(file => ({
        file,
        origin: normalizeRel(root, file),
    }));

    while (queue.length > 0) {
        const current = queue.shift()!;
        const relPath = normalizeRel(root, current.file);
        if (visited.has(relPath)) {
            continue;
        }
        visited.add(relPath);

        if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(current.file)) {
            continue;
        }

        const content = readFileSync(current.file, 'utf8');
        const sourceFile = ts.createSourceFile(current.file, content, ts.ScriptTarget.Latest, true);
        const imports = extractModuleImports(sourceFile);

        for (const imp of imports) {
            if (imp.isTypeOnly) {
                continue;
            }
            const resolved = resolveLocalModule(current.file, imp.spec, root);
            const resolvedRel = resolved ? normalizeRel(root, resolved) : undefined;

            if (isForbiddenServerImport(imp.spec, resolvedRel)) {
                const allowedSpecs = allowlist.get(relPath);
                if (allowedSpecs?.has(imp.spec)) {
                    continue;
                }
                const edgeKey = `${relPath}:${imp.line}:${imp.spec}`;
                if (!reportedEdges.has(edgeKey)) {
                    reportedEdges.add(edgeKey);
                    const viaNote = relPath === current.origin
                        ? ''
                        : ` (reachable from ${current.origin})`;
                    violations.push({
                        rule: 'server-import-boundary',
                        file: relPath,
                        line: imp.line,
                        message: `Server graph imports forbidden client/rendering dependency "${imp.spec}"${viaNote}`,
                    });
                }
                continue;
            }

            if (resolved && resolvedRel && !visited.has(resolvedRel)) {
                queue.push({ file: resolved, origin: current.origin });
            }
        }
    }
}

function isForbiddenBrowserImport(spec: string, resolvedRel?: string): boolean {
    if (BROWSER_FORBIDDEN_IMPORTS.some(pattern => pattern.test(spec))) {
        return true;
    }
    if (resolvedRel) {
        if (
            BROWSER_FORBIDDEN_RESOLVED_FILES.has(resolvedRel)
            || resolvedRel.startsWith('nova/src/server/')
            || /^nova\/src\/nova_plugin\/conquest\/[^/]*_weights\.json$/.test(resolvedRel)
        ) {
            return true;
        }
    }
    return false;
}

export function checkBrowserImportBoundary(
    prodFiles: string[],
    violations: Violation[],
    options: {
        root?: string;
        allowlist?: ReadonlyMap<string, ReadonlySet<string>>;
    } = {},
): void {
    const root = options.root ?? REPO_ROOT;
    const allowlist = options.allowlist ?? DEFAULT_BROWSER_BOUNDARY_ALLOWLIST;

    const browserEntryFiles = prodFiles.filter(f => {
        const rel = normalizeRel(root, f);
        return rel === 'nova/src/browser.ts'
            || rel === 'nova/src/nova_plugin/client_system_plugin.ts'
            || rel.startsWith('nova/src/client/')
            || rel.startsWith('nova/src/display/')
            || rel.startsWith('nova/src/spaceport/');
    });

    const visited = new Set<string>();
    const reportedEdges = new Set<string>();
    const queue: Array<{ file: string; origin: string }> = browserEntryFiles.map(file => ({
        file,
        origin: normalizeRel(root, file),
    }));

    while (queue.length > 0) {
        const current = queue.shift()!;
        const relPath = normalizeRel(root, current.file);
        if (visited.has(relPath)) {
            continue;
        }
        visited.add(relPath);

        if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(current.file)) {
            continue;
        }

        const content = readFileSync(current.file, 'utf8');
        const sourceFile = ts.createSourceFile(current.file, content, ts.ScriptTarget.Latest, true);
        const imports = extractModuleImports(sourceFile);

        for (const imp of imports) {
            if (imp.isTypeOnly) {
                continue;
            }
            const resolved = resolveLocalModule(current.file, imp.spec, root);
            const resolvedRel = resolved ? normalizeRel(root, resolved) : undefined;

            if (isForbiddenBrowserImport(imp.spec, resolvedRel)) {
                if (imp.isTypeOnly) {
                    continue;
                }
                const allowedSpecs = allowlist.get(relPath);
                if (allowedSpecs?.has(imp.spec)) {
                    continue;
                }
                const edgeKey = `${relPath}:${imp.line}:${imp.spec}`;
                if (!reportedEdges.has(edgeKey)) {
                    reportedEdges.add(edgeKey);
                    const viaNote = relPath === current.origin
                        ? ''
                        : ` (reachable from ${current.origin})`;
                    violations.push({
                        rule: 'browser-import-boundary',
                        file: relPath,
                        line: imp.line,
                        message: `Browser graph imports forbidden server-only AI/RL dependency "${imp.spec}"${viaNote}`,
                    });
                }
                continue;
            }

            if (resolved && resolvedRel && !visited.has(resolvedRel)) {
                queue.push({ file: resolved, origin: current.origin });
            }
        }
    }
}

export function checkNumericDebugIds(
    violations: Violation[],
    options: { root?: string; objectsDir?: string } = {},
): void {
    const root = options.root ?? REPO_ROOT;
    const objectsDir = options.objectsDir ?? path.join(root, 'nova/objects');
    const files = walkFiles(root, objectsDir, () => true);
    const numericDebugPattern = /\bdebug:[0-9]+\b/i;
    const filenameNumericDebugPattern = /debug(?:%3A|:)[0-9]+(?:\.|$)/i;

    for (const file of files) {
        const relPath = normalizeRel(root, file);
        if (filenameNumericDebugPattern.test(path.basename(file))) {
            violations.push({
                rule: 'no-numeric-debug-id',
                file: relPath,
                message: 'Numeric debug:<digits> filename aliases nova:<digits> via sameResourceId',
            });
        }
        if (file.endsWith('.json')) {
            const content = readFileSync(file, 'utf8');
            const lines = content.split('\n');
            for (let i = 0; i < lines.length; i++) {
                if (numericDebugPattern.test(lines[i])) {
                    violations.push({
                        rule: 'no-numeric-debug-id',
                        file: relPath,
                        line: i + 1,
                        message: 'Numeric debug:<digits> resource ID aliases nova:<digits> via sameResourceId',
                    });
                }
            }
        }
    }
}

function extractStaticString(expr: ts.Expression): string | undefined {
    const unwrapped = unwrapExpression(expr);
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
        return unwrapped.text;
    }
    return undefined;
}

export function checkMacIntoshTextDecoder(
    violations: Violation[],
    options: { root?: string; files?: string[] } = {},
): void {
    const root = options.root ?? REPO_ROOT;
    let files: string[];
    if (options.files) {
        files = options.files;
    } else {
        files = [];
        for (const dirName of ALL_CODE_ROOTS) {
            const dir = path.join(root, dirName);
            try {
                if (statSync(dir).isDirectory()) {
                    walkFiles(root, dir, rel => /\.(?:ts|tsx|js|mjs|cjs)$/.test(rel), files);
                }
            } catch {
                // Optional directory
            }
        }
    }

    for (const file of files) {
        const relPath = normalizeRel(root, file);
        if (relPath === 'scripts/check_invariants.ts' || relPath === 'scripts/check_invariants_test.ts') {
            continue;
        }
        const content = readFileSync(file, 'utf8');
        if (!content.includes('TextDecoder')) {
            continue;
        }
        const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);

        function visit(node: ts.Node) {
            if (
                (ts.isNewExpression(node) || ts.isCallExpression(node))
                && node.arguments
                && node.arguments.length >= 1
            ) {
                const callee = node.expression.getText(sourceFile);
                if (callee === 'TextDecoder' || callee.endsWith('.TextDecoder')) {
                    const encoding = extractStaticString(node.arguments[0]);
                    if (encoding !== undefined && MACROMAN_ENCODING_ALIASES.test(encoding.trim())) {
                        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
                        violations.push({
                            rule: 'no-macintosh-text-decoder',
                            file: relPath,
                            line: line + 1,
                            message: `Use decodeMacRoman from resource_fork instead of TextDecoder("${encoding}") (unsupported in Bun)`,
                        });
                    }
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(sourceFile);
    }
}

export function checkTsSuppressions(
    prodFiles: string[],
    violations: Violation[],
    options: { root?: string } = {},
): void {
    const root = options.root ?? REPO_ROOT;
    const pattern = /@ts-(?:ignore|expect-error|nocheck)\b/;

    for (const file of prodFiles) {
        const content = readFileSync(file, 'utf8');
        if (!content.includes('@ts-')) {
            continue;
        }
        const relPath = normalizeRel(root, file);
        const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
        const commentRanges = new Map<number, ts.CommentRange>();

        function collectComments(node: ts.Node) {
            for (const range of ts.getLeadingCommentRanges(content, node.pos) ?? []) {
                commentRanges.set(range.pos, range);
            }
            for (const child of node.getChildren(sourceFile)) {
                collectComments(child);
            }
            for (const range of ts.getTrailingCommentRanges(content, node.end) ?? []) {
                commentRanges.set(range.pos, range);
            }
        }
        collectComments(sourceFile);

        const sortedRanges = [...commentRanges.values()].sort((a, b) => a.pos - b.pos);
        for (const range of sortedRanges) {
            const commentText = content.slice(range.pos, range.end);
            if (pattern.test(commentText)) {
                const { line } = sourceFile.getLineAndCharacterOfPosition(range.pos);
                violations.push({
                    rule: 'no-ts-suppression',
                    file: relPath,
                    line: line + 1,
                    message: 'Do not use @ts-ignore, @ts-expect-error, or @ts-nocheck in production TypeScript',
                });
            }
        }
    }
}

export function checkNoImmer(
    prodFiles: string[],
    violations: Violation[],
    options: { root?: string } = {},
): void {
    const root = options.root ?? REPO_ROOT;

    for (const file of prodFiles) {
        const content = readFileSync(file, 'utf8');
        if (!content.includes('immer')) {
            continue;
        }
        const relPath = normalizeRel(root, file);
        const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);

        for (const imp of extractModuleImports(sourceFile)) {
            if (imp.spec === 'immer' || imp.spec.startsWith('immer/')) {
                violations.push({
                    rule: 'no-immer',
                    file: relPath,
                    line: imp.line,
                    message: `Do not import "${imp.spec}" in production TypeScript; use plain mutable objects and nova_ecs/patch`,
                });
            }
        }

        function visit(node: ts.Node) {
            if (
                ts.isCallExpression(node)
                && ts.isPropertyAccessExpression(node.expression)
                && ts.isIdentifier(node.expression.expression)
                && node.expression.expression.text === 'Symbol'
                && node.expression.name.text === 'for'
                && node.arguments.length >= 1
            ) {
                const key = extractStaticString(node.arguments[0]);
                if (key === 'immer-state') {
                    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
                    violations.push({
                        rule: 'no-immer',
                        file: relPath,
                        line: line + 1,
                        message: `Do not inspect Symbol.for('immer-state') in production TypeScript`,
                    });
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(sourceFile);
    }
}

export function runAllInvariants(root: string = REPO_ROOT): { prodFileCount: number; violations: Violation[] } {
    const prodTsFiles: string[] = [];
    for (const dirName of PROD_TS_ROOTS) {
        walkFiles(root, path.join(root, dirName), isProdTs, prodTsFiles);
    }
    prodTsFiles.sort();

    const violations: Violation[] = [];
    checkSingletonStepSystems(prodTsFiles, violations, { root });
    checkServerImportBoundary(prodTsFiles, violations, { root });
    checkBrowserImportBoundary(prodTsFiles, violations, { root });
    checkNumericDebugIds(violations, { root });
    checkMacIntoshTextDecoder(violations, { root });
    checkTsSuppressions(prodTsFiles, violations, { root });
    checkNoImmer(prodTsFiles, violations, { root });

    return { prodFileCount: prodTsFiles.length, violations };
}

const isEntrypoint = Boolean(
    process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url),
);

if (isEntrypoint) {
    const { prodFileCount, violations } = runAllInvariants(REPO_ROOT);
    if (violations.length > 0) {
        console.error(`Found ${violations.length} invariant violation(s):`);
        for (const v of violations) {
            const loc = v.line !== undefined ? `${v.file}:${v.line}` : v.file;
            console.error(`  [${v.rule}] ${loc}: ${v.message}`);
        }
        process.exit(1);
    }
    console.log(`All 7 invariant checks passed across ${prodFileCount} production TypeScript files.`);
}
