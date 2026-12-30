const test = require('node:test');
const assert = require('node:assert/strict');
const { BASE, USERS, sql, sqlRows, resetDb, oidcControl, session, authFetch, post, get, assertOk, assertError } = require('./lib');

// Sharing single entries (MULTIUSER-PLAN.md, stage 4): alice (1) owns lists 0 and 1, bob (2) list 2 (tests/lib.js);
// alice shares entries of list 1 with bob, directly or through a group, as viewer or editor. bob does not see list 1
// itself: the entries are in his view "shared with me" (query-todos.php?view=shared).

const denied = 'Access denied: this list or entry is not yours and not shared with you!';
const tooLow = 'Your role in this list does not allow this!';
// (for someone who is no member of the list)
const entryTooLow = 'Your role for this entry does not allow this!';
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

// the entry shared with the user (id) or the group (name) in the role ("viewer", "editor")
function shareEntry(todoId, role, { userId = USERS.bob, group = null } = {}) {
    if (group !== null) {
        sql(`INSERT INTO oidc_groups (name) VALUES ('${group}') ON DUPLICATE KEY UPDATE id=id; ` +
            `INSERT INTO todo_share (todo_id, group_id, role, created_by, created_at) SELECT ${todoId}, id, ${ROLES[role]}, 1, ` +
            `UTC_TIMESTAMP() FROM oidc_groups WHERE name='${group}'`);
    } else {
        sql(`INSERT INTO todo_share (todo_id, user_id, role, created_by, created_at) VALUES (${todoId}, ${userId}, ${ROLES[role]}, 1, UTC_TIMESTAMP())`);
    }
}

function shareList(role, userId = USERS.bob) {
    sql(`INSERT INTO list_share (list_id, user_id, role, created_by, created_at) VALUES (1, ${userId}, ${ROLES[role]}, 1, UTC_TIMESTAMP())`);
}

// in list 1: entry 11 (open, tag "work" of alice), 12 (completed, recurring, due again), 13 (in the trash), 14 (open);
// in bob's list 2: entry 21
function seed() {
    sql("INSERT INTO todo (id, creationDate, description, startDate, dueDate, completed, completionDate, deleted, " +
        "recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id) VALUES " +
        "(11, UTC_TIMESTAMP(), 'open', UTC_DATE(), NULL, 0, NULL, 0, 0, 1, 0, 1), " +
        "(12, UTC_TIMESTAMP(), 'weekly', '2026-01-08', '2026-01-10', 1, '2026-01-10 10:00:00', 0, 2, 1, 1, 1), " +
        "(13, UTC_TIMESTAMP(), 'trashed', UTC_DATE(), NULL, 0, NULL, 1, 0, 1, 0, 1), " +
        "(14, UTC_TIMESTAMP(), 'other', UTC_DATE(), NULL, 0, NULL, 0, 0, 1, 0, 1), " +
        "(21, UTC_TIMESTAMP(), 'bob', UTC_DATE(), NULL, 0, NULL, 0, 0, 1, 0, 2); " +
        "INSERT INTO tags (id, user_id, name) VALUES (1, 1, 'work'); INSERT INTO todo_tags (todo_id, tag_id) VALUES (11, 1)");
}

const sharedView = async (sess) => (await get('query-todos.php?view=shared&age=10000&incomplete=true', sess)).json;
const versionOf = (id) => Number(sql(`SELECT version FROM todo WHERE id=${id}`).trim());

// what someone an entry is shared with may do with it, with the lowest role for it (null: never, only the members
// of its list may)
const ACTIONS = [
    ['query-todo-shares', 'viewer', (s) => get('query-todo-shares.php?todo_id=11', s)],
    ['update', 'editor', (s) => post('update.php', fields({ id: 11, version: versionOf(11), list_id: 1, tags: 'work' }), s)],
    ['complete', 'editor', (s) => post('complete.php', { id: 11, completed: 1, version: versionOf(11) }, s)],
    ['reactivate-one', 'editor', (s) => post('reactivate-one.php', { id: 11 }, s)],
    ['update, moved to an own list', null, (s) => post('update.php', fields({ id: 11, version: versionOf(11), list_id: 2 }), s)],
    ['trash', null, (s) => post('trash.php', { id: 11, trash: 1, version: versionOf(11) }, s)],
    ['todo-share', null, (s) => post('todo-share.php', { todo_id: 11, type: 'user', name: 'carol@example.org', role: 'viewer' }, s)],
    ['todo-unshare', null, (s) => post('todo-unshare.php', { todo_id: 11, type: 'user', id: USERS.bob }, s)],
];

