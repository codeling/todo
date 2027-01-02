const test = require('node:test');
const assert = require('node:assert/strict');
const { BASE, sql, sqlRows, resetDb, session, post, get, answer, assertOk, assertError, createdId, authFetch } = require('./lib');

const todoFields = (over) => Object.assign({
    todo: 'item', due: '', start: '', effort: 1, notes: '', tags: '',
    recurrenceMode: 0, recurrenceInterval: 1, recurrenceAnchor: 0, list_id: 0
}, over);

const csrfError = 'Invalid or missing CSRF token, please reload the page!';

test.beforeEach(resetDb);

test('modifying endpoints reject requests without login or without valid CSRF token', async () => {
    const sess = await session();
    const endpoints = ['enter.php', 'update.php', 'complete.php', 'trash.php', 'empty-trash.php',
        'reactivate-one.php', 'reactivate-due.php', 'edit-tag.php', 'delete-tag.php', 'merge-tag.php',
        'list-create.php', 'list-rename.php', 'list-delete.php', 'list-order.php', 'list-move-entries.php',
        'list-share.php', 'list-unshare.php', 'list-leave.php', 'todo-share.php', 'todo-unshare.php', 'todo-leave.php'];
    for (const ep of endpoints) {
        // without the session there is no login: 401 with the address of the login (js/api.js goes there)
        const anonymous = await post(ep, { id: 1 });
        assert.equal(anonymous.status, 401, ep + ' without login');
        assert.deepEqual(anonymous.json, { error: 'Your login has expired: please log in again.', login: '/login.php' }, ep);
        assertError(await post(ep, { id: 1 }, sess, ''), 403, csrfError, ep + ' without token');
        assertError(await post(ep, { id: 1 }, sess, 'wrong'), 403, csrfError, ep + ' with wrong token');
        assertError(await get(ep + '?id=1'), 405, 'Method not allowed!', ep + ' via GET');
    }
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
});

test('create, update, complete, trash and empty trash with valid token', async () => {
    const sess = await session();
    const id = createdId(await post('enter.php', { todo: 'first', due: '', start: '', tags: 'a,b,a', list_id: 0 }, sess));
    assert.deepEqual(sqlRows(`SELECT description, dueDate, startDate IS NOT NULL FROM todo WHERE id=${id}`),
        [['first', null, '1']]);
    assert.deepEqual(sqlRows(`SELECT t.name FROM todo_tags r JOIN tags t ON t.id=r.tag_id WHERE todo_id=${id} ORDER BY 1`),
        [['a'], ['b']]);
    // update and complete answer with the new version of the entry
    assertOk(await post('update.php', todoFields({ id, version: 1, todo: 'changed', notes: 'n',
        due: '2026-01-10', start: '2026-01-05', tags: 'c' }), sess), { version: 2 });
    assertOk(await post('complete.php', { id, completed: 1, version: 2 }, sess), { version: 3 });
    // moving to the trash is a change as well: it answers with the new version
    assertOk(await post('trash.php', { id, trash: 1, version: 3 }, sess), { version: 4 });
    // a deleted entry can neither be reopened nor completed, nor edited
    assertError(await post('complete.php', { id, completed: 0, version: 4 }, sess), 409,
        'Deleted entries cannot be completed or reopened!');
    assertError(await post('update.php', todoFields({ id, version: 4, todo: 'edited in the trash' }), sess), 409,
        'Deleted entries cannot be changed!');
    assert.deepEqual(sqlRows(`SELECT description, completed, version FROM todo WHERE id=${id}`), [['changed', '1', '4']]);
    // an edit based on the version from before the trashing is a conflict, not a lost update
    assertError(await post('trash.php', { id, trash: 0, version: 3 }, sess), 409, /./);
    assertOk(await post('trash.php', { id, trash: 0, version: 4 }, sess), { version: 5 });
    assertError(await post('update.php', todoFields({ id, version: 4, todo: 'stale' }), sess), 409, /./);
    assertOk(await post('update.php', todoFields({ id, version: 5, todo: 'restored and edited' }), sess), { version: 6 });
    assertOk(await post('trash.php', { id, trash: 1, version: 6 }, sess), { version: 7 });
    assertOk(await post('empty-trash.php', { list_id: 0 }, sess));
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
});

