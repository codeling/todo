-- Lists are created, renamed, deleted and ordered in the application (until now they came from SQL): the
-- column `position` is the order of the tabs of a user's lists (the smallest first; lists with the same
-- position are ordered by id, so the existing lists keep their order). A list always has a name: lists
-- without one get an empty name, rename them in the application.
UPDATE `list` SET `name` = '' WHERE `name` IS NULL;

ALTER TABLE `list`
	MODIFY `name` varchar(255) NOT NULL,
	ADD `position` int NOT NULL DEFAULT 0 AFTER `user_id`;

UPDATE `settings` SET `value` = "19" WHERE `key` = "db.version";
