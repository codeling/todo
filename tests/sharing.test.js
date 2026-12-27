const test = require('node:test');
const assert = require('node:assert/strict');
const { BASE, USERS, sql, sqlRows, sqlEventually, resetDb, oidcControl, session, authFetch, post, get, assertOk, assertError, createdId } = require('./lib');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

// Sharing lists (MULTIUSER-PLAN.md, stage 3): alice (1) owns lists 0 and 1, bob (2) list 2 (tests/lib.js); alice
// shares list 1 with bob, directly or through a group, in a role. tests/config.test.php makes "family" and
// "team-*" shareable groups.

const denied = 'Access denied: this list or entry is not yours and not shared with you!';
const tooLow = 'Your role in this list does not allow this!';
const ROLES = { viewer: 1, editor: 2, manager: 3 };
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
test.after(() => oidcControl({ reset: true }));
test.beforeEach(resetDb);

// list 1 shared with the user (id) or the group (name) in the role ("viewer", "editor", "manager")
function share(role, { userId = USERS.bob, group = null, listId = 1 } = {}) {
    if (group !== null) {
        sql(`INSERT INTO oidc_groups (name) VALUES ('${group}') ON DUPLICATE KEY UPDATE id=id; ` +
            `INSERT INTO list_share (list_id, group_id, role, created_by, created_at) SELECT ${listId}, id, ${ROLES[role]}, 1, ` +
            `UTC_TIMESTAMP() FROM oidc_groups WHERE name='${group}'`);
    } else {
        sql(`INSERT INTO list_share (list_id, user_id, role, created_by, created_at) VALUES (${listId}, ${userId}, ${ROLES[role]}, 1, UTC_TIMESTAMP())`);
    }
}

// in list 1: entry 11 (open, tag "work" of alice), 12 (completed, recurring), 13 (in the trash); a share of list 1
// with carol (to end); in bob's list 2: entry 21
function seed() {
    sql("INSERT INTO todo (id, creationDate, description, startDate, completed, completionDate, deleted, recurrenceMode, list_id) VALUES " +
        "(11, UTC_TIMESTAMP(), 'open', UTC_DATE(), 0, NULL, 0, 0, 1), " +
        "(12, UTC_TIMESTAMP(), 'done', UTC_DATE(), 1, UTC_TIMESTAMP(), 0, 2, 1), " +
        "(13, UTC_TIMESTAMP(), 'trashed', UTC_DATE(), 0, NULL, 1, 0, 1), " +
        "(21, UTC_TIMESTAMP(), 'bob', UTC_DATE(), 0, NULL, 0, 0, 2); " +
        "INSERT INTO tags (id, user_id, name) VALUES (1, 1, 'work'); INSERT INTO todo_tags (todo_id, tag_id) VALUES (11, 1); " +
        `INSERT INTO list_share (list_id, user_id, role, created_at) VALUES (1, ${USERS.carol}, 1, UTC_TIMESTAMP())`);
}

// every endpoint which works on list 1 (or its entries), with the lowest role which may do it; own is the user's
// own list (to move entries into it). Each runs on a fresh database (seed()).
const ACTIONS = [
    ['query-todos', 'viewer', (s) => get('query-todos.php?list_id=1&age=10000&incomplete=true', s)],
    ['query-tags', 'viewer', (s) => get('query-tags.php?list_id=1', s)],
    ['query-list-info', 'viewer', (s) => get('query-list-info.php?list_id=1', s)],
    ['query-list-shares', 'viewer', (s) => get('query-list-shares.php?list_id=1', s)],
    ['enter', 'editor', (s) => post('enter.php', { todo: 'new', due: '', start: '', tags: 'x', list_id: 1 }, s)],
    ['update', 'editor', (s) => post('update.php', fields({ id: 11, version: 1, list_id: 1, tags: 'work' }), s)],
    ['update, move out', 'editor', (s, own) => post('update.php', fields({ id: 11, version: 1, list_id: own }), s)],
    ['complete', 'editor', (s) => post('complete.php', { id: 11, completed: 1, version: 1 }, s)],
    ['trash', 'editor', (s) => post('trash.php', { id: 11, trash: 1, version: 1 }, s)],
    ['reactivate-one', 'editor', (s) => post('reactivate-one.php', { id: 12 }, s)],
    ['empty-trash', 'manager', (s) => post('empty-trash.php', { list_id: 1 }, s)],
    ['list-rename', 'manager', (s) => post('list-rename.php', { id: 1, list_name: 'Renamed' }, s)],
    ['list-share', 'manager', (s) => post('list-share.php', { list_id: 1, type: 'user', name: 'carol@example.org', role: 'editor' }, s)],
    ['list-unshare', 'manager', (s) => post('list-unshare.php', { list_id: 1, type: 'user', id: USERS.carol }, s)],
    ['list-move-entries', 'manager', (s, own) => post('list-move-entries.php', { id: 1, target_id: own }, s)],
    ['list-move-entries into', 'editor', (s, own) => post('list-move-entries.php', { id: own, target_id: 1 }, s)],
    ['list-move-entries, delete', 'owner', (s, own) => post('list-move-entries.php', { id: 1, target_id: own, delete: 1 }, s)],
    ['list-delete', 'owner', (s) => post('list-delete.php', { id: 1, entries: 3 }, s)],
];
const LEVEL = { none: 0, viewer: 1, editor: 2, manager: 3, owner: 4 };