test('text is stored and returned exactly as sent, not HTML-encoded', async () => {
    const sess = await session();
    const todo = `Tom & Jerry <b> "quoted" 'single' Straße äÄ € &amp; &lt; 🎂`;
    const notes = `a & b < c > d "e" 'f' ü ß € &szlig; &#039;`;
    const tag = `Q&A <i> "x" 'y' ä &amp;`;
    const id = createdId(await post('enter.php', { todo, due: '', start: '', tags: tag, list_id: 0 }, sess));
    assertOk(await post('update.php', todoFields({ id, version: 1, todo, notes, tags: tag }), sess), { version: 2 });
    assert.deepEqual(sqlRows(`SELECT description, notes FROM todo WHERE id=${id}`), [[todo, notes]]);
    assert.deepEqual(sqlRows('SELECT name FROM tags'), [[tag]]);
    const items = JSON.parse((await get('query-todos.php?list_id=0&incomplete=true')).text);
    assert.deepEqual(items.map((i) => [i.todo, i.notes, i.tags]), [[todo, notes, [tag]]]);
    const tags = JSON.parse((await get('query-tags.php?list_id=0')).text);
    assert.deepEqual(tags.map((t) => t.name), [tag]);
    // a renamed tag as well
    const renamed = 'Q&A <b> "z"';
    assertOk(await post('edit-tag.php', { id: tags[0].id, tag_name: ' ' + renamed + ' ' }, sess));
    assert.deepEqual(sqlRows('SELECT name FROM tags'), [[renamed]]);
});

test('text which is not valid UTF-8 is refused', async () => {
    const sess = await session();
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: sess.cookie, 'X-CSRF-Token': sess.token };
    for (const body of ['todo=a%FFb&tags=&list_id=0', 'todo=a&tags=t%C3&list_id=0']) {
        const res = await answer(await fetch(BASE + '/queries/enter.php', { method: 'POST', headers, body }));
        assertError(res, 422, 'Invalid parameters!', body);
    }
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
});

test('reactivating a recurring entry copies stored values verbatim (no second-order SQL injection)', async () => {
    const sess = await session();
    const payload = ', NULL, 0, NULL, (SELECT CONCAT(user(), 0x20, version())), 1, 7, 1, 0)# ';
    const id = createdId(await post('enter.php', { todo: 'x\\', due: '', start: '', tags: 't', list_id: 0 }, sess));
    assertOk(await post('update.php', todoFields({ id, version: 1, todo: 'x\\', notes: payload,
        recurrenceMode: 1, recurrenceInterval: 7, recurrenceAnchor: 1, tags: 't' }), sess), { version: 2 });
    assertOk(await post('complete.php', { id, completed: 1, version: 2 }, sess), { version: 3 });
    assertOk(await post('reactivate-one.php', { id }, sess), { message: 'Reactivated entry...' });
    const rows = sqlRows('SELECT description, notes, completed FROM todo ORDER BY id');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], ['x\\', payload, '0']);
    assert.equal(sql(`SELECT COUNT(*) FROM todo_tags WHERE todo_id=${Number(id) + 1}`).trim(), '1');
});

// a completed weekly entry which is due for reactivation, in the given list
async function completedDueEntry(sess, list_id) {
    const id = createdId(await post('enter.php', { todo: 'weekly', due: '2026-01-10', start: '2026-01-08', tags: 'w', list_id }, sess));
    await post('update.php', todoFields({ id, version: 1, todo: 'weekly', due: '2026-01-10', start: '2026-01-08',
        recurrenceMode: 2, recurrenceInterval: 1, recurrenceAnchor: 1, tags: 'w', list_id }), sess);
    await post('complete.php', { id, completed: 1, version: 2 }, sess);
    return id;
}

test('due recurring entries are reactivated by reactivate-due.php', async () => {
    const sess = await session();
    await completedDueEntry(sess, 0);
    assertOk(await post('reactivate-due.php', {}, sess));
    const items = JSON.parse((await get('query-todos.php?list_id=0&age=10000&incomplete=true')).text);
    const copy = items.find((i) => i.completed == 0);
    assert.equal(copy.todo, 'weekly');
    assert.equal(copy.due, '2026-01-17');
    assert.equal(copy.start, '2026-01-15');
    assert.deepEqual(copy.tags, ['w']);
});

