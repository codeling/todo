const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { BASE, sql, sqlRows, resetDb, session, post, get, authFetch, assertOk, assertError, createdId } = require('./lib');

// The lists of a user: creating, renaming, ordering and deleting them (queries/list-*.php, js/lists.js).
// Lists 0 and 1 belong to alice, list 2 to bob (tests/lib.js). Needs the server and the database, see tests/README.md.

const denied = 'Access denied: this list or entry is not yours and not shared with you!';
const invalidName = 'Invalid list name (it may not be empty or longer than 255 characters)!';
const invalidParameters = 'Invalid parameters!';

let alice;
test.before(async () => {
    resetDb();
    alice = await session('alice');
});

// the lists of alice as query-lists.php answers (in the order of the tabs)
async function listsOf(sess = alice) {
    const res = await get('query-lists.php', sess);
    assert.equal(res.status, 200, res.text);
    return res.json.map((l) => [String(l.id), l.name]);
}

// entries of list 1: open, completed, in the trash, and a recurring one which was copied; with tags
function seedList1() {
    sql("INSERT INTO todo (id, creationDate, startDate, description, list_id, completed, completionDate, deleted, recurrenceMode) VALUES " +
        "(11, UTC_TIMESTAMP(), UTC_DATE(), 'open', 1, 0, NULL, 0, 0), (12, UTC_TIMESTAMP(), UTC_DATE(), 'done', 1, 1, UTC_TIMESTAMP(), 0, 1), " +
        "(13, UTC_TIMESTAMP(), UTC_DATE(), 'trashed', 1, 0, NULL, 1, 0), (14, UTC_TIMESTAMP(), UTC_DATE(), 'in main', 0, 0, NULL, 0, 0); " +
        "INSERT INTO tags (id, user_id, name) VALUES (1, 1, 'work'); INSERT INTO todo_tags VALUES (11, 1), (12, 1), (14, 1); " +
        "INSERT INTO recurringCopied VALUES (12, UTC_TIMESTAMP())");
}

