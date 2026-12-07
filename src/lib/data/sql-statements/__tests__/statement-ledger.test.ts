import { describe, it, expect } from 'vitest';
import {
    normalizeSqlStatementBody,
    dedupeSqlStatements,
    splitSqlStatements,
    classifyRoutineStatement,
    collectDeadLetters,
    wrapSqlScriptWithTransaction,
    SqlStatementLedger,
} from '../statement-ledger';

describe('normalizeSqlStatementBody', () => {
    it('canonicalizes whitespace, line endings and trailing semicolons', () => {
        expect(
            normalizeSqlStatementBody(
                '  CREATE TRIGGER t\n  AFTER INSERT\nBEGIN\n  UPDATE x;\nEND;\n'
            )
        ).toBe('CREATE TRIGGER t AFTER INSERT BEGIN UPDATE x; END');
    });

    it('preserves keyword case and quoted text', () => {
        const input = `create table "MyTable" ("Col" varchar(10) default 'A  B');`;
        expect(normalizeSqlStatementBody(input)).toBe(
            `create table "MyTable" ("Col" varchar(10) default 'A  B')`
        );
    });

    it('returns empty string for empty input', () => {
        expect(normalizeSqlStatementBody('   ')).toBe('');
    });
});

describe('dedupeSqlStatements', () => {
    it('keeps the first occurrence keyed by normalized body', () => {
        const first = 'CREATE TABLE a (\n id INT\n);';
        const second = 'CREATE TABLE a ( id INT );';
        const third = 'CREATE TABLE b (id INT);';
        const result = dedupeSqlStatements([first, second, third, '']);
        expect(result).toHaveLength(2);
        expect(result[0]).toBe(first);
        expect(result[1]).toBe(third);
    });
});

describe('splitSqlStatements', () => {
    it('splits simple semicolon statements', () => {
        const statements = splitSqlStatements(
            'CREATE TABLE a (id INT);\nCREATE TABLE b (id INT);'
        );
        expect(statements.map((s) => s.sql)).toEqual([
            'CREATE TABLE a (id INT);',
            'CREATE TABLE b (id INT);',
        ]);
        expect(statements[0].startLine).toBe(1);
        expect(statements[1].startLine).toBe(2);
    });

    it('does not split inside single/double/backtick quoted regions', () => {
        const sql = [
            `CREATE TABLE a (note VARCHAR(100) DEFAULT 'a;b;c');`,
            `CREATE TABLE b ("x;y" INT, \`z;w\` INT);`,
        ].join('\n');
        const statements = splitSqlStatements(sql, { dialect: 'mysql' });
        expect(statements).toHaveLength(2);
        expect(statements[0].sql).toContain("'a;b;c'");
        expect(statements[1].sql).toContain('"x;y"');
        expect(statements[1].sql).toContain('`z;w`');
    });

    it('honors MySQL DELIMITER directives and keeps trigger bodies intact', () => {
        const sql = [
            'START TRANSACTION;',
            'DELIMITER //',
            'CREATE TRIGGER trg_a AFTER INSERT ON t FOR EACH ROW',
            'BEGIN',
            '  UPDATE t SET x = 1 WHERE id = NEW.id;',
            'END //',
            'DELIMITER ;',
            'CREATE FUNCTION f() RETURNS INT BEGIN RETURN 1; END;',
            'COMMIT;',
        ].join('\n');
        const statements = splitSqlStatements(sql, { dialect: 'mysql' });
        const trigger = statements.find((s) =>
            s.sql.startsWith('CREATE TRIGGER')
        );
        const fn = statements.find((s) => s.sql.startsWith('CREATE FUNCTION'));
        expect(trigger?.sql).toContain('UPDATE t SET x = 1');
        expect(trigger?.sql).toContain('END //');
        expect(trigger?.sql.split(';')).toHaveLength(2);
        expect(fn?.sql).toContain('RETURN 1;');
        expect(statements.some((s) => s.sql.includes('DELIMITER'))).toBe(false);
    });

    it('handles SQLite trigger BEGIN/END blocks with inner semicolons', () => {
        const sql = `CREATE TABLE users (id INTEGER PRIMARY KEY);
CREATE TRIGGER trg_ai AFTER INSERT ON users
BEGIN
  UPDATE users SET updated_at = datetime('now') WHERE id = NEW.id;
  INSERT INTO log (msg) VALUES ('triggered;');
END;
COMMIT;`;
        const statements = splitSqlStatements(sql, { dialect: 'sqlite' });
        expect(statements).toHaveLength(3);
        expect(statements[2].sql).toBe('COMMIT;');
        const trigger = statements[1];
        expect(trigger.sql.startsWith('CREATE TRIGGER')).toBe(true);
        expect(trigger.sql).toContain('UPDATE users');
        expect(trigger.sql).toContain("'triggered;'");
        expect(trigger.sql.endsWith('END;')).toBe(true);
    });

    it('handles PostgreSQL dollar-quoted function bodies', () => {
        const sql = `CREATE FUNCTION f() RETURNS void AS $$
BEGIN
  PERFORM 1;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER t AFTER INSERT ON users EXECUTE FUNCTION f();`;
        const statements = splitSqlStatements(sql, { dialect: 'postgres' });
        expect(statements).toHaveLength(2);
        expect(statements[0].sql).toContain('PERFORM 1;');
        expect(statements[0].sql).toContain('$$ LANGUAGE plpgsql;');
        expect(statements[1].sql).toContain('CREATE TRIGGER');
    });
});

