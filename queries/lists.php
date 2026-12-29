<?php
// the lists of a user: the checks which the list-*.php endpoints share
// (the length of the database column, and a number of lists which nobody needs, so that a request
// cannot create lists without end)
const MAX_LIST_NAME_LENGTH = 255;
const MAX_LISTS_PER_USER = 100;

// the name of a list, the POST parameter list_name without spaces around it; stops the request (422)
// if it is empty or too long (counted in characters of the plain text, which is stored as sent)
function listNameParam() {
    $name = trim(postParam('list_name'));
    if ($name === '' || charLength($name) > MAX_LIST_NAME_LENGTH) {
        rejectRequest(422, "INVALID_LIST_NAME");
    }
    return $name;
}

// "3,1,2" => array(3, 1, 2): the IDs of a POST parameter; stops the request (422) unless it is a
// comma-separated list of different numbers
function listIdsParam($name) {
    $ids = array();
    foreach (explode(',', postParam($name)) as $part) {
        if (!ctype_digit($part) || isset($ids[(int)$part])) {
            rejectRequest(422, "INVALID_PARAMETERS");
        }
        $ids[(int)$part] = (int)$part;
    }
    return array_values($ids);
}

// The IDs of the lists of a user, locked until the end of the transaction (the caller runs it in
// withTransaction()): a request which enters an entry into one of them waits for the lock (the
// foreign key of todo.list_id), as does another request which changes the lists of the user.
function lockUserLists($db, $userId) {
    $qResult = dbExec($db, "SELECT id FROM list WHERE user_id=? ORDER BY id FOR UPDATE", array((int)$userId))->get_result();
    return array_map(function ($row) {
        return (int)$row[0];
    }, $qResult->fetch_all(MYSQLI_NUM));
}
