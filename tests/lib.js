// helpers for the integration tests; they need a running server and database, see tests/README.md
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const BASE = process.env.TODO_URL || 'http://127.0.0.1:8000';
// the OpenID Connect provider of the tests (tests/oidc-mock.js), the issuer in config.php of the application
const OIDC = process.env.TODO_OIDC || 'http://127.0.0.1:8001';
// command line of a MySQL/MariaDB client connected to the test database
const MYSQL = (process.env.TODO_MYSQL || 'mysql -h127.0.0.1 -uroot -proot todo').split(' ');

function sql(query) {
    return execFileSync(MYSQL[0], [...MYSQL.slice(1), '--default-character-set=utf8mb4', '--batch', '--raw', '--skip-column-names', '-e', query],
        { encoding: 'utf8' });
}

// rows as arrays of strings (NULL as null)
function sqlRows(query) {
    return sql(query).split('\n').filter((l) => l !== '')
        .map((l) => l.split('\t').map((v) => (v === 'NULL' ? null : v)));
}

// the result of a query once it is `expected`: the page shows a change at once, the server stores it a moment later
async function sqlEventually(query, expected, timeout = 5000) {
    const end = Date.now() + timeout;
    let result = sql(query).trim();
    while (result !== expected && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        result = sql(query).trim();
    }
    return result;
}

// Many tests write dates relative to today (UTC_DATE() of the database; the browser shows the dates of the machine's
// time zone) and check what the page shows a moment later: if midnight passes in between, today is another day
// (e.g. an entry completed "now" at 23:59:59 is hidden at 00:00, as only those completed today are shown). So a
// test does not start shortly before midnight, UTC or local: resetDb() waits until it has passed. A test takes a
// few seconds, far less than the margin.
const MIDNIGHT_MARGIN_MS = 60 * 1000;

function msUntilMidnight(now = new Date()) {
    const nextUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    const nextLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    return Math.min(nextUtc, nextLocal) - now.getTime();
}

function waitPastMidnight() {
    const ms = msUntilMidnight();
    if (ms < MIDNIGHT_MARGIN_MS) {
        // (resetDb() is synchronous; a second more, in case the clock of the database is a little behind)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms + 1000);
    }
}

// The users of the tests: 1 alice and 2 bob (as tests/oidc-mock.js logs them in), 3 carol (who never logged in:
// no subject, only the e-mail address, like a user created by scripts/users.php)
const USERS = { alice: 1, bob: 2, carol: 3 };

function resetDb() {
    waitPastMidnight();
    sql("SET FOREIGN_KEY_CHECKS=0; TRUNCATE recurringCopied; TRUNCATE todo_tags; TRUNCATE tags; " +
        "TRUNCATE todo; TRUNCATE todo_share; TRUNCATE todo_invite; TRUNCATE list_share; TRUNCATE list_invite; TRUNCATE list; TRUNCATE oidc_group_members; TRUNCATE oidc_groups; TRUNCATE users; SET FOREIGN_KEY_CHECKS=1; " +
        "INSERT INTO users (id, iss, sub, email, email_verified, name, created_at) VALUES " +
        `(1, '${OIDC}', 'sub-alice', 'alice@example.org', 1, 'Alice', UTC_TIMESTAMP()), ` +
        `(2, '${OIDC}', 'sub-bob', 'bob@example.org', 1, 'Bob', UTC_TIMESTAMP()), ` +
        "(3, NULL, NULL, 'carol@example.org', 0, '', UTC_TIMESTAMP()); " +
        "SET SESSION sql_mode=CONCAT(@@sql_mode, ',NO_AUTO_VALUE_ON_ZERO'); " +
        // lists 0 and 1 belong to alice (the user of the tests), list 2 to bob
        "INSERT INTO list (id, name, user_id) VALUES (0, 'Main', 1), (1, 'Work', 1), (2, 'Other', 2)");
}

// changes what the provider does at the next login (see tests/oidc-mock.js)
async function oidcControl(change) {
    const res = await fetch(OIDC + '/control', { method: 'POST', body: JSON.stringify(change) });
    assert.equal(res.status, 200);
}

// the session cookie a response sets ("todo_session=..."), or the one given
function sessionCookie(res, cookie) {
    const set = res.headers.getSetCookie().find((c) => c.startsWith('todo_session='));
    return set ? set.split(';')[0] : cookie;
}