test.describe('endpoints', () => {
    test.beforeEach(resetDb);

    test('a new list is the last one of the user, with the name as typed (without spaces around it)', async () => {
        const res = await post('list-create.php', { list_name: '  Groceries & <b>more</b> ' }, alice);
        const id = createdId(res);
        assert.deepEqual(sqlRows(`SELECT name, user_id, position FROM list WHERE id=${id}`), [['Groceries & <b>more</b>', '1', '1']]);
        assert.deepEqual(await listsOf(), [['0', 'Main'], ['1', 'Work'], [String(id), 'Groceries & <b>more</b>']]);
        // another one comes after it
        const next = createdId(await post('list-create.php', { list_name: 'Next' }, alice));
        assert.equal(sql(`SELECT position FROM list WHERE id=${next}`).trim(), '2');
        // bob's lists are not changed, and he does not see the new ones
        assert.deepEqual(await listsOf(await session('bob')), [['2', 'Other']]);
    });

    test('the name of a list may not be empty or longer than 255 characters', async () => {
        for (const name of [undefined, '', '   ', 'x'.repeat(256), '🎂'.repeat(256)]) {
            const params = name === undefined ? {} : { list_name: name };
            assertError(await post('list-create.php', params, alice), 422, invalidName, JSON.stringify(name));
            assertError(await post('list-rename.php', { id: 1, ...params }, alice), 422, invalidName, JSON.stringify(name));
        }
        createdId(await post('list-create.php', { list_name: '🎂'.repeat(255) }, alice));
        assertOk(await post('list-rename.php', { id: 1, list_name: 'x'.repeat(255) }, alice));
        assert.equal(sql('SELECT COUNT(*) FROM list').trim(), '4');
    });

    test('a user has at most 100 lists, also when they are created at the same time', async () => {
        const values = [...Array(95).keys()].map((i) => `('list ${i}', 1, 0)`).join(', ');
        sql(`INSERT INTO list (name, user_id, position) VALUES ${values}`);
        const results = await Promise.all([...Array(6).keys()].map((i) => post('list-create.php', { list_name: 'new ' + i }, alice)));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 409, 409, 409]);
        for (const res of results.filter((r) => r.status === 409)) {
            assertError(res, 409, 'You cannot have more than 100 lists!');
        }
        assert.equal(sql('SELECT COUNT(*) FROM list WHERE user_id=1').trim(), '100');
        // bob may still create his
        createdId(await post('list-create.php', { list_name: 'mine' }, await session('bob')));
    });

    test('a list is renamed by its owner only', async () => {
        assertOk(await post('list-rename.php', { id: 1, list_name: ' Office ' }, alice));
        assertOk(await post('list-rename.php', { id: 1, list_name: 'Office' }, alice), {}, 'the same name again');
        assert.deepEqual(await listsOf(), [['0', 'Main'], ['1', 'Office']]);
        assertError(await post('list-rename.php', { id: 2, list_name: 'mine' }, alice), 403, denied);
        assertError(await post('list-rename.php', { id: 99, list_name: 'gone' }, alice), 403, denied);
        assert.equal(sql('SELECT name FROM list WHERE id=2').trim(), 'Other');
    });

    test('the dialog gets the number of entries of a list: all of them, and the open ones', async () => {
        seedList1();
        const res = await get('query-list-info.php?list_id=1', alice);
        assert.equal(res.status, 200, res.text);
        assert.match(res.type, /^application\/json/);
        assert.deepEqual(res.json, { entries: 3, open: 1 });
        assert.deepEqual((await get('query-list-info.php?list_id=0', alice)).json, { entries: 1, open: 1 });
        sql("INSERT INTO list (id, name, user_id) VALUES (5, 'empty', 1)");
        assert.deepEqual((await get('query-list-info.php?list_id=5', alice)).json, { entries: 0, open: 0 });
        assertError(await get('query-list-info.php?list_id=2', alice), 403, denied);
    });

    test('a list is deleted with all its entries, if the request names their number', async () => {
        seedList1();
        // the number the user agreed to is not the one of the list: nothing is deleted
        for (const entries of ['2', '4', '0']) {
            assertError(await post('list-delete.php', { id: 1, entries }, alice), 409,
                'The list has changed meanwhile: open the dialog again and check what would be deleted.', entries);
        }
        for (const entries of [undefined, '', 'all', '-3', '3.0']) {
            const params = entries === undefined ? { id: 1 } : { id: 1, entries };
            assertError(await post('list-delete.php', params, alice), 422, invalidParameters, String(entries));
        }
        assert.equal(sql('SELECT COUNT(*) FROM todo').trim(), '4');
        assertOk(await post('list-delete.php', { id: 1, entries: 3 }, alice), { deleted: 3 });
        assert.deepEqual(await listsOf(), [['0', 'Main']]);
        // the entries, their tags and their recurrence records went with it; the tag stays (it is the user's)
        assert.deepEqual(sqlRows('SELECT id FROM todo'), [['14']]);
        assert.deepEqual(sqlRows('SELECT todo_id, tag_id FROM todo_tags'), [['14', '1']]);
        assert.equal(sql('SELECT COUNT(*) FROM recurringCopied').trim(), '0');
        assert.deepEqual(sqlRows('SELECT id, name FROM tags'), [['1', 'work']]);
    });

    test('the last list of a user, and lists of others, are not deleted', async () => {
        assertError(await post('list-delete.php', { id: 2, entries: 0 }, alice), 403, denied);
        assertOk(await post('list-delete.php', { id: 1, entries: 0 }, alice), { deleted: 0 });
        assertError(await post('list-delete.php', { id: 0, entries: 0 }, alice), 409, 'Your last list cannot be deleted!');
        assertError(await post('list-delete.php', { id: 2, entries: 0 }, await session('bob')), 409, 'Your last list cannot be deleted!');
        assert.deepEqual(sqlRows('SELECT id FROM list ORDER BY id'), [['0'], ['2']]);
    });

    test('an entry which is entered while its list is deleted is counted, or refused', async () => {
        // (the entry either is committed before the deletion locks the lists, then the number is wrong and nothing is
        // deleted, or it waits for the lock and finds its list gone)
        const [deleted, entered] = await Promise.all([
            post('list-delete.php', { id: 1, entries: 0 }, alice),
            post('enter.php', { todo: 'late', due: '', start: '', tags: '', list_id: 1 }, alice),
        ]);
        if (deleted.status === 200) {
            assert.notEqual(entered.status, 200, entered.text);
            assert.equal(sql('SELECT COUNT(*) FROM list WHERE id=1').trim(), '0');
        } else {
            assert.equal(deleted.status, 409, deleted.text);
            createdId(entered);
        }
        assert.equal(sql('SELECT COUNT(*) FROM todo t LEFT JOIN list l ON t.list_id=l.id WHERE l.id IS NULL').trim(), '0');
    });

    test('all entries of a list are moved to another one, with their tags and a new version; the list stays', async () => {
        seedList1();
        const before = sqlRows('SELECT id, version FROM todo WHERE list_id=1 ORDER BY id');
        assertOk(await post('list-move-entries.php', { id: 1, target_id: 0, delete: 0 }, alice), { moved: 3, deleted: false });
        assert.deepEqual(sqlRows('SELECT id, list_id, completed, deleted FROM todo ORDER BY id'),
            [['11', '0', '0', '0'], ['12', '0', '1', '0'], ['13', '0', '0', '1'], ['14', '0', '0', '0']]);
        assert.deepEqual(sqlRows('SELECT id, version FROM todo WHERE id IN (11, 12, 13) ORDER BY id'),
            before.map(([id, version]) => [id, String(Number(version) + 1)]));
        assert.deepEqual(sqlRows('SELECT todo_id, tag_id FROM todo_tags ORDER BY 1'), [['11', '1'], ['12', '1'], ['14', '1']]);
        assert.deepEqual(sqlRows('SELECT todo_id FROM recurringCopied'), [['12']]);
        assert.deepEqual(await listsOf(), [['0', 'Main'], ['1', 'Work']]);
        assert.deepEqual((await get('query-list-info.php?list_id=0', alice)).json, { entries: 4, open: 2 });
        // an empty list: nothing to move
        assertOk(await post('list-move-entries.php', { id: 1, target_id: 0 }, alice), { moved: 0, deleted: false });
        // an entry which a page still shows in the old list cannot be saved there (it has a new version)
        assertError(await post('update.php', { id: 11, version: before[0][1], todo: 'x', due: '', start: '', effort: 1, notes: '',
            tags: '', recurrenceMode: 0, recurrenceInterval: 1, recurrenceAnchor: 0, list_id: 1 }, alice), 409, /./);
        assert.equal(sql('SELECT list_id FROM todo WHERE id=11').trim(), '0');
    });

    test('moving all entries and then deleting the list makes two lists one', async () => {
        seedList1();
        assertOk(await post('list-move-entries.php', { id: 0, target_id: 1, delete: 1 }, alice), { moved: 1, deleted: true });
        assert.deepEqual(await listsOf(), [['1', 'Work']]);
        assert.deepEqual(sqlRows('SELECT id, list_id FROM todo ORDER BY id'), [['11', '1'], ['12', '1'], ['13', '1'], ['14', '1']]);
        assert.deepEqual(sqlRows('SELECT todo_id, tag_id FROM todo_tags ORDER BY 1'), [['11', '1'], ['12', '1'], ['14', '1']]);
        assert.deepEqual((await get('query-tags.php?list_id=1', alice)).json.map((t) => [t.name, t.tagCount]), [['work', 3]]);
    });

    test('entries are moved between lists of the user only, and not to their own list', async () => {
        seedList1();
        const bobsEntry = createdId(await post('enter.php', { todo: 'of bob', due: '', start: '', tags: '', list_id: 2 }, await session('bob')));
        assertError(await post('list-move-entries.php', { id: 1, target_id: 2, delete: 1 }, alice), 403, denied, 'to bob');
        assertError(await post('list-move-entries.php', { id: 2, target_id: 1 }, alice), 403, denied, 'from bob');
        assertError(await post('list-move-entries.php', { id: 1, target_id: 99 }, alice), 403, denied, 'to an unknown list');
        assertError(await post('list-move-entries.php', { id: 1, target_id: 1, delete: 1 }, alice), 422,
            'The entries cannot be moved to their own list!');
        for (const del of ['yes', '2', 'true']) {
            assertError(await post('list-move-entries.php', { id: 1, target_id: 0, delete: del }, alice), 422, invalidParameters, del);
        }
        assert.deepEqual(sqlRows('SELECT id, list_id FROM todo ORDER BY id'),
            [['11', '1'], ['12', '1'], ['13', '1'], ['14', '0'], [String(bobsEntry), '2']]);
        assert.deepEqual(sqlRows('SELECT id FROM list ORDER BY id'), [['0'], ['1'], ['2']]);
    });

    test('the order of the lists: the request names all lists of the user, the page starts with the first one', async () => {
        const third = createdId(await post('list-create.php', { list_name: 'Third' }, alice));
        assertOk(await post('list-order.php', { ids: `${third},1,0` }, alice));
        assert.deepEqual(await listsOf(), [[String(third), 'Third'], ['1', 'Work'], ['0', 'Main']]);
        const page = await (await authFetch(BASE + '/index.php', {}, alice)).text();
        assert.match(page, new RegExp(`<meta name="todo-start-list" content="${third}">`));
        // a new list is still the last one
        const fourth = createdId(await post('list-create.php', { list_name: 'Fourth' }, alice));
        assert.equal((await listsOf()).at(-1)[0], String(fourth));

        // not all lists, a list of another user, or an unknown one: the lists were changed meanwhile
        const changed = 'The lists have changed meanwhile: load the page again.';
        for (const ids of ['1,0', `${third},1,0,${fourth},2`, `${third},1,0,99`, `${third},1,2,${fourth}`]) {
            assertError(await post('list-order.php', { ids }, alice), 409, changed, ids);
        }
        for (const ids of ['', '1,,0', `1,1,0,${third}`, 'a,b', '1;0', ' 1,0']) {
            assertError(await post('list-order.php', { ids }, alice), 422, invalidParameters, ids);
        }
        assert.deepEqual((await listsOf()).map((l) => l[0]), [String(third), '1', '0', String(fourth)]);
        assert.equal(sql('SELECT position FROM list WHERE id=2').trim(), '0');
    });
});