describe('classifyRoutineStatement', () => {
    it('classifies MySQL definer-prefixed triggers and functions', () => {
        expect(
            classifyRoutineStatement(
                'CREATE DEFINER=`root`@`localhost` TRIGGER `trg` AFTER INSERT ON `t` FOR EACH ROW BEGIN END;'
            )
        ).toEqual({ kind: 'trigger', name: 'trg' });
        expect(
            classifyRoutineStatement(
                'CREATE DEFINER=root@localhost FUNCTION add_one(x INT) RETURNS INT BEGIN RETURN x; END;'
            )
        ).toEqual({ kind: 'function', name: 'add_one' });
    });

    it('classifies SQLite triggers and qualified PostgreSQL functions', () => {
        expect(
            classifyRoutineStatement(
                'CREATE TRIGGER IF NOT EXISTS trg_bu BEFORE UPDATE ON users BEGIN SELECT 1; END;'
            )
        ).toEqual({ kind: 'trigger', name: 'trg_bu' });
        expect(
            classifyRoutineStatement(
                'CREATE OR REPLACE FUNCTION public.add_one(x integer) RETURNS integer AS $$ BEGIN RETURN x+1; END; $$ LANGUAGE plpgsql;'
            )
        ).toEqual({ kind: 'function', name: 'add_one' });
    });

    it('ignores ordinary table statements and comment-prefixed routines', () => {
        expect(
            classifyRoutineStatement('CREATE TABLE users (id INT PRIMARY KEY);')
        ).toBeNull();
        expect(
            classifyRoutineStatement(
                '-- audit trigger\nCREATE TRIGGER audit AFTER INSERT ON t BEGIN END;'
            )
        ).toEqual({ kind: 'trigger', name: 'audit' });
    });
});

describe('collectDeadLetters', () => {
    const dump = [
        'CREATE TABLE users (id INT PRIMARY KEY);',
        'CREATE TRIGGER trg_a AFTER INSERT ON users BEGIN UPDATE users SET x=1; END;',
        'CREATE TRIGGER trg_b AFTER UPDATE ON users BEGIN SELECT RAISE(ABORT); END;',
        'CREATE FUNCTION fn_a() RETURNS INT BEGIN RETURN 1; END;',
        'CREATE PROCEDURE proc_a() BEGIN SELECT 1; END;',
        'CREATE EVENT ev_a ON SCHEDULE EVERY 1 DAY DO SELECT 1;',
    ].join('\n');

    it('collects every routine with full body and exact counts', () => {
        const report = collectDeadLetters(dump, { dialect: 'generic' });
        expect(report.skippedCount).toBe(5);
        expect(report.deadLetters.map((d) => d.kind)).toEqual([
            'trigger',
            'trigger',
            'function',
            'procedure',
            'event',
        ]);
        expect(report.countsByKind).toMatchObject({
            trigger: 2,
            function: 1,
            procedure: 1,
            event: 1,
        });
        const triggerA = report.deadLetters[0];
        expect(triggerA.name).toBe('trg_a');
        expect(triggerA.sql).toContain('UPDATE users SET x=1');
        expect(triggerA.reason).toContain('Trigger');
        expect(triggerA.startLine).toBe(2);
        expect(report.warnings[0]).toContain('Skipped 5');
        expect(report.warnings.some((w) => w.includes('trg_a'))).toBe(true);
    });

    it('deduplicates identical normalized bodies and tracks occurrences', () => {
        const duplicateDump = [
            'CREATE TRIGGER trg_dup AFTER INSERT ON t',
            'BEGIN',
            '  UPDATE t SET x = 1;',
            'END;',
            'CREATE TRIGGER trg_dup AFTER INSERT ON t BEGIN UPDATE t SET x = 1; END;',
        ].join('\n');
        const report = collectDeadLetters(duplicateDump, { dialect: 'sqlite' });
        expect(report.skippedCount).toBe(1);
        expect(report.totalOccurrences).toBe(2);
        expect(report.duplicateOccurrences).toBe(1);
        expect(report.deadLetters[0].occurrences).toBe(2);
    });

    it('returns an empty report for scripts without routines', () => {
        const report = collectDeadLetters(
            'CREATE TABLE a (id INT);\nCREATE INDEX idx_a ON a(id);',
            { dialect: 'mysql' }
        );
        expect(report.deadLetters).toEqual([]);
        expect(report.skippedCount).toBe(0);
        expect(report.warnings).toEqual([]);
    });
});

