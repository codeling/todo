// integrity constraints, input limits and the upgrade script update-013.sql;
// they need a running server and database, see tests/README.md
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sql, sqlRows, resetDb, session, post, get, assertOk, assertError, createdId } = require('./lib');

const sqlFile = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

// the error of a statement which has to fail (the client prints it on stderr)
function sqlError(query) {
    try {
        sql(query);
    } catch (e) {
        return String(e.stderr || e.message);
    }
    assert.fail('statement did not fail: ' + query);
}

test.beforeEach(resetDb);

test('tag names are unique per user, ignoring case', () => {
    sql("INSERT INTO tags (user_id, name) VALUES (1, 'Work')");
    assert.match(sqlError("INSERT INTO tags (user_id, name) VALUES (1, 'Work')"), /Duplicate entry/);
    assert.match(sqlError("INSERT INTO tags (user_id, name) VALUES (1, 'work')"), /Duplicate entry/);
    // another user has tags of his own
    sql("INSERT INTO tags (user_id, name) VALUES (2, 'Work')");
    assert.match(sqlError("INSERT INTO tags (user_id, name) VALUES (99, 'Work')"), /foreign key constraint fails/i);
});

test('the identity of a user (issuer and subject) is unique, and compared exactly', () => {
    const insert = (iss, sub) => `INSERT INTO users (iss, sub, created_at) VALUES ('${iss}', '${sub}', UTC_TIMESTAMP())`;
    assert.match(sqlError(insert('http://127.0.0.1:8001', 'sub-alice')), /Duplicate entry/);
    // subjects which differ only in case are different users
    sql(insert('http://127.0.0.1:8001', 'SUB-ALICE'));
    sql(insert('https://other.example.org', 'sub-alice'));
    // a list needs an existing user, who can not be deleted while he has lists
    assert.match(sqlError("INSERT INTO list (name, user_id) VALUES ('x', 99)"), /foreign key constraint fails/i);
    assert.match(sqlError('DELETE FROM users WHERE id=1'), /foreign key constraint fails/i);
});

test('entries with the same tag in a different case share the tag', async () => {
    const sess = await session();
    for (const tags of ['Work, home', 'work', 'WORK,Home']) {
        createdId(await post('enter.php', { todo: 'a', due: '', start: '', tags, list_id: 0 }, sess));
    }
    assert.deepEqual(sqlRows('SELECT name FROM tags ORDER BY name'), [['home'], ['Work']]);
    assert.equal(sql('SELECT COUNT(*) FROM todo_tags').trim(), '5');
});

test('requests creating the same new tag at the same time create it once', async () => {
    const sess = await session();
    const results = await Promise.all([...Array(12).keys()].map(() =>
        post('enter.php', { todo: 'a', due: '', start: '', tags: 'brandnew, other', list_id: 0 }, sess)));
    for (const res of results) {
        createdId(res);
    }
    assert.deepEqual(sqlRows('SELECT name FROM tags ORDER BY name'), [['brandnew'], ['other']]);
    assert.equal(sql('SELECT COUNT(*) FROM todo_tags').trim(), '24');
});

test('a tag cannot be renamed to the name of another tag', async () => {
    const sess = await session();
    sql("INSERT INTO todo (id, creationDate, description, list_id) VALUES (1, UTC_TIMESTAMP(), 'a', 0); " +
        "INSERT INTO tags (id, user_id, name) VALUES (1, 1, 'one'), (2, 1, 'Two'); INSERT INTO todo_tags VALUES (1, 1)");
    for (const name of ['Two', 'two', ' TWO ']) {
        assertError(await post('edit-tag.php', { id: 1, tag_name: name }, sess), 409, 'A tag with this name already exists!');
    }
    assert.deepEqual(sqlRows('SELECT id, name FROM tags ORDER BY id'), [['1', 'one'], ['2', 'Two']]);
    // another case of the own name is fine:
    assertOk(await post('edit-tag.php', { id: 1, tag_name: 'ONE' }, sess));
    assert.equal(sql('SELECT name FROM tags WHERE id=1').trim(), 'ONE');
});

test('an entry needs an existing list, and is deleted with its list', () => {
    assert.match(sqlError("INSERT INTO todo (creationDate, description, list_id) VALUES (UTC_TIMESTAMP(), 'a', 99)"),
        /foreign key constraint fails/i);
    sql("INSERT INTO todo (id, creationDate, description, list_id) VALUES (1, UTC_TIMESTAMP(), 'a', 1)");
    sql('DELETE FROM list WHERE id=1');
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
});