for (const [name, minRole, run] of ACTIONS) {
    test(`${name}: ${minRole ? `${minRole} of the entry and higher` : 'not for someone the entry is shared with'}`, async () => {
        for (const role of [null, 'viewer', 'editor']) {
            resetDb();
            seed();
            // (reactivate-one: entry 11 is not a completed recurring one: the answer says so, not "access denied")
            if (role !== null) {
                shareEntry(11, role);
            }
            const res = await run(bob);
            const what = `${name} as ${role}`;
            if (role === null) {
                assertError(res, 403, denied, what);
            } else if (minRole === null || ROLES[role] < ROLES[minRole]) {
                assertError(res, 403, entryTooLow, what);
            } else if (name === 'reactivate-one') {
                assert.equal(res.status, 409, what);
            } else {
                assert.equal(res.status, 200, `${what}: ${res.text}`);
            }
        }
    });
}

test('the shared view: entries shared with the user directly or through a group, not trashed ones, not those of their lists', async () => {
    seed();
    shareEntry(11, 'viewer');
    sql("INSERT INTO oidc_groups (name) VALUES ('family')");
    sql(`INSERT INTO oidc_group_members (group_id, user_id) SELECT id, ${USERS.bob} FROM oidc_groups WHERE name='family'`);
    shareEntry(11, 'editor', { group: 'family' });
    shareEntry(12, 'viewer', { group: 'family' });
    shareEntry(13, 'editor');
    shareEntry(14, 'viewer', { userId: USERS.carol });
    // (an entry of his own list shared with him gives nothing more)
    shareEntry(21, 'viewer');
    const entries = await sharedView(bob);
    assert.deepEqual(entries.sort((a, b) => a.id - b.id).map((t) => [t.id, t.todo, t.role, t.owner, t.tags]),
        [[11, 'open', 'editor', 'Alice', ['work']], [12, 'weekly', 'viewer', 'Alice', []]]);
    assert.deepEqual((await get('query-tags.php?view=shared', bob)).json.map((t) => [t.name, t.tagCount]), [['work', 1]]);
    // completed ones by their age, like in a list
    assert.deepEqual((await get('query-todos.php?view=shared&age=1&incomplete=true', bob)).json.map((t) => t.id), [11]);
    // once bob sees list 1, they are in the list
    shareList('viewer');
    assert.deepEqual(await sharedView(bob), []);
    assert.deepEqual((await get('query-tags.php?view=shared', bob)).json, []);
    assert.deepEqual(await sharedView(alice), []);
});

test('in a list: shared entries are marked, and an entry shared as editor with a viewer of the list has that role', async () => {
    seed();
    shareList('viewer');
    shareEntry(11, 'editor');
    sql("INSERT INTO todo_invite (todo_id, email, role, created_at) VALUES (14, 'erin@example.org', 1, UTC_TIMESTAMP())");
    // (in the order of their ids: the page orders them itself)
    const list = async (sess) => (await get('query-todos.php?list_id=1&age=10000&incomplete=true', sess)).json
        .sort((a, b) => a.id - b.id).map((t) => [t.id, t.shared === true, t.role || null]);
    assert.deepEqual(await list(bob), [[11, true, 'editor'], [12, false, null], [13, false, null], [14, true, null]]);
    assert.deepEqual(await list(alice), [[11, true, null], [12, false, null], [13, false, null], [14, true, null]]);
    // which lets him change and complete it, not other entries
    assertOk(await post('complete.php', { id: 11, completed: 1, version: 1 }, bob), { version: 2 });
    assertError(await post('complete.php', { id: 14, completed: 1, version: 1 }, bob), 403, tooLow);
});