for (const [how, role] of [['not shared', 'none'], ['directly', 'viewer'], ['directly', 'editor'], ['directly', 'manager'],
    ['through a group', 'editor'], ['as owner', 'owner']]) {
    test(`the endpoints for list 1: ${role} (${how})`, async () => {
        const viaGroup = how === 'through a group';
        if (viaGroup) {
            // (the groups of a user are the ones of their last login)
            await oidcControl({ claims: { bob: { groups: ['todo-users', 'family'] } } });
        }
        const sess = role === 'owner' ? alice : viaGroup ? await session('bob') : bob;
        for (const [name, minRole, request] of ACTIONS) {
            resetDb();
            seed();
            if (viaGroup) {
                sql(`INSERT INTO oidc_groups (name) VALUES ('family'), ('todo-users'); INSERT INTO oidc_group_members (user_id, group_id) ` +
                    `SELECT ${USERS.bob}, id FROM oidc_groups`);
                share(role, { group: 'family' });
            } else if (role !== 'none' && role !== 'owner') {
                share(role);
            }
            const res = await request(sess, role === 'owner' ? 0 : 2);
            const what = `${name} as ${role} (${how}): ${res.status} ${res.text}`;
            if (LEVEL[role] >= LEVEL[minRole]) {
                assert.equal(res.status, 200, what);
            } else {
                assertError(res, 403, role === 'none' ? denied : tooLow, what);
            }
        }
        await oidcControl({ reset: true });
    });
}

test('the highest of several shares counts (directly and through groups)', async () => {
    await oidcControl({ claims: { bob: { groups: ['todo-users', 'family', 'team-a'] } } });
    const sess = await session('bob');
    await oidcControl({ reset: true });
    seed();
    share('viewer');
    share('manager', { group: 'team-a' });
    share('editor', { group: 'family' });
    assertOk(await post('list-rename.php', { id: 1, list_name: 'Renamed' }, sess));
    assert.deepEqual((await get('query-lists.php', sess)).json.find((l) => l.id === 1).role, 'manager');
    // a group of the provider which the user is no member of (any more) gives nothing
    sql("DELETE FROM oidc_group_members WHERE group_id IN (SELECT id FROM oidc_groups WHERE name IN ('team-a', 'family'))");
    assertError(await post('list-rename.php', { id: 1, list_name: 'Again' }, sess), 403, tooLow);
});

test('query-lists shows the own lists in their order, then the shared ones with role and owner', async () => {
    sql("INSERT INTO list (id, name, user_id) VALUES (5, 'Garden', 2); UPDATE list SET position=1 WHERE id=0; " +
        "INSERT INTO list (id, name, user_id, position) VALUES (6, 'Bob 2', 2, 5)");
    share('editor');
    share('viewer', { listId: 0 });
    sql(`INSERT INTO list_share (list_id, user_id, role, created_at) VALUES (5, ${USERS.alice}, 3, UTC_TIMESTAMP())`);
    assert.deepEqual((await get('query-lists.php', bob)).json, [
        { id: 2, name: 'Other', role: 'owner', owner: null, shared: false, revision: 0 },
        { id: 5, name: 'Garden', role: 'owner', owner: null, shared: true, revision: 0 },
        { id: 6, name: 'Bob 2', role: 'owner', owner: null, shared: false, revision: 0 },
        { id: 0, name: 'Main', role: 'viewer', owner: 'Alice', shared: true, revision: 0 },
        { id: 1, name: 'Work', role: 'editor', owner: 'Alice', shared: true, revision: 0 },
    ]);
    assert.deepEqual((await get('query-lists.php', alice)).json.map((l) => [l.id, l.role, l.owner]),
        [[1, 'owner', null], [0, 'owner', null], [5, 'manager', 'Bob']]);
    // an invitation alone makes a list shared, too
    sql("INSERT INTO list_invite (list_id, email, role, created_at) VALUES (6, 'x@example.org', 1, UTC_TIMESTAMP())");
    assert.equal((await get('query-lists.php', bob)).json.find((l) => l.id === 6).shared, true);
});

