<?php
// The users of the application, on the command line (the users log in with OpenID Connect, see README.md; there is
// no user management in the web interface yet).
//
//   php scripts/users.php list
//   php scripts/users.php add IDENTITY [--name=NAME] [--admin]
//   php scripts/users.php disable USER | enable USER
//   php scripts/users.php admin USER | no-admin USER
//   php scripts/users.php transfer-lists FROM TO
//   php scripts/users.php delete USER
//   (--database=NAME before the command: another database than the one of config.php, used by the tests)
//
// IDENTITY is an e-mail address or ISSUER|SUBJECT (the "iss" and "sub" of the ID token). A user added with an
// e-mail address only is bound to the first login with exactly this address, if the provider says that it is
// verified ("email_verified"); with ISSUER|SUBJECT the account is named exactly. USER is the ID of a user (see
// "list"), an e-mail address which only one user has, or ISSUER|SUBJECT.
//
// - add: before the first login, e.g. to transfer lists to the user, or to make them an administrator
// - disable: the user can no longer log in, and a login of the user ends at the next request; the data stays
// - admin / no-admin: if $oidc_admin_groups is set, the next login sets the flag from the groups again
// - transfer-lists: all lists of FROM (with their entries) go to TO, and so do the tags: a tag of FROM is
//   merged into the tag of TO with the same name, if there is one (e.g. after the migration 018 handed the old
//   data to the wrong user)
// - delete: only a user who has no lists any more (transfer or delete them first); entries keep their text,
//   but no longer name the deleted user as the one who created or completed them. A user who is deleted is
//   created again at the next login (if the provider and $oidc_allowed_groups let them in): disable instead.
//
// The connection settings are the ones of config.php (or the file in the environment variable TODO_CONFIG); the
// application's database user is enough (only data is changed). Make a backup before transfer-lists and delete.
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit(1);
}
require_once(__DIR__."/../queries/db-connect.php");
// (todoConfigList(); the file only defines functions)
require_once(__DIR__."/../queries/oidc.php");

const USAGE = "usage: php scripts/users.php [--database=NAME] COMMAND ...\n".
    "  list\n".
    "  add IDENTITY [--name=NAME] [--admin]      IDENTITY: an e-mail address or ISSUER|SUBJECT\n".
    "  disable USER | enable USER\n".
    "  admin USER | no-admin USER\n".
    "  transfer-lists FROM TO\n".
    "  delete USER                               USER: an ID, an e-mail address or ISSUER|SUBJECT\n";

/** @return never */
function fail($message, $code = 1) {
    fwrite(STDERR, "users: ".$message."\n");
    exit($code);
}

/** @return never */
function usage($message) {
    fail($message."\n".USAGE, 2);
}

/**
 * An identity as the user gave it: array('iss', 'sub', 'email'), with either iss and sub or email
 * @return array{iss: ?string, sub: ?string, email: ?string}
 */
function parseIdentity($value) {
    $separator = strrpos($value, '|');
    if ($separator !== false) {
        $issuer = substr($value, 0, $separator);
        $subject = substr($value, $separator + 1);
        if (!preg_match('#^https?://\S+$#', $issuer) || $subject === '' || strlen($issuer) > 255 || strlen($subject) > 255) {
            fail("ISSUER|SUBJECT needs the URL of the issuer and the subject: ".$value);
        }
        return array('iss' => $issuer, 'sub' => $subject, 'email' => null);
    }
    if (filter_var($value, FILTER_VALIDATE_EMAIL) === false || strlen($value) > 320) {
        fail("neither an e-mail address nor ISSUER|SUBJECT: ".$value);
    }
    return array('iss' => null, 'sub' => null, 'email' => $value);
}

function query($db, $sql, $params = array()) {
    $stmt = $db->prepare($sql);
    if (count($params) > 0) {
        $stmt->bind_param(str_repeat('s', count($params)), ...array_map(function ($p) {
            return $p === null ? null : (string)$p;
        }, $params));
    }
    $stmt->execute();
    return $stmt;
}

