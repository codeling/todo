const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { OIDC, sql, sqlRows, resetDb, oidcControl, login, session, post, get, createdId } = require('./lib');

// scripts/users.php, the user management on the command line, against the database of the tests (config.php of
// the checkout, like the application under test) and with logins through the provider of the tests.
const SCRIPT = path.join(__dirname, '..', 'scripts', 'users.php');

// the text as a regular expression which matches exactly it
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

function users(...args) {
    const res = spawnSync('php', [SCRIPT, ...args], { encoding: 'utf8' });
    return { status: res.status, out: res.stdout, err: res.stderr };
}

function assertUsersOk(...args) {
    const res = users(...args);
    assert.equal(res.status, 0, `users.php ${args.join(' ')}: ${res.err}`);
    return res.out;
}

test.beforeEach(async () => {
    resetDb();
    await oidcControl({ reset: true });
});

test('list shows the users with their flags, lists and entries', async () => {
    await post('enter.php', { todo: 'x', due: '', start: '', tags: '', list_id: 2 }, await session('bob'));
    sql('UPDATE users SET disabled=1 WHERE id=2; UPDATE users SET is_admin=1 WHERE id=1');
    const lines = assertUsersOk('list').trimEnd().split('\n');
    assert.match(lines[0], /^ID\s+NAME\s+E-MAIL\s+IDENTITY\s+FLAGS\s+LISTS\s+ENTRIES\s+LAST LOGIN/);
    assert.equal(lines.length, 4);
    assert.match(lines[1], new RegExp(`^1\\s+Alice\\s+alice@example\\.org\\s+${escapeRegExp(OIDC)}\\|sub-alice\\s+admin\\s+2\\s+0\\s+never$`));
    assert.match(lines[2], /^2\s+Bob\s+bob@example\.org\s+\S+\|sub-bob\s+disabled\s+1\s+1\s+\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.match(lines[3], /^3\s+carol@example\.org\s+-\s+not-bound\s+0\s+0\s+never$/);
});

test('a user added with an e-mail address is bound at the first login with it', async () => {
    assert.match(assertUsersOk('add', 'dave@example.org', '--name=Dave D.', '--admin'), /^added user 4: bound at the first login/);
    assert.deepEqual(sqlRows('SELECT id, iss, sub, email, name, is_admin FROM users WHERE id=4'),
        [['4', null, null, 'dave@example.org', 'Dave D.', '1']]);
    // lists can be given to the user before the first login
    assertUsersOk('transfer-lists', '2', 'dave@example.org');
    const sess = await session('dave');
    assert.deepEqual(sqlRows("SELECT id, iss, sub FROM users WHERE sub='sub-dave'"), [['4', OIDC, 'sub-dave']]);
    assert.deepEqual((await get('query-lists.php', sess)).json, [{ id: 2, name: 'Other', role: 'owner', owner: null, shared: false, revision: 0 }]);
    // (the login sets the flag from the groups: dave is not in "admins")
    assert.deepEqual(sqlRows('SELECT is_admin FROM users WHERE id=4'), [['0']]);
});

test('a user added with issuer and subject is that account', async () => {
    assertUsersOk('add', `${OIDC}|sub-dave`);
    assert.deepEqual(sqlRows("SELECT id, email FROM users WHERE sub='sub-dave'"), [['4', null]]);
    await session('dave');
    assert.deepEqual(sqlRows("SELECT id, email, name FROM users WHERE sub='sub-dave'"), [['4', 'dave@example.org', 'Dave']]);
    assert.deepEqual(sqlRows('SELECT COUNT(*) FROM users'), [['4']]);
});

test('add refuses invalid and existing identities', () => {
    for (const [args, message] of [
        [['add', 'not-an-address'], /neither an e-mail address nor ISSUER\|SUBJECT/],
        [['add', 'ftp://x|y'], /ISSUER\|SUBJECT needs the URL/],
        [['add', `${OIDC}|`], /ISSUER\|SUBJECT needs the URL/],
        [['add', 'alice@example.org'], /there is a user with alice@example\.org already: user 1/],
        [['add', `${OIDC}|sub-bob`], /already: user 2/],
    ]) {
        const res = users(...args);
        assert.equal(res.status, 1, args.join(' '));
        assert.match(res.err, message, args.join(' '));
    }
    assert.deepEqual(sqlRows('SELECT COUNT(*) FROM users'), [['3']]);
});

test('a disabled user cannot log in until enabled again', async () => {
    const sess = await session('bob');
    assert.match(assertUsersOk('disable', 'bob@example.org'), /^user 2 \(Bob\): disabled/);
    assert.equal((await get('query-lists.php', sess)).status, 401);
    assert.equal((await login('bob')).callback.status, 403);
    assertUsersOk('enable', '2');
    await session('bob');
});

test('admin and no-admin set the flag', () => {
    assert.match(assertUsersOk('admin', `${OIDC}|sub-bob`), /^user 2 \(Bob\): administrator \(until the next login/);
    assert.deepEqual(sqlRows('SELECT is_admin FROM users WHERE id=2'), [['1']]);
    assertUsersOk('no-admin', '2');
    assert.deepEqual(sqlRows('SELECT is_admin FROM users WHERE id=2'), [['0']]);
});

test('transfer-lists moves the lists, the entries and the tags, merging tags of the same name', async () => {
    const alice = await session('alice');
    const bob = await session('bob');
    const both = createdId(await post('enter.php', { todo: 'both', due: '', start: '', tags: 'common,mine', list_id: 0 }, alice));
    await post('enter.php', { todo: 'a', due: '', start: '', tags: 'alice-only', list_id: 1 }, alice);
    await post('enter.php', { todo: 'b', due: '', start: '', tags: 'common,mine', list_id: 2 }, bob);
    const bobCommon = sqlRows("SELECT id FROM tags WHERE user_id=2 AND name='common'")[0][0];
    const out = assertUsersOk('transfer-lists', 'alice@example.org', 'bob@example.org');
    assert.match(out, /^moved 2 list\(s\) and 3 tag\(s\) \(2 merged into tags of the same name\) from user 1 \(Alice\) to user 2 \(Bob\)/);
    assert.deepEqual(sqlRows('SELECT id, user_id FROM list ORDER BY id'), [['0', '2'], ['1', '2'], ['2', '2']]);
    assert.deepEqual(sqlRows('SELECT user_id, name FROM tags ORDER BY name'), [['2', 'alice-only'], ['2', 'common'], ['2', 'mine']]);
    assert.deepEqual(sqlRows(`SELECT tag_id FROM todo_tags WHERE todo_id=${both} AND tag_id=${bobCommon}`), [[bobCommon]]);
    // bob uses them through the application, after his own list; alice has no lists (and gets a new one at the next page)
    assert.deepEqual((await get('query-lists.php', bob)).json.map((l) => l.id), [2, 0, 1]);
    assert.deepEqual(sqlRows('SELECT id, position FROM list ORDER BY id'), [['0', '1'], ['1', '1'], ['2', '0']]);
    const tags = async (listId) => (await get(`query-tags.php?list_id=${listId}`, bob)).json.map((t) => t.name).sort();
    assert.deepEqual(await tags(0), ['common', 'mine']);
    assert.deepEqual(await tags(1), ['alice-only']);
    assert.deepEqual((await get('query-lists.php', alice)).json, []);
    // the same user twice, and unknown users
    assert.match(users('transfer-lists', '2', 'bob@example.org').err, /the same user/);
    assert.match(users('transfer-lists', '2', '99').err, /no user 99/);
});

test('delete only removes a user without lists', async () => {
    const bob = await session('bob');
    const id = createdId(await post('enter.php', { todo: 'b', due: '', start: '', tags: 'x', list_id: 2 }, bob));
    let res = users('delete', 'bob@example.org');
    assert.equal(res.status, 1);
    assert.match(res.err, /still has 1 list\(s\): transfer them first \(transfer-lists 2 TO\)/);
    assertUsersOk('transfer-lists', '2', '1');
    assert.match(assertUsersOk('delete', '2'), /^deleted user 2 \(Bob\)/);
    assert.deepEqual(sqlRows('SELECT id FROM users ORDER BY id'), [['1'], ['3']]);
    // the entry stays, without its creator
    assert.deepEqual(sqlRows(`SELECT list_id, created_by FROM todo WHERE id=${id}`), [['2', null]]);
    assert.equal((await get('query-lists.php', bob)).status, 401);
    res = users('delete', '2');
    assert.match(res.err, /no user 2/);
});

test('an e-mail address of more than one user must be named by ID', () => {
    sql("UPDATE users SET email='bob@example.org' WHERE id=3");
    const res = users('disable', 'bob@example.org');
    assert.equal(res.status, 1);
    assert.match(res.err, /more than one user has the e-mail address bob@example\.org: name one by its ID \(2, 3\)/);
    assert.deepEqual(sqlRows('SELECT disabled FROM users ORDER BY id'), [['0'], ['0'], ['0']]);
});

test('usage errors', () => {
    for (const [args, message] of [
        [[], /^usage: /],
        [['frob'], /unknown command frob/],
        [['delete'], /delete needs 1 argument/],
        [['list', '--admin'], /unknown option --admin for list/],
    ]) {
        const res = users(...args);
        assert.equal(res.status, 2, args.join(' '));
        assert.match(res.err + res.out, message, args.join(' '));
    }
    assert.equal(users('--help').status, 0);
});
