<?php
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("lists.php");
    $id = (int)postParam('id');
    $name = listNameParam();
    requireOwnList($db, $id);
    // (no check of the affected rows: saving the unchanged name changes no row, and the list was checked above)
    dbExec($db, "UPDATE list SET name=? WHERE id=?", array($name, $id));
    sendOk();
