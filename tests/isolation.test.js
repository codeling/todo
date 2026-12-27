const test = require('node:test');
const assert = require('node:assert/strict');
const { BASE, USERS, sql, sqlRows, resetDb, session, authFetch, post, get, assertOk, assertError, createdId } = require('./lib');

// Two users who both use the application, each through the endpoints: neither can see nor change what the other
// one entered (lists, entries, tags, statistics), and what a user does is recorded as theirs (created_by,
// completed_by). Lists 0 and 1 belong to alice, list 2 to bob (tests/lib.js).

const denied = 'Access denied: this list or entry is not yours and not shared with you!';
const fields = (over) => ({
    todo: 'item', due: '', start: '', effort: 1, notes: '', tags: '',
    recurrenceMode: 0, recurrenceInterval: 1, recurrenceAnchor: 0, ...over,
});

let alice;
let bob;
test.before(async () => {
    resetDb();
    alice = await session('alice');
    bob = await session('bob');
});
test.beforeEach(resetDb);

// an entry of the user in the list, with tags; returns its id
async function entry(sess, listId, todo, tags) {
    return createdId(await post('enter.php', { todo, due: '', start: '', tags, list_id: listId }, sess));
}

// every endpoint which names a list, an entry or a tag, as the user who does not own it
async function assertNoAccess(sess, { listId, todoId, tagId, ownTagId, ownListId }) {
    const what = (name) => `${name} (list ${listId}, entry ${todoId}, tag ${tagId})`;
    assertError(await get(`query-todos.php?list_id=${listId}`, sess), 403, denied, what('query-todos'));
    assertError(await get(`query-todos.php?list_id=${listId}&age=10000&incomplete=true`, sess), 403, denied, what('query-todos (age)'));
    assertError(await get(`query-tags.php?list_id=${listId}`, sess), 403, denied, what('query-tags'));
    assertError(await post('enter.php', { todo: 'x', due: '', start: '', tags: '', list_id: listId }, sess), 403, denied, what('enter'));
    assertError(await post('update.php', fields({ id: todoId, version: 1, list_id: listId }), sess), 403, denied, what('update'));
    // (into an own list: the entry still belongs to the other user)
    assertError(await post('update.php', fields({ id: todoId, version: 1, list_id: ownListId }), sess), 403, denied, what('update, move'));
    assertError(await post('complete.php', { id: todoId, completed: 1, version: 1 }, sess), 403, denied, what('complete'));
    assertError(await post('trash.php', { id: todoId, trash: 1, version: 1 }, sess), 403, denied, what('trash'));
    assertError(await post('reactivate-one.php', { id: todoId }, sess), 403, denied, what('reactivate-one'));
    assertError(await post('empty-trash.php', { list_id: listId }, sess), 403, denied, what('empty-trash'));
    assertError(await post('edit-tag.php', { id: tagId, tag_name: 'x' }, sess), 403, denied, what('edit-tag'));
    assertError(await post('delete-tag.php', { id: tagId }, sess), 403, denied, what('delete-tag'));
    assertError(await post('merge-tag.php', { id: tagId, merge_id: ownTagId }, sess), 403, denied, what('merge-tag'));
    assertError(await post('merge-tag.php', { id: ownTagId, merge_id: tagId }, sess), 403, denied, what('merge-tag into'));
    assertError(await get(`query-list-info.php?list_id=${listId}`, sess), 403, denied, what('query-list-info'));
    assertError(await post('list-rename.php', { id: listId, list_name: 'x' }, sess), 403, denied, what('list-rename'));
    assertError(await post('list-delete.php', { id: listId, entries: 1 }, sess), 403, denied, what('list-delete'));
    assertError(await post('list-move-entries.php', { id: listId, target_id: ownListId, delete: 1 }, sess), 403, denied, what('list-move-entries'));
    assertError(await post('list-move-entries.php', { id: ownListId, target_id: listId }, sess), 403, denied, what('list-move-entries into'));
}

