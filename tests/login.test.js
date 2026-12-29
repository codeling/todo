const test = require('node:test');
const assert = require('node:assert/strict');
const { BASE, OIDC, USERS, sql, sqlRows, resetDb, oidcControl, login, session, post, get } = require('./lib');

// The login with OpenID Connect (login.php, oidc-callback.php, logout.php) against the provider of the tests
// (tests/oidc-mock.js), whose answers are changed for the failures. The configuration of the tests allows the
// group "todo-users" only and makes the group "admins" administrators (see tests/README.md).

test.beforeEach(async () => {
    resetDb();
    await oidcControl({ reset: true });
});
test.after(async () => {
    await oidcControl({ reset: true });
});

function cookieOf(res, cookie = null) {
    const set = res.headers.getSetCookie().find((c) => c.startsWith('todo_session='));
    return set ? set.split(';')[0] : cookie;
}

// login.php and the provider: the session cookie of the pending login and the address the provider sends the
// browser back to (oidc-callback.php with code and state)
async function begin(user = 'alice', query = '') {
    const res = await fetch(BASE + '/login.php?login_hint=' + user + query, { redirect: 'manual' });
    assert.equal(res.status, 302, 'login.php');
    const authorize = res.headers.get('location');
    const provider = await fetch(authorize, { redirect: 'manual' });
    assert.equal(provider.status, 302, 'provider');
    return { cookie: cookieOf(res), callback: provider.headers.get('location'), authorize };
}

