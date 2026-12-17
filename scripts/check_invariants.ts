import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    'nova_wasm',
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

interface Violation {
    rule: string;
    file: string;
    line?: number;
    message: string;
}

function walkFiles(dir: string, predicate: (relPath: string) => boolean, out: string[] = []): string[] {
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
        const relPath = path.relative(ROOT, fullPath).split(path.sep).join('/');
        if (entry.isDirectory()) {
            walkFiles(fullPath, predicate, out);
        } else if (entry.isFile() && predicate(relPath)) {
            out.push(fullPath);
        }
    }
    return out;
}

function isProdTs(relPath: string): boolean {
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

interface GlobalSymbols {
    nonComponents: Set<string>;
    components: Set<string>;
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
        if (callee === 'Provide' || callee === 'ProvideAsync') {
            const inner = expr.arguments[0];
            if (inner && ts.isObjectLiteralExpression(inner)) {
                const argsProp = inner.properties.find(
                    p => ts.isPropertyAssignment(p) && p.name.getText(sourceFile) === 'args',
                );
                if (argsProp && ts.isPropertyAssignment(argsProp)) {
                    const arr = unwrapExpression(argsProp.initializer);
                    if (ts.isArrayLiteralExpression(arr)) {
                        return arr.elements.some(el =>
                            !ts.isSpreadElement(el)
                            && argFiltersEntities(el, sourceFile, local, globalSymbols),
                        );
                    }
                }
            }
            return true;
        }
        if (callee === 'FirstAvailable') {
            return expr.arguments.some(a =>
                !ts.isSpreadElement(a)
                && argFiltersEntities(a, sourceFile, local, globalSymbols),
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

function checkSingletonStepSystems(prodFiles: string[], violations: Violation[]): void {
    const parsedFiles: Array<{ file: string; relPath: string; sourceFile: ts.SourceFile }> = [];
    const globalSymbols: GlobalSymbols = {
        nonComponents: new Set<string>(),
        components: new Set<string>(),
    };

    for (const file of prodFiles) {
        const content = readFileSync(file, 'utf8');
        if (!content.includes('System')
            && !content.includes('new Resource')
            && !content.includes('new EcsEvent')
            && !content.includes('new Query')
            && !content.includes('new Component')) {
            continue;
        }
        const relPath = path.relative(ROOT, file).split(path.sep).join('/');
        const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
        collectBindingsFromSource(sourceFile, globalSymbols.nonComponents, globalSymbols.components);
        if (content.includes('System')) {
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

        function visit(node: ts.Node) {
            if (ts.isNewExpression(node) && node.arguments && node.arguments.length >= 1) {
                const callee = node.expression.getText(sourceFile);
                if (callee === 'System' || callee === 'AsyncSystem'
                    || callee.endsWith('.System') || callee.endsWith('.AsyncSystem')) {
                    const config = unwrapExpression(node.arguments[0]);
                    if (ts.isObjectLiteralExpression(config)) {
                        let nameText = '<unnamed>';
                        let eventsInit: ts.Expression | undefined;
                        let argsInit: ts.Expression | undefined;

                        for (const prop of config.properties) {
                            if (ts.isPropertyAssignment(prop)) {
                                const key = prop.name.getText(sourceFile);
                                if (key === 'name') {
                                    nameText = prop.initializer.getText(sourceFile);
                                } else if (key === 'events') {
                                    eventsInit = prop.initializer;
                                } else if (key === 'args') {
                                    argsInit = prop.initializer;
                                }
                            } else if (ts.isShorthandPropertyAssignment(prop)) {
                                const key = prop.name.text;
                                if (key === 'events') {
                                    eventsInit = prop.name;
                                } else if (key === 'args') {
                                    argsInit = prop.name;
                                }
                            }
                        }

                        const listensToStep = !eventsInit || containsIdentifier(eventsInit, 'StepEvent');
                        if (listensToStep && argsInit) {
                            let resolved = unwrapExpression(argsInit);
                            if (ts.isIdentifier(resolved) && arrayAliases.has(resolved.text)) {
                                resolved = arrayAliases.get(resolved.text)!;
                            }
                            if (ts.isArrayLiteralExpression(resolved)) {
                                let hasEntityFilter = false;
                                for (const elem of resolved.elements) {
                                    if (ts.isSpreadElement(elem)) {
                                        hasEntityFilter = true;
                                        break;
                                    }
                                    if (argFiltersEntities(elem, sourceFile, local, globalSymbols)) {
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
                                        message: `StepEvent ${callee} ${nameText} has no entity component filter and no SingletonComponent`,
                                    });
                                }
                            }
                        }
                    }
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(sourceFile);
    }
}

function checkServerImportBoundary(prodFiles: string[], violations: Violation[]): void {
    const serverFiles = prodFiles.filter(f => {
        const rel = path.relative(ROOT, f).split(path.sep).join('/');
        return rel.startsWith('nova/src/server/');
    });

    for (const file of serverFiles) {
        const content = readFileSync(file, 'utf8');
        const relPath = path.relative(ROOT, file).split(path.sep).join('/');
        const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);

        function checkSpecifier(specifierNode: ts.StringLiteralLike) {
            const spec = specifierNode.text;
            for (const pattern of SERVER_FORBIDDEN_IMPORTS) {
                if (pattern.test(spec)) {
                    const { line } = sourceFile.getLineAndCharacterOfPosition(specifierNode.getStart(sourceFile));
                    violations.push({
                        rule: 'server-import-boundary',
                        file: relPath,
                        line: line + 1,
                        message: `Server module imports forbidden client/rendering dependency "${spec}"`,
                    });
                    break;
                }
            }
        }

        function visit(node: ts.Node) {
            if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
                checkSpecifier(node.moduleSpecifier);
            } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
                checkSpecifier(node.moduleSpecifier);
            } else if (
                ts.isCallExpression(node)
                && node.expression.kind === ts.SyntaxKind.ImportKeyword
                && node.arguments.length === 1
                && ts.isStringLiteral(node.arguments[0])
            ) {
                checkSpecifier(node.arguments[0]);
            }
            ts.forEachChild(node, visit);
        }
        visit(sourceFile);
    }
}

function checkNumericDebugIds(violations: Violation[]): void {
    const objectsDir = path.join(ROOT, 'nova/objects');
    const files = walkFiles(objectsDir, () => true);
    const numericDebugPattern = /\bdebug:[0-9]+\b/;
    const encodedNumericDebugPattern = /debug%3A[0-9]+/i;

    for (const file of files) {
        const relPath = path.relative(ROOT, file).split(path.sep).join('/');
        if (encodedNumericDebugPattern.test(path.basename(file))) {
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

function checkMacIntoshTextDecoder(violations: Violation[]): void {
    const pattern = /new\s+TextDecoder\s*\(\s*['"]macintosh['"]\s*\)/;
    const files: string[] = [];
    for (const root of ALL_CODE_ROOTS) {
        const dir = path.join(ROOT, root);
        try {
            if (statSync(dir).isDirectory()) {
                walkFiles(dir, rel => /\.(?:ts|tsx|js|mjs|cjs)$/.test(rel), files);
            }
        } catch {
            // Optional directory
        }
    }
    const selfRel = 'scripts/check_invariants.ts';
    for (const file of files) {
        const relPath = path.relative(ROOT, file).split(path.sep).join('/');
        if (relPath === selfRel) {
            continue;
        }
        const content = readFileSync(file, 'utf8');
        if (!content.includes('TextDecoder')) {
            continue;
        }
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (pattern.test(lines[i])) {
                violations.push({
                    rule: 'no-macintosh-text-decoder',
                    file: relPath,
                    line: i + 1,
                    message: 'Use decodeMacRoman from resource_fork instead of new TextDecoder("macintosh") (unsupported in Bun)',
                });
            }
        }
    }
}

function checkTsSuppressions(prodFiles: string[], violations: Violation[]): void {
    const pattern = /@ts-(?:ignore|expect-error)\b/;
    for (const file of prodFiles) {
        const content = readFileSync(file, 'utf8');
        if (!content.includes('@ts-')) {
            continue;
        }
        const relPath = path.relative(ROOT, file).split(path.sep).join('/');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
            if (pattern.test(lines[i])) {
                violations.push({
                    rule: 'no-ts-suppression',
                    file: relPath,
                    line: i + 1,
                    message: 'Do not use @ts-ignore or @ts-expect-error in production TypeScript',
                });
            }
        }
    }
}

const prodTsFiles: string[] = [];
for (const root of PROD_TS_ROOTS) {
    walkFiles(path.join(ROOT, root), isProdTs, prodTsFiles);
}
prodTsFiles.sort();

const violations: Violation[] = [];
checkSingletonStepSystems(prodTsFiles, violations);
checkServerImportBoundary(prodTsFiles, violations);
checkNumericDebugIds(violations);
checkMacIntoshTextDecoder(violations);
checkTsSuppressions(prodTsFiles, violations);

if (violations.length > 0) {
    console.error(`Found ${violations.length} invariant violation(s):`);
    for (const v of violations) {
        const loc = v.line !== undefined ? `${v.file}:${v.line}` : v.file;
        console.error(`  [${v.rule}] ${loc}: ${v.message}`);
    }
    process.exit(1);
}

console.log(`All 5 invariant checks passed across ${prodTsFiles.length} production TypeScript files.`);