const snapshot = () => ({
    lists: sqlRows('SELECT id, name, user_id FROM list ORDER BY id'),
    todos: sqlRows('SELECT id, description, completed, deleted, version, list_id FROM todo ORDER BY id'),
    tags: sqlRows('SELECT id, user_id, name FROM tags ORDER BY id'),
    todoTags: sqlRows('SELECT todo_id, tag_id FROM todo_tags ORDER BY 1, 2'),
});

test('neither user can read or change the lists, entries and tags of the other one', async () => {
    const aliceTodo = await entry(alice, 1, 'of alice', 'work,common');
    const bobTodo = await entry(bob, USERS.bob, 'of bob', 'home,common');
    const tagOf = (userId, name) => sqlRows(`SELECT id FROM tags WHERE user_id=${userId} AND name='${name}'`)[0][0];
    // a trashed entry each, so that emptying the trash would have something to delete
    const aliceTrashed = await entry(alice, 1, 'trashed of alice', '');
    assertOk(await post('trash.php', { id: aliceTrashed, trash: 1, version: 1 }, alice), { version: 2 });
    const bobTrashed = await entry(bob, USERS.bob, 'trashed of bob', '');
    assertOk(await post('trash.php', { id: bobTrashed, trash: 1, version: 1 }, bob), { version: 2 });
    const before = snapshot();

    await assertNoAccess(bob, { listId: 1, todoId: aliceTodo, tagId: tagOf(1, 'common'), ownTagId: tagOf(2, 'common'), ownListId: 2 });
    await assertNoAccess(bob, { listId: 0, todoId: aliceTrashed, tagId: tagOf(1, 'work'), ownTagId: tagOf(2, 'home'), ownListId: 2 });
    await assertNoAccess(alice, { listId: 2, todoId: bobTodo, tagId: tagOf(2, 'common'), ownTagId: tagOf(1, 'common'), ownListId: 1 });
    await assertNoAccess(alice, { listId: 2, todoId: bobTrashed, tagId: tagOf(2, 'home'), ownTagId: tagOf(1, 'work'), ownListId: 0 });
    assert.deepEqual(snapshot(), before);
});

test('each user sees only their own lists, entries and tags', async () => {
    await entry(alice, 1, 'of alice', 'work,common');
    await entry(bob, USERS.bob, 'of bob', 'home,common');
    const own = { role: 'owner', owner: null, shared: false };
    // (the lists with a new entry have a new revision)
    assert.deepEqual((await get('query-lists.php', alice)).json, [{ id: 0, name: 'Main', ...own, revision: 0 }, { id: 1, name: 'Work', ...own, revision: 1 }]);
    assert.deepEqual((await get('query-lists.php', bob)).json, [{ id: 2, name: 'Other', ...own, revision: 1 }]);
    const todos = async (sess, listId) => (await get(`query-todos.php?list_id=${listId}`, sess)).json.map((t) => t.todo);
    assert.deepEqual(await todos(alice, 1), ['of alice']);
    assert.deepEqual(await todos(bob, 2), ['of bob']);
    const tags = async (sess, listId) => (await get(`query-tags.php?list_id=${listId}`, sess)).json.map((t) => t.name).sort();
    assert.deepEqual(await tags(alice, 1), ['common', 'work']);
    assert.deepEqual(await tags(bob, 2), ['common', 'home']);
    // the same name is a tag of each user
    assert.deepEqual(sqlRows("SELECT user_id FROM tags WHERE name='common' ORDER BY 1"), [['1'], ['2']]);
});

test('renaming, merging and deleting a tag only changes the tags of the user', async () => {
    await entry(alice, 1, 'of alice', 'common,other');
    await entry(bob, USERS.bob, 'of bob', 'common,other');
    const [[aliceCommon], [aliceOther]] = sqlRows("SELECT id FROM tags WHERE user_id=1 ORDER BY name");
    assertOk(await post('edit-tag.php', { id: aliceCommon, tag_name: 'renamed' }, alice));
    assertOk(await post('merge-tag.php', { id: aliceOther, merge_id: aliceCommon }, alice));
    assert.deepEqual(sqlRows('SELECT user_id, name FROM tags ORDER BY user_id, name'),
        [['1', 'renamed'], ['2', 'common'], ['2', 'other']]);
    assertOk(await post('delete-tag.php', { id: aliceCommon }, alice), { deleted: 1 });
    assert.deepEqual(sqlRows("SELECT t.description, g.name FROM todo_tags r JOIN todo t ON t.id=r.todo_id JOIN tags g ON g.id=r.tag_id ORDER BY 2"),
        [['of bob', 'common'], ['of bob', 'other']]);
});