test('a due date is soft unless it is fixed; fixed needs a due date, and the copy of a recurring entry keeps it', async () => {
    const sess = await session();
    const dueFixedOf = (id) => sql(`SELECT dueFixed FROM todo WHERE id=${id}`).trim();
    // missing or 0: soft; 1: fixed; without a due date there is nothing to fix
    const soft = createdId(await post('enter.php', { todo: 'soft', due: '2026-01-10', start: '', tags: '', list_id: 0 }, sess));
    assert.equal(dueFixedOf(soft), '0');
    const fixed = createdId(await post('enter.php', { todo: 'fixed', due: '2026-01-10', start: '2026-01-01', dueFixed: 1, tags: '', list_id: 0 }, sess));
    assert.equal(dueFixedOf(fixed), '1');
    const noDue = createdId(await post('enter.php', { todo: 'no due date', due: '', start: '', dueFixed: 1, tags: '', list_id: 0 }, sess));
    assert.equal(dueFixedOf(noDue), '0');
    for (const value of ['2', 'yes', '-1', 'true']) {
        assertError(await post('enter.php', { todo: 'x', due: '2026-01-10', start: '', dueFixed: value, tags: '', list_id: 0 }, sess),
            422, 'Invalid value for a fixed due date!', value);
        assertError(await post('update.php', todoFields({ id: soft, version: 1, due: '2026-01-10', dueFixed: value }), sess),
            422, 'Invalid value for a fixed due date!', value);
    }
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='x'").trim(), '0');
    // update sets and clears it; removing the due date clears it as well
    assertOk(await post('update.php', todoFields({ id: soft, version: 1, due: '2026-01-10', dueFixed: 1 }), sess), { version: 2 });
    assert.equal(dueFixedOf(soft), '1');
    assertOk(await post('update.php', todoFields({ id: soft, version: 2, due: '2026-01-10', dueFixed: 0 }), sess), { version: 3 });
    assert.equal(dueFixedOf(soft), '0');
    assertOk(await post('update.php', todoFields({ id: fixed, version: 1, due: '', dueFixed: 1 }), sess), { version: 2 });
    assert.equal(dueFixedOf(fixed), '0');
    // the list has it, as a number
    const items = JSON.parse((await get('query-todos.php?list_id=0&incomplete=true')).text);
    assert.deepEqual(items.map((i) => i.dueFixed), [0, 0, 0]);

    // a recurring entry: the copy is fixed if the entry was
    const weekly = await completedDueEntry(sess, 0);
    sql(`UPDATE todo SET dueFixed=1 WHERE id=${weekly}`);
    assertOk(await post('reactivate-due.php', {}, sess));
    assert.deepEqual(sqlRows(`SELECT dueDate, dueFixed FROM todo WHERE description='weekly' AND completed=0`), [['2026-01-17', '1']]);
});

test('loading the list does not modify any data', async () => {
    const sess = await session();
    await completedDueEntry(sess, 0);
    const before = sql('SELECT COUNT(*) FROM todo').trim();
    for (let i = 0; i < 2; i++) {
        assert.equal((await get('query-todos.php?list_id=0&age=10000&incomplete=true')).status, 200);
    }
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), before);
    assert.equal(sql('SELECT COUNT(*) FROM recurringCopied').trim(), '0');
});

test('reactivate-due.php only touches the lists of the current user', async () => {
    const sess = await session();
    sql("INSERT INTO todo (id, creationDate, description, startDate, dueDate, completed, completionDate, " +
        "recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id) VALUES " +
        "(100, UTC_TIMESTAMP(), 'foreign', '2026-01-08', '2026-01-10', 1, '2026-01-10 10:00:00', 2, 1, 1, 2)");
    await completedDueEntry(sess, 0);
    await post('reactivate-due.php', {}, sess);
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='foreign'").trim(), '1');
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='weekly'").trim(), '2');
});

test('concurrent reactivation creates only one copy', async () => {
    const sess = await session();
    await completedDueEntry(sess, 0);
    await Promise.all(Array.from({ length: 6 }, () => post('reactivate-due.php', {}, sess)));
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='weekly'").trim(), '2');
    assert.equal(sql('SELECT COUNT(*) FROM recurringCopied').trim(), '1');
});