function rows($db, $sql, $params = array()) {
    $result = query($db, $sql, $params)->get_result();
    return $result === false ? array() : $result->fetch_all(MYSQLI_ASSOC);
}

// the user named by an ID, an e-mail address or ISSUER|SUBJECT; stops if there is none or more than one
function findUser($db, $value) {
    if (ctype_digit($value)) {
        $found = rows($db, "SELECT * FROM users WHERE id=?", array((int)$value));
    } else {
        $identity = parseIdentity($value);
        $found = $identity['email'] !== null ?
            rows($db, "SELECT * FROM users WHERE email=? ORDER BY id", array($identity['email'])) :
            rows($db, "SELECT * FROM users WHERE iss=? AND sub=?", array($identity['iss'], $identity['sub']));
    }
    if (count($found) === 0) {
        fail("no user ".$value." (see: php scripts/users.php list)");
    }
    if (count($found) > 1) {
        fail("more than one user has the e-mail address ".$value.": name one by its ID (".
            implode(", ", array_column($found, 'id')).")");
    }
    return $found[0];
}

function describeUser($user) {
    $name = $user['name'] !== '' ? $user['name'] : ($user['email'] !== null ? $user['email'] : $user['sub']);
    return "user ".$user['id']." (".$name.")";
}

function listUsers($db) {
    $users = rows($db, "SELECT u.*, ".
        "(SELECT COUNT(*) FROM list l WHERE l.user_id=u.id) AS lists, ".
        "(SELECT COUNT(*) FROM todo t JOIN list l ON l.id=t.list_id WHERE l.user_id=u.id) AS entries ".
        "FROM users u ORDER BY u.id");
    if (count($users) === 0) {
        echo "no users (they are created at their first login, or with: php scripts/users.php add)\n";
        return;
    }
    $table = array(array('ID', 'NAME', 'E-MAIL', 'IDENTITY', 'FLAGS', 'LISTS', 'ENTRIES', 'LAST LOGIN (UTC)'));
    foreach ($users as $u) {
        $flags = array();
        if ((int)$u['is_admin'] === 1) {
            $flags[] = 'admin';
        }
        if ((int)$u['disabled'] === 1) {
            $flags[] = 'disabled';
        }
        if ($u['iss'] === null) {
            // added with an e-mail address, waits for the first login with it
            $flags[] = 'not-bound';
        } elseif ($u['email'] !== null && (int)$u['email_verified'] === 0) {
            $flags[] = 'email-unverified';
        }
        $table[] = array($u['id'], $u['name'], $u['email'] === null ? '-' : $u['email'],
            $u['iss'] === null ? '-' : $u['iss'].'|'.$u['sub'], count($flags) > 0 ? implode(',', $flags) : '-',
            $u['lists'], $u['entries'], $u['last_login_at'] === null ? 'never' : $u['last_login_at']);
    }
    $widths = array();
    foreach ($table as $row) {
        foreach ($row as $i => $cell) {
            $widths[$i] = max(isset($widths[$i]) ? $widths[$i] : 0, mb_strlen((string)$cell));
        }
    }
    foreach ($table as $row) {
        $cells = array();
        foreach ($row as $i => $cell) {
            $cells[] = $cell.str_repeat(' ', $widths[$i] - mb_strlen((string)$cell));
        }
        echo rtrim(implode('  ', $cells))."\n";
    }
}

