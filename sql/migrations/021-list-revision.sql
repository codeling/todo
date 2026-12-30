-- Stage 3 of MULTIUSER-PLAN.md: the members of a shared list see the changes of the others. list.revision is
-- counted up by every change of the entries of the list (or of their tags); the page compares it with the one of
-- the entries it shows (query-lists.php, query-todos.php, js/load.js) and loads them again if it changed.
ALTER TABLE `list`
	ADD `revision` int NOT NULL DEFAULT 0 AFTER `position`;

UPDATE `settings` SET `value` = "21" WHERE `key` = "db.version";