test('todo-share: managers and the owner of the list share an entry with users, invitations and groups, as viewer or editor', async () => {
    seed();
    const shareIt = (sess, type, name, role = 'viewer', id = 11) => post('todo-share.php', { todo_id: id, type, name, role }, sess);
    assertOk(await shareIt(alice, 'user', 'bob@example.org'), { type: 'user' });
    assertOk(await shareIt(alice, 'user', 'bob@example.org', 'editor'), { type: 'user' });
    assertOk(await shareIt(alice, 'user', 'dave@example.org'), { type: 'invite' });
    assertOk(await shareIt(alice, 'group', 'team-a', 'editor'), { type: 'group' });
    assertError(await shareIt(alice, 'user', 'bob@example.org', 'manager'), 422, 'Invalid role (viewer or editor)!');
    assertError(await shareIt(alice, 'user', 'alice@example.org'), 422, /./);
    assertError(await shareIt(alice, 'group', 'admins'), 422, /./);
    assertError(await shareIt(alice, 'user', 'no address'), 422, /./);
    assert.deepEqual(sqlRows('SELECT todo_id, user_id, role FROM todo_share WHERE user_id IS NOT NULL'), [['11', '2', '2']]);
    assert.deepEqual(sqlRows('SELECT todo_id, email, role FROM todo_invite'), [['11', 'dave@example.org', '1']]);
    // a manager of the list may, an editor not; the role of a member by id
    shareList('manager', USERS.carol);
    shareList('editor');
    const carol = await session('carol');
    assertOk(await shareIt(carol, 'user', 'dave@example.org', 'editor', 14), { type: 'invite' });
    assertError(await shareIt(bob, 'user', 'dave@example.org', 'viewer', 14), 403, tooLow);
    assertError(await shareIt(alice, 'user', 'bob@example.org', 'viewer', 21), 403, denied);
    assertOk(await post('todo-share.php', { todo_id: 11, type: 'user', id: USERS.bob, role: 'viewer' }, carol), { type: 'user' });
    assert.equal(sql(`SELECT role FROM todo_share WHERE user_id=${USERS.bob}`).trim(), '1');
    assertError(await post('todo-share.php', { todo_id: 14, type: 'user', id: USERS.bob, role: 'viewer' }, carol), 409, /./);
});

test('an entry has at most 50 shares and invitations', async () => {
    seed();
    const values = Array.from({ length: 50 }, (_, i) => `(11, 'u${i}@example.org', 1, UTC_TIMESTAMP())`).join(', ');
    sql(`INSERT INTO todo_invite (todo_id, email, role, created_at) VALUES ${values}`);
    assertError(await post('todo-share.php', { todo_id: 11, type: 'user', name: 'bob@example.org', role: 'viewer' }, alice), 409, /./);
    assertOk(await post('todo-share.php', { todo_id: 11, type: 'user', name: 'u1@example.org', role: 'editor' }, alice), { type: 'invite' });
});

test('todo-unshare ends shares and invitations; todo-leave ends the own share, not one of a group', async () => {
    seed();
    shareEntry(11, 'editor');
    shareEntry(11, 'viewer', { userId: USERS.carol });
    sql("INSERT INTO todo_invite (todo_id, email, role, created_at) VALUES (11, 'dave@example.org', 1, UTC_TIMESTAMP())");
    assertOk(await post('todo-unshare.php', { todo_id: 11, type: 'user', id: USERS.carol }, alice));
    assertOk(await post('todo-unshare.php', { todo_id: 11, type: 'invite', email: 'dave@example.org' }, alice));
    assertError(await post('todo-unshare.php', { todo_id: 11, type: 'invite', email: 'dave@example.org' }, alice), 409, /./);
    assertOk(await post('todo-leave.php', { todo_id: 11 }, bob));
    assert.deepEqual(await sharedView(bob), []);
    shareEntry(11, 'viewer', { group: 'family' });
    sql(`INSERT INTO oidc_group_members (group_id, user_id) SELECT id, ${USERS.bob} FROM oidc_groups WHERE name='family'`);
    assertError(await post('todo-leave.php', { todo_id: 11 }, bob), 409, /./);
    assert.equal(sql('SELECT COUNT(*) FROM todo_share').trim(), '1');
});

