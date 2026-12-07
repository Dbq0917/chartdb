/**
 * Shared statement accounting for SQL export and import.
 *
 * Both sides of the pipeline answer the same question for every statement:
 * is it written into the generated script (and committed with the
 * transaction), or is it dropped into the dead-letter list?
 *
 * Invariants enforced here:
 *  - every source statement is assigned to exactly one bucket;
 *  - identity/deduplication is based on the normalized statement body
 *    (whitespace and trailing semicolons are canonicalized; keyword case,
 *    quoted identifiers and string literals are preserved);
 *  - dead letters keep their full original body, kind and name, so skipped
 *    triggers/functions can be reviewed instead of disappearing behind a
 *    one-line warning.
 */

export type SqlStatementBucket = 'accepted' | 'dead-letter' | 'ignored';

export type RoutineKind =
    | 'trigger'
    | 'function'
    | 'procedure'
    | 'event'
    | 'unknown-routine';

/**
 * Canonical identity of a SQL statement body.
 *
 * Only formatting is normalized: BOM/line endings, runs of whitespace
 * (including newlines/indentation) and the trailing statement terminator.
 * Keyword case, quoted identifiers and string literals are intentionally
 * untouched so statements that differ in meaningful text never collapse.
 */
export function normalizeSqlStatementBody(sql: string): string {
    if (!sql) {
        return '';
    }

    const normalized = sql
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
        .trim()
        .replace(/;+\s*$/, '')
        .trim();

    // Collapse whitespace only outside quoted regions so that meaningful
    // text inside string literals and quoted identifiers is preserved.
    let result = '';
    let index = 0;
    let quoteChar: string | null = null;

    while (index < normalized.length) {
        const char = normalized[index];

        if (quoteChar) {
            result += char;
            if (char === '\\' && index + 1 < normalized.length) {
                result += normalized[index + 1];
                index += 2;
                continue;
            }
            if (char === quoteChar) {
                if (normalized[index + 1] === quoteChar) {
                    result += normalized[index + 1];
                    index += 2;
                    continue;
                }
                quoteChar = null;
            }
            index += 1;
            continue;
        }

        if (char === "'" || char === '"' || char === '`') {
            quoteChar = char;
            result += char;
            index += 1;
            continue;
        }

        if (/\s/.test(char)) {
            result += ' ';
            while (index < normalized.length && /\s/.test(normalized[index])) {
                index += 1;
            }
            continue;
        }

        result += char;
        index += 1;
    }

    return result.trim();
}

/**
 * Remove duplicate statements, keeping the first occurrence of every
 * normalized body. The original text of the first occurrence is preserved.
 */
export function dedupeSqlStatements(sqlStatements: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];

    for (const statement of sqlStatements) {
        const key = normalizeSqlStatementBody(statement);
        if (!key || seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push(statement);
    }

    return result;
}

export interface SplitSqlStatement {
    /** Complete statement text as extracted (original formatting, trimmed). */
    sql: string;
    /** 1-based line where the statement starts in the source script. */
    startLine: number;
    /** 1-based line where the statement ends in the source script. */
    endLine: number;
}

export interface SplitSqlOptions {
    dialect?: 'mysql' | 'sqlite' | 'postgres' | 'sqlserver' | 'generic';
    /** Honor MySQL `DELIMITER` client directives (defaults to true). */
    honorDelimiterDirectives?: boolean;
}

interface ScannerState {
    inSingleQuote: boolean;
    inDoubleQuote: boolean;
    inBacktick: boolean;
    inBracket: boolean;
    inLineComment: boolean;
    blockCommentDepth: number;
    dollarTag: string | null;
    blockDepth: number;
    caseDepth: number;
    delimiter: string;
}

const WORD_CHAR = /[A-Za-z0-9_$]/;

function isWordChar(char: string | undefined): boolean {
    return !!char && WORD_CHAR.test(char);
}