test('recurrence supports arbitrary intervals in days, weeks, months and years', async () => {
    const sess = await session();
    const cases = [[1, 10, '2026-01-20'], [2, 3, '2026-01-31'], [3, 2, '2026-03-10'], [4, 10, '2036-01-10']];
    for (const [mode, interval, expectedDue] of cases) {
        sql('DELETE FROM recurringCopied; DELETE FROM todo_tags; DELETE FROM todo');
        const id = createdId(await post('enter.php', { todo: 'r', due: '2026-01-10', start: '2026-01-10', tags: '', list_id: 0 }, sess));
        assertOk(await post('update.php', todoFields({ id, version: 1, todo: 'r', due: '2026-01-10',
            start: '2026-01-10', recurrenceMode: mode, recurrenceInterval: interval, recurrenceAnchor: 1 }), sess), { version: 2 });
        await post('complete.php', { id, completed: 1, version: 2 }, sess);
        assertOk(await post('reactivate-one.php', { id }, sess), { message: 'Reactivated entry...' });
        assert.deepEqual(sqlRows('SELECT DATE(dueDate), recurrenceMode, recurrenceInterval FROM todo WHERE completed=0'),
            [[expectedDue, String(mode), String(interval)]]);
    }
});

test('lists and todos of other users can neither be read nor changed', async () => {
    const sess = await session();
    const denied = 'Access denied: this list or entry is not yours and not shared with you!';
    sql("INSERT INTO todo (id, creationDate, description, startDate, list_id) " +
        "VALUES (100, UTC_TIMESTAMP(), 'foreign', UTC_DATE(), 2)");
    const own = createdId(await post('enter.php', { todo: 'own', due: '', start: '', list_id: 0 }, sess));
    assertError(await post('enter.php', { todo: 'x', due: '', start: '', list_id: 2 }, sess), 403, denied);
    assertError(await post('update.php', todoFields({ id: 100, version: 1, todo: 'changed' }), sess), 403, denied);
    // moving an own todo into a foreign list:
    assertError(await post('update.php', todoFields({ id: own, version: 1, list_id: 2 }), sess), 403, denied);
    assertError(await post('complete.php', { id: 100, completed: 1, version: 1 }, sess), 403, denied);
    assertError(await post('trash.php', { id: 100, trash: 1, version: 1 }, sess), 403, denied);
    assertError(await post('reactivate-one.php', { id: 100 }, sess), 403, denied);
    assertError(await post('empty-trash.php', { list_id: 2 }, sess), 403, denied);
    assertError(await get('query-todos.php?list_id=2'), 403, denied);
    assertError(await get('query-tags.php?list_id=2'), 403, denied);
    assert.deepEqual(JSON.parse((await get('query-lists.php')).text).map((l) => l.name), ['Main', 'Work']);
    assert.deepEqual(sqlRows('SELECT id, description, completed, deleted, list_id FROM todo ORDER BY id'),
        [['100', 'foreign', '0', '0', '2'], [String(own), 'own', '0', '0', '0']]);
});

// two todos in list 0 with the given tags (comma separated), returns the tag ids by name
async function taggedTodos(sess, tagsOfTodo1, tagsOfTodo2) {
    await post('enter.php', { todo: 'one', due: '', start: '', tags: tagsOfTodo1, list_id: 0 }, sess);
    await post('enter.php', { todo: 'two', due: '', start: '', tags: tagsOfTodo2, list_id: 0 }, sess);
    return Object.fromEntries(sqlRows('SELECT name, id FROM tags'));
}
const assignments = () => sqlRows('SELECT t.description, g.name FROM todo_tags r JOIN todo t ON t.id=r.todo_id ' +
    'JOIN tags g ON g.id=r.tag_id ORDER BY 1, 2').map((r) => r.join(':'));

test('a tag cannot be merged into itself', async () => {
    const sess = await session();
    const tag = await taggedTodos(sess, 'a,b', 'a');
    assertError(await post('merge-tag.php', { id: tag.a, merge_id: tag.a }, sess), 422,
        'A tag cannot be merged into itself!');
    assert.deepEqual(assignments(), ['one:a', 'one:b', 'two:a']);
    assert.equal(sql('SELECT COUNT(*) FROM tags').trim(), '2');
});

test('saving a tag with its unchanged name is not an error', async () => {
    const sess = await session();
    const tag = await taggedTodos(sess, 'a', '');
    assertOk(await post('edit-tag.php', { id: tag.a, tag_name: 'a' }, sess));
    assert.equal(sql('SELECT name FROM tags').trim(), 'a');
});

test('merging tags moves the entries and keeps each only once', async () => {
    const sess = await session();
    const tag = await taggedTodos(sess, 'a,b', 'a');
    assertOk(await post('merge-tag.php', { id: tag.a, merge_id: tag.b }, sess));
    assert.deepEqual(assignments(), ['one:b', 'two:b']);
});

