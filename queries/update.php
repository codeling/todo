<?php
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("todo-input.php");
    require("tags.php");
    require("recurrence.php");
    $id       = (int)postParam('id');
    $todo     = postParam('todo');
    $due      = postParam('due');
    $start    = postParam('start');
    $effort   = (int)postParam('effort');
    $notes    = postParam('notes');
    $tags     = parseTags(postParam('tags'));
    $version  = (int)postParam('version');
    $recurrenceMode = (int)postParam('recurrenceMode');
    $recurrenceInterval = (int)postParam('recurrenceInterval');
    $recurrenceAnchor = (int)postParam('recurrenceAnchor');
    $list_id  = (int)postParam('list_id');
    // (an editor of the entry: of its list, or one it is shared with; moving it needs the right to change entries in
    // both lists)
    $old_list_id = requireTodoRole($db, $id, LIST_ROLE_EDITOR);
    $moved = $list_id !== $old_list_id;
    // deleted entries cannot be changed, like they cannot be completed (deleted=0 in the UPDATE, as
    // the entry could be deleted between this check and the update)
    $deleted = dbExec($db, "SELECT 1 FROM todo WHERE id=? AND deleted=1", array($id))->get_result();
    if ($deleted->num_rows > 0) {
        rejectRequest(409, "ENTRY_DELETED_NO_EDIT");
    }
    if ($moved) {
        requireTodoRole($db, $id, LIST_ROLE_EDITOR, true);
        requireListRole($db, $list_id, LIST_ROLE_EDITOR);
    }
    $inputError = todoInputError($todo, $start, $due, $tags);
    if ($inputError !== null) {
        rejectRequest(422, $inputError);
    }
    $dueFixed = dueFixedValue(postParam('dueFixed'), $due);
    if ($dueFixed === null) {
        rejectRequest(422, "INVALID_DUE_FIXED");
    }
    // limit of the database column, counted in characters:
    if (charLength($notes) > MAX_NOTES_LENGTH) {
        rejectRequest(422, "NOTES_TOO_LONG");
    }
    if ($effort < 0 || $effort > 9999) {
        rejectRequest(422, "INVALID_EFFORT");
    }
    if (!isset(RECURRENCE_UNITS[$recurrenceMode]) && $recurrenceMode != 0) {
        rejectRequest(422, "INVALID_RECURRENCE_MODE");
    }
    if ($recurrenceInterval < 1 || $recurrenceInterval > MAX_RECURRENCE_INTERVAL) {
        rejectRequest(422, "INVALID_RECURRENCE_INTERVAL");
    }
    if ($recurrenceAnchor != 0 && $recurrenceAnchor != 1) {
        rejectRequest(422, "INVALID_RECURRENCE_ANCHOR");
    }
    $sql = "UPDATE todo ".
            "SET description=?, ".
                "dueDate=?, ".
                "dueFixed=?, ".
                "startDate=?, ".
                "effort=?, ".
                "notes=?, ".
                "version=?, ".
                "recurrenceMode=?, ".
                "recurrenceInterval=?, ".
                "recurrenceAnchor=?, ".
                "list_id=? ".
            "WHERE id=? AND version=? AND deleted=0";
    $affectedRows = withTransaction($db, function () use ($db, $sql, $id, $todo, $due, $dueFixed, $start, $effort,
        $notes, $version, $recurrenceMode, $recurrenceInterval, $recurrenceAnchor, $list_id, $tags, $old_list_id, $moved) {
        touchLists($db, array($old_list_id, $list_id));
        $affectedRows = dbExec($db, $sql, array($todo,
            ($due == '') ? NULL : $due,
            $dueFixed,
            ($start == '') ? NULL : $start,
            $effort,
            ($notes == '') ? NULL : $notes,
            $version+1, $recurrenceMode, $recurrenceInterval, $recurrenceAnchor, $list_id,
            $id, $version))->affected_rows;
        // after a version conflict nothing was changed, the tags stay as well
        if ($affectedRows == 1) {
            updateTags($db, $id, $tags);
            if ($moved) {
                // the managers of the other list did not share it: its own shares stay behind
                dropEntryShares($db, "todo_id=?", array($id));
            }
        }
        return $affectedRows;
    });
    requireSingleRow($affectedRows, "VERSION_CONFLICT", "MORE_THAN_ONE_ENTRY_CHANGED");
    sendOk(array('version' => $version + 1));