/**
 * Split a SQL dump into complete statements.
 *
 * The splitter is quote/comment aware and understands the constructs that
 * hide semicolons inside routine bodies:
 *  - single/double/backtick/bracket quoted identifiers and strings;
 *  - `--` line comments and nested block comments;
 *  - PostgreSQL dollar-quoted bodies (`$$ ... $$`, `$tag$ ... $tag$`);
 *  - MySQL `DELIMITER //` style client directives;
 *  - `CREATE TRIGGER ... BEGIN ... END` compound blocks (with
 *    `CASE ... END` expressions tracked separately).
 */
export function splitSqlStatements(
    sqlContent: string,
    options: SplitSqlOptions = {}
): SplitSqlStatement[] {
    const { dialect = 'generic', honorDelimiterDirectives = true } = options;
    const statements: SplitSqlStatement[] = [];

    const state: ScannerState = {
        inSingleQuote: false,
        inDoubleQuote: false,
        inBacktick: false,
        inBracket: false,
        inLineComment: false,
        blockCommentDepth: 0,
        dollarTag: null,
        blockDepth: 0,
        caseDepth: 0,
        delimiter: ';',
    };

    let buffer = '';
    let statementStartLine = 1;
    let line = 1;
    let i = 0;

    const pushStatement = (endLine: number) => {
        const sql = buffer.trim();
        if (sql) {
            statements.push({
                sql,
                startLine: statementStartLine,
                endLine,
            });
        }
        buffer = '';
        statementStartLine = endLine + 1;
    };

    const atLineStart = (index: number): boolean =>
        index === 0 || sqlContent[index - 1] === '\n';

    while (i < sqlContent.length) {
        const char = sqlContent[i];
        const nextChar = sqlContent[i + 1];

        if (char === '\n') {
            line += 1;
            state.inLineComment = false;
            buffer += char;
            i += 1;
            continue;
        }

        // Custom client delimiters (e.g. MySQL `DELIMITER //` or `$$`) take
        // precedence over quote/dollar parsing. Quoted/comment regions have
        // already continued the loop before reaching this point.
        if (
            state.delimiter !== ';' &&
            state.blockDepth === 0 &&
            sqlContent.startsWith(state.delimiter, i)
        ) {
            buffer += state.delimiter;
            i += state.delimiter.length;
            pushStatement(line);
            continue;
        }

        // MySQL client delimiter directive: DELIMITER <token>
        if (
            honorDelimiterDirectives &&
            atLineStart(i) &&
            state.blockCommentDepth === 0 &&
            !state.dollarTag &&
            !state.inSingleQuote &&
            !state.inDoubleQuote &&
            !state.inBacktick &&
            !state.inBracket
        ) {
            const directiveMatch = sqlContent
                .slice(i)
                .match(/^[ \t]*DELIMITER[ \t]+([^\s]+)[ \t]*(?:\r?\n|$)/i);
            if (directiveMatch && directiveMatch[1]) {
                state.delimiter = directiveMatch[1];
                const consumed = directiveMatch[0].length;
                if (buffer.trim()) {
                    pushStatement(line);
                }
                i += consumed;
                if (sqlContent[i - 1] === '\n') {
                    line += 1;
                }
                statementStartLine = line;
                continue;
            }
        }

        // Line comments
        if (
            !state.inSingleQuote &&
            !state.inDoubleQuote &&
            !state.inBacktick &&
            !state.inBracket &&
            state.blockCommentDepth === 0 &&
            !state.dollarTag &&
            char === '-' &&
            nextChar === '-'
        ) {
            state.inLineComment = true;
            buffer += char + nextChar;
            i += 2;
            continue;
        }

        if (state.inLineComment) {
            buffer += char;
            i += 1;
            continue;
        }

        // Block comments (nested, as supported by PostgreSQL)
        if (
            !state.inSingleQuote &&
            !state.inDoubleQuote &&
            !state.inBacktick &&
            !state.inBracket &&
            !state.dollarTag &&
            char === '/' &&
            nextChar === '*'
        ) {
            state.blockCommentDepth += 1;
            buffer += char + nextChar;
            i += 2;
            continue;
        }

        if (state.blockCommentDepth > 0) {
            if (char === '*' && nextChar === '/') {
                state.blockCommentDepth -= 1;
                buffer += char + nextChar;
                i += 2;
                continue;
            }
            buffer += char;
            i += 1;
            continue;
        }

        // Dollar-quoted bodies (PostgreSQL)
        if (
            !state.inSingleQuote &&
            !state.inDoubleQuote &&
            !state.inBacktick &&
            !state.inBracket &&
            char === '$'
        ) {
            if (state.dollarTag) {
                if (sqlContent.startsWith(state.dollarTag, i)) {
                    buffer += state.dollarTag;
                    i += state.dollarTag.length;
                    state.dollarTag = null;
                    continue;
                }
            } else {
                const dollarMatch = sqlContent
                    .slice(i)
                    .match(/^\$[A-Za-z_0-9]*\$/);
                if (dollarMatch) {
                    state.dollarTag = dollarMatch[0];
                    buffer += dollarMatch[0];
                    i += dollarMatch[0].length;
                    continue;
                }
            }
        }

        if (state.dollarTag) {
            buffer += char;
            i += 1;
            continue;
        }

        // Single-quoted strings (with '' escaping)
        if (!state.inSingleQuote && char === "'") {
            state.inSingleQuote = true;
            buffer += char;
            i += 1;
            continue;
        }
        if (state.inSingleQuote) {
            if (char === "'") {
                if (nextChar === "'") {
                    buffer += char + nextChar;
                    i += 2;
                    continue;
                }
                state.inSingleQuote = false;
            }
            buffer += char;
            i += 1;
            continue;
        }

        // Double-quoted identifiers (with "" escaping)
        if (!state.inDoubleQuote && char === '"') {
            state.inDoubleQuote = true;
            buffer += char;
            i += 1;
            continue;
        }
        if (state.inDoubleQuote) {
            if (char === '"' && nextChar === '"') {
                buffer += char + nextChar;
                i += 2;
                continue;
            }
            if (char === '"') {
                state.inDoubleQuote = false;
            }
            buffer += char;
            i += 1;
            continue;
        }

        // Backtick-quoted identifiers (MySQL)
        if (dialect === 'mysql' && !state.inBacktick && char === '`') {
            state.inBacktick = true;
            buffer += char;
            i += 1;
            continue;
        }
        if (state.inBacktick) {
            if (char === '`' && nextChar === '`') {
                buffer += char + nextChar;
                i += 2;
                continue;
            }
            if (char === '`') {
                state.inBacktick = false;
            }
            buffer += char;
            i += 1;
            continue;
        }

        // Bracket-quoted identifiers (SQL Server)
        if (dialect === 'sqlserver' && !state.inBracket && char === '[') {
            state.inBracket = true;
            buffer += char;
            i += 1;
            continue;
        }
        if (state.inBracket) {
            if (char === ']') {
                state.inBracket = false;
            }
            buffer += char;
            i += 1;
            continue;
        }

        // Keyword tracking for compound BEGIN ... END blocks and CASE ... END
        if (!isWordChar(sqlContent[i - 1])) {
            const keywordMatch = sqlContent
                .slice(i)
                .match(/^(BEGIN|END|CASE)\b/i);
            if (keywordMatch) {
                const keyword = keywordMatch[1].toUpperCase();
                if (keyword === 'BEGIN') {
                    const afterBegin = sqlContent
                        .slice(i + keywordMatch[0].length)
                        .match(/^\s+(TRANSACTION|WORK)\b/i);
                    const terminatesImmediately =
                        /^\s*[;]/.test(
                            sqlContent.slice(i + keywordMatch[0].length)
                        ) ||
                        /^\s*$/.test(
                            sqlContent.slice(i + keywordMatch[0].length)
                        );
                    if (!afterBegin && !terminatesImmediately) {
                        state.blockDepth += 1;
                    }
                } else if (keyword === 'CASE') {
                    state.caseDepth += 1;
                } else if (keyword === 'END') {
                    if (state.caseDepth > 0) {
                        state.caseDepth -= 1;
                    } else if (state.blockDepth > 0) {
                        state.blockDepth -= 1;
                    }
                }
                buffer += keywordMatch[0];
                i += keywordMatch[0].length;
                continue;
            }
        }

        // Default statement terminator (semicolon)
        if (state.blockDepth === 0 && char === ';') {
            buffer += char;
            i += 1;
            pushStatement(line);
            continue;
        }

        buffer += char;
        i += 1;
    }

    if (buffer.trim()) {
        statements.push({
            sql: buffer.trim(),
            startLine: statementStartLine,
            endLine: line,
        });
    }

    return statements;
}