const invalidTagName = 'Invalid tag name (it may not be empty, contain a comma or be longer than 255 characters)!';
const invalidTags = 'Invalid tags (at most 50 tags, none longer than 255 characters)!';

test('tag endpoints validate their parameters', async () => {
    const sess = await session();
    const tag = await taggedTodos(sess, 'keep', '');
    assertError(await post('edit-tag.php', { id: tag.keep }, sess), 422, invalidTagName);
    assertError(await post('edit-tag.php', { id: tag.keep, tag_name: '  ' }, sess), 422, invalidTagName);
    assertError(await post('merge-tag.php', { id: tag.keep }, sess), 422, 'Invalid parameters!');
    assert.equal(sql('SELECT name FROM tags').trim(), 'keep');
    assertOk(await post('edit-tag.php', { id: tag.keep, tag_name: ' <b> ' }, sess));
    assert.equal(sql('SELECT name FROM tags').trim(), '<b>');
});

test('tags of other users can not be changed, and a tag of the same name is another tag', async () => {
    const sess = await session();
    const denied = 'Access denied: this list or entry is not yours and not shared with you!';
    // the tags of bob (user 2): 50 used by his entry, 51 and 52 by nobody
    sql("INSERT INTO tags (id, user_id, name) VALUES (50, 2, 'foreign'), (51, 2, 'shared'), (52, 2, 'unused'); " +
        "INSERT INTO todo (id, creationDate, description, startDate, list_id) VALUES " +
        "(100, UTC_TIMESTAMP(), 'foreign', UTC_DATE(), 2); " +
        "INSERT INTO todo_tags (todo_id, tag_id) VALUES (100, 50), (100, 51)");
    await post('enter.php', { todo: 'own', due: '', start: '', tags: 'shared,mine', list_id: 0 }, sess);
    const mine = sqlRows("SELECT id FROM tags WHERE name='mine'")[0][0];
    // alice got her own tag "shared", bob's is unchanged
    assert.deepEqual(sqlRows("SELECT user_id FROM tags WHERE name='shared' ORDER BY user_id"), [['1'], ['2']]);
    assert.deepEqual(sqlRows('SELECT tag_id FROM todo_tags WHERE todo_id=100 ORDER BY 1'), [['50'], ['51']]);
    const tagsBefore = sqlRows('SELECT id, name FROM tags ORDER BY id');
    const assignmentsBefore = sql('SELECT todo_id, tag_id FROM todo_tags ORDER BY 1, 2');
    for (const tag of [50, 51, 52]) {
        assertError(await post('edit-tag.php', { id: tag, tag_name: 'x' }, sess), 403, denied, 'edit ' + tag);
        assertError(await post('delete-tag.php', { id: tag }, sess), 403, denied, 'delete ' + tag);
        assertError(await post('merge-tag.php', { id: tag, merge_id: mine }, sess), 403, denied, 'merge ' + tag);
        assertError(await post('merge-tag.php', { id: mine, merge_id: tag }, sess), 403, denied, 'merge into ' + tag);
    }
    assert.deepEqual(sqlRows('SELECT id, name FROM tags ORDER BY id'), tagsBefore);
    assert.equal(sql('SELECT todo_id, tag_id FROM todo_tags ORDER BY 1, 2'), assignmentsBefore);
    // an own tag can still be edited:
    assertOk(await post('edit-tag.php', { id: mine, tag_name: 'renamed' }, sess));
});

test('invalid input is rejected', async () => {
    const sess = await session();
    assertError(await post('enter.php', { todo: 'a', due: '2026-01-10x', start: '', list_id: 0 }, sess), 422, 'Invalid due date!');
    // ($ in a regular expression would match before a trailing newline)
    assertError(await post('enter.php', { todo: 'a', due: '2026-01-10\n', start: '', list_id: 0 }, sess), 422, 'Invalid due date!');
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
    assertError(await post('enter.php', { todo: 'a', due: '2026-01-01', start: '2026-01-05', list_id: 0 }, sess), 422,
        'Due date is earlier than start date!');
    const id = createdId(await post('enter.php', { todo: 'a', due: '', start: '', list_id: 0 }, sess));
    const bad = [
        [{ start: '2026-13-01' }, 'Invalid start date!'],
        [{ due: '2026-01-01', start: '2026-01-05' }, 'Due date is earlier than start date!'],
        [{ effort: 10000 }, 'Invalid effort!'],
        [{ recurrenceMode: -5 }, 'Invalid recurrence mode!'],
        [{ recurrenceMode: 5 }, 'Invalid recurrence mode!'],
        [{ recurrenceMode: 2, recurrenceInterval: 0 }, 'Invalid recurrence interval!'],
        [{ recurrenceMode: 2, recurrenceInterval: 1000 }, 'Invalid recurrence interval!'],
        [{ recurrenceAnchor: 2 }, 'Invalid recurrence anchor!'],
    ];
    for (const [over, msg] of bad) {
        assertError(await post('update.php', todoFields(Object.assign({ id, version: 1 }, over)), sess), 422, msg);
    }
});

