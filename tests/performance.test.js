// Performance tests: they do not measure time (that would be unreliable on a CI runner) but count
// the rows the storage engine reads for a request (the Handler_read_* counters). A missing index makes this number grow with the size of the
// whole table, not with the size of the data the request is about, so the limits are far below the
// table size, yet well above the number of rows a request really needs.
// They need a running server and database, see tests/README.md
const test = require('node:test');
const assert = require('node:assert/strict');
const { sql, sqlRows, resetDb, session, post, get, BASE, assertOk, createdId, authFetch } = require('./lib');

const TODOS = 10000;
const TAGS = 5000;
// pairs of readings to measure the overhead of reading the counters (see assertRowsRead)
const OVERHEAD_SAMPLES = 3;

// 10,000 entries: the user of the tests (alice, 1) has 2,000 of them in 4 lists, another user (bob, 2) 8,000 in 20 lists;
// 75 % are completed, 2 % are in the trash, 1 / 37 of the completed ones recur (every 5 years,
// completed today, so that none of them is due)
function seed() {
    resetDb();
    sql(`
        INSERT INTO list (id, name, user_id) VALUES (10, 'a', 1), (11, 'b', 1);
        INSERT INTO list (id, name, user_id) SELECT 20 + n, CONCAT('other', n), 2
            FROM (SELECT a.d + 10 * b.d AS n FROM
                (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a,
                (SELECT 0 d UNION SELECT 1) b) x;
        CREATE TEMPORARY TABLE numbers AS
            SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d AS n FROM
                (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a,
                (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b,
                (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c,
                (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) e;
        INSERT INTO todo (id, creationDate, description, startDate, completed, completionDate, deleted,
                recurrenceMode, recurrenceInterval, list_id)
            SELECT n + 1, DATE_SUB(UTC_TIMESTAMP(), INTERVAL (n * 7 % 1500) DAY), CONCAT('todo ', n), UTC_DATE(),
                n % 4 <> 0,
                IF(n % 4 <> 0, IF(n % 37 = 0, UTC_TIMESTAMP(), DATE_SUB(UTC_TIMESTAMP(), INTERVAL (n * 13 % 900) DAY)), NULL),
                n % 50 = 0,
                IF(n % 37 = 0 AND n % 4 <> 0, 4, 0), IF(n % 37 = 0 AND n % 4 <> 0, 5, 1),
                IF(n < 2000, ELT(n % 4 + 1, 0, 1, 10, 11), 20 + n % 20)
            FROM numbers WHERE n < ${TODOS};
        INSERT INTO tags (user_id, name) SELECT 1, CONCAT('tag', n) FROM numbers WHERE n < ${TAGS};
        INSERT INTO todo_tags (todo_id, tag_id) SELECT n + 1, n % ${TAGS} + 1 FROM numbers WHERE n < ${TODOS};
        ANALYZE TABLE todo, tags, todo_tags, list`);
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), String(TODOS));
}

// number of readings of the counters so far: each one adds its own overhead to the next one
let readings = 0;

// the counters of a connection are added to the global ones when it is closed, so wait until
// the connection of the application is gone (only the one of this query is left)
function rowsRead() {
    readings++;
    for (let i = 0; i < 100; i++) {
        if (sqlRows("SHOW GLOBAL STATUS LIKE 'Threads_connected'")[0][1] === '1') {
            break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    return sqlRows("SHOW GLOBAL STATUS LIKE 'Handler_read%'")
        .filter(([name]) => /^Handler_read_(first|key|last|next|prev|rnd|rnd_next)$/.test(name))
        .reduce((sum, [, value]) => sum + Number(value), 0);
}

// a reading which no counters of earlier connections come in after: MySQL can add them a moment
// after Threads_connected went down (on a slow CI runner the 500 rows of a query of the previous
// test were counted for the next request), so read until two readings in a row differ by the
// overhead alone, with a pause between them: readings right after each other were equal too while
// the counters of the previous request were still to come
const SETTLE_MS = 150;
function settledRowsRead(overhead) {
    let last = rowsRead();
    for (let i = 0; i < 20; i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS);
        const next = rowsRead();
        if (next - last === overhead) {
            return next;
        }
        last = next;
    }
    return last;
}

// runs the request and checks how many rows were read meanwhile
async function assertRowsRead(t, name, limit, request) {
    // reading the counters reads rows itself (about 1000 with MySQL 8, none with MariaDB): the
    // smallest difference of a few pairs of readings, as late counters only make it larger
    let overhead = Infinity;
    for (let i = 0; i < OVERHEAD_SAMPLES; i++) {
        const idle = rowsRead();
        overhead = Math.min(overhead, rowsRead() - idle);
    }
    const before = settledRowsRead(overhead);
    const readingsBefore = readings;
    const res = await request();
    const read = settledRowsRead(overhead) - before - overhead * (readings - readingsBefore);
    t.diagnostic(`${name}: ${read} rows read (limit ${limit})`);
    assert.ok(read <= limit, `${name} read ${read} rows, at most ${limit} expected (table size ${TODOS})`);
    return res;
}

test.before(seed);
test.after(resetDb);

test('loading a list reads the entries of the list, not the whole table', async (t) => {
    const res = await assertRowsRead(t, 'query-todos', 3000, () => get('query-todos.php?list_id=10&incomplete=true&age=30'));
    assert.equal(res.status, 200);
    // incomplete entries, and the ones completed during the last 30 days:
    assert.equal(JSON.parse(res.text).length, Number(sql(`SELECT COUNT(*) FROM todo WHERE list_id=10 AND
        (completed=0 OR DATEDIFF(UTC_TIMESTAMP(), completionDate) <= 30)`).trim()));
    assert.ok(JSON.parse(res.text).length > 0);
});

test('reactivating due entries reads only the completed entries of the own lists', async (t) => {
    const sess = await session();
    const res = await assertRowsRead(t, 'reactivate-due', 4500, () => post('reactivate-due.php', {}, sess));
    assertOk(res);
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), String(TODOS), 'nothing is due');
});