test('query-todo-shares: role, whether the user may share it, owner, members and invitations', async () => {
    seed();
    shareEntry(11, 'editor');
    sql("INSERT INTO todo_invite (todo_id, email, role, created_at) VALUES (11, 'dave@example.org', 1, UTC_TIMESTAMP())");
    const expected = (me, role, manage) => ({
        me, role, manage,
        owner: { id: 1, name: 'Alice', email: 'alice@example.org' },
        members: [{ type: 'user', id: 2, name: 'Bob', email: 'bob@example.org', role: 'editor' }],
        invites: [{ email: 'dave@example.org', role: 'viewer' }],
        groups: [],
        groupSharing: true,
    });
    assert.deepEqual((await get('query-todo-shares.php?todo_id=11', bob)).json, expected(2, 'editor', false));
    assert.deepEqual((await get('query-todo-shares.php?todo_id=11', alice)).json, expected(1, 'owner', true));
    assertError(await get('query-todo-shares.php?todo_id=14', bob), 403, denied);
});

test('an invitation to an entry becomes a share at the login with the verified address', async () => {
    seed();
    sql("INSERT INTO todo_invite (todo_id, email, role, created_by, created_at) VALUES " +
        "(11, 'dave@example.org', 2, 1, UTC_TIMESTAMP()), (21, 'alice@example.org', 1, 2, UTC_TIMESTAMP()), " +
        "(14, 'alice@example.org', 1, 1, UTC_TIMESTAMP())");
    const dave = await session('dave');
    assert.deepEqual((await sharedView(dave)).map((t) => [t.id, t.role]), [[11, 'editor']]);
    // the owner of the list gets no share of its entry
    await session('alice');
    assert.deepEqual(sqlRows(`SELECT todo_id FROM todo_share WHERE user_id=${USERS.alice}`), [['21']]);
    assert.equal(sql('SELECT COUNT(*) FROM todo_invite').trim(), '0');
});

test('an entry which moves to another list leaves its shares behind, also when all entries of its list move', async () => {
    seed();
    shareEntry(11, 'editor');
    shareEntry(14, 'editor');
    sql("INSERT INTO todo_invite (todo_id, email, role, created_at) VALUES (11, 'dave@example.org', 1, UTC_TIMESTAMP())");
    assertOk(await post('update.php', fields({ id: 11, version: 1, list_id: 0, tags: 'work' }), alice), { version: 2 });
    assert.deepEqual(sqlRows('SELECT todo_id FROM todo_share'), [['14']]);
    assert.equal(sql('SELECT COUNT(*) FROM todo_invite').trim(), '0');
    // (a change in the same list keeps them)
    assertOk(await post('update.php', fields({ id: 14, version: 1, list_id: 1, todo: 'changed' }), bob), { version: 2 });
    assert.deepEqual(sqlRows('SELECT todo_id FROM todo_share'), [['14']]);
    assertOk(await post('list-move-entries.php', { id: 1, target_id: 0 }, alice), { moved: 3, deleted: false });
    assert.equal(sql('SELECT COUNT(*) FROM todo_share').trim(), '0');
});

test('a due recurring entry shared as editor is reactivated by that user too, and the copy is shared like it', async () => {
    seed();
    shareEntry(12, 'viewer');
    assertOk(await post('reactivate-due.php', {}, bob));
    assert.equal(sql("SELECT COUNT(*) FROM todo WHERE description='weekly'").trim(), '1');
    sql('UPDATE todo_share SET role=2');
    sql("INSERT INTO todo_invite (todo_id, email, role, created_at) VALUES (12, 'dave@example.org', 1, UTC_TIMESTAMP())");
    assertOk(await post('reactivate-due.php', {}, bob));
    const copy = sql("SELECT id FROM todo WHERE description='weekly' AND id<>12").trim();
    assert.deepEqual(sqlRows(`SELECT list_id, completed FROM todo WHERE id=${copy}`), [['1', '0']]);
    assert.deepEqual(sqlRows(`SELECT user_id, role FROM todo_share WHERE todo_id=${copy}`), [['2', '2']]);
    assert.deepEqual(sqlRows(`SELECT email FROM todo_invite WHERE todo_id=${copy}`), [['dave@example.org']]);
    assert.deepEqual((await sharedView(bob)).map((t) => t.id).sort((a, b) => a - b), [12, Number(copy)]);
});