test('a version conflict changes neither the entry nor its tags', async () => {
    const sess = await session();
    const id = createdId(await post('enter.php', { todo: 'first', due: '', start: '', tags: 'a,b', list_id: 0 }, sess));
    const res = await post('update.php', todoFields({ id, version: 7, todo: 'changed', tags: 'c' }), sess);
    assertError(res, 409, /^The database contains a different version/);
    assert.deepEqual(sqlRows(`SELECT description, version FROM todo WHERE id=${id}`), [['first', '1']]);
    assert.deepEqual(sqlRows(`SELECT t.name FROM todo_tags r JOIN tags t ON t.id=r.tag_id WHERE todo_id=${id} ORDER BY 1`),
        [['a'], ['b']]);
    assert.equal(sql('SELECT COUNT(*) FROM tags').trim(), '2');
});

test('a database error while saving the tags leaves the new entry out as well', async () => {
    const sess = await session();
    sql('RENAME TABLE tags TO tags_hidden');
    try {
        const res = await post('enter.php', { todo: 'x', due: '', start: '', tags: 'a', list_id: 0 }, sess);
        assertError(res, 500, 'Database error!');
        assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
    } finally {
        sql('RENAME TABLE tags_hidden TO tags');
    }
});

test('reactivating an entry which is not completed does not mark it as copied', async () => {
    const sess = await session();
    const id = createdId(await post('enter.php', { todo: 'x', due: '2026-01-10', start: '2026-01-08', tags: 't', list_id: 0 }, sess));
    const notPossible = 'Either item is not completed, not recurring, or there is already a reactivated entry!';
    // not recurring, then recurring but not completed:
    assertError(await post('reactivate-one.php', { id }, sess), 409, notPossible);
    await post('update.php', todoFields({ id, version: 1, todo: 'x', due: '2026-01-10', start: '2026-01-08',
        recurrenceMode: 2, recurrenceInterval: 1, recurrenceAnchor: 1, tags: 't' }), sess);
    assertError(await post('reactivate-one.php', { id }, sess), 409, notPossible);
    assert.equal(sql('SELECT COUNT(*) FROM recurringCopied').trim(), '0');
    // completed: copied once
    await post('complete.php', { id, completed: 1, version: 2 }, sess);
    assertOk(await post('reactivate-one.php', { id }, sess), { message: 'Reactivated entry...' });
    assertError(await post('reactivate-one.php', { id }, sess), 409, notPossible);
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '2');
    assert.equal(sql('SELECT COUNT(*) FROM recurringCopied').trim(), '1');
});

test('database errors are not shown to the client', async () => {
    sql('RENAME TABLE tags TO tags_hidden');
    try {
        assertError(await get('query-tags.php?list_id=0'), 500, 'Database error!');
    } finally {
        sql('RENAME TABLE tags_hidden TO tags');
    }
});

const JSON_TYPE = 'application/json; charset=utf-8';