test('recurringCopied needs an existing entry, and is deleted with it', () => {
    assert.match(sqlError('INSERT INTO recurringCopied VALUES (5, UTC_TIMESTAMP())'), /foreign key constraint fails/i);
    sql("INSERT INTO todo (id, creationDate, description, list_id) VALUES (5, UTC_TIMESTAMP(), 'a', 0); " +
        'INSERT INTO recurringCopied VALUES (5, UTC_TIMESTAMP())');
    sql('DELETE FROM todo WHERE id=5');
    assert.equal(sql('SELECT COUNT(*) FROM recurringCopied').trim(), '0');
});

test('values outside of their range are rejected by the database', () => {
    const insert = (col, value) => `INSERT INTO todo (creationDate, description, list_id, ${col}) ` +
        `VALUES (UTC_TIMESTAMP(), 'a', 0, ${value})`;
    for (const [col, value] of [['completed', 2], ['deleted', 2], ['recurrenceAnchor', 2], ['recurrenceMode', 5],
        ['recurrenceInterval', 0], ['recurrenceInterval', 1000], ['effort', 10000], ['effort', -1], ['dueFixed', 2]]) {
        assert.ok(sqlError(insert(col, value)), `${col} = ${value}`);
    }
    sql(insert('effort', 9999));
    sql(insert('recurrenceMode', 4));
});

test('over-long input is rejected with a message (counted in characters of the plain text)', async () => {
    const sess = await session();
    const fields = (todo) => ({ todo, due: '', start: '', tags: '', list_id: 0 });
    // 255 characters fit, whatever they are: a & is stored as one character, like an ä
    for (const todo of ['x'.repeat(255), '&'.repeat(255), 'ä'.repeat(100) + '&'.repeat(155)]) {
        createdId(await post('enter.php', fields(todo), sess), todo.length + ' characters');
    }
    for (const todo of ['x'.repeat(256), '&'.repeat(256), 'ä'.repeat(100) + '&'.repeat(156)]) {
        assertError(await post('enter.php', fields(todo), sess), 422, 'Todo is too long (at most 255 characters)!',
            todo.length + ' characters');
    }
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '3');

    const id = createdId(await post('enter.php', fields('a'), sess));
    const update = (over) => post('update.php', Object.assign({ id, version: 1, todo: 'a', due: '', start: '', effort: 1,
        notes: '', tags: '', recurrenceMode: 0, recurrenceInterval: 1, recurrenceAnchor: 0, list_id: 0 }, over), sess);
    const tooLong = 'Notes are too long (at most 10000 characters)!';
    assertError(await update({ notes: 'n'.repeat(10001) }), 422, tooLong);
    assertError(await update({ notes: '&'.repeat(10001) }), 422, tooLong);
    assertError(await update({ todo: 'x'.repeat(256) }), 422, /^Todo is too long/);
    assert.equal(sql(`SELECT version FROM todo WHERE id=${id}`).trim(), '1', 'nothing was changed');
    assertOk(await update({ notes: 'n'.repeat(10000) }), { version: 2 });
    assertOk(await update({ version: 2, notes: '&'.repeat(10000) }), { version: 3 });
    assert.equal(sql(`SELECT notes = REPEAT('&', 10000) FROM todo WHERE id=${id}`).trim(), '1');
});

test('emoji and other 4-byte characters can be stored, in all text fields and tags', async () => {
    const sess = await session();
    const id = createdId(await post('enter.php', { todo: 'buy 🎂 cake', due: '', start: '', tags: '🎂, 🍕, Ünï', list_id: 0 }, sess));
    const update = await post('update.php', { id, version: 1, todo: 'buy 🎂 cake 𝔘', due: '', start: '', effort: 1,
        notes: 'notes 😀', tags: '🎂, 🍕, 😀', recurrenceMode: 0, recurrenceInterval: 1, recurrenceAnchor: 0, list_id: 0 }, sess);
    assertOk(update, { version: 2 });
    const list = JSON.parse((await get('query-todos.php?list_id=0&incomplete=true')).text);
    assert.equal(list[0].todo, 'buy 🎂 cake 𝔘');
    assert.equal(list[0].notes, 'notes 😀');
    assert.deepEqual(list[0].tags, ['🍕', '🎂', '😀']); // ordered by code point
    // different emoji are different tags, the same emoji is the same tag:
    assert.equal(sql('SELECT COUNT(*) FROM tags').trim(), '4');
    assertError(await post('edit-tag.php', { id: sqlRows("SELECT id FROM tags WHERE name='🍕'")[0][0], tag_name: '🎂' }, sess), 409,
        'A tag with this name already exists!');
});

test('the length limits count characters, not bytes', async () => {
    const sess = await session();
    const fields = (todo) => ({ todo, due: '', start: '', tags: '', list_id: 0 });
    createdId(await post('enter.php', fields('🎂'.repeat(255)), sess));
    assertError(await post('enter.php', fields('🎂'.repeat(256)), sess), 422, /^Todo is too long/);
    createdId(await post('enter.php', Object.assign(fields('a'), { tags: '🎂'.repeat(255) }), sess));
    assertError(await post('enter.php', Object.assign(fields('a'), { tags: '🎂'.repeat(256) }), sess), 422,
        'Invalid tags (at most 50 tags, none longer than 255 characters)!');
});