test('the header of query-lists says when the entries shared with the user change, like query-todos of the shared view', async () => {
    seed();
    const listsHeader = async (sess) => (await authFetch(BASE + '/queries/query-lists.php', {}, sess)).headers.get('x-todo-shared-entries');
    const viewHeader = async (sess) => (await authFetch(BASE + '/queries/query-todos.php?view=shared&age=1', {}, sess))
        .headers.get('x-todo-list-revision');
    assert.equal(await listsHeader(bob), '0-0');
    const seen = new Set(['0-0']);
    const step = async (what, change) => {
        const res = await change();
        assert.equal(res.status, 200, `${what}: ${res.text}`);
        const now = await listsHeader(bob);
        assert.ok(!seen.has(now), `${what}: ${now}`);
        assert.equal(await viewHeader(bob), now, what);
        seen.add(now);
    };
    await step('shared', () => post('todo-share.php', { todo_id: 11, type: 'user', name: 'bob@example.org', role: 'editor' }, alice));
    await step('changed by the owner', () => post('update.php', fields({ id: 11, version: 1, list_id: 1, todo: 'x' }), alice));
    await step('another entry of the list', () => post('complete.php', { id: 14, completed: 1, version: 1 }, alice));
    await step('role changed', () => post('todo-share.php', { todo_id: 11, type: 'user', id: USERS.bob, role: 'viewer' }, alice));
    // (none left: as at the start)
    assertOk(await post('todo-unshare.php', { todo_id: 11, type: 'user', id: USERS.bob }, alice));
    assert.equal(await listsHeader(bob), '0-0');
    // (another user's entries change nothing for him)
    const before = await listsHeader(bob);
    assertOk(await post('complete.php', { id: 21, completed: 1, version: 1 }, bob), { version: 2 });
    assert.equal(await listsHeader(bob), before);
});

// ---- the page, in the browser ----

