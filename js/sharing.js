// Sharing a list (queries/list-share.php and its neighbours): the requests, and the dialog which makes them. Each
// request returns a promise (postAction: the answer of the server, or a failure for reportFailure()).
import { state } from './state.js';
import { log } from './log.js';
import { showToast } from './toast.js';
import { postAction, reportFailure, reportLoadFailure } from './api.js';
import { openDialog, closeDialog } from './dialogs.js';
import { fillIn, iconButton } from './html.js';
import { showList } from './render.js';
import { loadLists } from './load.js';
import { listById, mayInList, ownLists } from './roles.js';

// who shares the list: { role, owner, members, invites, groups, groupSharing } (see query-list-shares.php)
export function loadShares(listId) {
    return $.ajax({ url: 'queries/query-list-shares.php', data: { list_id: listId }, dataType: 'json' });
}

// shares the list with a user (type "user", name: their e-mail address; an invitation if nobody has it yet) or a
// group (type "group", name: the group's name) as "viewer", "editor" or "manager"; also changes the role
export function shareList(listId, type, name, role) {
    return postAction('queries/list-share.php', { list_id: listId, type: type, name: name, role: role });
}

// changes the role of a member: type "user" or "group", with its id
export function changeShareRole(listId, type, id, role) {
    return postAction('queries/list-share.php', { list_id: listId, type: type, id: id, role: role });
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

// ---- a single entry (queries/todo-share.php and its neighbours): the same for one entry, as "viewer" or "editor"

// who shares the entry: { me, role, manage (whether the user may share it), owner, members, invites, groups,
// groupSharing } (see query-todo-shares.php)
export function loadEntryShares(todoId) {
    return $.ajax({ url: 'queries/query-todo-shares.php', data: { todo_id: todoId }, dataType: 'json' });
}

export function shareEntry(todoId, type, name, role) {
    return postAction('queries/todo-share.php', { todo_id: todoId, type: type, name: name, role: role });
}

export function changeEntryShareRole(todoId, type, id, role) {
    return postAction('queries/todo-share.php', { todo_id: todoId, type: type, id: id, role: role });
}

export function unshareEntry(todoId, type, key) {
    var data = { todo_id: todoId, type: type };
    data[type === 'invite' ? 'email' : 'id'] = key;
    return postAction('queries/todo-unshare.php', data);
}

// the current user removes an entry shared with them from their entries shared with them
export function leaveEntry(todoId) {
    return postAction('queries/todo-leave.php', { todo_id: todoId });
}

// ---- the dialog (index.php, #share_dialog): who shares the list which is shown; its managers and its owner add
// users (by e-mail address) and groups, change their roles and remove them; a member leaves the list

// the list of the dialog, and what query-list-shares.php said about it (null while it loads)
var shareListId = null;
var shares = null;

function memberLine(name, detail, roleHtml, removable) {
    var line = $('<li class="share_member"></li>');
    $('<span class="share_who"></span>').append($('<span class="share_name"></span>').text(name))
        .append(detail ? $('<span class="share_detail"></span>').text(detail) : null).appendTo(line);
    line.append(roleHtml);
    if (removable) {
        line.append($(iconButton('', 'share_remove', 'delete', $T('SHARE_REMOVE'))).removeAttr('id'));
    }
    return line;
}

// the role of a member: a choice for those who manage the list (not their own), the name of the role otherwise
function roleControl(role, editable, name) {
    if (!editable) {
        return $('<span class="share_role"></span>').text($T('ROLE_' + role.toUpperCase()));
    }
    var select = $('<select class="share_member_role"></select>').attr('aria-label', fillIn($T('SHARE_ROLE_OF'), { name: name }));
    ['viewer', 'editor', 'manager'].forEach(function(value) {
        select.append($('<option></option>').val(value).text($T('ROLE_' + value.toUpperCase())));
    });
    return select.val(role);
}

function renderShares() {
    var manage = shares.role === 'owner' || shares.role === 'manager';
    $('#share_dialog').toggleClass('share_manage', manage);
    $('#share_owner').text(fillIn($T('SHARE_OWNER'), { name: shares.owner.name }) +
        (shares.owner.id === shares.me ? ' ' + $T('SHARE_YOU') : ''));
    var list = $('#share_members').empty();
    shares.members.forEach(function(member) {
        var you = member.type === 'user' && member.id === shares.me;
        var detail = member.type === 'group' ? $T('SHARE_GROUP') :
            (member.email !== null && member.email !== member.name ? member.email : '') + (you ? ' ' + $T('SHARE_YOU') : '');
        var line = memberLine(member.name, detail.trim(), roleControl(member.role, manage && !you, member.name), manage && !you);
        line.data('share', { type: member.type, id: member.id, name: member.name, role: member.role });
        list.append(line);
    });
    shares.invites.forEach(function(invite) {
        var line = memberLine(invite.email, $T('SHARE_INVITED'), roleControl(invite.role, manage, invite.email), manage);
        line.data('share', { type: 'invite', email: invite.email, name: invite.email, role: invite.role });
        list.append(line);
    });
    if (shares.members.length === 0 && shares.invites.length === 0) {
        list.append($('<li class="share_none"></li>').text($T('SHARE_NOBODY')));
    }
    $('#share_group_line').prop('hidden', !shares.groupSharing);
    var groups = $('#share_groups').empty();
    shares.groups.forEach(function(group) {
        groups.append($('<option></option>').val(group));
    });
}

function refreshShares() {
    var id = shareListId;
    return loadShares(id).done(function(answer) {
        if (shareListId !== id) {
            return;
        }
        shares = answer;
        renderShares();
    }).fail(reportLoadFailure);
}

// after a change: the dialog, and the tabs (which mark the shared lists)
function changed(message) {
    if (message) {
        showToast(message);
    }
    refreshShares();
    loadLists();
}

// the list which is shown
export function openShareDialog() {
    var list = listById(state.reloadData.list_id);
    if (list === undefined) {
        return;
    }
    shareListId = list.id;
    shares = null;
    var manage = mayInList('manager', list.id);
    $('#share_dialog_title').text(fillIn($T(manage ? 'SHARE_LIST_TITLE' : 'LIST_MEMBERS_TITLE'), { name: list.name }));
    $('#share_dialog').toggleClass('share_manage', manage);
    $('#share_owner').text('…');
    $('#share_members').empty();
    $('#share_email, #share_group').val('');
    $('#share_role').val('editor');
    $('#share_leave').prop('hidden', list.role === 'owner');
    openDialog('#share_dialog');
    refreshShares();
}

// "Add": the e-mail address, or else the group
export function addShare() {
    var email = $('#share_email').val().trim();
    var group = $('#share_group').val().trim();
    if (email === '' && group === '') {
        $('#share_email').trigger('focus');
        return;
    }
    var type = email !== '' ? 'user' : 'group';
    shareList(shareListId, type, email !== '' ? email : group, $('#share_role').val()).then(function(answer) {
        log($T('SHARED_SUCCESSFUL'));
        $(email !== '' ? '#share_email' : '#share_group').val('');
        changed(answer.type === 'invite' ? fillIn($T('SHARE_INVITE_SENT'), { email: email }) : $T('SHARED_SUCCESSFUL'));
    }, function(failure) {
        reportFailure('ERROR_WHILE_SHARING', failure);
    });
}

// a new role chosen for a member or an invitation
function changeRole(share, role) {
    var request = share.type === 'invite' ? shareList(shareListId, 'user', share.email, role) :
        changeShareRole(shareListId, share.type, share.id, role);
    request.then(function() {
        log($T('SHARE_ROLE_CHANGED'));
        changed(fillIn($T('SHARE_ROLE_CHANGED'), { name: share.name, role: $T('ROLE_' + role.toUpperCase()) }));
    }, function(failure) {
        reportFailure('ERROR_WHILE_SHARING', failure);
        refreshShares();
    });
}

function removeShare(share) {
    if (!confirm(fillIn($T('CONFIRM_UNSHARE'), { name: share.name }))) {
        return;
    }
    unshareList(shareListId, share.type, share.type === 'invite' ? share.email : share.id).then(function() {
        log($T('UNSHARED_SUCCESSFUL'));
        changed($T('UNSHARED_SUCCESSFUL'));
    }, function(failure) {
        reportFailure('ERROR_WHILE_SHARING', failure);
        refreshShares();
    });
}

// "Leave list" (the menu, or the dialog): the list is gone from the tabs, the first own list is shown
export function leaveCurrentList() {
    var list = listById(state.reloadData.list_id);
    if (list === undefined || list.role === 'owner' || !confirm(fillIn($T('CONFIRM_LEAVE_LIST'), { name: list.name, owner: list.owner }))) {
        return;
    }
    leaveList(list.id).then(function() {
        log($T('LEFT_LIST_SUCCESSFUL'));
        showToast(fillIn($T('LEFT_LIST_SUCCESSFUL'), { name: list.name }));
        closeDialog('#share_dialog');
        loadLists().done(function() {
            showList(ownLists()[0].id);
        });
    }, function(failure) {
        reportFailure('ERROR_WHILE_SHARING', failure);
    });
}

export function setupShareDialog() {
    $('#share_add').on('click', addShare);
    $('#share_email, #share_group').on('keydown', function(e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            addShare();
        }
    });
    $('#share_form').on('submit', function(e) { e.preventDefault(); });
    $('#share_members').on('change', '.share_member_role', function() {
        changeRole($(this).closest('.share_member').data('share'), $(this).val());
    }).on('click', '.share_remove', function() {
        removeShare($(this).closest('.share_member').data('share'));
    });
    $('#share_leave').on('click', leaveCurrentList);
    $('#share_dialog').on('close', function() {
        shareListId = null;
    });
}