function addUser($db, $value, $name, $admin) {
    $identity = parseIdentity($value);
    if ($identity['email'] !== null) {
        $existing = rows($db, "SELECT id FROM users WHERE email=?", array($identity['email']));
    } else {
        $existing = rows($db, "SELECT id FROM users WHERE iss=? AND sub=?", array($identity['iss'], $identity['sub']));
    }
    if (count($existing) > 0) {
        fail("there is a user with ".$value." already: user ".implode(", ", array_column($existing, 'id')));
    }
    query($db, "INSERT INTO users (iss, sub, email, name, is_admin, created_at) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())",
        array($identity['iss'], $identity['sub'], $identity['email'], $name, $admin ? 1 : 0));
    $id = $db->insert_id;
    echo "added user ".$id.($identity['email'] !== null ?
        ": bound at the first login with the verified e-mail address ".$identity['email'] : "")."\n";
}

function setFlag($db, $user, $column, $value, $done) {
    query($db, "UPDATE users SET `".$column."`=? WHERE id=?", array($value, $user['id']));
    echo describeUser($user).": ".$done."\n";
}

function transferLists($db, $from, $to) {
    if ((int)$from['id'] === (int)$to['id']) {
        fail("FROM and TO are the same user");
    }
    $db->begin_transaction();
    try {
        // (after the lists of TO, in their order: the tabs of TO stay first)
        $last = rows($db, "SELECT COALESCE(MAX(position), -1) AS p FROM list WHERE user_id=?", array($to['id']))[0]['p'];
        $lists = query($db, "UPDATE list SET user_id=?, position=position+?+1 WHERE user_id=?",
            array($to['id'], (int)$last, $from['id']))->affected_rows;
        // (TO owns them now: a share with TO, or an invitation of TO's address, would be a second way into them)
        query($db, "DELETE s FROM list_share s JOIN list l ON l.id=s.list_id WHERE l.user_id=? AND s.user_id=?", array($to['id'], $to['id']));
        query($db, "DELETE i FROM list_invite i JOIN list l ON l.id=i.list_id JOIN users u ON u.id=l.user_id ".
            "WHERE l.user_id=? AND i.email=u.email", array($to['id']));
        // (the same for the shares of single entries)
        query($db, "DELETE s FROM todo_share s JOIN todo t ON t.id=s.todo_id JOIN list l ON l.id=t.list_id WHERE l.user_id=? AND s.user_id=?",
            array($to['id'], $to['id']));
        query($db, "DELETE i FROM todo_invite i JOIN todo t ON t.id=i.todo_id JOIN list l ON l.id=t.list_id JOIN users u ON u.id=l.user_id ".
            "WHERE l.user_id=? AND i.email=u.email", array($to['id']));
        // the tags go with the entries: a tag of FROM whose name TO has as well is merged into the tag of TO (like
        // merge-tag.php: an entry which has both keeps one)
        $pairs = rows($db, "SELECT f.id AS from_id, t.id AS to_id FROM tags f JOIN tags t ON t.user_id=? AND t.name=f.name ".
            "WHERE f.user_id=?", array($to['id'], $from['id']));
        foreach ($pairs as $pair) {
            query($db, "DELETE a FROM todo_tags a JOIN todo_tags b ON a.todo_id=b.todo_id WHERE a.tag_id=? AND b.tag_id=?",
                array($pair['from_id'], $pair['to_id']));
            query($db, "UPDATE todo_tags SET tag_id=? WHERE tag_id=?", array($pair['to_id'], $pair['from_id']));
            query($db, "DELETE FROM tags WHERE id=?", array($pair['from_id']));
        }
        $tags = query($db, "UPDATE tags SET user_id=? WHERE user_id=?", array($to['id'], $from['id']))->affected_rows;
        $db->commit();
    } catch (Exception $e) {
        $db->rollback();
        throw $e;
    }
    echo "moved ".$lists." list(s) and ".($tags + count($pairs))." tag(s) (".count($pairs)." merged into tags of the same name) from ".
        describeUser($from)." to ".describeUser($to)."\n";
}