test('list-share: users by e-mail address, invitations, groups, and the role of an existing share', async () => {
    const shareWith = (type, name, role, sess = alice) => post('list-share.php', { list_id: 1, type, name, role }, sess);
    assertOk(await shareWith('user', 'bob@example.org', 'viewer'), { type: 'user' });
    assertOk(await shareWith('user', ' bob@example.org ', 'manager'), { type: 'user' });
    // carol has no login yet, but was added by an administrator with this address: she is the user
    assertOk(await shareWith('user', 'carol@example.org', 'editor'), { type: 'user' });
    assertOk(await shareWith('user', 'dave@example.org', 'editor'), { type: 'invite' });
    assertOk(await shareWith('user', 'Dave@Example.org', 'viewer'), { type: 'invite' });
    assertOk(await shareWith('group', 'family', 'viewer'), { type: 'group' });
    assertOk(await shareWith('group', 'team-x', 'editor'), { type: 'group' });
    assert.deepEqual(sqlRows('SELECT user_id, g.name, role, created_by FROM list_share s LEFT JOIN oidc_groups g ON g.id=s.group_id ORDER BY s.id'),
        [['2', null, '3', '1'], ['3', null, '2', '1'], [null, 'family', '1', '1'], [null, 'team-x', '2', '1']]);
    assert.deepEqual(sqlRows('SELECT list_id, email, role FROM list_invite'), [['1', 'dave@example.org', '1']]);
    // a user whose address is not verified is not found by it: an invitation, which the login with the verified
    // address accepts
    sql("UPDATE users SET email_verified=0 WHERE id=2; DELETE FROM list_share WHERE user_id=2");
    assertOk(await shareWith('user', 'bob@example.org', 'editor'), { type: 'invite' });

    assertError(await shareWith('user', 'alice@example.org', 'viewer'), 422, 'This user owns the list!');
    assertError(await shareWith('user', 'no-address', 'viewer'), 422, 'Invalid e-mail address!');
    assertError(await shareWith('user', 'x@example.org', 'owner'), 422, 'Invalid role (viewer, editor or manager)!');
    assertError(await shareWith('user', 'x@example.org', ''), 422, 'Invalid role (viewer, editor or manager)!');
    for (const group of ['admins', 'todo-users', 'team', 'familyx', '']) {
        assertError(await shareWith('group', group, 'viewer'), 422, 'Lists cannot be shared with this group!', group);
    }
    assertError(await post('list-share.php', { list_id: 1, type: 'list', name: 'x', role: 'viewer' }, alice), 422, /Invalid/);
    // a manager shares further, but cannot change their own role
    sql("UPDATE users SET email_verified=1 WHERE id=2");
    share('manager');
    assertOk(await shareWith('user', 'erin@example.org', 'viewer', bob), { type: 'invite' });
    assertError(await shareWith('user', 'bob@example.org', 'viewer', bob), 422, 'You cannot change your own role!');
    // two users with the address: which one is meant is not clear
    sql("INSERT INTO users (id, email, created_at) VALUES (9, 'twice@example.org', UTC_TIMESTAMP()), (10, 'twice@example.org', UTC_TIMESTAMP())");
    assertError(await shareWith('user', 'twice@example.org', 'viewer'), 409, 'Several users have this e-mail address: ask an administrator.');
});

test('list-share with the id of a member changes its role', async () => {
    share('viewer');
    share('viewer', { group: 'family' });
    const groupId = Number(sql("SELECT id FROM oidc_groups WHERE name='family'").trim());
    const change = (type, id, role, sess = alice) => post('list-share.php', { list_id: 1, type, id, role }, sess);
    assertOk(await change('user', USERS.bob, 'manager'), { type: 'user' });
    assertOk(await change('group', groupId, 'editor'), { type: 'group' });
    assert.deepEqual(sqlRows('SELECT COALESCE(user_id, 0), role FROM list_share ORDER BY id'), [['2', '3'], ['0', '2']]);
    const notFound = 'This list is not shared with them (any more)!';
    assertError(await change('user', USERS.carol, 'viewer'), 409, notFound, 'not a member: no share is made by id');
    assertError(await change('group', groupId + 1, 'viewer'), 409, notFound);
    assertError(await change('invite', 1, 'viewer'), 422, /Invalid/);
    assertError(await change('user', 'x', 'viewer'), 422, /Invalid/);
    assertError(await change('user', USERS.bob, 'owner'), 422, 'Invalid role (viewer, editor or manager)!');
    assertError(await change('user', USERS.bob, 'viewer', bob), 422, 'You cannot change your own role!');
    assertOk(await change('group', groupId, 'viewer', bob), { type: 'group' });
    assert.equal(sql('SELECT COUNT(*) FROM list_share').trim(), '2');
});