test('endpoints answer with an HTTP status and JSON: 200, 401, 403, 405, 409 and 422', async () => {
    const sess = await session();
    const id = createdId(await post('enter.php', { todo: 'a', due: '', start: '', tags: 't', list_id: 0 }, sess));
    // [what, answer, status, names of the fields of the JSON]
    const cases = [
        // success: 200 and {"ok": true}, with the new id (enter.php) or version (complete.php, update.php)
        ['enter', await post('enter.php', { todo: 'b', due: '', start: '', list_id: 0 }, sess), 200, ['ok', 'id']],
        ['complete', await post('complete.php', { id, completed: 1, version: 1 }, sess), 200, ['ok', 'version']],
        ['trash', await post('trash.php', { id, trash: 1, version: 2 }, sess), 200, ['ok', 'version']],
        // the data of the lists: 200 and JSON
        ['lists', await get('query-lists.php'), 200, null],
        ['tags', await get('query-tags.php?list_id=0'), 200, null],
        ['todos', await get('query-todos.php?list_id=0'), 200, null],
        // somebody else's data: 403
        ['foreign list', await post('empty-trash.php', { list_id: 2 }, sess), 403, ['error']],
        ['foreign list (GET)', await get('query-todos.php?list_id=2'), 403, ['error']],
        // conflict with the current state of the data: 409
        ['version conflict', await post('trash.php', { id, trash: 0, version: 99 }, sess), 409, ['error']],
        // invalid input: 422
        ['empty todo', await post('enter.php', { todo: '', due: '', start: '', list_id: 0 }, sess), 422, ['error']],
        // no valid CSRF token: 403
        ['no token', await post('trash.php', { id, trash: 0, version: 2 }, sess, ''), 403, ['error']],
        // no login: 401
        ['no login', await post('trash.php', { id, trash: 0, version: 2 }), 401, ['error', 'login']],
    ];
    for (const [what, res, status, fields] of cases) {
        assert.equal(res.status, status, what);
        assert.equal(res.type, JSON_TYPE, what);
        if (fields) {
            assert.deepEqual(Object.keys(res.json), fields, what);
        } else {
            assert.ok(Array.isArray(res.json), what);
        }
        if (status >= 400) {
            assert.ok(typeof res.json.error === 'string' && res.json.error.length > 0, what);
        }
    }
    // a GET request for an endpoint which modifies data: 405 and the Allow header
    const res = await authFetch(BASE + '/queries/trash.php?id=' + id);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('content-type'), JSON_TYPE);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.deepEqual(await res.json(), { error: 'Method not allowed!' });
});

test('a database error answers 500: JSON for the endpoints, plain text for the pages', async () => {
    const sess = await session();
    sql('RENAME TABLE todo TO todo_hidden');
    try {
        assertError(await post('trash.php', { id: 1, trash: 1, version: 1 }, sess), 500, 'Database error!');
        assertError(await post('reactivate-due.php', {}, sess), 500, 'Database error!');
        assertError(await get('query-todos.php?list_id=0'), 500, 'Database error!');
        // the statistics page is for people: no JSON
        const res = await answer(await authFetch(BASE + '/statistics.php'));
        assert.equal(res.status, 500);
        assert.doesNotMatch(res.type, /json/);
        assert.match(res.text, /Database error!/);
        assert.equal(res.json, null);
    } finally {
        sql('RENAME TABLE todo_hidden TO todo');
    }
    // and works again
    assertOk(await post('empty-trash.php', { list_id: 0 }, sess));
});

test('data endpoints answer with a JSON content type', async () => {
    for (const path of ['query-lists.php', 'query-tags.php?list_id=0', 'query-todos.php?list_id=0']) {
        const res = await authFetch(BASE + '/queries/' + path);
        assert.match(res.headers.get('content-type'), /^application\/json/, path);
        JSON.parse(await res.text());
    }
});