test.describe('in the browser', () => {
    const { chromium } = require('playwright');
    let browser;
    test.before(async () => {
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    });
    test.after(() => browser.close());

    // the page of the user, logged in through the provider (tests/oidc-mock.js), with the list (or view) shown
    async function openPage(user, listId) {
        const context = await browser.newContext({ viewport: { width: 1000, height: 760 } });
        const page = await context.newPage();
        page.errors = [];
        page.confirms = [];
        page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
        page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message));
        page.on('dialog', (d) => { page.confirms.push(d.message()); return d.accept(); });
        await page.goto(BASE + '/login.php?login_hint=' + user);
        await page.waitForFunction(() => typeof todoApp !== 'undefined' && Array.isArray(todoApp.state.lists) && Array.isArray(todoApp.state.itemList));
        await page.click(`#lists .listTab[data-list-id="${listId}"]`);
        await page.waitForFunction((id) => todoApp.state.reloadData.list_id == id && document.querySelector('#todoList > li'), listId);
        await page.waitForTimeout(200);
        return page;
    }
    const visible = (page, selectors) => Promise.all(selectors.map((s) => page.locator(s).isVisible()));
    const menuItems = async (page) => {
        await page.click('#menu_button');
        await page.waitForSelector('#main_menu:popover-open');
        const items = await page.locator('#main_menu .menuItem:visible').evaluateAll((e) => e.map((i) => i.id));
        await page.keyboard.press('Escape');
        return items;
    };
    const tabIds = (page) => page.locator('#lists .listTab').evaluateAll((t) => t.map((e) => e.getAttribute('data-list-id')));
    const poll = (page) => page.evaluate(() => new Promise((resolve) => todoApp.poll(true).always(() => setTimeout(resolve, 500))));
    const openEntry = async (page, id) => {
        await page.click('#open' + id);
        await page.waitForSelector('#modify_dialog[open]');
    };

    test('the owner shares an entry in its dialog; the entry is marked, the roles are viewer and editor', async () => {
        seed();
        const page = await openPage('alice', 1);
        assert.equal(await page.locator('#todo11 .todoShared').count(), 0);
        await openEntry(page, 11);
        assert.equal(await page.locator('#modify_share').textContent(), 'Share');
        await page.click('#modify_share');
        await page.waitForSelector('#share_dialog[open] .share_none');
        assert.equal(await page.locator('#share_dialog_title').textContent(), 'Share "open"');
        assert.deepEqual(await page.locator('#share_role option:not([hidden])').evaluateAll((o) => o.map((e) => e.value)), ['viewer', 'editor']);
        assert.match(await page.locator('.share_roles_help').textContent(), /^Viewers read the entry\./);
        await page.fill('#share_email', 'bob@example.org');
        await page.click('#share_add');
        await page.waitForFunction(() => document.querySelectorAll('.share_member').length === 1);
        assert.deepEqual(await page.locator('.share_member .share_member_role option').evaluateAll((o) => o.map((e) => e.value)), ['viewer', 'editor']);
        assert.deepEqual(sqlRows('SELECT todo_id, user_id, role FROM todo_share'), [['11', '2', '2']]);
        // an invitation
        await page.fill('#share_email', 'dave@example.org');
        await page.click('#share_add');
        await page.waitForFunction(() => [...document.querySelectorAll('.share_detail')].some((e) => e.textContent === 'Invited: gets the entry at the first login'));
        // the entry in the table is marked; the dialog of the entry is still open below
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#modify_dialog[open]').count(), 1);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#todo11 .todoShared').count(), 1);
        // removing both: no longer marked
        await openEntry(page, 11);
        await page.click('#modify_share');
        await page.waitForSelector('#share_dialog[open] .share_member');
        for (const name of ['Bob', 'dave@example.org']) {
            await page.locator('.share_member', { hasText: name }).locator('.share_remove').click();
            await page.waitForFunction((n) => ![...document.querySelectorAll('.share_name')].some((e) => e.textContent === n), name);
        }
        assert.deepEqual(page.confirms, ['Remove Bob from this entry? They will no longer see it.',
            'Remove dave@example.org from this entry? They will no longer see it.']);
        await page.waitForFunction(() => !document.querySelector('#todo11 .todoShared'));
        assert.deepEqual(page.errors, []);
    });

    test('"Shared with me": the tab, an editor completes and edits an entry, but neither moves nor deletes it', async () => {
        seed();
        shareEntry(11, 'editor');
        shareEntry(14, 'viewer');
        const page = await openPage('bob', 'shared');
        assert.deepEqual(await tabIds(page), ['2', 'shared']);
        assert.equal(await page.locator('#lists .listTab[data-list-id="shared"]').textContent(), 'Shared with me');
        assert.deepEqual(await page.locator('#todoList .todoTitle').allTextContents(), ['open', 'other']);
        assert.deepEqual(await page.locator('#todo11 .todoOwner').allTextContents(), ['Alice']);
        assert.equal(await page.locator('#todo14 .todoOwner').getAttribute('title'), 'Shared by Alice; your role: Viewer');
        assert.deepEqual(await visible(page, ['#inputform', '#trash11', '#trash14']), [false, false, false]);
        assert.deepEqual(await Promise.all(['#completed11', '#completed14'].map((s) => page.locator(s).isDisabled())), [false, true]);
        assert.deepEqual(await menuItems(page), ['loadMoreCompleted', 'loadLessCompleted', 'newList', 'statisticsLink', 'showLog', 'logout']);
        // the tags are those of the shared entries (alice's)
        assert.deepEqual(await page.evaluate(() => todoApp.state.tagList.map((t) => t.name)), ['work']);
        // the editor changes the entry: it stays in its list, and in the view
        await openEntry(page, 11);
        assert.deepEqual(await visible(page, ['#modify_save', '#modify_trash', '#modify_list', '#modify_share']), [true, false, false, true]);
        assert.equal(await page.locator('#modify_share').textContent(), 'Shared with');
        await page.fill('#modify_todo', 'changed by bob');
        await page.click('#modify_save');
        await page.waitForFunction(() => !document.querySelector('#modify_dialog[open]'));
        await page.waitForFunction(() => document.querySelector('#todo11 .todoTitle')?.textContent === 'changed by bob');
        assert.deepEqual(sqlRows('SELECT description, list_id FROM todo WHERE id=11'), [['changed by bob', '1']]);
        // and completes it
        await page.click('#completed11');
        await page.waitForFunction(() => todoApp.state.itemList.find((i) => i.id === 11).completed === 1);
        assert.equal(sql('SELECT completed FROM todo WHERE id=11').trim(), '1');
        // the viewer's entry: read only, "Shared with" without controls, but "Remove me"
        await openEntry(page, 14);
        assert.deepEqual(await visible(page, ['#modify_save', '#modify_trash', '#modify_share']), [false, false, true]);
        await page.click('#modify_share');
        await page.waitForSelector('#share_dialog[open] .share_member');
        assert.equal(await page.locator('#share_dialog_title').textContent(), '"other" is shared with');
        assert.deepEqual(await visible(page, ['#share_form', '.share_member_role', '.share_remove', '#share_leave']), [false, false, false, true]);
        assert.equal(await page.locator('#share_leave').textContent(), 'Remove me');
        await page.click('#share_leave');
        await page.waitForFunction(() => !document.querySelector('dialog[open]') && !document.querySelector('#todo14'));
        assert.deepEqual(page.confirms, ['Remove yourself from the entry "other" of Alice? You will no longer see it, unless it is shared with you again.']);
        assert.deepEqual(sqlRows('SELECT todo_id FROM todo_share'), [['11']]);
        assert.deepEqual(page.errors, []);
    });

    test('a viewer of the list edits the one entry shared with them as editor', async () => {
        seed();
        shareList('viewer');
        shareEntry(11, 'editor');
        const page = await openPage('bob', 1);
        // (no tab "Shared with me": the entry is in a list which bob sees)
        assert.deepEqual(await tabIds(page), ['2', '1']);
        assert.deepEqual(await Promise.all(['#completed11', '#completed14'].map((s) => page.locator(s).isDisabled())), [false, true]);
        assert.deepEqual(await visible(page, ['#trash11', '#trash14']), [false, false]);
        await openEntry(page, 11);
        assert.deepEqual(await visible(page, ['#modify_save', '#modify_trash', '#modify_list', '#modify_share']), [true, false, false, false]);
        assert.equal(await page.locator('#modify_todo').isDisabled(), false);
        await page.keyboard.press('Escape');
        await openEntry(page, 14);
        assert.equal(await page.locator('#modify_todo').isDisabled(), true);
        assert.deepEqual(page.errors, []);
    });

    test('the tab appears when an entry is shared with the user, and the view follows the changes of others', async () => {
        seed();
        const page = await openPage('bob', 2);
        assert.deepEqual(await tabIds(page), ['2']);
        assertOk(await post('todo-share.php', { todo_id: 11, type: 'user', name: 'bob@example.org', role: 'viewer' }, alice), { type: 'user' });
        await poll(page);
        assert.deepEqual(await tabIds(page), ['2', 'shared']);
        await page.click('#lists .listTab[data-list-id="shared"]');
        await page.waitForFunction(() => document.querySelector('#todo11'));
        // alice changes it, and shares another one
        // (with its start date, as the page sends it: without one it is shown with "incomplete" only)
        const start = sql('SELECT startDate FROM todo WHERE id=11').trim();
        assertOk(await post('update.php', fields({ id: 11, version: 1, list_id: 1, todo: 'renamed', tags: 'work', start }), alice), { version: 2 });
        await poll(page);
        await page.waitForFunction(() => document.querySelector('#todo11 .todoTitle')?.textContent === 'renamed');
        assertOk(await post('todo-share.php', { todo_id: 14, type: 'user', name: 'bob@example.org', role: 'viewer' }, alice), { type: 'user' });
        await poll(page);
        await page.waitForFunction(() => document.querySelector('#todo14'));
        // nothing shared any more: the view stays while it is shown (empty), the tab goes with the next list
        sql('DELETE FROM todo_share; UPDATE list SET revision=revision+1 WHERE id=1');
        await poll(page);
        await page.waitForFunction(() => document.querySelectorAll('#todoList > li.todoItem').length === 0);
        assert.deepEqual(await tabIds(page), ['2', 'shared']);
        await page.click('#lists .listTab[data-list-id="2"]');
        await page.waitForFunction(() => document.querySelector('#todo21'));
        assert.deepEqual(await tabIds(page), ['2']);
        assert.deepEqual(page.errors, []);
    });
});