test('a list has at most 200 shares and invitations; their roles can still be changed', async () => {
    sql("INSERT INTO list_invite (list_id, email, role, created_at) SELECT 1, CONCAT('u', seq, '@example.org'), 1, UTC_TIMESTAMP() FROM " +
        "(SELECT a.d + 10 * b.d + 100 * c.d AS seq FROM (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION " +
        "SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, (SELECT 0 d UNION SELECT 1 UNION SELECT 2 UNION " +
        "SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b, (SELECT 0 d UNION SELECT 1) c) n " +
        "WHERE seq < 199");
    share('viewer');
    const tooMany = 'This list cannot be shared with more than 200 users, groups and invitations!';
    assertError(await post('list-share.php', { list_id: 1, type: 'user', name: 'carol@example.org', role: 'viewer' }, alice), 409, tooMany);
    assertError(await post('list-share.php', { list_id: 1, type: 'group', name: 'family', role: 'viewer' }, alice), 409, tooMany);
    assertOk(await post('list-share.php', { list_id: 1, type: 'user', name: 'bob@example.org', role: 'editor' }, alice), { type: 'user' });
    assertOk(await post('list-share.php', { list_id: 1, type: 'user', name: 'u5@example.org', role: 'manager' }, alice), { type: 'invite' });
    assert.equal(sql('SELECT (SELECT COUNT(*) FROM list_share) + (SELECT COUNT(*) FROM list_invite)').trim(), '200');
    assert.equal(sql('SELECT COUNT(*) FROM oidc_groups').trim(), '0', 'the refused group was not created');
});

test('an invitation becomes a share at the login with the verified address, also for a user added before', async () => {
    sql("INSERT INTO list_invite (list_id, email, role, created_by, created_at) VALUES " +
        "(1, 'dave@example.org', 2, 1, UTC_TIMESTAMP()), (0, 'dave@example.org', 1, 1, UTC_TIMESTAMP()), " +
        "(2, 'dave@example.org', 3, 2, UTC_TIMESTAMP()), (1, 'erin@example.org', 1, 1, UTC_TIMESTAMP())");
    const dave = await session('dave');
    assert.deepEqual(sqlRows("SELECT list_id, role, created_by FROM list_share s JOIN users u ON u.id=s.user_id WHERE u.email='dave@example.org' ORDER BY list_id"),
        [['0', '1', '1'], ['1', '2', '1'], ['2', '3', '2']]);
    assert.deepEqual(sqlRows('SELECT email FROM list_invite'), [['erin@example.org']]);
    assert.deepEqual((await get('query-lists.php', dave)).json.map((l) => [l.id, l.role]),
        [[3, 'owner'], [0, 'viewer'], [1, 'editor'], [2, 'manager']]);
    // not with an address which the provider does not call verified (the invitation waits)
    // (erin is no member of the group which may log in, see tests/config.test.php)
    await oidcControl({ claims: { erin: { email_verified: false, groups: ['todo-users'] } } });
    const erin = await session('erin');
    await oidcControl({ reset: true });
    assert.deepEqual((await get('query-lists.php', erin)).json.map((l) => l.role), ['owner']);
    assert.deepEqual(sqlRows('SELECT email FROM list_invite'), [['erin@example.org']]);
    // an existing share keeps the higher role; the owner of the list gets no share of it
    sql("INSERT INTO list_invite (list_id, email, role, created_at) VALUES (1, 'bob@example.org', 1, UTC_TIMESTAMP()), " +
        "(0, 'bob@example.org', 3, UTC_TIMESTAMP()), (2, 'bob@example.org', 3, UTC_TIMESTAMP())");
    share('editor');
    await session('bob');
    assert.deepEqual(sqlRows(`SELECT list_id, role FROM list_share WHERE user_id=${USERS.bob} ORDER BY list_id`), [['0', '3'], ['1', '2']]);
    assert.equal(sql("SELECT COUNT(*) FROM list_invite WHERE email='bob@example.org'").trim(), '0');
});

test('list-unshare ends shares and invitations; list-leave ends the own share', async () => {
    seed();
    share('editor');
    share('viewer', { group: 'family' });
    sql("INSERT INTO list_invite (list_id, email, role, created_at) VALUES (1, 'dave@example.org', 1, UTC_TIMESTAMP())");
    const groupId = Number(sql("SELECT id FROM oidc_groups WHERE name='family'").trim());
    const notFound = 'This list is not shared with them (any more)!';
    assertOk(await post('list-unshare.php', { list_id: 1, type: 'group', id: groupId }, alice));
    assertError(await post('list-unshare.php', { list_id: 1, type: 'group', id: groupId }, alice), 409, notFound);
    assertOk(await post('list-unshare.php', { list_id: 1, type: 'invite', email: 'dave@example.org' }, alice));
    assertError(await post('list-unshare.php', { list_id: 1, type: 'invite', email: 'dave@example.org' }, alice), 409, notFound);
    assertError(await post('list-unshare.php', { list_id: 1, type: 'everyone' }, alice), 422, /Invalid/);
    assertError(await post('list-leave.php', { list_id: 1 }, alice), 409, 'You own this list: delete it instead of leaving it.');
    assertOk(await post('list-leave.php', { list_id: 1 }, bob));
    assertError(await get('query-todos.php?list_id=1', bob), 403, denied);
    assertError(await post('list-leave.php', { list_id: 1 }, bob), 403, denied);
    assert.deepEqual(sqlRows('SELECT user_id FROM list_share'), [[String(USERS.carol)]]);
    // a member who reaches it through a group cannot leave it alone
    sql(`DELETE FROM list_share; INSERT INTO oidc_group_members (user_id, group_id) VALUES (${USERS.bob}, ${groupId})`);
    share('viewer', { group: 'family' });
    assertError(await post('list-leave.php', { list_id: 1 }, bob), 409,
        'This list is shared with a group of yours, not with you alone: ask its owner or a manager.');
});