test('pages send security headers', async () => {
    const res = await authFetch(BASE + '/index.php');
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    // no inline styles or scripts: the statistics page draws its charts as SVG with attributes
    assert.match(res.headers.get('content-security-policy'), /style-src 'self';/);
    assert.doesNotMatch(res.headers.get('content-security-policy'), /unsafe-/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    // the session cookie (set when the login starts, and again after it): not for scripts; Lax, as the provider
    // sends the browser back from another site (see session.php)
    const start = await fetch(BASE + '/login.php', { redirect: 'manual' });
    assert.match(start.headers.get('set-cookie'), /^todo_session=.*HttpOnly; SameSite=Lax/i);
    assert.match(start.headers.get('cache-control'), /no-store/);
    // the page holds the CSRF token and all data: no caching; and no PHP version
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-powered-by'), null);
    const data = await authFetch(BASE + '/queries/query-todos.php?list_id=0');
    assert.equal(data.headers.get('cache-control'), 'private, no-store');
});

test('the statistics page works without and with entries', async () => {
    // without entries the averages used to divide by zero (a DivisionByZeroError); the yearly
    // query used to be refused by MySQL (ONLY_FULL_GROUP_BY)
    for (const entries of [false, true]) {
        if (entries) {
            sql("INSERT INTO todo (creationDate, description, startDate, completed, completionDate, list_id) VALUES " +
                "(UTC_TIMESTAMP(), 'open', UTC_DATE(), 0, NULL, 0), (UTC_TIMESTAMP(), 'done', UTC_DATE(), 1, UTC_TIMESTAMP(), 0)");
        }
        const res = await authFetch(BASE + '/statistics.php');
        assert.equal(res.status, 200);
        const html = await res.text();
        assert.doesNotMatch(html, /Database error/);
        assert.match(html, /<\/html>/);
        assert.equal(html.includes('not finished'), entries);
    }
});

test('a tag cannot be renamed to a name with a comma or a too long name', async () => {
    const sess = await session();
    const tag = await taggedTodos(sess, 'keep', '');
    // a comma would split the tag in lists of tags (and, as a JSON array, was once shown as HTML)
    const json = '[{"value":"x","onmouseover=1 a":"1"}]';
    for (const name of ['a,b', json, 'x'.repeat(256)]) {
        assertError(await post('edit-tag.php', { id: tag.keep, tag_name: name }, sess), 422, invalidTagName, name);
    }
    assert.equal(sql('SELECT name FROM tags').trim(), 'keep');
    assertOk(await post('edit-tag.php', { id: tag.keep, tag_name: 'x'.repeat(255) }, sess));
});

test('the number and length of tags is limited', async () => {
    const sess = await session();
    const tags = (n) => Array.from({ length: n }, (_, i) => 't' + i).join(',');
    // too many tags / a too long tag: nothing is written at all
    assertError(await post('enter.php', { todo: 'a', due: '', start: '', tags: tags(51), list_id: 0 }, sess), 422, invalidTags);
    assertError(await post('enter.php', { todo: 'a', due: '', start: '', tags: 'x'.repeat(256), list_id: 0 }, sess), 422, invalidTags);
    assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '0');
    assert.equal(sql('SELECT COUNT(*) FROM tags').trim(), '0');
    // 50 are fine; duplicates and empty tags do not count
    const id = createdId(await post('enter.php', { todo: 'a', due: '', start: '', tags: tags(50) + ',,t0, t1', list_id: 0 }, sess));
    assert.equal(sql('SELECT COUNT(*) FROM todo_tags').trim(), '50');
    // an update with too many tags changes nothing, and keeps the version
    assertError(await post('update.php', todoFields({ id, version: 1, todo: 'changed', tags: tags(51) }), sess), 422, invalidTags);
    assert.deepEqual(sqlRows(`SELECT description, version FROM todo WHERE id=${id}`), [['a', '1']]);
    assert.equal(sql('SELECT COUNT(*) FROM todo_tags').trim(), '50');
});

test('a missing list_id does not produce PHP warnings in the response', async () => {
    for (const path of ['query-todos.php', 'query-tags.php']) {
        const res = await get(path);
        assert.equal(res.status, 200, path);
        assert.doesNotMatch(res.text, /Warning|Notice|Undefined/, path);
        JSON.parse(res.text);
    }
});

test('the tags of an entry are a JSON array: complete, ordered, and names with commas stay whole', async () => {
    const sess = await session();
    // 50 tags of 250 characters: far more than group_concat_max_len (1024), which cut the old list
    const names = [...Array(50).keys()].map((i) => String(100 + i) + 'x'.repeat(247));
    createdId(await post('enter.php', { todo: 'many', due: '', start: '', tags: names.join(','), list_id: 0 }, sess));
    sql("INSERT INTO todo (id, creationDate, description, startDate, list_id) VALUES (900, UTC_TIMESTAMP(), 'none', UTC_DATE(), 0), " +
        "(901, UTC_TIMESTAMP(), 'comma', UTC_DATE(), 0); INSERT INTO tags (id, user_id, name) VALUES (900, 1, 'a,b'), (901, 1, 'c'); " +
        "INSERT INTO todo_tags VALUES (901, 900), (901, 901)");
    const items = JSON.parse((await get('query-todos.php?list_id=0&incomplete=true')).text);
    assert.equal(items.length, 3);
    assert.deepEqual(items.find((i) => i.todo === 'many').tags, names);
    assert.deepEqual(items.find((i) => i.todo === 'none').tags, []);
    assert.deepEqual(items.find((i) => i.todo === 'comma').tags, ['a,b', 'c']);
});