test('emptying the trash reads only the entries of the list', async (t) => {
    const sess = await session();
    const trashed = Number(sql('SELECT COUNT(*) FROM todo WHERE deleted=1 AND list_id=10').trim());
    assert.ok(trashed > 0);
    const res = await assertRowsRead(t, 'empty-trash', 3000, () => post('empty-trash.php', { list_id: 10 }, sess));
    assertOk(res);
    assert.equal(sql('SELECT COUNT(*) FROM todo WHERE deleted=1 AND list_id=10').trim(), '0');
    assert.ok(Number(sql('SELECT COUNT(*) FROM todo WHERE deleted=1').trim()) > 0, 'other lists are untouched');
});

test('creating an entry with an existing tag finds the tag by its index', async (t) => {
    const sess = await session();
    const id = createdId(await assertRowsRead(t, 'enter', 150, () =>
        post('enter.php', { todo: 'new', due: '', start: '', tags: 'tag4321', list_id: 0 }, sess)));
    assert.equal(sql(`SELECT COUNT(*) FROM tags WHERE name='tag4321'`).trim(), '1');
    assert.equal(sql(`SELECT COUNT(*) FROM todo_tags WHERE todo_id=${id}`).trim(), '1');
});

test('completing and trashing a single entry reads a few rows', async (t) => {
    const sess = await session();
    const row = sqlRows('SELECT id, version FROM todo WHERE list_id=0 AND completed=0 AND deleted=0 LIMIT 1')[0];
    await assertRowsRead(t, 'complete', 100, async () =>
        assertOk(await post('complete.php', { id: row[0], completed: 1, version: row[1] }, sess), { version: Number(row[1]) + 1 }));
    await assertRowsRead(t, 'trash', 100, async () =>
        assertOk(await post('trash.php', { id: row[0], trash: 1, version: Number(row[1]) + 1 }, sess), { version: Number(row[1]) + 2 }));
});

test('the statistics page counts per period without a scan per day', async (t) => {
    // the yearly charts have to read every entry once (2 charts), the others use the index of the date
    const res = await assertRowsRead(t, 'statistics', 3 * TODOS + 5000, async () => authFetch(BASE + '/statistics.php'));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<rect class="statbar" data-key="[^"]+" data-count="[1-9]/);
});

test('with entries shared with the user one by one, the shared view reads them by the index of the shares', async (t) => {
    // 40 entries of bob's lists: 30 shared with alice, 10 with a group of hers
    const sess = await session();
    sql(`INSERT INTO todo_share (todo_id, user_id, group_id, role, created_at)
            SELECT id, 1, NULL, 2, UTC_TIMESTAMP() FROM todo WHERE list_id >= 20 ORDER BY id LIMIT 30;
        INSERT INTO todo_share (todo_id, user_id, group_id, role, created_at)
            SELECT id, NULL, (SELECT id FROM oidc_groups WHERE name='todo-users'), 1, UTC_TIMESTAMP() FROM todo
            WHERE list_id >= 20 ORDER BY id DESC LIMIT 10;
        ANALYZE TABLE todo_share`);
    try {
        const res = await assertRowsRead(t, 'query-todos (shared view)', 1500,
            () => get('query-todos.php?view=shared&incomplete=true&age=100000'));
        assert.equal(JSON.parse(res.text).length, Number(sql('SELECT COUNT(*) FROM todo_share s JOIN todo t ON t.id=s.todo_id WHERE t.deleted=0').trim()));
        const tags = await assertRowsRead(t, 'query-tags (shared view)', 1500, () => get('query-tags.php?view=shared'));
        assert.ok(JSON.parse(tags.text).length > 0);
        await assertRowsRead(t, 'query-lists (shared entries)', 500, () => get('query-lists.php'));
        assertOk(await assertRowsRead(t, 'reactivate-due (shared entries)', 4500, () => post('reactivate-due.php', {}, sess)));
        // the entries of a list, with the marks of its shared entries
        await assertRowsRead(t, 'query-todos (list with shared entries)', 3000, () => get('query-todos.php?list_id=10&incomplete=true&age=30'));
    } finally {
        sql('DELETE FROM todo_share');
    }
});

test('with lists shared with the user, the shared entries are read by the index of their lists', async (t) => {
    // two of bob's lists (400 entries each): one shared with alice, one with a group of hers
    const sess = await session();
    sql(`INSERT INTO list_share (list_id, user_id, group_id, role, created_at) VALUES (20, 1, NULL, 2, UTC_TIMESTAMP()),
        (21, NULL, (SELECT id FROM oidc_groups WHERE name='todo-users'), 1, UTC_TIMESTAMP()); ANALYZE TABLE list_share`);
    try {
        assertOk(await assertRowsRead(t, 'reactivate-due (shared)', 5500, () => post('reactivate-due.php', {}, sess)));
        const res = await assertRowsRead(t, 'statistics (shared)', 3 * TODOS + 7000, async () => authFetch(BASE + '/statistics.php'));
        assert.equal(res.status, 200);
        const lists = await assertRowsRead(t, 'query-lists (shared)', 500, () => get('query-lists.php'));
        assert.deepEqual(JSON.parse(lists.text).map((l) => [l.id, l.role]).filter(([id]) => id >= 20), [[20, 'editor'], [21, 'viewer']]);
    } finally {
        sql('DELETE FROM list_share');
    }
});