test('query-list-shares: owner, members, invitations, and the shareable groups of the user', async () => {
    await oidcControl({ claims: { bob: { groups: ['todo-users', 'family', 'team-b', 'admins'] } } });
    const sess = await session('bob');
    await oidcControl({ reset: true });
    // (before the invitation of dave: his login would accept it)
    assertError(await get('query-list-shares.php?list_id=1', await session('dave')), 403, denied);
    share('viewer');
    sql(`INSERT INTO list_share (list_id, user_id, role, created_at) VALUES (1, ${USERS.carol}, 2, UTC_TIMESTAMP())`);
    share('manager', { group: 'team-b' });
    sql("INSERT INTO list_invite (list_id, email, role, created_at) VALUES (1, 'dave@example.org', 2, UTC_TIMESTAMP())");
    const groupId = Number(sql("SELECT id FROM oidc_groups WHERE name='team-b'").trim());
    assert.deepEqual((await get('query-list-shares.php?list_id=1', sess)).json, {
        me: 2,
        role: 'manager',
        owner: { id: 1, name: 'Alice', email: 'alice@example.org' },
        members: [
            { type: 'user', id: 2, name: 'Bob', email: 'bob@example.org', role: 'viewer' },
            { type: 'user', id: 3, name: 'carol@example.org', email: 'carol@example.org', role: 'editor' },
            { type: 'group', id: groupId, name: 'team-b', email: null, role: 'manager' },
        ],
        invites: [{ email: 'dave@example.org', role: 'editor' }],
        // (not "admins" nor "todo-users": not shareable)
        groups: ['family', 'team-b'],
        groupSharing: true,
    });
});

test('entries and tags of a shared list are the owner\'s; moving them to a list of another owner moves their tags', async () => {
    seed();
    share('manager');
    sql("INSERT INTO tags (id, user_id, name) VALUES (2, 2, 'Work'), (3, 1, 'home'); INSERT INTO todo_tags VALUES (11, 3)");
    // an editor's new tags in the list are the owner's tags
    const id = createdId(await post('enter.php', { todo: 'by bob', due: '', start: '', tags: 'urgent, work', list_id: 1 }, bob));
    assert.deepEqual(sqlRows(`SELECT g.user_id, g.name FROM todo_tags r JOIN tags g ON g.id=r.tag_id WHERE r.todo_id=${id} ORDER BY g.name`),
        [['1', 'urgent'], ['1', 'work']]);
    assert.deepEqual(sqlRows(`SELECT created_by FROM todo WHERE id=${id}`), [[String(USERS.bob)]]);
    // all entries into bob's list: they get bob's tags of the same names ("work" is his "Work")
    assertOk(await post('list-move-entries.php', { id: 1, target_id: 2 }, bob), { moved: 4, deleted: false });
    assert.deepEqual(sqlRows('SELECT t.id, g.user_id, g.name FROM todo t JOIN todo_tags r ON r.todo_id=t.id JOIN tags g ON g.id=r.tag_id ORDER BY t.id, g.name'),
        [['11', '2', 'home'], ['11', '2', 'Work'], [String(id), '2', 'urgent'], [String(id), '2', 'Work']]);
    assert.deepEqual(sqlRows('SELECT id FROM tags WHERE user_id=1 ORDER BY id').length, 3, 'alice keeps her tags');
    // and a single entry back into alice's list, by update.php (which names the tags)
    assertOk(await post('update.php', fields({ id: 11, version: 2, list_id: 1, tags: 'Work, home' }), bob), { version: 3 });
    assert.deepEqual(sqlRows('SELECT g.user_id, g.name FROM todo_tags r JOIN tags g ON g.id=r.tag_id WHERE r.todo_id=11 ORDER BY g.name'),
        [['1', 'home'], ['1', 'work']]);
    // the owner's tags cannot be renamed, merged or deleted by a member
    assertError(await post('edit-tag.php', { id: 1, tag_name: 'x' }, bob), 403, denied);
    assertError(await post('delete-tag.php', { id: 1 }, bob), 403, denied);
});

test('moving all entries out of a shared list: a manager may, deleting it is for the owner, who keeps a list', async () => {
    seed();
    share('manager');
    assertError(await post('list-move-entries.php', { id: 1, target_id: 2, delete: 1 }, bob), 403, tooLow);
    sql('DELETE FROM list WHERE id=0');
    share('editor', { listId: 2, userId: USERS.alice });
    assertError(await post('list-move-entries.php', { id: 1, target_id: 2, delete: 1 }, alice), 409, /last list/i);
    assertError(await post('list-delete.php', { id: 1, entries: 3 }, alice), 409, /last list/i);
    sql("INSERT INTO list (id, name, user_id) VALUES (7, 'New', 1)");
    assertOk(await post('list-move-entries.php', { id: 1, target_id: 2, delete: 1 }, alice), { moved: 3, deleted: true });
    assert.deepEqual(sqlRows('SELECT list_id FROM list_share ORDER BY list_id'), [['2']], 'the shares of the list are gone with it');
});

