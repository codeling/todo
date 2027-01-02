# Multi-user plan: OIDC login, sharing, activity, export/CalDAV, reminders

Status: plan only, nothing is implemented. Based on a read of `todo-core.php`, `session.php`, `queries/*.php`,
`sql/install.sql`, `scripts/migrate.php`, `js/*.js`, `webauth/`, the container files and the tests, and on a look at
comparable apps (Vikunja, Todoist, Microsoft To Do, TickTick, Donetick, tududi).

## Context

Today the app has **no accounts**: the web server's Basic auth (`REMOTE_USER`) only gates access, and every
request runs as `TodoConstants::DefaultUserID = 0` (`todoUserId()` in `todo-core.php`, marked
`TODO: get that from the current user account`). README says it plainly: *all users share all data*.
The schema is half-prepared: `list.user_id` exists and the endpoints already call `requireOwnList()`,
`requireOwnTodo()`, `requireOwnTag()` (`queries/db.php`), statistics and `reactivateDue()` already filter by
`list.user_id`. Missing: a users table, a real login, list management (there is no endpoint to create,
rename or delete a list; lists come from SQL), per-user tags (`tags.name` is globally unique), and any
notion of sharing.

Goal: real per-user data, login by **OIDC (replacing Basic auth completely)**, sharing of **lists and single
entries** with users and **OIDC groups**, an **activity log** (who changed what; no comments), then
**export/import + iCal/CalDAV** and **reminders**. Delivered in stages, each a separate PR that leaves the app
working and tested.

Decisions taken (by the owner):
1. OIDC implemented natively (auth-code flow + PKCE), Basic auth / `REMOTE_USER` removed.
2. Sharing: whole lists with roles, **plus** single entries.
3. Extra features: activity log (no comments), groups from OIDC, reminders, export + CalDAV.
   Not included: assignees, comments, read-only link shares, subtasks, search/smart views.
4. The existing data (list 0 and all other lists and tags) is handed over to one selected user by the
   migration (see 1d), not by a configuration setting or at a login.

## Research summary (what comparable apps offer)

| Feature | Seen in | Status in plan |
|---|---|---|
| Shared lists with roles (read-only / edit / admin) | Vikunja, Todoist, MS To Do, TickTick | Stage 3 |
| Teams / groups as share targets | Vikunja teams, Donetick circles (OIDC group roles) | Stage 3 (from OIDC `groups` claim) |
| Single shared tasks | (rare; Todoist only via projects) | Stage 4 |
| Activity / history | Todoist activity log, Vikunja task history | Stage 5 |
| Reminders (e-mail, push, Telegram/ntfy) | Vikunja (e-mail), MS To Do (all members notified), Donetick (push, Telegram, Pushover) | Stage 7 |
| CalDAV sync, export | Vikunja (CalDAV with token as password), Nextcloud Tasks | Stage 6 |
| OIDC / SSO with Authentik, Keycloak, Authelia | Vikunja (free self-hosted), tududi, Donetick | Stage 1 |
| Assignees, comments, link shares, subtasks, smart views | Todoist, MS To Do, Vikunja | Declined for now (could be added later on this model) |

