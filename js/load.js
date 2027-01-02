// Loading the lists, the entries and the tags from the server, and showing them.
import { state } from './state.js';
import { notify } from './toast.js';
import { log } from './log.js';
import { postAction, reportLoadFailure } from './api.js';
import { renderLists, refreshView, showList } from './render.js';
import { fillIn } from './html.js';
import { ownLists, isSharedView, SHARED_VIEW } from './roles.js';

function toggleWorking(show) {
    $('#working').css('display', show? 'block':'none');
}


// returns a promise which is resolved when all requests are finished (also failed ones)
export function reload() {
    log($T('LOADING_TODO_LIST'));
    // recurring entries which are due are copied first; that modifies data,
    // so it is a POST request (with CSRF token) and not part of loading the list
    var todosLoaded = postAction('queries/reactivate-due.php').then(loadTodos, loadTodos);
    var listsLoaded = loadLists();
    return $.when(todosLoaded.catch($.noop), listsLoaded.catch($.noop));
}


// the lists of the user (the tabs, in their order), e.g. after one was renamed; returns the request
export function loadLists() {
    return $.ajax({
        url: 'queries/query-lists.php',
        type: 'GET',
        dataType: 'text'
    }).done( function(responseText, status, jqXHR) {
        state.sharedEntries = jqXHR.getResponseHeader('X-Todo-Shared-Entries') || '0-0';
        try {
            state.lists = JSON.parse(responseText);
        } catch (e) {
            notify($T('SERVER_DELIVERED_INVALID_DATA')+': "'+responseText+
                '";'+$T('JSON_PARSER_MESSAGE')+' : '+e);
        }
        renderLists();
    }).fail(reportLoadFailure);
}


// the list and its revision (query-todos.php sends it) of the entries which are shown: a newer revision of the list
// (in query-lists.php) means that someone changed them (as text: the view "Shared with me" has one like
// state.sharedEntries)
var shownRevision = { list: null, revision: null };

// what query-todos.php and query-tags.php are asked for: the list, or the view "Shared with me"
function viewParams(params) {
    if (!isSharedView()) {
        return $.extend({ list_id: state.reloadData.list_id }, params);
    }
    return $.extend({ view: SHARED_VIEW }, params);
}

function loadTodos() {
    var listId = state.reloadData.list_id;
    return $.ajax({
        url: 'queries/query-todos.php',
        type: 'GET',
        dataType: 'text',
        data: viewParams({ age: state.reloadData.age, incomplete: state.reloadData.incomplete })
    }).done(function(responseText, status, jqXHR) {
        shownRevision = { list: listId, revision: jqXHR.getResponseHeader('X-Todo-List-Revision') };
        try {
            state.itemList = JSON.parse(responseText);
        } catch (e) {
            notify($T('SERVER_DELIVERED_INVALID_DATA')+': "'+responseText+
                '";'+$T('JSON_PARSER_MESSAGE')+' : '+e);
        }
        for (var i=0; i<state.itemList.length; ++i) {
            // make "proper" Todo items out of the loaded values:
            state.itemList[i].id        = parseInt(state.itemList[i].id);
            state.itemList[i].effort    = parseInt(state.itemList[i].effort);
            state.itemList[i].completed = parseInt(state.itemList[i].completed);
            state.itemList[i].version   = parseInt(state.itemList[i].version);
            state.itemList[i].recurrenceMode = parseInt(state.itemList[i].recurrenceMode);
            state.itemList[i].recurrenceInterval = parseInt(state.itemList[i].recurrenceInterval);
            state.itemList[i].recurrenceAnchor = parseInt(state.itemList[i].recurrenceAnchor);
            state.itemList[i].dueFixed = parseInt(state.itemList[i].dueFixed) || 0;
        }
        refreshView();
        log($T('LOADING_FINISHED'));
    }).fail(reportLoadFailure);
}


export function refresh() {
    toggleWorking(true);
    reload().always(function() {
        toggleWorking(false);
    });
}


// ---- what others changed: the members of a shared list see each other's changes ----
//
// While the page is visible it asks the server for the lists every POLL_SECONDS (and when it becomes visible
// again, or gets the focus): a list which is new, gone or renamed changes the tabs, and the entries are loaded again
// when the revision of the list which is shown is newer than theirs. Not while the user is in the middle of
// something (a dialog is open, or a request is running): the next time then. The page's own changes count up the
// revision as well, so after them the entries are loaded once more, which shows the same.
const POLL_SECONDS = 60;
const POLL_MIN_SECONDS = 10;
var lastPoll = 0;

// the lists as they are compared: everything but the revisions (and whether there is a tab "Shared with me")
function listsKey(lists, sharedEntries) {
    return JSON.stringify((lists || []).map(function(list) { return [list.id, list.name, list.role, list.owner, list.shared]; })) +
        (sharedEntries.split('-')[0] === '0' ? '' : ' shared');
}

// Asks the server; force: also right after the last time (for the tests: window.todoApp.poll). Returns the request.
export function poll(force) {
    var now = Date.now();
    if (!force && (document.visibilityState !== 'visible' || now - lastPoll < POLL_MIN_SECONDS * 1000)) {
        return $.Deferred().resolve().promise();
    }
    lastPoll = now;
    return $.ajax({ url: 'queries/query-lists.php', type: 'GET', dataType: 'json' }).done(function(lists, status, jqXHR) {
        var shown = state.reloadData.list_id;
        var before = (state.lists || []).find(function(list) { return list.id == shown; });
        var sharedEntries = jqXHR.getResponseHeader('X-Todo-Shared-Entries') || '0-0';
        var changedLists = listsKey(lists, sharedEntries) !== listsKey(state.lists, state.sharedEntries);
        state.lists = lists;
        state.sharedEntries = sharedEntries;
        // (the view "Shared with me" stays while it is shown, also when nothing is shared any more)
        var current = isSharedView() ? { revision: sharedEntries } : lists.find(function(list) { return list.id == shown; });
        if (current === undefined) {
            // the list was deleted, or is no longer shared with the user
            if (before !== undefined) {
                notify(fillIn($T('LIST_GONE'), { name: before.name }));
            }
            renderLists();
            showList(ownLists()[0].id);
            return;
        }
        if (changedLists) {
            renderLists();
        }
        var busy = document.querySelector('dialog[open]') !== null || $.active > 1;
        if (!busy && shownRevision.list == shown && shownRevision.revision !== null && String(current.revision) !== shownRevision.revision) {
            log($T('LIST_CHANGED_ELSEWHERE'));
            loadTodos();
            reloadTagList();
        }
    });
    // (a failure is not reported: the next time will do; a login which expired is handled by api.js at the next action)
}

export function startPolling() {
    window.setInterval(poll, POLL_SECONDS * 1000);
    document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible') {
            poll();
        }
    });
    window.addEventListener('focus', function() { poll(); });
}


export function reloadTagList() {
    $.ajax({
        url: 'queries/query-tags.php',
        data: viewParams({}),
        dataType: 'json',
        success: function (tags) {
            state.tagList = tags;
        },
        error: reportLoadFailure,
        cache: false
    });
}