// the migration runner (scripts/migrate.php) on a database with the given name
function migrate(db, ...args) {
    const res = spawnSync('php', [path.join(__dirname, '..', 'scripts', 'migrate.php'), `--database=${db}`, ...args], { encoding: 'utf8' });
    return { status: res.status, out: res.stdout, err: res.stderr };
}
const migrationFiles = fs.readdirSync(path.join(__dirname, '..', 'sql', 'migrations')).sort();
// the version of the last migration, which a new installation (sql/install.sql) has
const LATEST = String(parseInt(migrationFiles[migrationFiles.length - 1], 10));
const migrationFile = (number) => path.join('sql', 'migrations', migrationFiles.find((f) => f.startsWith(number)));

// the upgrade scripts: run on a copy of the schema of version 12 (tests/fixtures/install-v12.sql),
// with and without the foreign key which update-009.sql added, and with data to repair
const DB_OLD = 'todo_migration_old';
const DB_FRESH = 'todo_migration_fresh';
const TABLES = ['todo', 'list', 'tags', 'todo_tags', 'recurringCopied', 'settings', 'users', 'oidc_groups', 'oidc_group_members',
    'list_share', 'list_invite', 'todo_share', 'todo_invite'];
// the user who gets the existing data in the migration 018
const OWNER = '--legacy-owner=owner@example.org';

// (the old layouts have a zero date as default, which a default MySQL 8 refuses to create: databases
// of that age were created with an older sql_mode, so create them with one; the migrations
// themselves run with the mode of the server)
function createDb(name, script) {
    sql(`DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name}; USE ${name}; ` +
        "SET SESSION sql_mode = REPLACE(REPLACE(@@sql_mode, 'NO_ZERO_DATE', ''), 'NO_ZERO_IN_DATE', ''); " + script);
}