Sources: [Vikunja features](https://vikunja.io/features), [Vikunja vs Todoist](https://dev.to/selfhostingsh/vikunja-vs-todoist-self-hosted-task-management-3lnk),
[Donetick README](https://raw.githubusercontent.com/donetick/donetick/develop/README.md),
[Donetick (ElfHosted docs)](https://docs.elfhosted.com/app/donetick/),
[What's new in Microsoft To Do](https://support.microsoft.com/en-us/todo/what-s-new-in-microsoft-to-do),
[Todoist features](https://www.todoist.com/inspiration/hidden-features-todoist),
[tududi vs Super Productivity](https://super-productivity.com/compare/tududi-vs-super-productivity/).
Most are vendor or review pages, not usage statistics: they show what is common, not what is used most.

## Progress

* Plan written (this file).
* Stage 1 is implemented as stacked pull requests, each based on the previous one:
  1. `WebAuth\Oidc` and `WebAuth\Jwt` in php-webauth (codeling/php-webauth#2), and the subtree update here.
  2. Login, user accounts, migration 018, per-user tags, `created_by` / `completed_by`, the provider of the
     tests (`tests/oidc-mock.js`), and the login, isolation and guard tests.
  3. Deployment: Basic auth removed from `.htaccess`, `nginx.conf.sample` and the container (`TODO_OIDC_...`
     replace `TODO_USER` / `TODO_PASSWORD`), README.
  4. `scripts/users.php` (user management on the command line).
* Stage 2 (list management): `queries/list-create.php`, `list-rename.php`, `list-delete.php`, `list-order.php`,
  `list-move-entries.php` and `query-list-info.php`, migration 019 (`list.position`), the dialog of a list (`js/lists.js`): the button after
  the tabs and "New list" / "Edit list" in the menu. Details:
  - Deleting a list names the number of entries the user agreed to delete (the dialog shows it); if the list has
    others by then, nothing is deleted (409). The lists of the user are locked meanwhile, so an entry entered at
    the same time is either counted or refused. The last list of a user is kept.
  - The order is a position per list; the buttons "Move left" / "Move right" save it at once (the request names
    all lists of the user, and is refused if they changed). The page starts with the first tab, a new list is
    the last one, and `scripts/users.php transfer-lists` puts the lists after those of the receiving user.
  - At most 100 lists per user; list names as typed, 1 to 255 characters (duplicates are allowed).
  - "Move all" moves every entry of a list (open, completed and in the trash) to another list of the user in one
    request, optionally deleting the emptied list in the same transaction (merging two lists). The entries keep
    their tags (same owner) and get a new version, so a page which still shows them in the old list cannot move
    them back. In stage 3, moving into a list of another owner will re-map the tags by name, like `update.php`.
* Stage 3 (sharing lists), as stacked pull requests:
  1. Backend: migration 020 (`list_share`, `list_invite`), the roles in `queries/db.php` (`listRole()`,
     `requireListRole()`, `requireTodoRole()`, `accessibleListIdsSql()`; `requireOwnList()` / `requireOwnTodo()`
     are gone), every endpoint checked against its role, `query-lists.php` with role, owner and `shared`, and the
     endpoints `list-share.php`, `list-unshare.php`, `list-leave.php`, `query-list-shares.php` (client calls in
     `js/sharing.js`). Details:
     - Roles: viewer (reads), editor (also enters, edits, completes, trashes, reactivates entries, and moves
       them in and out), manager (also renames the list, empties its trash, moves all its entries away, shares it
       and ends shares), owner (also deletes the list, or merges it into another). The highest of a user's own
       share and the shares of their groups counts. Tags stay the owner's: members' new tags are created in the
       owner's namespace, and only the owner renames, merges or deletes them. Entries moved into a list of
       another owner (`update.php`, `list-move-entries.php`) get that owner's tags of the same names.
     - One table for shares of users and groups (`user_id` or `group_id`, unique per list), rather than a
       `principal_type` column: the foreign keys delete a share with its user, group or list. Exactly one of the
       two is set, which the application ensures (MySQL allows no CHECK on columns with foreign key actions).
     - Sharing with an e-mail address finds a user only if the provider verified it (or an administrator added
       the user with it, `scripts/users.php add`); otherwise it becomes an invitation, which the next login with
       that address, verified, turns into a share (`todoAcceptInvites()`, in the transaction of the login).
       Several users with the address: refused (409) instead of guessing.
     - Groups: only those matching `$oidc_shareable_groups` (`TODO_OIDC_SHAREABLE_GROUPS`; a trailing `*` is a
       prefix), none by default. Group membership is the one of the user's last login, as for
       `$oidc_allowed_groups`.
     - At most 200 shares and invitations per list. A member leaves a list (`list-leave.php`) only from a share
       of their own; one through a group is ended by a manager. Members' lists come after the own ones in the tabs
       (by owner and name); `list-order.php` orders the own ones.
     - Statistics and the reactivation of due recurring entries include shared lists (reactivation those where
       the user is an editor; `recurringCopied` makes concurrent members copy once). The ids of the lists are
       read first and passed as values: as a subquery, MySQL 8 read the whole table once shares were part of it
       (MariaDB did not); the yearly charts force the index of `list_id`. `tests/performance.test.js` checks it
       with shared lists.
  2. The sharing UI: "Share list" (managers, owner) / "Members" (others) and "Leave list" in the menu, the dialog
     of sharing (`js/sharing.js`: members with their roles, adding a user by e-mail address or a group, which the
     user's shareable groups suggest, removing), the owner's name on the tabs of shared lists and the icon
     `share` on own shared lists (added to codeling/webicons, with the four icons which todo had added to its copy
     only), and what each role sees (`js/roles.js`): viewers have no line to enter, no checkboxes and a
     read-only dialog of an entry; "Empty trash" and "Edit list" are for managers, the order of the tabs and
     deleting for the owner, "Manage tags" for the owner (the tags are theirs). Entries can be moved only to
     lists where the user is an editor. `list-share.php` also changes the role of a member by id (a user may
     have no e-mail address).
  3. Freshness: migration 021 (`list.revision`), counted up by every change of the entries of a list (or of the
     tags of its entries; `touchLists()` / `touchListsOfTag()` in `queries/db.php`, in a transaction before the
     change, so that concurrent inserts into one list do not deadlock on its row). `query-lists.php` returns the
     revisions, `query-todos.php` the one it read before the entries (`X-Todo-List-Revision`, so a change is never
     missed, at most loaded twice). The page polls `query-lists.php` every 60 s while it is visible, and when it
     becomes visible or gets the focus (at most every 10 s): changed lists change the tabs, a list which is gone
     shows the first own one with a message, and a newer revision of the list which is shown loads its entries
     again, unless a dialog is open or a request is running (then the next time). The page's own changes count
     too, so they cause one more load; telling them apart would need every endpoint to answer with the revision.
* Stage 4 (sharing single entries), as stacked pull requests:
  1. Backend: migration 022 (`todo_share`, `todo_invite`, like the tables of the lists), `todoAccess()` /
     `requireTodoRole()` in `queries/db.php` (the higher of the role in the entry's list and its own shares), the
     endpoints `todo-share.php`, `todo-unshare.php`, `todo-leave.php`, `query-todo-shares.php` (on the functions
     of `queries/sharing.php`, which the list endpoints use now too), and the view "shared with me"
     (`query-todos.php?view=shared`, `query-tags.php?view=shared`). Details:
     - Roles of an entry: viewer (reads it) or editor (also edits and completes it, and reactivates it when it
       recurs). Moving it to another list, trashing it and sharing it stay with the members of its list: sharing
       needs a manager of the list or its owner, who also see who else has the entry (`query-todo-shares.php`
       answers everyone the entry is shared with, `manage` says who may change it). Invitations by e-mail address
       and groups work as for lists; at most 50 shares and invitations per entry.
     - The view "shared with me" has the entries shared with the user which are not in a list the user can see
       anyway, not those in the trash; each with its role and the name of its owner. In a list, `query-todos.php`
       marks the entries which are shared (`shared`), and gives the role of an entry which is higher than the
       user's role in the list (a viewer of the list who may edit one entry).
     - An entry which moves to another list (`update.php`, `list-move-entries.php`) loses its shares: the members
       of the new list decide. The copy of a recurring entry keeps them (`copyRecurringEntry()`), and the
       reactivation of due entries also copies those shared with the user as editor.
     - Freshness: a change of the shares of an entry counts up the revision of its list. `query-lists.php` says in
       the header `X-Todo-Shared-Entries` when the entries shared with the user changed (their number and the sum
       of the revisions of their lists, `sharedEntriesRevision()`), `query-todos.php?view=shared` returns the same
       as its revision.
  2. The UI: "Share" in the dialog of an entry for the managers and the owner of its list (the dialog of sharing
     of the lists, `js/sharing.js`, for a list or an entry; over the dialog of the entry, which stays open), the
     icon of sharing on shared entries, and the tab "Shared with me" after the lists while something is shared
     with the user this way (`js/roles.js`: `SHARED_VIEW`, `entryRole()`; the tab stays while it is shown, also
     when it becomes empty). There the entries show their owner; nothing is entered, and the menu has nothing of
     a list. What an entry allows is its own role: an editor has the checkbox and saves the dialog, but has no
     list to move it to, no trash and no sharing; "Shared with" shows who else has it (read only) and "Remove me"
     leaves it. A viewer of a list who may edit one of its entries does so in the list. The poll compares
     `X-Todo-Shared-Entries` too: the tab comes and goes, and the view loads again when it changed.
* Changes against the plan below, found while implementing:
  - No separate login cookie: the session cookie itself is `SameSite=Lax` (a `Strict` one is not sent with the
    redirect back from the provider, nor with the redirect after it). Every modifying request still needs the
    CSRF token, so Lax adds no risk there.
  - The group tables are `oidc_groups` and `oidc_group_members` (`groups` is a reserved word in MySQL 8).
  - The pending login (state, nonce, PKCE verifier) is kept in the session; `oidc-callback.php` uses it once.

## Stage 1 — OIDC login and user accounts (data still private per user)

### 1a. `WebAuth\Oidc` in the shared library
`webauth/` is a subtree of `codeling/php-webauth`; its README says changes go there, not into the copy.
So: add `src/Oidc.php` (+ PHPUnit tests) in php-webauth (repo must be added to the session with `add_repo`),
then `git subtree pull` here. Keeps the no-Composer, no-dependency approach (only `openssl` + `curl` or
stream contexts, both in the `php:apache` image) and makes it reusable by w2wiki.

What it does:
- **Discovery**: `GET {issuer}/.well-known/openid-configuration`, check `issuer` matches config exactly; cache
  discovery + JWKS in a file in `sys_get_temp_dir()` with TTL (refetch JWKS once on unknown `kid`).
- **Authorization request**: `response_type=code`, `scope=openid profile email` (+ configured extra, e.g.
  `groups`), random `state`, `nonce`, PKCE `S256` verifier.
- **Callback**: compare `state` with `hash_equals`, handle `error=`; POST to `token_endpoint`
  (`client_secret_basic`, fallback `_post`) with TLS verification; validate the ID token: signature
  (RS256/PS256/ES256 via `openssl_verify`, JWK→PEM by building the DER), `iss`, `aud` (contains client_id),
  `azp` if several audiences, `exp`/`iat` with small leeway, `nonce`. (OIDC Core 3.1.3.7 would allow skipping
  the signature for a token received directly over TLS; verify anyway as defence in depth.)
- Optionally fetch `userinfo` when `email`/`groups` are not in the ID token.
- **Logout URL**: `end_session_endpoint` with `id_token_hint` and `post_logout_redirect_uri` when offered.
- `ServerAuth`'s HTTPS check and HSTS stay (`Https::isRequest`, `trust_forwarded_proto`).

### 1b. Login flow in the app
- New root pages `login.php` (starts the flow; `?return=` relative path only, validated), `oidc-callback.php`,
  `logout.php`.
- **Cookie subtlety**: the app session cookie is `SameSite=Strict` (`session.php`), which the browser does not
  send on the cross-site redirect back from the IdP. Keep the main session Strict; store `state/nonce/verifier/
  return` in a separate short-lived (10 min) `todo_login` cookie-bound session with `SameSite=Lax`, deleted after the callback.
- On success: `session_regenerate_id(true)`, store `user_id`, `login_at`, `id_token` (for logout) and a fresh CSRF
  token; absolute session lifetime (`$session_max_age`, default 7 days) and idle timeout; expiry just sends
  the user through the IdP again (normally silent thanks to the IdP's SSO session).
- Replace `WebAuth\ServerAuth::guard()` in `todo-core.php` by `todoRequireLogin()`: HTTPS check as before; no
  valid session → pages redirect (302) to `login.php?return=…`, endpoints (`TODO_API_REQUEST`) answer 401 JSON
  `{"error": …, "login": "login.php"}`. `js/api.js` `failureOf()` handles 401 by redirecting to login (pending input is lost → show a toast first).
- **Logout**: header menu item → `fetch` POST with CSRF to `logout.php`, which destroys the session and returns
  the IdP logout URL; JS navigates there. (A form POST that redirects to the IdP would be blocked by the CSP
  `form-action 'self'` in Chrome.)
- `todoUserId()` returns `$_SESSION['user_id']`; the constant `DefaultUserID` is removed.

### 1c. Schema (migration `018-users`, `install.sql`, `db.version` 18)
- `users`: `id`, `iss`, `sub` (UNIQUE `(iss, sub)` — the identity; never match users by e-mail),
  `email`, `email_verified`, `name`, `is_admin`, `disabled`, `timezone` (later stages), `created_at`, `last_login_at`.
- No placeholder user 0: the migration hands all existing data to one selected user (see 1d); FK `list.user_id → users.id`.
- `tags.user_id` (owner namespace): UNIQUE `(user_id, name)` replaces `tags_name`; existing tags → the selected user.
  `updateTags()` (`queries/tags.php`) and `requireOwnTag()` resolve tags in the namespace of the **list's owner**.
- `todo.created_by`, `todo.completed_by` (NULL for old rows, FK `ON DELETE SET NULL`), set by `enter.php`,
  `complete.php`, `copyRecurringEntry()`.
- Drop `DEFAULT 0` of `todo.list_id` (an entry must always name its list explicitly).
- `groups` (`id`, `name` UNIQUE) and `user_groups` (`user_id`, `group_id`): synced from the groups claim at each
  login (prepared here, used in stage 3).

### 1d. Provisioning, admin, legacy data
- Who may log in: `$oidc_allowed_groups` (empty = every user the IdP authenticates); `$oidc_admin_groups` sets `is_admin`.
- First login creates the user and a list "Default" (`users` row + `list` row in one transaction); the
  client's start list becomes the user's first list instead of `list_id: 0` (`js/state.js`, `index.php` renders the id).
- **Legacy data is handed over during the migration** (018 is a `.php` migration, so it can do this in one
  transaction together with the schema data changes):
  - `php scripts/migrate.php --legacy-owner=<identity>` (or `TODO_MIGRATE_LEGACY_OWNER` for the container /
    `--yes` runs). `<identity>` is the user's e-mail, or `<issuer>|<sub>` if the subject is known.
    Without `--legacy-owner` and in an interactive run, the migration asks for it; with `--yes` and no owner it
    stops before changing anything (only when there is data; an empty database needs no owner).
  - The migration creates that user's `users` row (pre-provisioned: `iss`/`sub` when given, otherwise only the
    e-mail with `sub` NULL) and sets `list.user_id` of **all** existing lists (list 0 "Default" and any others,
    all data was shared so far) and `tags.user_id` to it. List 0 keeps its id, so nothing else changes.
  - A pre-provisioned user without `sub` is bound at its first login: issuer = `$oidc_issuer`, `email_verified`
    true and the e-mail matches → `sub` is stored and the row is used (never a second binding).
  - `--status` shows the lists and entries which would be handed over and to whom.
  - `scripts/migrate.php` today passes a PHP migration only `$db`; it is extended to pass a second argument
    with the options (`function ($db, $options)`), documented in its header comment; older migrations ignore it.
- `sql/install.sql` (new installations) no longer creates list 0 or the `NO_AUTO_VALUE_ON_ZERO` insert: the first
  login creates the user's list.
- `scripts/users.php` (CLI like `scripts/migrate.php`): `list`, `add <identity>` (pre-provision), `disable`,
  `enable`, `admin`, `transfer-lists <from> <to>` (e.g. if the wrong owner was chosen), `delete` (refuses if
  the user still owns lists).

### 1e. Config, container, docs
- `config.sample.php`: `$oidc_issuer`, `$oidc_client_id`, `$oidc_client_secret` / `$oidc_client_secret_file`,
  `$oidc_redirect_uri` (default derived from the request), `$oidc_scopes`, `$oidc_groups_claim` (`groups`),
  `$oidc_allowed_groups`, `$oidc_admin_groups`, `$session_max_age`. Remove `$require_http_auth`.
- `docker/entrypoint.sh`: `TODO_OIDC_ISSUER`, `TODO_OIDC_CLIENT_ID`, `TODO_OIDC_CLIENT_SECRET[_FILE]`, …
  replace `TODO_USER`/`TODO_PASSWORD`; `Dockerfile` drops `apache2-utils` and the htpasswd `sed`.
- `.htaccess`, `nginx.conf.sample`, `docker/apache.conf`: remove `AuthType Basic` / `Require valid-user`
  (keep HTTPS requirement and deny rules); `login.php`, `oidc-callback.php`, `logout.php` are public endpoints.
  `manifest.webmanifest` then rides on the session cookie.
- README: rewrite "Security: deployment" (IdP setup: redirect URI, post-logout URI, scopes, groups claim;
  examples Keycloak / Authentik / Authelia / Pocket ID), "Container", upgrade notes for 018. `lang/*.ini` (en-US, de-DE).

### 1f. Tests
- `tests/oidc-mock.js`: a small IdP on `node:crypto` (discovery, authorize auto-approving a `login_hint`
  user, token, JWKS, end_session) with switches for bad signature/nonce/aud/expired tokens.
- `tests/lib.js` `session()` logs in through the mock (user parameter), `resetDb()` creates users 1 and 2.
- `tests/auth.test.js` / `webauth.test.js` rewritten: no session → 302/401, tampered `state`, replayed code,
  wrong issuer/audience/nonce, expired session, logout; `tests/apache-access.sh`, `tests/container.sh`,
  `tests/deny-lists.test.js` updated for the new pages; `tests/schema.test.js`: v17→18 equals `install.sql`.
- New `tests/isolation.test.js`: user 2 gets 403 on every endpoint for user 1's lists/entries/tags.

## Stage 2 — list management (needed once each user has own lists)
- Endpoints `queries/list-create.php`, `list-rename.php`, `list-delete.php` (only empty or with confirmation;
  entries go with it via the FK cascade), optional `list-order` (`list.position`).
- UI: in the list tabs / header menu ("New list", "Rename", "Delete"); dialogs like the tag dialog (`js/dialogs.js`).
- Tests in `tests/layout.test.js` + API tests.

## Stage 3 — sharing lists (users and OIDC groups)
- Table `list_share`: `list_id`, `principal_type` (`user`|`group`), `principal_id`, `role`
  (`viewer` | `editor` | `manager`), `created_by`, `created_at`; PK `(list_id, principal_type, principal_id)`.
  The owner is `list.user_id` (implicitly all rights; only owner and managers can share; only owner deletes or transfers).
- Pending invitations `list_invite` (`list_id`, `email`, `role`): resolved at the first login with that
  **verified** e-mail.
- Central authorization in `queries/db.php`: `listRole($db, $listId)` = max of owner / direct user share /
  group shares of the current user (one SQL query); `requireListRole($db, $listId, $minRole)` replaces
  `requireOwnList()`; a SQL fragment `accessibleListIdsSql()` replaces the `list.user_id = ?` filters in
  `query-lists.php`, `statistics-data.php`, `recurrence.php` (`reactivateDue`; `recurringCopied` already makes
  concurrent reactivation by several members safe).
- Endpoint matrix: read endpoints need `viewer`; enter/update/complete/trash/reactivate need `editor`; empty
  trash, tag rename/merge/delete need owner (tag namespace = list owner); moving an entry (`update.php` with
  new `list_id`) needs `editor` on both lists and re-maps its tags by name into the target owner's namespace.
- Groups: only groups listed in `$oidc_shareable_groups` (or matching a prefix) may be share targets, so the
  IdP's internal groups are not exposed. Membership changes apply at the user's next login (bounded by `$session_max_age`).
- Sharing UI: "Share…" in the list's menu: members with role select, add by e-mail or group name, remove;
  "Leave list" for members; shared indicator and owner name on tabs (`query-lists.php` returns role + owner).
  Viewer mode: checkboxes, quick-add and dialog fields read-only (`js/render.js`, `js/dialogs.js`).
- Freshness for several people: `list.revision` incremented by every modifying endpoint (same transaction);
  the client polls `query-lists.php` every 60 s while the tab is visible and on focus, and reloads the current
  list when its revision changed (replaces the `TODO` in `js/load.js` `refresh()`). Version conflicts already give 409.
- Tests: `tests/sharing.test.js` — table-driven matrix (endpoint × role none/viewer/editor/manager/owner/group-member).

## Stage 4 — sharing single entries
- Table `todo_share` (`todo_id`, `principal_type`, `principal_id`, `role` viewer|editor), FK cascade.
- `todoRole($db, $todoId)` = max(`listRole` of its list, entry share); `requireTodoRole()` replaces
  `requireOwnTodo()`. Entry-only recipients may edit/complete (editor) but not move, trash or reshare.
- A virtual list "Shared with me" (`query-todos.php?view=shared`) shows entries shared individually
  (deduplicated against lists the user can already see); its tab appears only when non-empty.
- `copyRecurringEntry()` copies the `todo_share` rows to the new occurrence (like it copies the tags).
- "Share entry…" in the entry dialog. Tests extend the matrix.

## Stage 5 — activity log (who changed what)
- Table `todo_activity`: `id`, `todo_id` (FK cascade), `list_id`, `user_id`, `action` (`created`, `edited`,
  `completed`, `reopened`, `trashed`, `restored`, `moved`, `shared`, `unshared`, `reactivated`), `changes` (JSON:
  field → old/new for edits), `created_at`; index `(todo_id, created_at)`, `(list_id, created_at)`.
- Written inside the existing `withTransaction()` calls of each endpoint via one helper `logActivity()`;
  `update.php` computes the diff from the row read before the UPDATE.
- UI: "History" section in the entry dialog; "Activity" view per list (last N, from the menu).
  `statistics.php` gains "completed by me / by everyone" using `todo.completed_by`.
- Retention: `$activity_retention_days` (default unlimited), pruned by the stage-7 job.

## Stage 6 — export/import, iCal, CalDAV
- **6a Export/import**: `queries/export.php` (JSON of the user's own lists, entries, tags, recurrence,
  activity optional) and an import dialog (into new lists, validated with the existing input checks
  `todoInputError()` etc.). Versioned format; also the way to move data between instances.
- **6b App tokens**: OIDC replaced passwords, so non-browser clients need tokens: table `app_tokens`
  (`user_id`, name, `hash` (SHA-256 of a random 32-byte token), scope `ical`/`caldav`, `list_id` NULL,
  `last_used_at`); manage in a "Connected apps" dialog; shown once at creation.
- **6c Read-only iCalendar feed** `ical.php?token=…` per list: `VTODO` with UID `todo-<id>@<host>`, SUMMARY,
  DESCRIPTION (notes), DTSTART/DUE (dates), CATEGORIES (tags), STATUS/COMPLETED, RRULE
  (FREQ=DAILY|WEEKLY|MONTHLY|YEARLY;INTERVAL from `recurrenceMode`/`recurrenceInterval`).
- **6d Two-way CalDAV** (last part of the stage): CalDAV clients (DAVx5/jtx/OpenTasks, Apple Reminders,
  Thunderbird) only do Basic auth → app token as password over HTTPS. Recommended: `sabre/dav` as the server
  (one calendar collection per accessible list, ETag = `todo.version`), which introduces Composer for the
  first time — a decision to confirm when the stage starts. Writes go through the same authorization and
  activity helpers. Mapping caveats: VTODO times are dropped to dates; RRULEs beyond FREQ+INTERVAL are refused (403).

## Stage 7 — reminders
- `users.timezone` (taken from the browser's `Intl.DateTimeFormat().resolvedOptions().timeZone` at login, editable)
  and notification settings per user (channels, daily digest time).
- Table `reminder`: `todo_id`, `user_id`, `remind_at` (UTC datetime), `sent_at`; per user per entry ("remind me");
  copied with the same offset by `copyRecurringEntry()`. Plus an optional **daily digest** (overdue + today with
  fixed due dates, per the existing "Overdue/Today" logic) — fits the date-only due dates.
- Channels: e-mail (SMTP settings in config; a small SMTP client with STARTTLS in PHP, or `mail()`), **Web Push**
  to the home-screen PWA (needs a service worker `sw.js`, VAPID keys, RFC 8291 payload encryption with
  `openssl` — no library), and a generic webhook/ntfy URL. E-mail first, push second.
- Sender job `scripts/send-reminders.php` (CLI), run every minute by cron; in `compose.yaml` a second service with
  the same image running it in a loop. Claim before send (`UPDATE … SET sent_at=… WHERE sent_at IS NULL`) so
  parallel runs never send twice. Shared lists: only users who set a reminder get it.

## Cross-cutting
- Every stage: migration in `sql/migrations/NNN-*.sql|php` + `install.sql` + `db.version`; schema test;
  README sections; `lang/en-US.ini` + `lang/de-DE.ini`; `phpstan analyse`; new include-only helpers added to
  the deny lists (`.htaccess`, `nginx.conf.sample`, checked by `tests/deny-lists.test.js`).
- Reuse: `withTransaction()`, `dbExec()`, `rejectRequest()`, `requireSingleRow()`, `sendOk()` (`queries/db.php`,
  `queries/response.php`), `requirePostWithCsrf()` + `queries/endpoint.php` for all new modifying endpoints,
  `WebAuth\Csrf`, `WebAuth\Session::cookieParams()`, `postAction()`/`reportFailure()` (`js/api.js`),
  dialog helpers in `todo-core.php` (`dialogHeaderHtml()`, `formLineStartHtml()`…) and `js/dialogs.js`.
- Each stage is one branch + PR; stages 1–3 are the core, 4–7 can be re-ordered.

## Verification
- Per stage: `npm test` against MariaDB 10.11 and MySQL 8.4 (CI `tests.yml`), with the OIDC mock IdP;
  `phpstan analyse`; `sh tests/apache-access.sh`; `sh tests/container.sh` (container with mock IdP env).
- Stage 1 end-to-end: `docker compose up` with a real IdP (e.g. Keycloak or Authelia container in a
  test compose file): login, two users see separate data, logout ends both sessions, legacy data (list 0) owned by the user selected in the migration.
- Stage 3/4: two browser contexts in Playwright (users 1 and 2) — share, see the change after poll, viewer cannot edit, revoke removes access.
- Stage 6: import the iCal feed in Thunderbird; CalDAV with DAVx5/Thunderbird. Stage 7: mail catcher (Mailpit) in tests.