describe('wrapSqlScriptWithTransaction', () => {
    it('uses one canonical spacing shape for MySQL-style markers', () => {
        const output = wrapSqlScriptWithTransaction({
            header: '-- MySQL database export',
            begin: 'START TRANSACTION;',
            body: 'CREATE TABLE `users` (\n  `id` INT\n);',
        });
        expect(output).toBe(
            '-- MySQL database export\n' +
                'START TRANSACTION;\n' +
                '\n' +
                'CREATE TABLE `users` (\n' +
                '  `id` INT\n' +
                ');\n' +
                '\n' +
                'COMMIT;\n'
        );
        expect(output.match(/COMMIT;/g)).toHaveLength(1);
        expect(output.match(/START TRANSACTION;/g)).toHaveLength(1);
    });

    it('produces the same edge newline counts for SQLite markers and preamble', () => {
        const output = wrapSqlScriptWithTransaction({
            header: '-- SQLite database export',
            begin: 'BEGIN TRANSACTION;',
            preamble: 'PRAGMA foreign_keys = ON;',
            body: 'CREATE TABLE "users" (\n  "id" INTEGER\n);',
        });
        expect(output).toBe(
            '-- SQLite database export\n' +
                'PRAGMA foreign_keys = ON;\n' +
                '\n' +
                'BEGIN TRANSACTION;\n' +
                '\n' +
                'CREATE TABLE "users" (\n' +
                '  "id" INTEGER\n' +
                ');\n' +
                '\n' +
                'COMMIT;\n'
        );
    });

    it('never emits a dangling COMMIT for an empty body', () => {
        const output = wrapSqlScriptWithTransaction({
            header: '-- MySQL database export',
            begin: 'START TRANSACTION;',
            body: '   \n  ',
        });
        expect(output).toBe('-- MySQL database export\n');
        expect(output).not.toContain('COMMIT');
        expect(output).not.toContain('TRANSACTION');
    });

    it('trims stray surrounding newlines from the body', () => {
        const output = wrapSqlScriptWithTransaction({
            header: '-- SQLite database export',
            begin: 'BEGIN TRANSACTION;',
            body: '\n\nCREATE TABLE a (id INT);\n\n',
        });
        expect(output).toContain('BEGIN TRANSACTION;\n\nCREATE TABLE a');
        expect(output).toContain('CREATE TABLE a (id INT);\n\nCOMMIT;');
        expect(output).not.toContain('\n\n\n');
    });
});

describe('SqlStatementLedger', () => {
    it('places each normalized body in exactly one bucket and reports conflicts', () => {
        const ledger = new SqlStatementLedger();
        ledger.record({
            sql: 'CREATE TABLE a (\n id INT\n);',
            bucket: 'accepted',
            kind: 'table',
        });
        ledger.record({
            sql: 'CREATE TABLE a ( id INT );',
            bucket: 'accepted',
            kind: 'table',
        });
        ledger.record({
            sql: 'CREATE TRIGGER t AFTER INSERT ON a BEGIN END;',
            bucket: 'dead-letter',
            kind: 'trigger',
        });
        expect(ledger.uniqueStatements).toHaveLength(2);
        expect(ledger.conflicts).toEqual([]);

        ledger.record({
            sql: 'CREATE TRIGGER t AFTER INSERT ON a BEGIN END;',
            bucket: 'accepted',
            kind: 'trigger',
        });
        expect(ledger.conflicts).toHaveLength(1);
        expect(ledger.uniqueStatements[1].occurrences).toBe(2);
    });
});
