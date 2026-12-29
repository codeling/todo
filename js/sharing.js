// Sharing a list (queries/list-share.php and its neighbours): the requests of the share dialog. Each returns a
// promise (postAction: the answer of the server, or a failure for reportFailure()).
import { postAction } from './api.js';

// who shares the list: { role, owner, members, invites, groups, groupSharing } (see query-list-shares.php)
export function loadShares(listId) {
    return $.ajax({ url: 'queries/query-list-shares.php', data: { list_id: listId }, dataType: 'json' });
}

// shares the list with a user (type "user", name: their e-mail address; an invitation if nobody has it yet) or a
// group (type "group", name: the group's name) as "viewer", "editor" or "manager"; also changes the role
export function shareList(listId, type, name, role) {
    return postAction('queries/list-share.php', { list_id: listId, type: type, name: name, role: role });
}

// ends a share: type "user" or "group" with key = the id, "invite" with key = the e-mail address
export function unshareList(listId, type, key) {
    var data = { list_id: listId, type: type };
    data[type === 'invite' ? 'email' : 'id'] = key;
    return postAction('queries/list-unshare.php', data);
}

// the current user leaves a list shared with them
export function leaveList(listId) {
    return postAction('queries/list-leave.php', { list_id: listId });
}