export interface RoutineClassification {
    kind: RoutineKind;
    name?: string;
}

/**
 * Remove leading SQL comments (line and block comments, including MySQL
 * conditional version comments) so a routine header preceded by comment
 * lines is still classified. The original statement text is never mutated.
 */
function stripLeadingSqlComments(statement: string): string {
    let text = statement;
    for (;;) {
        const trimmed = text.trimStart();
        if (trimmed !== text) {
            text = trimmed;
            continue;
        }
        if (text.startsWith('--')) {
            const newlineIndex = text.indexOf('\n');
            text = newlineIndex === -1 ? '' : text.slice(newlineIndex + 1);
            continue;
        }
        if (text.startsWith('/*')) {
            const commentEnd = text.indexOf('*/');
            if (commentEnd === -1) {
                return '';
            }
            text = text.slice(commentEnd + 2);
            continue;
        }
        return text;
    }
}

const ROUTINE_KEYWORD_PATTERN =
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?(TRIGGER|FUNCTION|PROCEDURE|EVENT)\b/i;

const ROUTINE_NAME_PATTERN =
    /(?:TRIGGER|FUNCTION|PROCEDURE|EVENT)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:`[A-Za-z0-9_$]+`|"[A-Za-z0-9_$]+"|\[[^\]]+\]|[A-Za-z0-9_$]+)\s*\.\s*)?(?:`([A-Za-z0-9_$]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z0-9_$]+))/i;

function routineKindFromKeyword(keyword: string): RoutineKind {
    switch (keyword.toUpperCase()) {
        case 'TRIGGER':
            return 'trigger';
        case 'FUNCTION':
            return 'function';
        case 'PROCEDURE':
            return 'procedure';
        default:
            return 'event';
    }
}

/**
 * Detect whether a complete statement is a trigger/function/procedure/event
 * definition and extract its object name.
 */
export function classifyRoutineStatement(
    statement: string
): RoutineClassification | null {
    const head = stripLeadingSqlComments(statement).trim();

    const keywordMatch = head.match(ROUTINE_KEYWORD_PATTERN);
    if (!keywordMatch || !keywordMatch[1]) {
        return null;
    }

    const kind = routineKindFromKeyword(keywordMatch[1]);
    const nameMatch = head.match(ROUTINE_NAME_PATTERN);
    const name = nameMatch
        ? [nameMatch[1], nameMatch[2], nameMatch[3], nameMatch[4]].find(
              (capture) => !!capture
          )
        : undefined;

    return { kind, name };
}

export const ROUTINE_SKIP_REASONS: Record<RoutineKind, string> = {
    trigger:
        'Trigger definitions are not represented in ChartDB diagrams and were skipped.',
    function:
        'Function definitions are not represented in ChartDB diagrams and were skipped.',
    procedure:
        'Stored procedure definitions are not represented in ChartDB diagrams and were skipped.',
    event: 'Scheduled event definitions are not represented in ChartDB diagrams and were skipped.',
    'unknown-routine':
        'Routine definitions are not represented in ChartDB diagrams and were skipped.',
};

export interface DeadLetterStatement {
    /** 1-based position of the statement in the source script. */
    index: number;
    kind: RoutineKind | string;
    name?: string;
    /** Full original statement body, including its compound body and terminator. */
    sql: string;
    /** Normalized body used for dedup identity. */
    normalizedBody: string;
    reason: string;
    /** Number of occurrences of the same normalized body in the source. */
    occurrences: number;
    /** Source line range, useful for jumping to the original dump. */
    startLine: number;
    endLine: number;
}

export interface DeadLetterReport {
    /** Unique skipped statements (deduped by normalized body), first-seen order. */
    deadLetters: DeadLetterStatement[];
    /** Count of unique skipped statements. */
    skippedCount: number;
    /** Total routine statement occurrences before dedup. */
    totalOccurrences: number;
    /** Extra occurrences collapsed by normalized-body dedup. */
    duplicateOccurrences: number;
    /** Count per routine kind (unique statements). */
    countsByKind: Record<string, number>;
    /** Human-readable, count-aware warnings suitable for toasts/logs. */
    warnings: string[];
}

export interface CollectDeadLettersOptions extends SplitSqlOptions {
    /** Kinds to collect. Defaults to trigger/function/procedure/event. */
    kinds?: RoutineKind[];
}

const DEFAULT_DEAD_LETTER_KINDS: RoutineKind[] = [
    'trigger',
    'function',
    'procedure',
    'event',
];

/**
 * Split a dump, find every skipped routine (trigger/function/...) and build
 * the dead-letter list. Duplicate bodies are collapsed by normalized text;
 * every unique statement is recorded exactly once.
 */
export function collectDeadLetters(
    sqlContent: string,
    options: CollectDeadLettersOptions = {}
): DeadLetterReport {
    const wantedKinds = new Set<RoutineKind>(
        options.kinds ?? DEFAULT_DEAD_LETTER_KINDS
    );

    const statements = splitSqlStatements(sqlContent, {
        dialect: options.dialect,
        honorDelimiterDirectives: options.honorDelimiterDirectives,
    });

    const byKey = new Map<string, DeadLetterStatement>();
    let totalOccurrences = 0;

    statements.forEach((statement, position) => {
        const classification = classifyRoutineStatement(statement.sql);
        if (!classification || !wantedKinds.has(classification.kind)) {
            return;
        }

        totalOccurrences += 1;

        const normalizedBody = normalizeSqlStatementBody(statement.sql);
        const existing = byKey.get(normalizedBody);
        if (existing) {
            existing.occurrences += 1;
            return;
        }

        byKey.set(normalizedBody, {
            index: position + 1,
            kind: classification.kind,
            name: classification.name,
            sql: statement.sql,
            normalizedBody,
            reason: ROUTINE_SKIP_REASONS[classification.kind],
            occurrences: 1,
            startLine: statement.startLine,
            endLine: statement.endLine,
        });
    });

    const deadLetters = Array.from(byKey.values());
    const skippedCount = deadLetters.length;
    const duplicateOccurrences = totalOccurrences - skippedCount;
    const countsByKind: Record<string, number> = {};
    for (const letter of deadLetters) {
        countsByKind[letter.kind] = (countsByKind[letter.kind] ?? 0) + 1;
    }

    const warnings: string[] = [];
    if (skippedCount > 0) {
        const kindLabels: Record<string, string> = {
            trigger: 'trigger(s)',
            function: 'function(s)',
            procedure: 'procedure(s)',
            event: 'event(s)',
            'unknown-routine': 'routine(s)',
        };
        const breakdown = DEFAULT_DEAD_LETTER_KINDS.filter(
            (kind) => (countsByKind[kind] ?? 0) > 0
        )
            .map((kind) => `${countsByKind[kind]} ${kindLabels[kind]}`)
            .join(', ');

        warnings.push(
            `Skipped ${skippedCount} unsupported SQL statement${
                skippedCount === 1 ? '' : 's'
            } during import (${breakdown}). Their full bodies are kept in the dead-letter list.`
        );

        for (const letter of deadLetters) {
            const label = letter.name
                ? `${letter.kind} "${letter.name}"`
                : letter.kind;
            warnings.push(
                `Skipped ${label} (lines ${letter.startLine}-${letter.endLine}); body retained in dead-letter list.`
            );
        }
    }

    return {
        deadLetters,
        skippedCount,
        totalOccurrences,
        duplicateOccurrences,
        countsByKind,
        warnings,
    };
}

export interface TransactionWrapOptions {
    /** Leading comment line(s), e.g. `-- MySQL database export`. */
    header: string;
    /** Transaction start marker, e.g. `START TRANSACTION;`. */
    begin: string;
    /** Transaction end marker, default `COMMIT;`. */
    commit?: string;
    /** Optional statements emitted between the header and BEGIN
     *  (e.g. SQLite `PRAGMA foreign_keys = ON;`). */
    preamble?: string;
    /** Assembled body statements. Surrounding whitespace is trimmed. */
    body: string;
    /** Number of blank lines kept between control markers and the body. */
    blankLines?: number;
}

/**
 * Wrap an export script in a balanced transaction with one canonical spacing
 * convention shared by every dialect:
 *
 * ```
 * <header>
 * [<preamble>
 * ]<begin>
 *
 * <body>
 *
 * <commit>
 * ```
 *
 * BEGIN and COMMIT are always emitted together, and an empty body never
 * produces a dangling COMMIT or an empty transaction wrapper.
 */
export function wrapSqlScriptWithTransaction(
    options: TransactionWrapOptions
): string {
    const {
        header,
        begin,
        commit = 'COMMIT;',
        preamble = '',
        body,
        blankLines = 1,
    } = options;

    const headerLines = header
        .trim()
        .split('\n')
        .map((line) => line.trimEnd());
    const preambleLines = preamble
        .trim()
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0);
    const beginLine = begin.trim();
    const commitLine = commit.trim();
    const bodyText = body.trim();

    const lines: string[] = [...headerLines];
    if (preambleLines.length > 0) {
        lines.push(...preambleLines);
        // Keep the preamble visually separated from the transaction start.
        lines.push('');
    }
    lines.push(beginLine);

    if (bodyText.length > 0) {
        for (let index = 0; index < blankLines; index += 1) {
            lines.push('');
        }
        lines.push(...bodyText.split('\n').map((line) => line.trimEnd()));
        for (let index = 0; index < blankLines; index += 1) {
            lines.push('');
        }
        lines.push(commitLine);
    } else {
        // No statements to commit: emit only the header/preamble so the script
        // never contains an unmatched transaction marker.
        while (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
        }
        if (lines[lines.length - 1] === beginLine) {
            lines.pop();
        }
    }

    return `${lines.join('\n')}\n`;
}

export interface SqlStatementEntry {
    index: number;
    sql: string;
    normalizedBody: string;
    kind: string;
    name?: string;
    reason?: string;
    occurrences: number;
    startLine: number;
    endLine: number;
}

/**
 * Small ledger enforcing the "one statement, one bucket" invariant while
 * assembling or auditing a script. Statements are keyed by normalized body;
 * recording the same body twice increments its occurrence count instead of
 * creating a second placement.
 */
export class SqlStatementLedger {
    private readonly entries = new Map<string, SqlStatementEntry>();
    private readonly buckets = new Map<string, Set<SqlStatementBucket>>();

    record(entry: {
        sql: string;
        bucket: SqlStatementBucket;
        kind?: string;
        name?: string;
        reason?: string;
        line?: number;
    }): SqlStatementEntry {
        const normalizedBody = normalizeSqlStatementBody(entry.sql);
        const existing = this.entries.get(normalizedBody);
        if (existing) {
            existing.occurrences += 1;
            this.buckets.get(normalizedBody)?.add(entry.bucket);
            return existing;
        }

        const ledgerEntry: SqlStatementEntry = {
            index: this.entries.size + 1,
            sql: entry.sql.trim(),
            normalizedBody,
            kind: entry.kind ?? 'other',
            name: entry.name,
            reason: entry.reason,
            occurrences: 1,
            startLine: entry.line ?? 1,
            endLine: entry.line ?? 1,
        };
        this.entries.set(normalizedBody, ledgerEntry);
        this.buckets.set(
            normalizedBody,
            new Set<SqlStatementBucket>([entry.bucket])
        );
        return ledgerEntry;
    }

    get uniqueStatements(): SqlStatementEntry[] {
        return Array.from(this.entries.values());
    }

    /** Bodies assigned to more than one bucket (invariant violation). */
    get conflicts(): Array<{
        normalizedBody: string;
        buckets: SqlStatementBucket[];
    }> {
        const result: Array<{
            normalizedBody: string;
            buckets: SqlStatementBucket[];
        }> = [];
        for (const [normalizedBody, bucketSet] of this.buckets) {
            if (bucketSet.size > 1) {
                result.push({
                    normalizedBody,
                    buckets: Array.from(bucketSet),
                });
            }
        }
        return result;
    }
}