test('entries are recorded as created and completed by the user', async () => {
    const id = await entry(alice, 0, 'one', '');
    assert.deepEqual(sqlRows(`SELECT created_by, completed_by FROM todo WHERE id=${id}`), [[String(USERS.alice), null]]);
    assertOk(await post('complete.php', { id, completed: 1, version: 1 }, alice), { version: 2 });
    assert.deepEqual(sqlRows(`SELECT completed_by FROM todo WHERE id=${id}`), [[String(USERS.alice)]]);
    assertOk(await post('complete.php', { id, completed: 0, version: 2 }, alice), { version: 3 });
    assert.deepEqual(sqlRows(`SELECT completed_by FROM todo WHERE id=${id}`), [[null]]);
    // the copy of a recurring entry keeps who created it
    const recurring = await entry(bob, USERS.bob, 'weekly', '');
    assertOk(await post('update.php', fields({ id: recurring, version: 1, todo: 'weekly', due: '2026-01-10', start: '2026-01-10',
        recurrenceMode: 2, recurrenceInterval: 1, recurrenceAnchor: 1, list_id: USERS.bob }), bob), { version: 2 });
    assertOk(await post('complete.php', { id: recurring, completed: 1, version: 2 }, bob), { version: 3 });
    assertOk(await post('reactivate-one.php', { id: recurring }, bob), { message: 'Reactivated entry...' });
    assert.deepEqual(sqlRows("SELECT created_by, completed_by FROM todo WHERE description='weekly' ORDER BY id"),
        [[String(USERS.bob), String(USERS.bob)], [String(USERS.bob), null]]);
});

test('the statistics count the entries of the user only', async () => {
    for (let i = 0; i < 3; i++) {
        const id = await entry(bob, USERS.bob, 'of bob ' + i, '');
        assertOk(await post('complete.php', { id, completed: 1, version: 1 }, bob), { version: 2 });
    }
    const id = await entry(alice, 0, 'of alice', '');
    assertOk(await post('complete.php', { id, completed: 1, version: 1 }, alice), { version: 2 });
    const counts = async (sess) => {
        const html = await (await authFetch(BASE + '/statistics.php', {}, sess)).text();
        return [...html.matchAll(/data-count="(\d+)"/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    };
    const aliceCount = await counts(alice);
    const bobCount = await counts(bob);
    assert.ok(aliceCount > 0 && bobCount > 0);
    assert.equal(bobCount, 3 * aliceCount);
});

test('reactivate-due.php reactivates the entries of the user only', async () => {
    sql("INSERT INTO todo (id, creationDate, description, startDate, dueDate, completed, completionDate, " +
        "recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id) VALUES " +
        "(100, UTC_TIMESTAMP(), 'of alice', '2026-01-08', '2026-01-10', 1, '2026-01-10 10:00:00', 2, 1, 1, 1), " +
        "(101, UTC_TIMESTAMP(), 'of bob', '2026-01-08', '2026-01-10', 1, '2026-01-10 10:00:00', 2, 1, 1, 2)");
    assertOk(await post('reactivate-due.php', {}, bob), {});
    assert.deepEqual(sqlRows('SELECT description, COUNT(*) FROM todo GROUP BY description ORDER BY 1'), [['of alice', '1'], ['of bob', '2']]);
});

test('the start page opens the first list of the user', async () => {
    const page = async (sess) => (await (await authFetch(BASE + '/index.php', {}, sess)).text()).match(/name="todo-start-list" content="(\d+)"/)[1];
    assert.equal(await page(alice), '0');
    assert.equal(await page(bob), '2');
    // a user without lists (all handed over to another user) gets a new one
    sql('UPDATE list SET user_id=1 WHERE id=2');
    const id = Number(await page(bob));
    assert.deepEqual(sqlRows(`SELECT name, user_id FROM list WHERE id=${id}`), [['Default', String(USERS.bob)]]);
});