// (the tables which exist: an old version has fewer, and a comparison with the new installation shows that)
const schemaOf = (db) => TABLES.filter((table) =>
    sql(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${db}' AND table_name='${table}'`).trim() === '1')
    .map((table) => sql(`USE ${db}; SHOW CREATE TABLE ${table}`).replace(/ AUTO_INCREMENT=\d+/, '')).join('\n');

const OLD_DATA = `
    INSERT INTO list (id, name, user_id) VALUES (1, 'x', 0);
    INSERT INTO todo (id, creationDate, description, list_id, completed, completionDate, recurrenceMode)
        VALUES (1, UTC_TIMESTAMP(), 'a', 0, 1, UTC_TIMESTAMP(), 1), (2, UTC_TIMESTAMP(), 'b', 1, 0, NULL, 0);
    INSERT INTO tags (id, name) VALUES (1, 'Work'), (2, 'work'), (3, 'home'), (4, 'WORK '), (5, 'unused');
    INSERT INTO todo_tags VALUES (1, 1), (1, 2), (2, 2), (2, 3), (2, 4);
    INSERT INTO recurringCopied VALUES (1, UTC_TIMESTAMP()), (99, UTC_TIMESTAMP());`;

test.describe('migrations', () => {
    test.before(() => createDb(DB_FRESH, sqlFile('sql', 'install.sql')));
    test.after(() => sql(`DROP DATABASE IF EXISTS ${DB_OLD}; DROP DATABASE IF EXISTS ${DB_FRESH}`));

    for (const withListFk of [false, true]) {
        test(`repairs the data and leads to the schema of a new installation (foreign key of update-009: ${withListFk})`, () => {
            createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v12.sql') +
                (withListFk ? 'ALTER TABLE todo ADD FOREIGN KEY todo_list_list_id (list_id) REFERENCES list (id) ' +
                    'ON DELETE CASCADE ON UPDATE CASCADE;' : '') + OLD_DATA);
            const res = migrate(DB_OLD, '--yes', OWNER);
            assert.equal(res.status, 0, res.err);
            assert.match(res.out, new RegExp('done, database version: ' + LATEST));
            // duplicates merged into the tag with the lowest id, their entries moved, orphans removed:
            assert.deepEqual(sqlRows(`SELECT id, name FROM ${DB_OLD}.tags ORDER BY id`), [['1', 'Work'], ['3', 'home'], ['5', 'unused']]);
            assert.deepEqual(sqlRows(`SELECT todo_id, tag_id FROM ${DB_OLD}.todo_tags ORDER BY 1, 2`), [['1', '1'], ['2', '1'], ['2', '3']]);
            assert.deepEqual(sqlRows(`SELECT todo_id FROM ${DB_OLD}.recurringCopied`), [['1']]);
            assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.todo`).trim(), '2');
            assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
            assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
        });
    }

    test('upgrades from version 11: the recurrence in days becomes unit and interval', () => {
        const days = [0, 1, 7, 10, 14, 30, 60, 91, 121, 182, 365, 730, 1805];
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v11.sql') +
            'INSERT INTO todo (id, creationDate, description, list_id, recurrenceMode) VALUES ' +
            days.map((d, i) => `(${i + 1}, UTC_TIMESTAMP(), 'r${d}', 0, ${d})`).join(', ') + ';');
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), '11');
        const res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 012-recurrence-interval\.sql \.\.\. ok/);
        // [unit (1 days, 2 weeks, 3 months, 4 years), interval] of each:
        assert.deepEqual(sqlRows(`SELECT recurrenceMode, recurrenceInterval FROM ${DB_OLD}.todo ORDER BY id`), [
            [0, 1], [1, 1], [2, 1], [1, 10], [2, 2], [3, 1], [3, 2], [3, 3], [3, 4], [3, 6], [4, 1], [4, 2], [4, 5],
        ].map((row) => row.map(String)));
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('the runner stops without changing the entries if one belongs to a list which does not exist', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v12.sql') + OLD_DATA +
            "INSERT INTO todo (id, creationDate, description, list_id) VALUES (3, UTC_TIMESTAMP(), 'orphan', 77);");
        const res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 1);
        assert.match(res.err, /foreign key constraint fails/i);
        assert.match(res.err, /013-integrity-and-indexes\.sql stopped at this error/);
        assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.todo`).trim(), '3');
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), '12');
    });

    test('014 merges tags which only the new collation considers equal, and keeps emoji', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v13.sql') + `
            INSERT INTO todo (id, creationDate, description, list_id) VALUES (1, UTC_TIMESTAMP(), 'äö', 0);
            INSERT INTO tags (id, name) VALUES (1, 'straße'), (2, 'STRASSE'), (3, 'Work'), (4, 'work2');
            INSERT INTO todo_tags VALUES (1, 1), (1, 2), (1, 3), (1, 4);`);
        sql(`USE ${DB_OLD}; ${sqlFile(migrationFile('014'))}`);
        assert.deepEqual(sqlRows(`SELECT id, name FROM ${DB_OLD}.tags ORDER BY id`), [['1', 'straße'], ['3', 'Work'], ['4', 'work2']]);
        assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.todo_tags`).trim(), '3');
        assert.equal(sql(`SELECT description FROM ${DB_OLD}.todo`).trim(), 'äö');
        sql(`USE ${DB_OLD}; INSERT INTO tags (name) VALUES ('🎂'), ('🍕')`);
        assert.equal(schemaOf(DB_OLD).includes('utf8mb3'), false);
    });

    test('015 turns the dates into days', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v14.sql') + `
            INSERT INTO todo (id, creationDate, description, startDate, dueDate, list_id)
                VALUES (1, UTC_TIMESTAMP(), 'a', '2026-01-05 00:00:00', '2026-01-10 13:45:00', 0), (2, UTC_TIMESTAMP(), 'b', NULL, NULL, 0);`);
        sql(`USE ${DB_OLD}; ${sqlFile(migrationFile('015'))}`);
        assert.deepEqual(sqlRows(`SELECT id, startDate, dueDate FROM ${DB_OLD}.todo ORDER BY id`),
            [['1', '2026-01-05', '2026-01-10'], ['2', null, null]]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), '15');
    });

    test('016 decodes the HTML entities and merges tags that become equal', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v15.sql') + `
            INSERT INTO list (id, name, user_id) VALUES (1, 'Fish &amp; Chips', 0);
            INSERT INTO todo (id, creationDate, description, notes, list_id) VALUES
                (1, UTC_TIMESTAMP(), 'Stra&szlig;e &amp; &lt;b&gt; &#039;x&#039;', 'say &quot;hi&quot; for 5&euro;', 0),
                (2, UTC_TIMESTAMP(), 'plain', NULL, 1),
                (3, UTC_TIMESTAMP(), 'both tags', '', 0),
                (4, UTC_TIMESTAMP(), '&amp;amp; is not &amp;', 'AT&amp;T &auml;&Auml; &unknown; AT&T', 0);
            -- 1 and 2 become equal (2 was stored decoded by an older version), 6 and 8 only in the
            -- case-insensitive collation; 4 is renamed to the name which 5 has until it is renamed itself
            INSERT INTO tags (id, name) VALUES (1, '&auml;pfel'), (2, 'äpfel'), (3, 'Tom &amp; Jerry'),
                (4, '&amp;amp;'), (5, '&amp;'), (6, '&Ouml;l'), (7, 'unused &amp; co'), (8, 'öL');
            INSERT INTO todo_tags VALUES (1, 1), (1, 3), (2, 2), (2, 5), (2, 8), (3, 1), (3, 2), (4, 4), (4, 6), (4, 8);`);
        const res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 016-plain-text\.php \.\.\. ok/);
        assert.deepEqual(sqlRows(`SELECT id, description, notes FROM ${DB_OLD}.todo ORDER BY id`), [
            ['1', "Straße & <b> 'x'", 'say "hi" for 5€'],
            ['2', 'plain', null],
            ['3', 'both tags', ''],
            // decoded once; what is no entity stays
            ['4', '&amp; is not &', 'AT&T äÄ &unknown; AT&T'],
        ]);
        assert.deepEqual(sqlRows(`SELECT id, name FROM ${DB_OLD}.list ORDER BY id`), [['0', 'Default'], ['1', 'Fish & Chips']]);
        // the tag with the lowest id of the group is kept (with the decoded name)
        assert.deepEqual(sqlRows(`SELECT id, name FROM ${DB_OLD}.tags ORDER BY id`),
            [['1', 'äpfel'], ['3', 'Tom & Jerry'], ['4', '&amp;'], ['5', '&'], ['6', 'Öl'], ['7', 'unused & co']]);
        // the entries of the merged tags have the kept one, once
        assert.deepEqual(sqlRows(`SELECT todo_id, tag_id FROM ${DB_OLD}.todo_tags ORDER BY 1, 2`),
            [['1', '1'], ['1', '3'], ['2', '1'], ['2', '5'], ['2', '6'], ['3', '1'], ['4', '4'], ['4', '6']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('016 is applied completely or not at all', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v15.sql') + `
            INSERT INTO todo (id, creationDate, description, list_id) VALUES (1, UTC_TIMESTAMP(), 'Stra&szlig;e', 0);
            INSERT INTO tags (id, name) VALUES (1, 'a&amp;b');
            DROP TABLE todo_tags;`);
        const res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 1);
        assert.match(res.err, /todo_tags/);
        assert.match(res.err, /016-plain-text\.php stopped at this error/);
        // the entries are decoded before the tags are looked at: that was rolled back
        assert.deepEqual(sqlRows(`SELECT description FROM ${DB_OLD}.todo`), [['Stra&szlig;e']]);
        assert.deepEqual(sqlRows(`SELECT name FROM ${DB_OLD}.tags`), [['a&amp;b']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), '15');
    });

    test('017: due dates become soft, those of recurring entries which repeat from their due date fixed', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v16.sql') + `
            INSERT INTO todo (id, creationDate, description, dueDate, completed, recurrenceMode, recurrenceAnchor, list_id) VALUES
                (1, UTC_TIMESTAMP(), 'plain with due date', '2026-01-10', 0, 0, 0, 0),
                (2, UTC_TIMESTAMP(), 'no due date', NULL, 0, 0, 0, 0),
                (3, UTC_TIMESTAMP(), 'monthly from the due date', '2026-01-10', 0, 3, 1, 0),
                (4, UTC_TIMESTAMP(), 'completed, weekly from the due date', '2026-01-10', 1, 2, 1, 0),
                (5, UTC_TIMESTAMP(), 'weekly from the completion', '2026-01-10', 0, 2, 0, 0),
                (6, UTC_TIMESTAMP(), 'from the due date, but without one', NULL, 0, 2, 1, 0);`);
        const res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 017-due-fixed\.sql \.\.\. ok/);
        assert.deepEqual(sqlRows(`SELECT id, dueFixed FROM ${DB_OLD}.todo ORDER BY id`),
            [['1', '0'], ['2', '0'], ['3', '1'], ['4', '1'], ['5', '0'], ['6', '0']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    // the data of version 17: lists of the user 0 (who never was a real user), entries and tags of them
    const V17_DATA = `
        INSERT INTO list (id, name, user_id) VALUES (1, 'Work', 0), (2, 'Made by hand', 5);
        INSERT INTO todo (id, creationDate, description, list_id, completed, completionDate) VALUES
            (1, UTC_TIMESTAMP(), 'a', 0, 1, UTC_TIMESTAMP()), (2, UTC_TIMESTAMP(), 'b', 1, 0, NULL), (3, UTC_TIMESTAMP(), 'c', 2, 0, NULL);
        INSERT INTO tags (id, name) VALUES (1, 'Work'), (2, 'home');
        INSERT INTO todo_tags VALUES (1, 1), (2, 1), (2, 2);`;

    test('018 hands over all lists and tags to the user given with --legacy-owner (e-mail address)', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v17.sql') + V17_DATA);
        let res = migrate(DB_OLD, '--status', OWNER);
        assert.match(res.out, /pending: 018-users\.php\n    hands over 3 list\(s\) with 3 entries and 2 tag\(s\) to owner@example\.org\n/);
        res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 018-users\.php \.\.\. ok/);
        // the user has no subject yet: the first login with the (verified) address gets this account
        assert.deepEqual(sqlRows(`SELECT id, iss, sub, email FROM ${DB_OLD}.users`), [['1', null, null, 'owner@example.org']]);
        assert.deepEqual(sqlRows(`SELECT id, name, user_id FROM ${DB_OLD}.list ORDER BY id`),
            [['0', 'Default', '1'], ['1', 'Work', '1'], ['2', 'Made by hand', '1']]);
        assert.deepEqual(sqlRows(`SELECT id, user_id, name FROM ${DB_OLD}.tags ORDER BY id`), [['1', '1', 'Work'], ['2', '1', 'home']]);
        assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.todo_tags`).trim(), '3');
        assert.deepEqual(sqlRows(`SELECT id, created_by, completed_by FROM ${DB_OLD}.todo ORDER BY id`),
            [['1', null, null], ['2', null, null], ['3', null, null]]);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('018 with ISSUER|SUBJECT: the user is that account at the provider', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v17.sql') + V17_DATA);
        const res = migrate(DB_OLD, '--yes', '--legacy-owner=https://sso.example.org/realms/main|8f1b-42');
        assert.equal(res.status, 0, res.err);
        assert.deepEqual(sqlRows(`SELECT id, iss, sub, email FROM ${DB_OLD}.users`), [['1', 'https://sso.example.org/realms/main', '8f1b-42', null]]);
        assert.deepEqual(sqlRows(`SELECT DISTINCT user_id FROM ${DB_OLD}.list`), [['1']]);
    });

    test('018 stops before any change without an owner, or with an invalid one, if there are entries', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v17.sql') + V17_DATA);
        assert.match(migrate(DB_OLD, '--status').out, /needs the user who gets 3 list\(s\) with 3 entries and 2 tag\(s\): --legacy-owner=/);
        for (const args of [[], ['--legacy-owner=not an address'], ['--legacy-owner=ftp://x|y'], ['--legacy-owner=https://x.example.org|']]) {
            const res = migrate(DB_OLD, '--yes', ...args);
            assert.equal(res.status, 1, args.join(' '));
            assert.match(res.err, /018-users\.php stopped at this error/);
            assert.match(res.err, /--legacy-owner/);
            assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), '17');
            assert.equal(sql(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${DB_OLD}' AND table_name='users'`).trim(), '0');
        }
        // the environment variable (for the container) works like the option
        const env = spawnSync('php', [path.join(__dirname, '..', 'scripts', 'migrate.php'), `--database=${DB_OLD}`, '--yes'],
            { encoding: 'utf8', env: { ...process.env, TODO_MIGRATE_LEGACY_OWNER: 'env@example.org' } });
        assert.equal(env.status, 0, env.stderr);
        assert.deepEqual(sqlRows(`SELECT email FROM ${DB_OLD}.users`), [['env@example.org']]);
    });

    test('018 asks for the owner when it runs interactively', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v17.sql') + V17_DATA);
        const res = spawnSync('php', [path.join(__dirname, '..', 'scripts', 'migrate.php'), `--database=${DB_OLD}`],
            { encoding: 'utf8', input: 'y\nasked@example.org\n' });
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /Which user gets the existing lists, entries and tags\?/);
        assert.deepEqual(sqlRows(`SELECT email FROM ${DB_OLD}.users`), [['asked@example.org']]);
    });

    test('018 without entries and without an owner removes the empty lists and the tags', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v17.sql') + "INSERT INTO tags (name) VALUES ('unused');");
        const res = migrate(DB_OLD, '--yes');
        assert.equal(res.status, 0, res.err);
        assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.list`).trim(), '0');
        assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.tags`).trim(), '0');
        assert.equal(sql(`SELECT COUNT(*) FROM ${DB_OLD}.users`).trim(), '0');
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('019: the lists keep their order (by id) and get a name if they had none', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v18.sql') + `
            INSERT INTO users (id, email, created_at) VALUES (1, 'a@example.org', UTC_TIMESTAMP());
            INSERT INTO list (id, name, user_id) VALUES (3, 'Work', 1), (5, NULL, 1), (4, 'Home', 1);`);
        const res = migrate(DB_OLD, '--yes');
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 019-list-position\.sql \.\.\. ok/);
        assert.deepEqual(sqlRows(`SELECT id, name, position FROM ${DB_OLD}.list ORDER BY position, id`),
            [['3', 'Work', '0'], ['4', 'Home', '0'], ['5', '', '0']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('020: the tables of the shares are created, the lists stay as they are', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v19.sql') + `
            INSERT INTO users (id, email, created_at) VALUES (1, 'a@example.org', UTC_TIMESTAMP());
            INSERT INTO list (id, name, user_id, position) VALUES (3, 'Work', 1, 1);`);
        const res = migrate(DB_OLD, '--yes');
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 020-sharing\.sql \.\.\. ok/);
        assert.deepEqual(sqlRows(`SELECT id, name, user_id, position FROM ${DB_OLD}.list`), [['3', 'Work', '1', '1']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('a share is deleted with its list, its user or its group, and needs a valid role', () => {
        sql(`USE ${DB_FRESH}; INSERT INTO users (id, email, created_at) VALUES (1, 'a@example.org', UTC_TIMESTAMP()), ` +
            "(2, 'b@example.org', UTC_TIMESTAMP()); INSERT INTO oidc_groups (id, name) VALUES (1, 'team'); " +
            "INSERT INTO list (id, name, user_id) VALUES (1, 'a', 1), (2, 'b', 1); " +
            "INSERT INTO list_share (list_id, user_id, group_id, role, created_by, created_at) VALUES " +
            "(1, 2, NULL, 1, 1, UTC_TIMESTAMP()), (1, NULL, 1, 2, 1, UTC_TIMESTAMP()), (2, 2, NULL, 3, 2, UTC_TIMESTAMP()); " +
            "INSERT INTO list_invite (list_id, email, role, created_by, created_at) VALUES (1, 'c@example.org', 2, 1, UTC_TIMESTAMP())");
        const count = (table) => sql(`SELECT COUNT(*) FROM ${DB_FRESH}.${table}`).trim();
        for (const role of [0, 4]) {
            assert.match(sqlError(`INSERT INTO ${DB_FRESH}.list_share (list_id, user_id, role, created_at) VALUES (2, 1, ${role}, UTC_TIMESTAMP())`),
                /check constraint|constraint .*failed/i, String(role));
        }
        assert.match(sqlError(`INSERT INTO ${DB_FRESH}.list_share (list_id, user_id, role, created_at) VALUES (1, 2, 1, UTC_TIMESTAMP())`), /Duplicate entry/);
        assert.match(sqlError(`INSERT INTO ${DB_FRESH}.list_invite (list_id, email, role, created_at) VALUES (1, 'C@example.org', 1, UTC_TIMESTAMP())`),
            /Duplicate entry/, 'e-mail addresses are compared ignoring case');
        // the creator may go (the share stays), the group and the user take their shares with them, as does the list
        sql(`DELETE FROM ${DB_FRESH}.oidc_groups WHERE id=1`);
        assert.equal(count('list_share'), '2');
        sql(`UPDATE ${DB_FRESH}.list SET user_id=2 WHERE id=1; DELETE FROM ${DB_FRESH}.list_share WHERE user_id=2 AND list_id=1`);
        sql(`DELETE FROM ${DB_FRESH}.list WHERE id=1`);
        assert.equal(count('list_invite'), '0');
        assert.equal(count('list_share'), '1');
        sql(`UPDATE ${DB_FRESH}.list SET user_id=1 WHERE id=2; DELETE FROM ${DB_FRESH}.users WHERE id=2`);
        assert.equal(count('list_share'), '0');
        sql(`USE ${DB_FRESH}; DELETE FROM list; DELETE FROM oidc_groups; DELETE FROM users`);
    });

    test('021: the lists get a revision, 0 for the existing ones', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v20.sql') + `
            INSERT INTO users (id, email, created_at) VALUES (1, 'a@example.org', UTC_TIMESTAMP());
            INSERT INTO list (id, name, user_id, position) VALUES (3, 'Work', 1, 1);`);
        const res = migrate(DB_OLD, '--yes');
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 021-list-revision\.sql \.\.\. ok/);
        assert.deepEqual(sqlRows(`SELECT id, name, position, revision FROM ${DB_OLD}.list`), [['3', 'Work', '1', '0']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('022: the tables of the shares of single entries are created, the entries stay as they are', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v21.sql') + `
            INSERT INTO users (id, email, created_at) VALUES (1, 'a@example.org', UTC_TIMESTAMP());
            INSERT INTO list (id, name, user_id, position) VALUES (3, 'Work', 1, 1);
            INSERT INTO todo (id, creationDate, description, list_id) VALUES (5, UTC_TIMESTAMP(), 'a', 3);`);
        const res = migrate(DB_OLD, '--yes');
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /applying 022-entry-sharing\.sql \.\.\. ok/);
        assert.deepEqual(sqlRows(`SELECT id, description, list_id FROM ${DB_OLD}.todo`), [['5', 'a', '3']]);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), LATEST);
        assert.equal(schemaOf(DB_OLD), schemaOf(DB_FRESH));
    });

    test('a share of an entry is deleted with the entry, its user or its group, and is for a viewer or an editor', () => {
        sql(`USE ${DB_FRESH}; INSERT INTO users (id, email, created_at) VALUES (1, 'a@example.org', UTC_TIMESTAMP()), ` +
            "(2, 'b@example.org', UTC_TIMESTAMP()); INSERT INTO oidc_groups (id, name) VALUES (1, 'team'); " +
            "INSERT INTO list (id, name, user_id) VALUES (1, 'a', 1); " +
            "INSERT INTO todo (id, creationDate, description, list_id) VALUES (1, UTC_TIMESTAMP(), 'x', 1), (2, UTC_TIMESTAMP(), 'y', 1); " +
            "INSERT INTO todo_share (todo_id, user_id, group_id, role, created_by, created_at) VALUES " +
            "(1, 2, NULL, 1, 1, UTC_TIMESTAMP()), (1, NULL, 1, 2, 1, UTC_TIMESTAMP()), (2, 2, NULL, 2, 1, UTC_TIMESTAMP()); " +
            "INSERT INTO todo_invite (todo_id, email, role, created_by, created_at) VALUES (1, 'c@example.org', 2, 1, UTC_TIMESTAMP())");
        const count = (table) => sql(`SELECT COUNT(*) FROM ${DB_FRESH}.${table}`).trim();
        for (const role of [0, 3]) {
            assert.match(sqlError(`INSERT INTO ${DB_FRESH}.todo_share (todo_id, user_id, role, created_at) VALUES (2, 1, ${role}, UTC_TIMESTAMP())`),
                /check constraint|constraint .*failed/i, String(role));
            assert.match(sqlError(`INSERT INTO ${DB_FRESH}.todo_invite (todo_id, email, role, created_at) VALUES (2, 'd@example.org', ${role}, UTC_TIMESTAMP())`),
                /check constraint|constraint .*failed/i, String(role));
        }
        assert.match(sqlError(`INSERT INTO ${DB_FRESH}.todo_share (todo_id, user_id, role, created_at) VALUES (1, 2, 1, UTC_TIMESTAMP())`), /Duplicate entry/);
        assert.match(sqlError(`INSERT INTO ${DB_FRESH}.todo_invite (todo_id, email, role, created_at) VALUES (1, 'C@example.org', 1, UTC_TIMESTAMP())`),
            /Duplicate entry/, 'e-mail addresses are compared ignoring case');
        sql(`DELETE FROM ${DB_FRESH}.oidc_groups WHERE id=1`);
        assert.equal(count('todo_share'), '2');
        sql(`DELETE FROM ${DB_FRESH}.todo WHERE id=1`);
        assert.equal(count('todo_invite'), '0');
        assert.equal(count('todo_share'), '1');
        sql(`DELETE FROM ${DB_FRESH}.users WHERE id=2`);
        assert.equal(count('todo_share'), '0');
        sql(`USE ${DB_FRESH}; DELETE FROM todo; DELETE FROM list; DELETE FROM oidc_groups; DELETE FROM users`);
    });

    test('the runner shows the pending migrations, and does nothing if the database is up to date', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v14.sql'));
        let res = migrate(DB_OLD, '--status');
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, new RegExp('database version: 14, latest: ' + LATEST + '\npending: 015-date-columns\\.sql\npending: 016-plain-text\\.php\n'));
        assert.match(res.out, /pending: 017-due-fixed\.sql\npending: 018-users\.php\n    removes 1 list\(s\) with 0 entries and 0 tag\(s\)/);
        assert.equal(sql(`SELECT value FROM ${DB_OLD}.settings WHERE \`key\`='db.version'`).trim(), '14');
        assert.equal(migrate(DB_OLD, '--yes', OWNER).status, 0);
        res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 0, res.err);
        assert.match(res.out, /nothing to do/);
    });

    test('the runner refuses databases which are too old or too new, or not initialized', () => {
        createDb(DB_OLD, sqlFile('tests', 'fixtures', 'install-v12.sql'));
        sql(`UPDATE ${DB_OLD}.settings SET value='10' WHERE \`key\`='db.version'`);
        assert.match(migrate(DB_OLD, '--yes', OWNER).err, /oldest one this script upgrades is 11/);
        sql(`UPDATE ${DB_OLD}.settings SET value='99' WHERE \`key\`='db.version'`);
        assert.match(migrate(DB_OLD, '--yes', OWNER).err, new RegExp('version 99 but this program only knows version ' + LATEST));
        sql(`DROP DATABASE ${DB_OLD}; CREATE DATABASE ${DB_OLD}`);
        const res = migrate(DB_OLD, '--yes', OWNER);
        assert.equal(res.status, 1);
        assert.match(res.err, /cannot read db\.version/);
    });
});

test('install.sql creates the version of the latest migration, and the migrations are numbered without gaps', () => {
    const latest = Number(migrationFiles[migrationFiles.length - 1].slice(0, 3));
    assert.match(sqlFile('sql', 'install.sql'), new RegExp(`\\("db\\.version", "${latest}"\\)`));
    assert.deepEqual(migrationFiles.map((f) => Number(f.slice(0, 3))),
        Array.from({ length: migrationFiles.length }, (_, i) => 12 + i));
});