async function callback(url, cookie) {
    const res = await fetch(url, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    return { status: res.status, location: res.headers.get('location'), text: await res.text(), cookie: cookieOf(res, cookie), res };
}

// whether the cookie is a login (a page is shown, not sent to login.php)
async function loggedIn(cookie) {
    const res = await fetch(BASE + '/index.php', { redirect: 'manual', headers: { Cookie: cookie } });
    return res.status === 200;
}

// a login which the application refuses after the answer of the provider: the page of the refusal, no login
async function refused(user, status, message) {
    const { cookie, callback: url } = await begin(user);
    const answer = await callback(url, cookie);
    assert.equal(answer.status, status, answer.text);
    assert.match(answer.text, message);
    assert.equal(await loggedIn(answer.cookie), false);
    return answer;
}

test('a login creates a session of the user and returns to the start page', async () => {
    const { cookie, callback: url } = await begin('alice');
    const answer = await callback(url, cookie);
    assert.equal(answer.status, 302, answer.text);
    assert.equal(answer.location, '/');
    // a new session ID after the login (session fixation)
    assert.notEqual(answer.cookie, cookie);
    assert.equal(await loggedIn(cookie), false);
    assert.equal(await loggedIn(answer.cookie), true);
    const set = answer.res.headers.getSetCookie().find((c) => c.startsWith('todo_session='));
    assert.match(set, /; HttpOnly/i);
    assert.match(set, /; SameSite=Lax/i);
    assert.match(set, /; Max-Age=604800/i);
    // the page shows who is logged in and starts with the user's first list
    const html = await (await fetch(BASE + '/index.php', { headers: { Cookie: answer.cookie } })).text();
    assert.match(html, /Logged in as <span id="currentUserName">Alice<\/span>/);
    assert.match(html, /name="todo-start-list" content="0"/);
});

test('the login updates name, e-mail, groups and the administrator flag', async () => {
    sql("UPDATE users SET name='Old', email='old@example.org' WHERE id=1");
    await oidcControl({ claims: { alice: { name: 'Alice A.' } } });
    await session('alice');
    await session('bob');
    assert.deepEqual(sqlRows("SELECT id, name, email, email_verified, is_admin, last_login_at IS NOT NULL FROM users WHERE id<3 ORDER BY id"),
        [['1', 'Alice A.', 'alice@example.org', '1', '1', '1'], ['2', 'Bob', 'bob@example.org', '1', '0', '1']]);
    const groups = () => sqlRows("SELECT u.user_id, g.name FROM oidc_group_members u JOIN oidc_groups g ON g.id=u.group_id ORDER BY u.user_id, g.name");
    assert.deepEqual(groups(), [['1', 'admins'], ['1', 'todo-users'], ['2', 'todo-users']]);
    // the groups of the last login count: alice is no administrator any more
    await oidcControl({ claims: { alice: { groups: ['todo-users', 'other'] } } });
    await session('alice');
    assert.deepEqual(groups(), [['1', 'other'], ['1', 'todo-users'], ['2', 'todo-users']]);
    assert.deepEqual(sqlRows("SELECT is_admin FROM users WHERE id=1"), [['0']]);
});

test('the first login of a new user creates the user with a list', async () => {
    const sess = await session('dave');
    const [[id]] = sqlRows("SELECT id FROM users WHERE sub='sub-dave'");
    assert.deepEqual(sqlRows(`SELECT iss, email, name FROM users WHERE id=${id}`), [[OIDC, 'dave@example.org', 'Dave']]);
    assert.deepEqual(sqlRows(`SELECT name FROM list WHERE user_id=${id}`), [['Default']]);
    // the new user sees only that list
    const lists = await get('query-lists.php', sess);
    assert.deepEqual(lists.json.map((l) => l.name), ['Default']);
    // a second login neither creates the user nor the list again
    await session('dave');
    assert.deepEqual(sqlRows("SELECT COUNT(*) FROM users WHERE sub='sub-dave'"), [['1']]);
    assert.deepEqual(sqlRows(`SELECT COUNT(*) FROM list WHERE user_id=${id}`), [['1']]);
});

test('a user created with the e-mail address only is bound at the first login with that verified address', async () => {
    await session('carol');
    assert.deepEqual(sqlRows("SELECT iss, sub, name FROM users WHERE id=3"), [[OIDC, 'sub-carol', 'Carol']]);
    assert.deepEqual(sqlRows("SELECT COUNT(*) FROM users"), [['3']]);
});

test('an e-mail address which is not verified binds no user', async () => {
    await oidcControl({ claims: { carol: { email_verified: false } } });
    await session('carol');
    assert.deepEqual(sqlRows("SELECT iss, sub FROM users WHERE id=3"), [[null, null]]);
    assert.deepEqual(sqlRows("SELECT id FROM users WHERE sub='sub-carol'").length, 1);
    assert.deepEqual(sqlRows("SELECT COUNT(*) FROM users"), [['4']]);
});

test('the login returns to the page the user asked for, but only to a page of the application', async () => {
    for (const [ret, expected] of [
        ['/statistics.php', '/statistics.php'],
        ['/index.php?list=1#x', '/index.php?list=1#x'],
        ['https://evil.example/', '/'],
        ['//evil.example/', '/'],
        ['/\\evil.example', '/'],
        ['statistics.php', '/'],
        ['/x\r\nSet-Cookie: a=b', '/'],
    ]) {
        const { cookie, callback: url } = await begin('alice', '&return=' + encodeURIComponent(ret));
        const answer = await callback(url, cookie);
        assert.equal(answer.status, 302, ret);
        assert.equal(answer.location, expected, ret);
    }
    // logged in already: login.php goes straight back
    const sess = await session('alice');
    const res = await fetch(BASE + '/login.php?return=%2Fstatistics.php', { redirect: 'manual', headers: { Cookie: sess.cookie } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/statistics.php');
});

test('the answer of the provider must belong to the login started in this browser', async () => {
    const { cookie, callback: url } = await begin('alice');
    // another state
    const tampered = new URL(url);
    tampered.searchParams.set('state', 'x' + tampered.searchParams.get('state'));
    let answer = await callback(tampered.href, cookie);
    assert.equal(answer.status, 400);
    assert.match(answer.text, /The login could not be completed/);
    // the pending login is gone after one try, so the right answer does not log in either
    answer = await callback(url, cookie);
    assert.equal(answer.status, 400);
    // another browser (no session cookie, or the one of another pending login)
    const first = await begin('alice');
    const second = await begin('bob');
    answer = await callback(first.callback, null);
    assert.equal(answer.status, 400);
    answer = await callback(first.callback, second.cookie);
    assert.equal(answer.status, 400);
    // the issuer of the answer (RFC 9207) must be the provider
    const third = await begin('alice');
    const otherIssuer = new URL(third.callback);
    otherIssuer.searchParams.set('iss', 'https://evil.example');
    answer = await callback(otherIssuer.href, third.cookie);
    assert.equal(answer.status, 400);
});

test('an answer of the provider is used once', async () => {
    const { cookie, callback: url } = await begin('alice');
    const answer = await callback(url, cookie);
    assert.equal(answer.status, 302);
    // the same answer again, in the session of the login: no pending login any more
    const again = await callback(url, answer.cookie);
    assert.equal(again.status, 400);
});

test('ID tokens which are not valid are refused', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const change of [
        { badSignature: true },
        { idToken: { nonce: 'wrong' } },
        { idToken: { aud: 'other-client' } },
        { idToken: { iss: 'https://evil.example' } },
        { idToken: { exp: now - 3600, iat: now - 7200 } },
        { idToken: { iat: now + 3600 } },
        { idToken: { sub: '' } },
    ]) {
        await oidcControl({ reset: true, ...change });
        const answer = await refused('alice', 400, /The login could not be completed/);
        assert.match(answer.text, /href="\/login\.php\?return=%2F"/, JSON.stringify(change));
    }
    assert.deepEqual(sqlRows("SELECT COUNT(*) FROM users WHERE last_login_at IS NOT NULL"), [['0']]);
});

test('ID tokens are accepted only in the algorithms of $oidc_algorithms', async () => {
    // (tests/config.test.php: RS256 and ES384; the mock has a key of each and of EdDSA)
    await oidcControl({ reset: true, alg: 'ES384' });
    const { cookie, callback: url } = await begin('alice');
    const answer = await callback(url, cookie);
    assert.equal(answer.status, 302, answer.text);
    assert.equal(await loggedIn(answer.cookie), true);
    // with a key of the provider and a valid signature, but EdDSA
    await oidcControl({ reset: true, alg: 'EdDSA' });
    await refused('bob', 400, /The login could not be completed/);
    await oidcControl({ reset: true, alg: 'ES384', badSignature: true });
    await refused('bob', 400, /The login could not be completed/);
    await oidcControl({ reset: true });
});

test('a login which the provider refuses', async () => {
    await oidcControl({ error: 'access_denied' });
    await refused('alice', 403, /did not log you in/);
});

test('users outside the allowed groups are refused, and can log in with another account', async () => {
    await oidcControl({ claims: { bob: { groups: ['other'] } } });
    const answer = await refused('bob', 403, /may not use this application/);
    assert.match(answer.text, /href="\/logout\.php\?provider=1"/);
    // the link ends the session at the provider
    const res = await fetch(BASE + '/logout.php?provider=1', { redirect: 'manual' });
    assert.equal(res.status, 302);
    const url = new URL(res.headers.get('location'));
    assert.equal(url.origin + url.pathname, OIDC + '/logout');
    assert.equal(url.searchParams.get('post_logout_redirect_uri'), BASE + '/logged-out.php');
    // (a user who is not allowed is not created)
    await oidcControl({ claims: { dave: { groups: [] } } });
    await refused('dave', 403, /may not use this application/);
    assert.deepEqual(sqlRows("SELECT COUNT(*) FROM users WHERE sub='sub-dave'"), [['0']]);
});

test('a disabled user cannot log in, and an existing login of the user ends', async () => {
    const sess = await session('bob');
    assert.equal((await get('query-lists.php', sess)).status, 200);
    sql("UPDATE users SET disabled=1 WHERE id=2");
    await refused('bob', 403, /disabled/);
    const res = await get('query-lists.php', sess);
    assert.equal(res.status, 401);
    assert.equal(res.json.login, '/login.php');
    // and stays ended when the user is enabled again
    sql("UPDATE users SET disabled=0 WHERE id=2");
    assert.equal((await get('query-lists.php', sess)).status, 401);
});

test('a login of a user who was deleted ends', async () => {
    const sess = await session('dave');
    sql("DELETE FROM list WHERE user_id=(SELECT id FROM users WHERE sub='sub-dave'); DELETE FROM users WHERE sub='sub-dave'");
    assert.equal((await get('query-lists.php', sess)).status, 401);
    const page = await fetch(BASE + '/index.php', { redirect: 'manual', headers: { Cookie: sess.cookie } });
    assert.equal(page.status, 302);
});

test('the logout ends the session here and at the provider', async () => {
    const sess = await session('alice');
    // the token of the page is needed (a page of another site could post this form)
    let res = await post('../logout.php', {}, sess, 'wrong');
    assert.equal(res.status, 403);
    assert.equal(await loggedIn(sess.cookie), true);
    res = await post('../logout.php', {}, sess);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    assert.equal(await loggedIn(sess.cookie), false);
    const url = new URL(res.json.redirect);
    assert.equal(url.origin + url.pathname, OIDC + '/logout');
    assert.equal(url.searchParams.get('post_logout_redirect_uri'), BASE + '/logged-out.php');
    assert.match(url.searchParams.get('id_token_hint'), /^[\w-]+\.[\w-]+\.[\w-]+$/);
    // the provider sends the browser to logged-out.php
    const provider = await fetch(url, { redirect: 'manual' });
    assert.equal(provider.status, 302);
    assert.equal(provider.headers.get('location'), BASE + '/logged-out.php');
    const { lastLogout } = await (await fetch(OIDC + '/control')).json();
    assert.equal(lastLogout.id_token_hint, url.searchParams.get('id_token_hint'));
    const page = await fetch(BASE + '/logged-out.php');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /You have logged out/);
    // a second logout (e.g. in another tab) still sends the browser to the provider, without the token
    res = await post('../logout.php', {}, sess);
    assert.equal(res.status, 200);
    assert.equal(new URL(res.json.redirect).searchParams.get('id_token_hint'), null);
    // the endpoints refuse the old session
    assert.equal((await get('query-lists.php', sess)).status, 401);
});

test('the logout is a POST', async () => {
    const sess = await session('alice');
    const res = await fetch(BASE + '/logout.php', { headers: { Cookie: sess.cookie } });
    assert.equal(res.status, 405);
    assert.equal(await loggedIn(sess.cookie), true);
});

test('two users have separate sessions', async () => {
    const alice = await session('alice');
    const bob = await session('bob');
    assert.deepEqual((await get('query-lists.php', alice)).json.map((l) => l.id), [0, 1]);
    assert.deepEqual((await get('query-lists.php', bob)).json.map((l) => l.id), [USERS.bob]);
});

test('login() of tests/lib.js works for the other test files', async () => {
    const sess = await login('alice');
    assert.equal(sess.callback.status, 302);
    assert.match(sess.token, /^[0-9a-f]{32,}$/);
});
