const test = require('node:test');
const assert = require('node:assert/strict');
const { BASE, USERS, sql, sqlRows, resetDb, session, authFetch, post, get, assertOk, createdId } = require('./lib');

// The members of a shared list see each other's changes (MULTIUSER-PLAN.md, stage 3): every change of the entries
// of a list counts up list.revision, query-lists.php shows it, query-todos.php sends the one of the entries it
// returns (X-Todo-List-Revision), and the page loads the entries again when they differ (js/load.js, poll()).
// alice (1) owns lists 0 and 1, bob (2) list 2 (tests/lib.js).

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

const revisions = () => Object.fromEntries(sqlRows('SELECT id, revision FROM list ORDER BY id').map(([id, r]) => [id, Number(r)]));

test('every change of the entries of a list counts up its revision, and only of the lists it changes', async () => {
    sql("INSERT INTO todo (id, creationDate, description, startDate, completed, completionDate, deleted, recurrenceMode, list_id) VALUES " +
        "(11, UTC_TIMESTAMP(), 'a', UTC_DATE(), 0, NULL, 0, 0, 1), (12, UTC_TIMESTAMP(), 'b', UTC_DATE(), 1, UTC_TIMESTAMP(), 0, 2, 1), " +
        "(13, UTC_TIMESTAMP(), 'c', UTC_DATE(), 0, NULL, 0, 0, 0), (14, UTC_TIMESTAMP(), 'd', UTC_DATE(), 0, NULL, 0, 0, 1); " +
        "INSERT INTO tags (id, user_id, name) VALUES (1, 1, 'work'), (2, 1, 'home'), (3, 1, 'unused'); " +
        "INSERT INTO todo_tags VALUES (11, 1), (13, 2), (14, 1)");
    const steps = [
        ['enter', () => post('enter.php', { todo: 'new', due: '', start: '', tags: '', list_id: 1 }, alice), { 0: 0, 1: 1 }],
        ['update', () => post('update.php', fields({ id: 11, version: 1, list_id: 1, tags: 'work' }), alice), { 0: 0, 1: 2 }],
        ['complete', () => post('complete.php', { id: 11, completed: 1, version: 2 }, alice), { 0: 0, 1: 3 }],
        ['trash', () => post('trash.php', { id: 11, trash: 1, version: 3 }, alice), { 0: 0, 1: 4 }],
        ['reactivate-one', () => post('reactivate-one.php', { id: 12 }, alice), { 0: 0, 1: 5 }],
        ['empty-trash', () => post('empty-trash.php', { list_id: 1 }, alice), { 0: 0, 1: 6 }],
        // (from list 0 to list 1: both)
        ['update, moved', () => post('update.php', fields({ id: 13, version: 1, list_id: 1, tags: 'home' }), alice), { 0: 1, 1: 7 }],
        // a tag counts for the lists of its entries (11 is gone with the trash, 14 has "work", 13 now "home")
        ['edit-tag, no entries', () => post('edit-tag.php', { id: 3, tag_name: 'spare' }, alice), { 0: 1, 1: 7 }],
        ['edit-tag', () => post('edit-tag.php', { id: 2, tag_name: 'house' }, alice), { 0: 1, 1: 8 }],
        ['merge-tag', () => post('merge-tag.php', { id: 1, merge_id: 2 }, alice), { 0: 1, 1: 9 }],
        ['delete-tag', () => post('delete-tag.php', { id: 2 }, alice), { 0: 1, 1: 10 }],
        ['list-move-entries', () => post('list-move-entries.php', { id: 1, target_id: 0 }, alice), { 0: 2, 1: 11 }],
        // a refused request changes nothing
        ['enter, refused', () => post('enter.php', { todo: 'x', due: '', start: '', tags: '', list_id: 1 }, bob), { 0: 2, 1: 11 }],
        ['complete, version conflict', () => post('complete.php', { id: 13, completed: 1, version: 1 }, alice), { 0: 2, 1: 11 }],
    ];
    for (const [name, request, expected] of steps) {
        const res = await request();
        assert.ok(name.match(/refused|conflict/) ? res.status >= 400 : res.status === 200, `${name}: ${res.status} ${res.text}`);
        const now = revisions();
        assert.deepEqual({ 0: now[0], 1: now[1] }, expected, name);
        assert.equal(now[2], 0, `${name}: bob's list`);
    }
    // the copy of a due recurring entry (reactivate-due.php)
    sql("INSERT INTO todo (id, creationDate, description, startDate, dueDate, completed, completionDate, " +
        "recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id) VALUES " +
        "(100, UTC_TIMESTAMP(), 'weekly', '2026-01-08', '2026-01-10', 1, '2026-01-10 10:00:00', 2, 1, 1, 2)");
    assertOk(await post('reactivate-due.php', {}, bob));
    assert.equal(revisions()[2], 1);
    assertOk(await post('reactivate-due.php', {}, bob));
    assert.equal(revisions()[2], 1, 'nothing more to copy');
});

