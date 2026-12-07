import { describe, it, expect } from 'vitest';
import { fromMySQL } from '../dialect-importers/mysql/mysql';
import { fromSQLite } from '../dialect-importers/sqlite/sqlite';
import { fromPostgres } from '../dialect-importers/postgresql/postgresql';
import { sqlImportToDiagramWithReport } from '../index';
import { DatabaseType } from '@/lib/domain/database-type';

const mysqlDump = `-- MySQL dump
START TRANSACTION;
CREATE TABLE \`users\` (
  \`id\` INT NOT NULL PRIMARY KEY,
  \`name\` VARCHAR(100)
);
DELIMITER //
CREATE TRIGGER trg_users_ai AFTER INSERT ON \`users\` FOR EACH ROW
BEGIN
  UPDATE \`users\` SET \`name\` = NEW.\`name\` WHERE \`id\` = NEW.\`id\`;
END //
DELIMITER ;
CREATE FUNCTION add_one(x INT) RETURNS INT
DETERMINISTIC
BEGIN
  RETURN x + 1;
END;
CREATE TRIGGER trg_dup AFTER UPDATE ON users
BEGIN
  UPDATE users SET name = name;
END;
CREATE TRIGGER trg_dup AFTER UPDATE ON users BEGIN UPDATE users SET name = name; END;
COMMIT;
`;

const sqliteDump = `PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TRIGGER trg_users_ai AFTER INSERT ON users
BEGIN
  UPDATE users SET name = NEW.name WHERE id = NEW.id;
END;
CREATE TRIGGER trg_users_bu BEFORE UPDATE ON users
BEGIN
  SELECT RAISE(ABORT, 'updates disabled');
END;
COMMIT;
`;

describe('import dead-letter reporting', () => {
    it('fromMySQL retains full trigger/function bodies with exact counts and dedup', async () => {
        const result = await fromMySQL(mysqlDump);

        expect(result.tables.map((t) => t.name)).toContain('users');
        expect(result.skippedCount).toBe(3);
        expect(result.skippedStatements).toHaveLength(3);
        expect(result.deadLetters).toBe(result.skippedStatements);

        const trigger = result.skippedStatements!.find(
            (item) => item.name === 'trg_users_ai'
        );
        expect(trigger).toBeDefined();
        expect(trigger?.kind).toBe('trigger');
        expect(trigger?.sql).toContain('UPDATE `users`');
        expect(trigger?.sql).toContain('END //');
        expect(trigger?.normalizedBody).toContain('UPDATE `users`');
        expect(trigger?.reason).toMatch(/[Tt]rigger/);

        const fn = result.skippedStatements!.find(
            (item) => item.name === 'add_one'
        );
        expect(fn?.kind).toBe('function');
        expect(fn?.sql).toContain('RETURN x + 1');

        const duplicate = result.skippedStatements!.filter(
            (item) => item.name === 'trg_dup'
        );
        expect(duplicate).toHaveLength(1);
        expect(duplicate[0].occurrences).toBe(2);

        expect(result.warnings?.[0]).toContain('Skipped 3');
        expect(result.warnings?.some((w) => w.includes('trg_users_ai'))).toBe(
            true
        );
    });

    it('fromSQLite lists both triggers with complete bodies and line ranges', async () => {
        const result = await fromSQLite(sqliteDump);

        expect(result.tables.map((t) => t.name)).toContain('users');
        expect(result.skippedCount).toBe(2);
        expect(result.skippedStatements?.map((s) => s.name).sort()).toEqual([
            'trg_users_ai',
            'trg_users_bu',
        ]);

        const beforeUpdate = result.skippedStatements!.find(
            (item) => item.name === 'trg_users_bu'
        );
        expect(beforeUpdate?.sql).toContain("RAISE(ABORT, 'updates disabled')");
        expect(beforeUpdate?.sql.endsWith('END;')).toBe(true);
        expect(beforeUpdate?.startLine).toBe(8);
        expect(beforeUpdate?.endLine).toBe(11);

        expect(result.warnings?.[0]).toContain('2 trigger(s)');
    });

    it('fromPostgres exposes structured skipped functions/triggers with bodies', async () => {
        const pgDump = `
CREATE TABLE wizards (id INTEGER PRIMARY KEY, name TEXT);
CREATE FUNCTION audit_func() RETURNS VOID AS $$
BEGIN
  INSERT INTO logs (msg) VALUES ('audit');
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER audit_trg AFTER INSERT ON wizards
FOR EACH ROW EXECUTE FUNCTION audit_func();
`;
        const result = await fromPostgres(pgDump);
        expect(result.tables).toHaveLength(1);
        expect(result.skippedStatements).toBeDefined();
        const kinds = result.skippedStatements!.map((s) => s.kind);
        expect(kinds).toContain('function');
        expect(kinds).toContain('trigger');
        const fn = result.skippedStatements!.find((s) => s.kind === 'function');
        expect(fn?.sql).toContain('INSERT INTO logs');
        expect(fn?.sql).toContain('LANGUAGE plpgsql');
        expect(result.skippedCount).toBe(result.skippedStatements!.length);
        expect(result.warnings?.some((w) => w.includes('Function'))).toBe(true);
    });

    it('sqlImportToDiagramWithReport returns diagram plus the dead-letter report', async () => {
        const { diagram, report } = await sqlImportToDiagramWithReport({
            sqlContent: sqliteDump,
            sourceDatabaseType: DatabaseType.SQLITE,
            targetDatabaseType: DatabaseType.SQLITE,
        });

        expect(diagram.tables?.map((t) => t.name)).toContain('users');
        expect(report.skippedCount).toBe(2);
        expect(report.skippedStatements).toHaveLength(2);
        expect(report.warnings.length).toBeGreaterThan(0);
        expect(
            report.skippedStatements.every((s) => s.sql.trim().length > 0)
        ).toBe(true);
    });

    it('reports zero dead letters for a plain schema script', async () => {
        const result = await fromSQLite(
            'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\n'
        );
        expect(result.skippedCount).toBe(0);
        expect(result.skippedStatements).toEqual([]);
        expect(result.warnings).toBeUndefined();
    });
});
