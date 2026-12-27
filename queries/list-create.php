<?php
    // a new list of the user, as the last one (the tab at the end); answers with its id
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("lists.php");
    $name = listNameParam();
    $userId = todoUserId();
    $id = withTransaction($db, function () use ($db, $userId, $name) {
        // (the lock makes concurrent requests count one after the other)
        $lists = lockUserLists($db, $userId);
        if (count($lists) >= MAX_LISTS_PER_USER) {
            $db->rollback();
            return null;
        }
        dbExec($db, "INSERT INTO list (name, user_id, position) ".
            "SELECT ?, ?, COALESCE(MAX(position), -1) + 1 FROM list WHERE user_id=?", array($name, $userId, $userId));
        return (int)$db->insert_id;
    });
    if ($id === null) {
        rejectRequest(409, "TOO_MANY_LISTS");
    }
    sendOk(array('id' => $id));
