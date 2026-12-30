-- Stage 4 of MULTIUSER-PLAN.md: single entries are shared, with users (also by e-mail address, before their
-- first login) and groups of the OpenID Connect provider. Only new tables: nothing existing changes.
-- entries shared one by one (besides the members of their list, who see all its entries): with a user, or a group
-- of the provider. Exactly one of user_id and group_id is set (made sure by the application, as for list_share).
-- role: 1 viewer (reads), 2 editor (also changes and completes it; moving, trashing and sharing it stay with the
-- members of its list). The shares go when the entry moves to another list.
CREATE TABLE `todo_share` (
	`id` int NOT NULL AUTO_INCREMENT,
	`todo_id` int NOT NULL,
	`user_id` int DEFAULT NULL,
	`group_id` int DEFAULT NULL,
	`role` tinyint NOT NULL,
	`created_by` int DEFAULT NULL,
	`created_at` datetime NOT NULL,
	PRIMARY KEY (`id`),
	UNIQUE KEY `todo_share_user` (`todo_id`, `user_id`),
	UNIQUE KEY `todo_share_group` (`todo_id`, `group_id`),
	KEY `todo_share_user_id` (`user_id`),
	KEY `todo_share_group_id` (`group_id`),
	KEY `todo_share_created_by` (`created_by`),
	CONSTRAINT `todo_share_check_role` CHECK (`role` IN (1, 2)),
	CONSTRAINT `todo_share_todo_id` FOREIGN KEY (`todo_id`)
		REFERENCES `todo` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_share_user_id_users` FOREIGN KEY (`user_id`)
		REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_share_group_id_groups` FOREIGN KEY (`group_id`)
		REFERENCES `oidc_groups` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_share_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

-- an entry shared with an e-mail address which no user has yet (as list_invite)
CREATE TABLE `todo_invite` (
	`todo_id` int NOT NULL,
	`email` varchar(320) NOT NULL,
	`role` tinyint NOT NULL,
	`created_by` int DEFAULT NULL,
	`created_at` datetime NOT NULL,
	PRIMARY KEY (`todo_id`, `email`),
	KEY `todo_invite_email` (`email`),
	KEY `todo_invite_created_by` (`created_by`),
	CONSTRAINT `todo_invite_check_role` CHECK (`role` IN (1, 2)),
	CONSTRAINT `todo_invite_todo_id` FOREIGN KEY (`todo_id`)
		REFERENCES `todo` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_invite_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

UPDATE `settings` SET `value` = "22" WHERE `key` = "db.version";
