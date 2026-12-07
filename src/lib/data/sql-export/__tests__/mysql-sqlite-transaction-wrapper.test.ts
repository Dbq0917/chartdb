import { describe, it, expect } from 'vitest';
import { exportMySQL } from '../export-per-type/mysql';
import { exportSQLite } from '../export-per-type/sqlite';
import { DatabaseType } from '@/lib/domain/database-type';
import type { Diagram } from '@/lib/domain/diagram';
import type { DBTable } from '@/lib/domain/db-table';
import type { DBField } from '@/lib/domain/db-field';
import type { DBRelationship } from '@/lib/domain/db-relationship';

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}-${++idCounter}`;

const makeField = (name: string, overrides: Partial<DBField> = {}): DBField =>
    ({
        id: nextId('field'),
        name,
        type: { id: 'int', name: 'int' },
        primaryKey: false,
        nullable: true,
        unique: false,
        createdAt: 0,
        ...overrides,
    }) as DBField;

const makeTable = (
    name: string,
    fields: DBField[],
    overrides: Partial<DBTable> = {}
): DBTable =>
    ({
        id: nextId('table'),
        name,
        fields,
        indexes: [],
        createdAt: 0,
        x: 0,
        y: 0,
        width: 200,
        ...overrides,
    }) as DBTable;

const makeRelationship = (overrides: Partial<DBRelationship>): DBRelationship =>
    ({
        id: nextId('rel'),
        name: 'fk_test',
        sourceTableId: '',
        targetTableId: '',
        sourceFieldId: '',
        targetFieldId: '',
        sourceCardinality: 'many',
        targetCardinality: 'one',
        createdAt: 0,
        ...overrides,
    }) as DBRelationship;

const makeDiagram = (overrides: Partial<Diagram>): Diagram =>
    ({
        id: nextId('diagram'),
        name: 'wrapper-test',
        databaseType: DatabaseType.MYSQL,
        tables: [],
        relationships: [],
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    }) as Diagram;

const singleTableDiagram = (databaseType: DatabaseType): Diagram => {
    const idField = makeField('id', {
        primaryKey: true,
        nullable: false,
        type: { id: 'bigint', name: 'bigint' },
    });
    const users = makeTable('users', [idField]);
    return makeDiagram({ databaseType, tables: [users] });
};

describe('MySQL/SQLite export transaction wrapper', () => {
    it('wraps MySQL export in a balanced START TRANSACTION/COMMIT with canonical edges', () => {
        const sql = exportMySQL({
            diagram: singleTableDiagram(DatabaseType.MYSQL),
        });

        expect(sql.startsWith('-- MySQL database export\n')).toBe(true);
        expect(sql.indexOf('START TRANSACTION;')).toBe(
            '-- MySQL database export\n'.length
        );
        expect((sql.match(/START TRANSACTION;/g) ?? []).length).toBe(1);
        expect((sql.match(/\bCOMMIT;/g) ?? []).length).toBe(1);
        expect(sql.endsWith('COMMIT;\n')).toBe(true);
        expect(sql).toMatch(
            /^-- MySQL database export\nSTART TRANSACTION;\n\nCREATE TABLE[\s\S]*?\n\nCOMMIT;\n$/
        );
        expect(sql).not.toContain('\n\n\n');
    });

    it('wraps SQLite export with the same edge newline counts and PRAGMA preamble', () => {
        const sql = exportSQLite({
            diagram: singleTableDiagram(DatabaseType.SQLITE),
        });

        expect(
            sql.startsWith('-- SQLite database export\nBEGIN TRANSACTION;\n')
        ).toBe(true);
        expect((sql.match(/BEGIN TRANSACTION;/g) ?? []).length).toBe(1);
        expect((sql.match(/\bCOMMIT;/g) ?? []).length).toBe(1);
        expect(sql.endsWith('COMMIT;\n')).toBe(true);
        expect(sql).toMatch(
            /^-- SQLite database export\nBEGIN TRANSACTION;\n\nCREATE TABLE[\s\S]*?\n\nCOMMIT;\n$/
        );
        expect(sql).not.toContain('\n\n\n');
    });

    it('places the SQLite PRAGMA before BEGIN with exactly one blank line gap', () => {
        const usersId = makeField('id', { primaryKey: true, nullable: false });
        const postsUserId = makeField('user_id', {
            type: { id: 'int', name: 'int' },
        });
        const users = makeTable('users', [usersId]);
        const posts = makeTable('posts', [
            makeField('id', { primaryKey: true, nullable: false }),
            postsUserId,
        ]);
        const relationship = makeRelationship({
            sourceTableId: posts.id,
            targetTableId: users.id,
            sourceFieldId: postsUserId.id,
            targetFieldId: usersId.id,
        });
        const diagram = makeDiagram({
            databaseType: DatabaseType.SQLITE,
            tables: [users, posts],
            relationships: [relationship],
        });

        const sql = exportSQLite({ diagram });
        expect(sql).toContain(
            '-- SQLite database export\nPRAGMA foreign_keys = ON;\n\nBEGIN TRANSACTION;\n\n'
        );
        expect(sql).toMatch(/\n\nCOMMIT;\n$/);
    });

    it('keeps wrapper edge spacing identical between MySQL and SQLite', () => {
        const mysqlSql = exportMySQL({
            diagram: singleTableDiagram(DatabaseType.MYSQL),
        });
        const sqliteSql = exportSQLite({
            diagram: singleTableDiagram(DatabaseType.SQLITE),
        });

        const edgeSkeleton = (script: string, beginMarker: string) => {
            const beginMarkerIndex = script.indexOf(beginMarker);
            const afterBegin = beginMarkerIndex + beginMarker.length;
            const headGap = script.slice(afterBegin, afterBegin + 2);
            const commitIndex = script.lastIndexOf('COMMIT;');
            const tailGap = script.slice(commitIndex - 2, commitIndex);
            return { headGap, tailGap, tail: script.slice(commitIndex) };
        };

        expect(edgeSkeleton(mysqlSql, 'START TRANSACTION;')).toEqual({
            headGap: '\n\n',
            tailGap: '\n\n',
            tail: 'COMMIT;\n',
        });
        expect(edgeSkeleton(sqliteSql, 'BEGIN TRANSACTION;')).toEqual({
            headGap: '\n\n',
            tailGap: '\n\n',
            tail: 'COMMIT;\n',
        });
    });

    it('does not emit a dangling COMMIT for MySQL onlyRelationships with no FKs', () => {
        const sql = exportMySQL({
            diagram: singleTableDiagram(DatabaseType.MYSQL),
            onlyRelationships: true,
        });
        expect(sql).toBe('-- MySQL database export\n');
        expect(sql).not.toContain('COMMIT');
        expect(sql).not.toContain('TRANSACTION');
    });

    it('wraps relationship-only MySQL export in a balanced transaction', () => {
        const usersId = makeField('id', { primaryKey: true, nullable: false });
        const postsUserId = makeField('user_id');
        const users = makeTable('users', [usersId]);
        const posts = makeTable('posts', [
            makeField('id', { primaryKey: true, nullable: false }),
            postsUserId,
        ]);
        const relationship = makeRelationship({
            sourceTableId: posts.id,
            targetTableId: users.id,
            sourceFieldId: postsUserId.id,
            targetFieldId: usersId.id,
        });
        const diagram = makeDiagram({
            databaseType: DatabaseType.MYSQL,
            tables: [users, posts],
            relationships: [relationship],
        });

        const sql = exportMySQL({ diagram, onlyRelationships: true });
        expect(sql).toContain(
            'START TRANSACTION;\n\n-- Foreign key constraints'
        );
        expect(sql).toContain('ALTER TABLE `posts`');
        expect((sql.match(/START TRANSACTION;/g) ?? []).length).toBe(1);
        expect((sql.match(/\bCOMMIT;/g) ?? []).length).toBe(1);
        expect(sql.endsWith('\n\nCOMMIT;\n')).toBe(true);
        expect(sql).not.toContain('\n\n\n');
    });

    it('emits only the header when the diagram has empty tables and relationships', () => {
        const empty = makeDiagram({ tables: [], relationships: [] });
        expect(exportMySQL({ diagram: empty })).toBe(
            '-- MySQL database export\n'
        );
        expect(
            exportSQLite({
                diagram: { ...empty, databaseType: DatabaseType.SQLITE },
            })
        ).toBe('-- SQLite database export\n');
    });

    it('returns an empty string when the diagram is missing tables or relationships', () => {
        const malformed = {
            ...makeDiagram({}),
            tables: undefined,
            relationships: undefined,
        } as unknown as Diagram;
        expect(exportMySQL({ diagram: malformed })).toBe('');
        expect(exportSQLite({ diagram: malformed })).toBe('');
    });
});