function deleteUser($db, $user) {
    $lists = (int)rows($db, "SELECT COUNT(*) AS n FROM list WHERE user_id=?", array($user['id']))[0]['n'];
    if ($lists > 0) {
        fail(describeUser($user)." still has ".$lists." list(s): transfer them first (transfer-lists ".$user['id']." TO), ".
            "or disable the user instead");
    }
    // (tags and group memberships go with the user; entries of other users which name the user as the one who
    // created or completed them keep their data, see the foreign keys in sql/install.sql)
    query($db, "DELETE FROM users WHERE id=?", array($user['id']));
    echo "deleted ".describeUser($user)."\n";
}

// the arguments: options (--name=..., --admin, --database=...) anywhere, the rest in order
$args = array_slice($argv, 1);
$options = array();
$positional = array();
foreach ($args as $arg) {
    if (preg_match('/^--([a-z-]+)(?:=(.*))?$/s', $arg, $m)) {
        $options[$m[1]] = isset($m[2]) ? $m[2] : true;
    } else {
        $positional[] = $arg;
    }
}
if (isset($options['help']) || count($positional) === 0) {
    echo USAGE;
    exit(isset($options['help']) ? 0 : 2);
}
$command = array_shift($positional);
$allowed = array('database' => true, 'name' => $command === 'add', 'admin' => $command === 'add');
foreach (array_keys($options) as $option) {
    if (empty($allowed[$option])) {
        usage("unknown option --".$option." for ".$command);
    }
}
$arity = array('list' => 0, 'add' => 1, 'disable' => 1, 'enable' => 1, 'admin' => 1, 'no-admin' => 1,
    'transfer-lists' => 2, 'delete' => 1);
if (!isset($arity[$command])) {
    usage("unknown command ".$command);
}
if (count($positional) !== $arity[$command]) {
    usage($command." needs ".$arity[$command]." argument(s)");
}
$name = isset($options['name']) && is_string($options['name']) ? trim($options['name']) : '';
if (mb_strlen($name) > 255 || preg_match('//u', $name) !== 1) {
    fail("--name: at most 255 characters of UTF-8");
}

$config = todoConfigPath();
if (!is_readable($config)) {
    fail("cannot read the configuration ".$config);
}
mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
try {
    $db = todoDbConnect(todoConfig('db_host'), todoConfig('db_user'), todoConfig('db_password'),
        isset($options['database']) && is_string($options['database']) ? $options['database'] : todoConfig('db_database'),
        todoConfig('db_ssl'));
} catch (mysqli_sql_exception $e) {
    fail("cannot connect to the database: ".$e->getMessage());
}
try {
    $version = $db->query("SELECT `value` FROM `settings` WHERE `key` = 'db.version'")->fetch_row();
} catch (mysqli_sql_exception $e) {
    $version = null;
}
if ($version === null || (int)$version[0] < 18) {
    fail("the database has no user accounts yet: upgrade it first (php scripts/migrate.php, see README.md)");
}

switch ($command) {
    case 'list':
        listUsers($db);
        break;
    case 'add':
        addUser($db, $positional[0], $name, $options['admin'] ?? false);
        break;
    case 'disable':
        setFlag($db, findUser($db, $positional[0]), 'disabled', 1, "disabled (cannot log in, a login ends at the next request)");
        break;
    case 'enable':
        setFlag($db, findUser($db, $positional[0]), 'disabled', 0, "enabled");
        break;
    case 'admin':
        setFlag($db, findUser($db, $positional[0]), 'is_admin', 1, "administrator".
            (count(todoConfigList('oidc_admin_groups')) > 0 ? " (until the next login: \$oidc_admin_groups is set)" : ""));
        break;
    case 'no-admin':
        setFlag($db, findUser($db, $positional[0]), 'is_admin', 0, "no administrator".
            (count(todoConfigList('oidc_admin_groups')) > 0 ? " (until the next login: \$oidc_admin_groups is set)" : ""));
        break;
    case 'transfer-lists':
        transferLists($db, findUser($db, $positional[0]), findUser($db, $positional[1]));
        break;
    case 'delete':
        deleteUser($db, findUser($db, $positional[0]));
        break;
}