test('query-lists shows the revisions, query-todos sends the one of its entries', async () => {
    sql('UPDATE list SET revision=7 WHERE id=1');
    assert.deepEqual((await get('query-lists.php', alice)).json.map((l) => [l.id, l.revision]), [[0, 0], [1, 7]]);
    const res = await authFetch(BASE + '/queries/query-todos.php?list_id=1', {}, alice);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-todo-list-revision'), '7');
});

test('entries entered at the same time into one list all arrive (no deadlock on the row of the list)', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        post('enter.php', { todo: 'parallel ' + i, due: '', start: '', tags: 'tag' + (i % 3), list_id: 1 }, alice)));
    results.forEach((res, i) => createdId(res, 'entry ' + i));
    assert.equal(sql('SELECT COUNT(*) FROM todo WHERE list_id=1').trim(), '10');
    assert.equal(revisions()[1], 10);
});

// ---- the pages of two members, in the browser ----

test.describe('in the browser', () => {
    const { chromium } = require('playwright');
    let browser;
    test.before(async () => {
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    });
    test.after(() => browser.close());
    test.beforeEach(() => {
        sql("INSERT INTO todo (id, creationDate, description, startDate, list_id) VALUES (11, UTC_TIMESTAMP(), 'first', UTC_DATE(), 1); " +
            `INSERT INTO list_share (list_id, user_id, role, created_at) VALUES (1, ${USERS.bob}, 2, UTC_TIMESTAMP())`);
    });

    async function openPage(user, listId) {
        const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
        const page = await context.newPage();
        page.errors = [];
        page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
        page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message));
        await page.goto(BASE + '/login.php?login_hint=' + user);
        await page.waitForFunction(() => typeof todoApp !== 'undefined' && Array.isArray(todoApp.state.lists) && Array.isArray(todoApp.state.itemList));
        await page.click(`#lists .listTab[data-list-id="${listId}"]`);
        await page.waitForFunction(() => document.querySelector('#todo11'));
        await page.waitForTimeout(300);
        return page;
    }
    const poll = (page) => page.evaluate(() => new Promise((resolve) => todoApp.poll(true).always(() => setTimeout(resolve, 500))));
    const texts = (page) => page.locator('#todoList .todoMain').allTextContents();

    test('what one member enters, the other one sees at the next look; not while a dialog is open', async () => {
        const alicePage = await openPage('alice', 1);
        const bobPage = await openPage('bob', 1);
        // bob enters on his page
        await bobPage.fill('#enter_todo', 'from bob');
        await bobPage.press('#enter_todo', 'Enter');
        await bobPage.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'from bob' && i.id > 0));
        await poll(alicePage);
        assert.deepEqual((await texts(alicePage)).sort(), ['first', 'from bob']);
        // with a dialog open, the page waits
        await alicePage.click('#open11');
        await alicePage.waitForSelector('#modify_dialog[open]');
        createdId(await post('enter.php', { todo: 'later', due: '', start: '', tags: '', list_id: 1 }, bob));
        await poll(alicePage);
        assert.equal((await texts(alicePage)).includes('later'), false);
        await alicePage.keyboard.press('Escape');
        await poll(alicePage);
        assert.equal((await texts(alicePage)).includes('later'), true);
        // nothing changed: nothing is loaded
        const loads = [];
        alicePage.on('request', (r) => { if (r.url().includes('query-todos.php')) loads.push(r.url()); });
        await poll(alicePage);
        assert.deepEqual(loads, []);
        assert.deepEqual(alicePage.errors, []);
        assert.deepEqual(bobPage.errors, []);
    });

    test('a renamed list gets its new name, a list which is no longer shared goes away', async () => {
        const bobPage = await openPage('bob', 1);
        assertOk(await post('list-rename.php', { id: 1, list_name: 'Projects' }, alice));
        await poll(bobPage);
        assert.match(await bobPage.locator('#lists .listTab[data-list-id="1"]').textContent(), /^Projects/);
        sql('DELETE FROM list_share');
        await poll(bobPage);
        await bobPage.waitForFunction(() => todoApp.state.reloadData.list_id == 2);
        assert.deepEqual(await bobPage.locator('#lists .listTab').evaluateAll((t) => t.map((e) => e.getAttribute('data-list-id'))), ['2']);
        assert.match(await bobPage.locator('#toasts').textContent(), /The list "Projects" was deleted or is no longer shared with you\./);
        assert.deepEqual(bobPage.errors, []);
    });
});
