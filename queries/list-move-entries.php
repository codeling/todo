<?php
    // Moves all entries of a list (open, completed and in the trash) to another list of the user, and with
    // delete=1 deletes the list afterwards: two lists become one. Both are the user's, so the entries keep their
    // tags (the tags are those of the owner, see updateTags()). Every moved entry gets a new version, so that a
    // page which still shows it in the old list cannot move it back by saving it.
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("lists.php");
    $id = (int)postParam('id');
    $targetId = (int)postParam('target_id');
    $delete = postParam('delete');
    if ($delete !== '' && $delete !== '0' && $delete !== '1') {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    if ($id === $targetId) {
        rejectRequest(422, "SAME_LIST");
    }
    requireOwnList($db, $id);
    requireOwnList($db, $targetId);
    $userId = todoUserId();
    $result = withTransaction($db, function () use ($db, $userId, $id, $targetId, $delete) {
        // (with the lock no entry is entered into the list meanwhile: one which was entered before is moved, a later
        // one waits, and then finds the list gone if it is deleted)
        $lists = lockUserLists($db, $userId);
        if (!in_array($id, $lists, true) || !in_array($targetId, $lists, true)) {
            // (handed over to another user meanwhile, see scripts/users.php)
            $db->rollback();
            return null;
        }
        $moved = dbExec($db, "UPDATE todo SET list_id=?, version=version+1 WHERE list_id=?", array($targetId, $id))->affected_rows;
        if ($delete === '1') {
            dbExec($db, "DELETE FROM list WHERE id=?", array($id));
        }
        return (int)$moved;
    });
    if ($result === null) {
        rejectRequest(403, "ACCESS_DENIED");
    }
    sendOk(array('moved' => $result, 'deleted' => $delete === '1'));
