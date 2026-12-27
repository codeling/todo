// The dialog of a list (index.php, #list_dialog): a new list, or the current one with its name, its place among the
// tabs (the buttons move it at once, the order is saved right away), moving all its entries to another list (and
// then deleting it: two lists become one), and deleting it with its entries.
import { state } from './state.js';
import { log } from './log.js';
import { postAction, reportFailure, reportLoadFailure } from './api.js';
import { openDialog, closeDialog } from './dialogs.js';
import { renderLists, showList } from './render.js';
import { loadLists } from './load.js';

// "{entries} entries" with { entries: 3 } => "3 entries" (the placeholders of the language strings)
function fillIn(text, values) {
    return text.replace(/\{(\w+)\}/g, function(match, name) {
        return Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match;
    });
}

// the number of entries of the list in the dialog (query-list-info.php), null until they are loaded; deleting
// the list sends it, and the server deletes nothing if there are others by now
var listInfo = null;

function dialogListId() {
    return parseInt($('#list_id').val());
}

function indexOfList(id) {
    for (var i = 0; i < state.lists.length; ++i) {
        if (state.lists[i].id == id) {
            return i;
        }
    }
    return -1;
}

// the lists which the entries can be moved to: all others (the choice is kept when the tabs move)
function fillMoveTargets() {
    var id = dialogListId();
    var selected = $('#list_move_target').val();
    var select = $('#list_move_target').empty();
    state.lists.forEach(function(list) {
        if (list.id != id) {
            select.append($('<option></option>').val(list.id).text(list.name));
        }
    });
    if (selected !== null && select.find('option').filter(function() { return this.value === selected; }).length > 0) {
        select.val(selected);
    }
}

// the buttons which depend on the place of the list and on the number of lists
function updateListButtons() {
    fillMoveTargets();
    var single = state.lists.length < 2;
    $('#list_move_target, #list_move_delete').prop('disabled', single);
    $('#list_move_entries').prop('disabled', single || listInfo === null);
    var index = indexOfList(dialogListId());
    $('#list_move_earlier').prop('disabled', index <= 0);
    $('#list_move_later').prop('disabled', index < 0 || index >= state.lists.length - 1);
    // (the last list is kept, the server refuses to delete it)
    $('#list_delete').prop('disabled', listInfo === null || state.lists.length < 2)
        .attr('title', state.lists.length < 2 ? $T('LAST_LIST') : null);
}

// a new list: only the name; the field has the focus, as there is nothing else to do
export function openNewListDialog() {
    $('#list_dialog').addClass('newList');
    $('#list_dialog_title').text($T('NEW_LIST'));
    $('#list_id').val('');
    $('#list_name').val('');
    openDialog('#list_dialog');
    $('#list_name').trigger('focus');
}

// the list which is shown
export function openEditListDialog() {
    var index = indexOfList(state.reloadData.list_id);
    if (index < 0) {
        return;
    }
    var list = state.lists[index];
    $('#list_dialog').removeClass('newList');
    $('#list_dialog_title').text($T('EDIT_LIST'));
    $('#list_id').val(list.id);
    $('#list_name').val(list.name);
    $('#list_entries').val('…');
    $('#list_move_target').empty();
    $('#list_move_delete').prop('checked', false);
    listInfo = null;
    updateListButtons();
    openDialog('#list_dialog');
    $.ajax({
        url: 'queries/query-list-info.php',
        data: { list_id: list.id },
        dataType: 'json'
    }).done(function(info) {
        if (dialogListId() != list.id) {
            return;
        }
        listInfo = info;
        $('#list_entries').val(fillIn($T('LIST_ENTRIES_INFO'), info));
        updateListButtons();
    }).fail(reportLoadFailure);
}

// Save: creates the new list and shows it, or renames the list
export function saveList() {
    var name = $('#list_name').val();
    if ($('#list_dialog').hasClass('newList')) {
        postAction('queries/list-create.php', { list_name: name }).then(function(answer) {
            log($T('CREATED_LIST_SUCCESSFUL'));
            closeDialog('#list_dialog');
            showList(answer.id);
        }, function(failure) {
            reportFailure('ERROR_WHILE_CREATING', failure);
        });
        return;
    }
    postAction('queries/list-rename.php', { id: dialogListId(), list_name: name }).then(function() {
        log($T('EDITED_LIST_SUCCESSFUL'));
        closeDialog('#list_dialog');
        loadLists();
    }, function(failure) {
        reportFailure('ERROR_WHILE_MODIFYING', failure);
    });
}

// Delete, after the user agreed to delete the number of entries which the dialog shows; then the first list is
// shown if the deleted one was shown
export function deleteList() {
    var id = dialogListId();
    var list = state.lists[indexOfList(id)];
    if (listInfo === null || list === undefined) {
        return;
    }
    var question = listInfo.entries == 0 ? $T('CONFIRM_DELETE_EMPTY_LIST') : $T('CONFIRM_DELETE_LIST');
    if (!confirm(fillIn(question, { name: list.name, entries: listInfo.entries }))) {
        return;
    }
    postAction('queries/list-delete.php', { id: id, entries: listInfo.entries }).then(function() {
        log($T('DELETED_LIST_SUCCESSFUL'));
        closeDialog('#list_dialog');
        state.lists.splice(indexOfList(id), 1);
        if (state.reloadData.list_id == id) {
            showList(state.lists[0].id);
        } else {
            loadLists();
        }
    }, function(failure) {
        reportFailure('ERROR_WHILE_DELETING', failure);
    });
}

// "Move all": the entries go to the chosen list (on the server in one step), with "then delete this list" the list
// is deleted afterwards; the list with the entries is shown then
export function moveAllEntries() {
    var id = dialogListId();
    var list = state.lists[indexOfList(id)];
    var targetId = $('#list_move_target').val();
    var target = state.lists[indexOfList(targetId)];
    if (listInfo === null || list === undefined || target === undefined) {
        return;
    }
    var deleteList = $('#list_move_delete').prop('checked');
    var question = $T(deleteList ? 'CONFIRM_MOVE_ENTRIES_DELETE' : 'CONFIRM_MOVE_ENTRIES');
    if (!confirm(fillIn(question, { name: list.name, entries: listInfo.entries, target: target.name }))) {
        return;
    }
    postAction('queries/list-move-entries.php', { id: id, target_id: target.id, delete: deleteList ? 1 : 0 }).then(function(answer) {
        log(fillIn($T('MOVED_ENTRIES_SUCCESSFUL'), answer));
        if (deleteList) {
            log($T('DELETED_LIST_SUCCESSFUL'));
        }
        closeDialog('#list_dialog');
        showList(target.id);
    }, function(failure) {
        reportFailure('ERROR_WHILE_MODIFYING', failure);
    });
}

// the buttons "Move left" (-1) and "Move right" (1): the tabs show the new order at once, the server saves it;
// if it refuses, the order of the server is shown again
export function moveList(step) {
    var index = indexOfList(dialogListId());
    var other = index + step;
    if (index < 0 || other < 0 || other >= state.lists.length) {
        return;
    }
    var moved = state.lists[index];
    state.lists[index] = state.lists[other];
    state.lists[other] = moved;
    renderLists();
    updateListButtons();
    var ids = state.lists.map(function(list) { return list.id; }).join(',');
    postAction('queries/list-order.php', { ids: ids }).catch(function(failure) {
        reportFailure('ERROR_WHILE_MODIFYING', failure);
        loadLists().always(updateListButtons);
    });
}