// ---- the dialog in the browser ----

let browser;
test.describe('dialog', () => {
    test.before(async () => {
        browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    });
    test.after(() => browser.close());
    test.beforeEach(() => {
        resetDb();
        seedList1();
    });

    async function openPage(answerConfirm = true) {
        const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
        const page = await context.newPage();
        page.errors = [];
        page.confirms = [];
        page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
        page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message));
        page.on('dialog', (d) => { page.confirms.push(d.message()); return answerConfirm ? d.accept() : d.dismiss(); });
        await page.addInitScript(() => document.addEventListener('securitypolicyviolation',
            (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI)));
        await page.goto(BASE + '/index.php');
        await page.waitForFunction(() => typeof todoApp !== 'undefined' && Array.isArray(todoApp.state.itemList));
        await page.waitForSelector('#todoList > li');
        await page.waitForTimeout(200);
        return page;
    }
    const tabs = (page) => page.locator('#lists .listTab').evaluateAll((t) => t.map((e) => [e.textContent, e.getAttribute('aria-current')]));
    async function menu(page, item) {
        await page.click('#menu_button');
        await page.waitForSelector('#main_menu:popover-open');
        await page.click(item);
    }
    async function openEditDialog(page) {
        await menu(page, '#editList');
        await page.waitForSelector('#list_dialog[open]');
        // (the number of entries is loaded when the dialog opens)
        await page.waitForFunction(() => document.querySelector('#list_entries').value !== '…');
    }

    test('a new list: the button after the tabs, a name, Enter; the new list is shown and gets the entries', async () => {
        const page = await openPage();
        assert.equal(await page.locator('#newListTab').getAttribute('aria-label'), 'New list');
        await page.click('#newListTab');
        await page.waitForSelector('#list_dialog[open]');
        assert.equal(await page.locator('#list_dialog_title').textContent(), 'New list');
        // only the name, which has the focus
        assert.equal(await page.evaluate(() => document.activeElement.id), 'list_name');
        for (const id of ['#list_entries', '#list_move_earlier', '#list_delete']) {
            assert.equal(await page.locator(id).isVisible(), false, id);
        }
        await page.keyboard.type('Groceries');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#list_dialog').open);
        await page.waitForFunction(() => [...document.querySelectorAll('#lists .listTab')].some((t) => t.textContent === 'Groceries'));
        assert.deepEqual(await tabs(page), [['Main', 'false'], ['Work', 'false'], ['Groceries', 'true']]);
        const id = sql("SELECT id FROM list WHERE name='Groceries'").trim();
        assert.equal(await page.evaluate(() => String(todoApp.state.reloadData.list_id)), id);
        await page.waitForFunction(() => todoApp.state.itemList.length === 0);
        // an entry goes into the new list
        await page.fill('#enter_todo', 'milk');
        await page.press('#enter_todo', 'Enter');
        await page.waitForSelector('#todoList > li');
        assert.deepEqual(sqlRows("SELECT list_id FROM todo WHERE description='milk'"), [[id]]);

        // the menu opens the same dialog, and an empty name is refused with a message
        await menu(page, '#newList');
        await page.waitForSelector('#list_dialog[open]');
        assert.equal(await page.inputValue('#list_name'), '');
        await page.click('#list_save');
        await page.waitForSelector('#list_dialog .toast', { state: 'attached' });
        assert.equal(await page.locator('#list_dialog').evaluate((d) => d.open), true);
        assert.equal(sql('SELECT COUNT(*) FROM list WHERE user_id=1').trim(), '3');
        // (the browser logs the refused request)
        assert.deepEqual(page.errors, ['Failed to load resource: the server responded with a status of 422 (Unknown Status Code)']);
        await page.context().close();
    });

    test('editing the shown list: its name, its number of entries, and its place among the tabs', async () => {
        const page = await openPage();
        await page.click('#lists .listTab:has-text("Work")');
        await page.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'open'));
        await openEditDialog(page);
        assert.equal(await page.locator('#list_dialog_title').textContent(), 'Edit list');
        assert.equal(await page.inputValue('#list_name'), 'Work');
        assert.equal(await page.inputValue('#list_entries'), '3 in total, 1 open');
        // Work is the last tab: it can only move left
        assert.equal(await page.locator('#list_move_later').isDisabled(), true);
        await page.click('#list_move_earlier');
        await page.waitForFunction(() => document.querySelector('#lists .listTab').textContent === 'Work');
        assert.deepEqual(await tabs(page), [['Work', 'true'], ['Main', 'false']]);
        assert.equal(await page.locator('#list_move_earlier').isDisabled(), true);
        assert.equal(await page.locator('#list_move_later').isDisabled(), false);
        // the order is saved at once
        for (let i = 0; i < 20 && sql('SELECT id FROM list WHERE user_id=1 ORDER BY position, id LIMIT 1').trim() !== '1'; ++i) {
            await page.waitForTimeout(100);
        }
        assert.deepEqual(sqlRows('SELECT id, position FROM list WHERE user_id=1 ORDER BY id'), [['0', '1'], ['1', '0']]);

        await page.fill('#list_name', 'Office');
        await page.click('#list_save');
        await page.waitForFunction(() => !document.querySelector('#list_dialog').open);
        await page.waitForFunction(() => document.querySelector('#lists .listTab').textContent === 'Office');
        assert.deepEqual(await tabs(page), [['Office', 'true'], ['Main', 'false']]);
        assert.equal(sql('SELECT name FROM list WHERE id=1').trim(), 'Office');

        // a new page starts with the first tab
        await page.reload();
        await page.waitForFunction(() => Array.isArray(todoApp.state.lists));
        assert.deepEqual(await tabs(page), [['Office', 'true'], ['Main', 'false']]);
        assert.deepEqual(page.errors, []);
        await page.context().close();
    });

    test('deleting the shown list asks with the number of entries, then shows the first list', async () => {
        const page = await openPage(false);
        await page.click('#lists .listTab:has-text("Work")');
        await page.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'open'));
        await openEditDialog(page);
        // dismissed: nothing happens
        await page.click('#list_delete');
        assert.deepEqual(page.confirms, ['Delete the list "Work" and its entries (3 in total: open, completed and in the trash)? This cannot be undone.']);
        assert.equal(sql('SELECT COUNT(*) FROM list WHERE id=1').trim(), '1');
        await page.context().close();

        const accepting = await openPage(true);
        await accepting.click('#lists .listTab:has-text("Work")');
        await accepting.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'open'));
        await openEditDialog(accepting);
        await accepting.click('#list_delete');
        await accepting.waitForFunction(() => !document.querySelector('#list_dialog').open);
        await accepting.waitForFunction(() => document.querySelectorAll('#lists .listTab').length === 1);
        assert.deepEqual(await tabs(accepting), [['Main', 'true']]);
        await accepting.waitForFunction(() => todoApp.state.itemList.length === 1 && todoApp.state.itemList[0].todo === 'in main');
        assert.equal(sql('SELECT COUNT(*) FROM list WHERE id=1').trim(), '0');
        assert.equal(sql('SELECT COUNT(*) FROM todo WHERE list_id=1').trim(), '0');

        // the last list cannot be deleted, nor moved
        await openEditDialog(accepting);
        assert.equal(await accepting.inputValue('#list_entries'), '1 in total, 1 open');
        for (const id of ['#list_delete', '#list_move_earlier', '#list_move_later', '#list_move_entries', '#list_move_target', '#list_move_delete']) {
            assert.equal(await accepting.locator(id).isDisabled(), true, id);
        }
        assert.equal(await accepting.locator('#list_delete').getAttribute('title'), 'Your last list cannot be deleted!');
        assert.deepEqual(accepting.errors, []);
        await accepting.context().close();
    });

    test('"Move all" moves the entries to the chosen list, and with "then delete this list" deletes the list', async () => {
        sql("INSERT INTO list (id, name, user_id, position) VALUES (5, 'Later', 1, 5)");
        const page = await openPage(true);
        await page.click('#lists .listTab:has-text("Work")');
        await page.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'open'));
        await openEditDialog(page);
        // the other lists, in the order of the tabs
        assert.deepEqual(await page.locator('#list_move_target option').allTextContents(), ['Main', 'Later']);
        assert.equal(await page.locator('#list_move_delete').isChecked(), false);
        await page.selectOption('#list_move_target', { label: 'Later' });
        await page.click('#list_move_entries');
        assert.deepEqual(page.confirms, ['Move all entries of "Work" (3 in total) to "Later"?']);
        // the list with the entries is shown, the old one stays (empty)
        await page.waitForFunction(() => !document.querySelector('#list_dialog').open);
        await page.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'open'));
        assert.deepEqual(await tabs(page), [['Main', 'false'], ['Work', 'false'], ['Later', 'true']]);
        assert.deepEqual(sqlRows('SELECT list_id, COUNT(*) FROM todo GROUP BY list_id ORDER BY 1'), [['0', '1'], ['5', '3']]);

        // back into Main, and Later is deleted
        await openEditDialog(page);
        assert.deepEqual(await page.locator('#list_move_target option').allTextContents(), ['Main', 'Work']);
        await page.selectOption('#list_move_target', { label: 'Main' });
        await page.check('#list_move_delete');
        await page.click('#list_move_entries');
        assert.equal(page.confirms[1], 'Move all entries of "Later" (3 in total) to "Main", and then delete the list "Later"?');
        await page.waitForFunction(() => document.querySelectorAll('#lists .listTab').length === 2);
        await page.waitForFunction(() => todoApp.state.itemList.some((i) => i.todo === 'open') &&
            todoApp.state.itemList.some((i) => i.todo === 'in main'));
        assert.deepEqual(await tabs(page), [['Main', 'true'], ['Work', 'false']]);
        assert.deepEqual(sqlRows('SELECT list_id, COUNT(*) FROM todo GROUP BY list_id ORDER BY 1'), [['0', '4']]);
        assert.equal(sql('SELECT COUNT(*) FROM list WHERE id=5').trim(), '0');
        assert.deepEqual(page.errors, []);
        await page.context().close();
    });

    test('deleting an empty list asks without the number of entries', async () => {
        sql("INSERT INTO list (id, name, user_id, position) VALUES (5, 'Empty', 1, 5)");
        const page = await openPage(true);
        await page.click('#lists .listTab:has-text("Empty")');
        await page.waitForFunction(() => todoApp.state.itemList.length === 0);
        await openEditDialog(page);
        assert.equal(await page.inputValue('#list_entries'), '0 in total, 0 open');
        await page.click('#list_delete');
        await page.waitForFunction(() => document.querySelectorAll('#lists .listTab').length === 2);
        assert.deepEqual(page.confirms, ['Delete the empty list "Empty"?']);
        assert.deepEqual(await tabs(page), [['Main', 'true'], ['Work', 'false']]);
        assert.deepEqual(page.errors, []);
        await page.context().close();
    });
});