test('due recurring entries of a shared list are reactivated by its editors, not its viewers', async () => {
    sql("INSERT INTO todo (id, creationDate, description, startDate, dueDate, completed, completionDate, " +
        "recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id) VALUES " +
        "(100, UTC_TIMESTAMP(), 'weekly', '2026-01-08', '2026-01-10', 1, '2026-01-10 10:00:00', 2, 1, 1, 1)");
    share('viewer');
    assertOk(await post('reactivate-due.php', {}, bob));
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='weekly'").trim(), '1');
    sql('UPDATE list_share SET role=2');
    assertOk(await post('reactivate-due.php', {}, bob));
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='weekly'").trim(), '2');
    assert.equal(sql('SELECT list_id FROM todo WHERE id<>100').trim(), '1');
});

test('the statistics count the entries of the shared lists', async () => {
    seed();
    const total = async () => [...(await (await authFetch(BASE + '/statistics.php', {}, bob)).text())
        .matchAll(/data-count="(\d+)"/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    const before = await total();
    share('viewer');
    assert.ok(await total() > before, 'more entries counted');
});

test('scripts/users.php transfer-lists: a share of the new owner with the lists is dropped', () => {
    share('editor');
    share('viewer', { userId: USERS.carol });
    sql("INSERT INTO list_invite (list_id, email, role, created_at) VALUES (1, 'bob@example.org', 1, UTC_TIMESTAMP()), " +
        "(1, 'dave@example.org', 1, UTC_TIMESTAMP())");
    execFileSync('php', [path.join(__dirname, '..', 'scripts', 'users.php'), 'transfer-lists', '1', '2'], { encoding: 'utf8' });
    assert.deepEqual(sqlRows('SELECT list_id, user_id FROM list_share'), [['1', String(USERS.carol)]]);
    assert.deepEqual(sqlRows('SELECT email FROM list_invite'), [['dave@example.org']]);
});

// ---- the page, in the browser ----

test.describe('in the browser', () => {
    const { chromium } = require('playwright');
    let browser;
    test.before(async () => {
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    });
    test.after(() => browser.close());

    // the page of the user, logged in through the provider (tests/oidc-mock.js), with list 1 shown
    async function openPage(user, { listId = 1, width = 1000 } = {}) {
        const context = await browser.newContext({ viewport: { width, height: 760 } });
        const page = await context.newPage();
        page.errors = [];
        page.confirms = [];
        page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
        page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message));
        page.on('dialog', (d) => { page.confirms.push(d.message()); return d.accept(); });
        await page.goto(BASE + '/login.php?login_hint=' + user);
        await page.waitForFunction(() => typeof todoApp !== 'undefined' && Array.isArray(todoApp.state.lists) && Array.isArray(todoApp.state.itemList));
        if (listId !== null) {
            await page.click(`#lists .listTab[data-list-id="${listId}"]`);
            await page.waitForFunction((id) => todoApp.state.reloadData.list_id == id && document.querySelector('#todoList > li'), listId);
        }
        await page.waitForTimeout(200);
        return page;
    }
    async function menu(page, item) {
        await page.click('#menu_button');
        await page.waitForSelector('#main_menu:popover-open');
        await page.click(item);
    }
    const visible = (page, selectors) => Promise.all(selectors.map((s) => page.locator(s).isVisible()));
    const menuItems = async (page) => {
        await page.click('#menu_button');
        await page.waitForSelector('#main_menu:popover-open');
        const items = await page.locator('#main_menu .menuItem:visible').evaluateAll((e) => e.map((i) => i.id));
        await page.keyboard.press('Escape');
        return items;
    };
    const tabs = (page) => page.locator('#lists .listTab').evaluateAll((t) => t.map((e) =>
        [e.getAttribute('data-list-id'), e.querySelector('.listOwner') ? e.querySelector('.listOwner').textContent : null,
            e.querySelector('.icon-share') !== null]));

    test('a viewer reads the list: no line to enter, no checkboxes, the dialog of an entry shows it only', async () => {
        seed();
        share('viewer');
        sql("INSERT INTO todo (id, creationDate, description, startDate, list_id) VALUES (22, UTC_TIMESTAMP(), 'bob 2', UTC_DATE(), 2); " +
            "INSERT INTO tags (id, user_id, name) VALUES (7, 2, 'garden'); INSERT INTO todo_tags VALUES (21, 7)");
        const page = await openPage('bob');
        assert.deepEqual(await tabs(page), [['2', null, false], ['1', 'Alice', false]]);
        assert.equal(await page.locator('#lists .listTab[data-list-id="1"]').getAttribute('title'), 'Shared by Alice; your role: Viewer');
        assert.deepEqual(await visible(page, ['#inputform', '#completed11', '#trash11']), [false, true, false]);
        assert.equal(await page.locator('#completed11').isDisabled(), true);
        assert.deepEqual(await menuItems(page), ['loadMoreCompleted', 'loadLessCompleted', 'newList', 'listMembers', 'leaveList',
            'statisticsLink', 'showLog', 'logout']);
        await page.click('#open11');
        await page.waitForSelector('#modify_dialog[open]');
        assert.equal(await page.locator('#modify_todo').isDisabled(), true);
        assert.deepEqual(await visible(page, ['#modify_save', '#modify_trash']), [false, false]);
        assert.equal(await page.locator('#modify_dialog .dialog_footer [data-dialog-close]').textContent(), 'Close');
        assert.equal(await page.locator('#modify_dialog .tagify__input').getAttribute('contenteditable'), 'false');
        await page.keyboard.press('Escape');
        // the members, without the controls of a manager
        await menu(page, '#listMembers');
        await page.waitForSelector('#share_dialog[open] .share_member');
        assert.equal(await page.locator('#share_dialog_title').textContent(), 'Members of "Work"');
        assert.equal(await page.locator('#share_owner').textContent(), 'Owner: Alice');
        assert.deepEqual(await page.locator('.share_member').evaluateAll((l) => l.map((e) => e.textContent)),
            ['Bobbob@example.org (you)Viewer', 'carol@example.orgViewer']);
        assert.deepEqual(await visible(page, ['#share_form', '.share_member_role', '.share_remove', '#share_leave']), [false, false, false, true]);
        // the own list again: everything is there
        await page.keyboard.press('Escape');
        await page.click('#lists .listTab[data-list-id="2"]');
        await page.waitForFunction(() => document.querySelector('#todo21'));
        assert.deepEqual(await visible(page, ['#inputform', '#trash21']), [true, true]);
        assert.equal(await page.locator('#completed21').isDisabled(), false);
        // the dialog of an own entry: everything can be changed again, the tags suggest the own ones
        await page.click('#open22');
        await page.waitForSelector('#modify_dialog[open]');
        assert.deepEqual(await visible(page, ['#modify_save', '#modify_trash']), [true, true]);
        assert.equal(await page.locator('#modify_todo').isDisabled(), false);
        await page.click('#modify_dialog .tagify__input');
        await page.keyboard.type('gar');
        await page.locator('.tagify__dropdown:visible').first().waitFor();
        assert.deepEqual(page.errors, []);
    });

    test('the owner shares in the dialog: a user, a role, a group, an invitation, removing one', async () => {
        seed();
        const page = await openPage('alice');
        await menu(page, '#shareList');
        await page.waitForSelector('#share_dialog[open] .share_member');
        assert.equal(await page.locator('#share_dialog_title').textContent(), 'Share "Work"');
        assert.equal(await page.locator('#share_leave').isVisible(), false);
        const members = () => page.locator('.share_member .share_name').allTextContents();
        await page.fill('#share_email', 'bob@example.org');
        await page.selectOption('#share_role', 'viewer');
        await page.click('#share_add');
        await page.waitForFunction(() => document.querySelectorAll('.share_member').length === 2);
        assert.deepEqual(await members(), ['Bob', 'carol@example.org']);
        assert.equal(await page.inputValue('#share_email'), '');
        assert.deepEqual(sqlRows('SELECT user_id, role FROM list_share ORDER BY user_id'), [['2', '1'], ['3', '1']]);
        // the role of bob
        await page.locator('.share_member').first().locator('.share_member_role').selectOption('editor');
        await page.waitForFunction(() => document.querySelector('.share_member .share_member_role').value === 'editor' &&
            document.querySelector('#share_dialog .dialog_toasts').textContent.includes('Bob is now: Editor.'));
        assert.deepEqual(sqlRows('SELECT role FROM list_share WHERE user_id=2'), [['2']]);
        // a group (the suggestions are the user's shareable groups; tests/config.test.php), with Enter
        await page.fill('#share_group', 'family');
        await page.press('#share_group', 'Enter');
        await page.waitForFunction(() => [...document.querySelectorAll('.share_name')].some((e) => e.textContent === 'family'));
        // an invitation
        await page.fill('#share_email', 'dave@example.org');
        await page.click('#share_add');
        await page.waitForFunction(() => document.querySelector('#share_dialog .dialog_toasts').textContent.includes('Nobody has logged in with dave@example.org yet'));
        await page.waitForFunction(() => [...document.querySelectorAll('.share_detail')].some((e) => e.textContent.startsWith('Invited')));
        // the owner cannot be added: the message of the server
        await page.fill('#share_email', 'alice@example.org');
        await page.click('#share_add');
        await page.waitForFunction(() => document.querySelector('#share_dialog .dialog_toasts').textContent.includes('This user owns the list!'));
        // carol removed, after the question
        await page.locator('.share_member', { hasText: 'carol@example.org' }).locator('.share_remove').click();
        await page.waitForFunction(() => ![...document.querySelectorAll('.share_name')].some((e) => e.textContent === 'carol@example.org'));
        assert.deepEqual(page.confirms, ['Remove carol@example.org from this list? They will no longer see it.']);
        // (the role chosen for bob stays chosen for the next ones)
        assert.deepEqual(sqlRows('SELECT user_id, group_id IS NOT NULL, role FROM list_share ORDER BY id'), [['2', '0', '2'], [null, '1', '1']]);
        assert.deepEqual(sqlRows('SELECT email, role FROM list_invite'), [['dave@example.org', '1']]);
        // the tab of the list shows that it is shared
        await page.keyboard.press('Escape');
        assert.deepEqual(await tabs(page), [['0', null, false], ['1', null, true]]);
        assert.equal(page.errors.length, 1, page.errors.join('\n'));
        assert.match(page.errors[0], /422/);
    });

    test('a member leaves the list: the tab is gone, the own list is shown', async () => {
        seed();
        share('editor');
        const page = await openPage('bob');
        // an editor enters entries, but does not empty the trash or edit the list
        assert.deepEqual(await visible(page, ['#inputform', '#trash11']), [true, true]);
        assert.deepEqual(await menuItems(page), ['loadMoreCompleted', 'loadLessCompleted', 'newList', 'listMembers', 'leaveList',
            'statisticsLink', 'showLog', 'logout']);
        await menu(page, '#leaveList');
        await page.waitForFunction(() => todoApp.state.reloadData.list_id == 2 && document.querySelector('#todo21'));
        assert.deepEqual(page.confirms, ['Leave the list "Work" of Alice? You will no longer see it, unless Alice shares it with you again.']);
        assert.deepEqual(await tabs(page), [['2', null, false]]);
        assert.deepEqual(sqlRows('SELECT user_id FROM list_share'), [[String(USERS.carol)]]);
        assert.deepEqual(page.errors, []);
    });

    test('a manager renames the list and moves its entries, but neither deletes it nor moves its tab', async () => {
        seed();
        share('manager');
        // alice's list 0 is shared with bob as viewer: no target for entries
        share('viewer', { listId: 0 });
        const page = await openPage('bob');
        assert.deepEqual(await menuItems(page), ['emptyTrash', 'loadMoreCompleted', 'loadLessCompleted', 'newList', 'editList', 'shareList',
            'leaveList', 'statisticsLink', 'showLog', 'logout']);
        await menu(page, '#editList');
        await page.waitForSelector('#list_dialog[open]');
        await page.waitForFunction(() => document.querySelector('#list_entries').value !== '…');
        assert.deepEqual(await visible(page, ['#list_name', '#list_move_target', '#list_move_delete', '#list_move_earlier', '#list_delete']),
            [true, true, false, false, false]);
        assert.deepEqual(await page.locator('#list_move_target option').allTextContents(), ['Other']);
        await page.fill('#list_name', 'Shared work');
        await page.click('#list_save');
        await page.waitForFunction(() => document.querySelector('#lists .listTab[data-list-id="1"]').textContent.startsWith('Shared work'));
        assert.equal(sql('SELECT name FROM list WHERE id=1').trim(), 'Shared work');
        // the entries of a list the user may not change cannot be moved to it, in the dialog of an entry
        await page.click('#open11');
        await page.waitForSelector('#modify_dialog[open]');
        assert.deepEqual(await page.locator('#modify_list option').evaluateAll((o) => o.map((e) => [e.textContent, e.disabled])),
            [['Other', false], ['Main', true], ['Shared work', false]]);
        assert.deepEqual(page.errors, []);
    });

    test('the owner moves own tabs; the shared lists stay after them', async () => {
        sql("INSERT INTO todo (id, creationDate, description, startDate, list_id) VALUES (11, UTC_TIMESTAMP(), 'x', UTC_DATE(), 1)");
        sql(`INSERT INTO list_share (list_id, user_id, role, created_at) VALUES (2, ${USERS.alice}, 2, UTC_TIMESTAMP())`);
        const page = await openPage('alice');
        assert.deepEqual(await tabs(page), [['0', null, false], ['1', null, false], ['2', 'Bob', false]]);
        await menu(page, '#editList');
        await page.waitForSelector('#list_dialog[open]');
        assert.equal(await page.locator('#list_move_later').isDisabled(), true, 'the last own list');
        await page.click('#list_move_earlier');
        await page.waitForFunction(() => document.querySelector('#lists .listTab').getAttribute('data-list-id') === '1');
        await sqlEventually('SELECT id, position FROM list WHERE user_id=1 ORDER BY id', [['0', '1'], ['1', '0']]);
        assert.deepEqual(await tabs(page), [['1', null, false], ['0', null, false], ['2', 'Bob', false]]);
        assert.deepEqual(page.errors, []);
    });
});