// Logs in like a browser (login.php, the provider, oidc-callback.php; the redirects one by one, as fetch keeps no
// cookies) and returns the session cookie, the CSRF token of the page (null if the login failed) and the answer
// of oidc-callback.php
async function login(user = 'alice') {
    let res = await fetch(BASE + '/login.php?login_hint=' + encodeURIComponent(user), { redirect: 'manual' });
    let cookie = sessionCookie(res, null);
    assert.equal(res.status, 302, 'login.php');
    res = await fetch(res.headers.get('location'), { redirect: 'manual' });
    assert.equal(res.status, 302, 'provider');
    res = await fetch(res.headers.get('location'), { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    const callback = { status: res.status, location: res.headers.get('location'), text: await res.text() };
    cookie = sessionCookie(res, cookie);
    if (res.status !== 302) {
        return { cookie, token: null, callback, user };
    }
    const page = await fetch(BASE + '/index.php', { headers: { Cookie: cookie }, redirect: 'manual' });
    const token = ((await page.text()).match(/name="csrf-token" content="([0-9a-f]+)"/) || [])[1] || null;
    return { cookie, token, callback, user };
}

// logs in as the user (default: alice, the user of the tests) and returns session cookie and CSRF token
async function session(user = 'alice') {
    const sess = await login(user);
    assert.ok(sess.token, 'logged in as ' + user + ': ' + JSON.stringify(sess.callback));
    return sess;
}

// the session of alice for the requests which don't name one; kept for all tests of a file (resetDb() keeps the
// ids of the users, so the login stays valid)
let defaultSession = null;
async function defaultSess() {
    if (defaultSession === null) {
        defaultSession = await session();
    }
    return defaultSession;
}

// fetch() with the cookie of the session (the default one if none is given)
async function authFetch(url, options = {}, sess = null) {
    const s = sess || await defaultSess();
    return fetch(url, { ...options, headers: { ...(options.headers || {}), Cookie: s.cookie } });
}

// the parsed JSON of a response body, null if it is not JSON
function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch (e) {
        return null;
    }
}

// status, body (text, and json: null if it is not JSON) and content type of a response
async function answer(res) {
    const text = await res.text();
    return { status: res.status, text, json: parseJson(text), type: res.headers.get('content-type') };
}

async function post(path, params, sess, token) {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (sess) {
        headers.Cookie = sess.cookie;
        headers['X-CSRF-Token'] = token === undefined ? sess.token : token;
    }
    return answer(await fetch(BASE + '/queries/' + path, {
        method: 'POST', headers, body: new URLSearchParams(params).toString()
    }));
}

// a GET request of the user of the session (alice if none is given)
async function get(path, sess = null) {
    return answer(await authFetch(BASE + '/queries/' + path, {}, sess));
}

// asserts that an endpoint did its work: status 200 and the JSON {"ok": true, ...fields}
function assertOk(res, fields = {}, what) {
    assert.match(res.type, /^application\/json; charset=utf-8$/, what);
    assert.deepEqual({ status: res.status, json: res.json }, { status: 200, json: { ok: true, ...fields } }, what);
}

// asserts that an endpoint refused the request: the status and the JSON {"error": message}, with
// the translated message as text, or as regular expression which has to match it
function assertError(res, status, error, what) {
    assert.match(res.type, /^application\/json; charset=utf-8$/, what);
    if (error instanceof RegExp) {
        assert.equal(res.status, status, what);
        assert.deepEqual(Object.keys(res.json || {}), ['error'], what);
        assert.match(res.json.error, error, what);
    } else {
        assert.deepEqual({ status: res.status, json: res.json }, { status, json: { error } }, what);
    }
}

// the id of the entry which enter.php created (asserts that it did: 200 and {"ok": true, "id": id})
function createdId(res, what) {
    assert.match(res.type, /^application\/json; charset=utf-8$/, what);
    assert.equal(res.status, 200, what || res.text);
    assert.deepEqual(Object.keys(res.json || {}), ['ok', 'id'], what || res.text);
    assert.equal(res.json.ok, true, what);
    assert.ok(Number.isInteger(res.json.id) && res.json.id > 0, what || res.text);
    return res.json.id;
}

module.exports = { BASE, OIDC, USERS, sql, sqlRows, sqlEventually, resetDb, oidcControl, login, session, authFetch, post, get,
    answer, assertOk, assertError, createdId };
