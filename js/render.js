// Showing the entries: the table, the progress bar, the lists and the tags, as HTML built by string
// concatenation. Everything which comes from the user or the database goes through escapeHtml() or
// textToHtml(). The buttons of the rows call the actions (actions.js, dialogs.js) and the list of the
// lists reloads (load.js); they call back here to show the result. So render.js, actions.js, dialogs.js
// and load.js import each other, which is fine as long as they only call each other's functions when
// an event happens, and not while the modules are loaded.
import { state } from './state.js';
import { parseDate, parseDay, formatDate, dateDiffInDays } from './dates.js';
import { escapeHtml, textToHtml, icon, iconButton, fillIn } from './html.js';
import { ItemSort, getTodoWithTag, dueSection } from './items.js';
import { toggleCompleted, setTrashed } from './actions.js';
import { modifyItem } from './dialogs.js';
import { reload, reloadTagList } from './load.js';
import { listRole, mayInList, mayOnEntry, mayInListOfEntry, isSharedView, SHARED_VIEW } from './roles.js';

// shows the tags, the table and the progress bar again after the list changed
export function refreshView() {
    renderTagBar();
    renderTable();
    updateProgress();
    updateMenu();
}


// "Empty trash" is only there if there is something in the trash (and the user may empty it)
function updateMenu() {
    var hasTrash = state.itemList.some(function(item) { return item.deleted == 1; });
    $('#emptyTrash').prop('hidden', !hasTrash || !mayInList('manager'));
}

// What the user may do in the list which is shown (js/roles.js): a viewer only reads it (no line to enter
// entries, no checkboxes, the dialog of an entry shows it), an editor changes entries, a manager also the list
// and who shares it, the owner also deletes it and has its tags. Called when the list or the lists change.
// The view "Shared with me" is no list: nothing is entered there, and the menu has nothing for it.
export function applyListRole() {
    var role = listRole();
    var shared = isSharedView();
    $('#mainContent').attr('data-list-role', shared ? SHARED_VIEW : role);
    $('#inputform').prop('hidden', !mayInList('editor'));
    $('#editList').prop('hidden', !mayInList('manager'));
    $('#manageTags').prop('hidden', role !== 'owner');
    $('#shareList').prop('hidden', !mayInList('manager'));
    $('#listMembers').prop('hidden', shared || mayInList('manager'));
    $('#leaveList').prop('hidden', shared || role === 'owner');
}


// the checkbox completes the entry, a tap on the entry opens its dialog (which has all other actions: change,
// do today, reactivate), the button at the right moves it to the trash or back
function setListener(id) {
    $('#completed'+id).on('click', function() {
        toggleCompleted(id);
    });
    $('#open'+id).on('click', function() {
        modifyItem(id);
    });
    $('#trash'+id).on('click', function() {
        setTrashed(id, true);
    });
    $('#restore'+id).on('click', function() {
        setTrashed(id, false);
    });
}


function getRecurrenceString(recurrenceMode, recurrenceInterval)
{
    var unit = $('#modify_recurrenceMode option[value="'+recurrenceMode+'"]').text();
    if (recurrenceMode == 0)
    {
        return unit;
    }
    return $T('RECURRENCE_EVERY')+' '+recurrenceInterval+' '+unit;
}


// The open entries are in sections: "Overdue" and "Today" (fixed due dates) above all others ("Later"). The
// headings are only there if one of the first two has entries, so a list without fixed due dates looks as before;
// with "Today only" only these two are shown (and a line which says that there is nothing, if so).
export function renderTable() {
    clearTable();
    var filtered = filterList();
    var today = new Date();
    var sections = filtered.map(function(item) { return dueSection(item, today); });
    var counts = { overdue: 0, today: 0, later: 0 };
    sections.forEach(function(section) {
        if (section != null) {
            counts[section]++;
        }
    });
    var urgent = counts.overdue + counts.today;
    if (state.todayOnly && urgent == 0) {
        $('#todoList').append($('<li class="sectionEmpty"></li>').text($T('NOTHING_DUE_TODAY')));
        return;
    }
    var current = null;
    for (var i=0; i<filtered.length; i++) {
        var section = sections[i];
        if (state.todayOnly && section != 'overdue' && section != 'today') {
            continue;
        }
        if (urgent > 0 && section != null && section != current) {
            renderSectionHeading(section, counts[section]);
            current = section;
        }
        renderItem(filtered[i], section, today);
    }
}


function renderSectionHeading(section, count) {
    var key = 'SECTION_' + section.toUpperCase();
    var heading = $('<h2 class="sectionTitle"></h2>').text($T(key))
        .append($('<span class="sectionCount"></span>').text(count));
    $('<li class="sectionHeading"></li>').attr('data-section', section).append(heading).appendTo('#todoList');
}


// the toggle "Today only" in the header
export function toggleTodayOnly() {
    state.todayOnly = !state.todayOnly;
    var label = $T(state.todayOnly ? 'TODAY_ONLY_HIDE' : 'TODAY_ONLY');
    $('#todayOnly').attr({ 'aria-pressed': state.todayOnly ? 'true' : 'false', title: label, 'aria-label': label });
    setEnterFixed(state.todayOnly);
    renderTable();
}


// the tooltip of the tab of a list: who shares it, and the role of the user in it
function listTabTitle(list) {
    if (list.owner !== null) {
        return fillIn($T('LIST_SHARED_BY'), { owner: list.owner, role: $T('ROLE_' + list.role.toUpperCase()) });
    }
    return list.shared ? $T('LIST_SHARED_BY_YOU') : null;
}

// the lists: a button for each (a tab), the one which is shown is marked; at the end a button for a new list
// (main.js connects it, it opens the dialog of lists.js). The lists which others share with the user show the
// name of their owner, the own lists which are shared the icon of sharing.
export function renderLists() {
    $('#lists').empty();
    for (var i=0; i<state.lists.length; ++i) {
        var list = state.lists[i];
        var tab = $('<button type="button" class="listTab"></button>').text(list.name)
            .attr('aria-current', list.id == state.reloadData.list_id ? 'true' : 'false')
            .attr('data-list-id', list.id).attr('title', listTabTitle(list)).appendTo('#lists');
        if (list.owner !== null) {
            tab.addClass('listShared').append($('<span class="listOwner"></span>').text(list.owner));
        } else if (list.shared) {
            tab.addClass('listShared').prepend(icon('share'));
        }
    }
    // the entries shared with the user one by one: a tab after the lists, while there are some (or it is shown)
    if (state.sharedEntries.split('-')[0] !== '0' || isSharedView()) {
        $('<button type="button" class="listTab listShared listSharedView"></button>').text($T('SHARED_WITH_ME'))
            .prepend(icon('share')).attr('aria-current', isSharedView() ? 'true' : 'false')
            .attr('data-list-id', SHARED_VIEW).appendTo('#lists');
    }
    $('<button type="button" class="listAdd" id="newListTab"></button>').html(icon('add'))
        .attr({ title: $T('NEW_LIST'), 'aria-label': $T('NEW_LIST') }).appendTo('#lists');
    $('#lists .listTab').on('click', function() {
        var id = $(this).attr('data-list-id');
        if (id == state.reloadData.list_id) {
            return;
        }
        showList(id);
    });

    // (entries can be moved only to lists where the user may change entries)
    $('#modify_list').empty();
    for (var j=0; j<state.lists.length; ++j) {
        $('#modify_list').append($('<option></option>').val(state.lists[j].id).text(state.lists[j].name)
            .prop('disabled', !mayInList('editor', state.lists[j].id)));
    }
    applyListRole();
    // (the entries may have come first: their checkboxes and buttons depend on the role)
    if (state.itemList !== undefined) {
        refreshView();
    }
}


// shows another list (a tab, or a list which was just created): its entries and its tags
export function showList(id) {
    state.reloadData.list_id = id;
    // (the tags of the other list are other tags)
    state.filterTags = [];
    $('#lists .listTab').each(function() {
        $(this).attr('aria-current', $(this).attr('data-list-id') == id ? 'true' : 'false');
    });
    applyListRole();
    reload();
    reloadTagList();
}


function filterList() {
    var result;
    if (state.filterTags.length == 0) {
        result = state.itemList.slice(0);
    } else {
        result = getTodoWithTag(state.filterTags);
    }
    result.sort(ItemSort);
    return result;
}


function updateProgress() {
    var open = 0;
    var done = 0;
    for (var i=0; i<state.itemList.length; i++) {
        if (state.itemList[i].deleted == 1) {
            continue;
        }
        if (state.itemList[i].completed == 0) {
            open++;
        } else {
            done++;
        }
    }
    var count = done+open;
    var progressWidth = 100; // in percent
    // without entries there is nothing to divide by
    var openPercent = (count == 0) ? 0 : progressWidth*open/count;
    var donePercent = (count == 0) ? 0 : progressWidth*done/count;
    $('#progress_todo').css('width', openPercent+'%');
    $('#progress_done').css('width', donePercent+'%');
    $('#progress_todo').attr('title', $T('OPEN')+': '+open);
    $('#progress_done').attr('title', $T('DONE')+': '+Math.round(donePercent) + ' % ('+done+') '+$T('SINCE_DAYS_PREFIX')+state.reloadData.age+$T('SINCE_DAYS_POSTFIX'));
}


function clearTable()
{
    $("#todoList").empty();
}


// the tags of an entry as plain chips (text only; the names are escaped like all texts of the page)
function tagChipsHtml(tags) {
    return tags.map(function(tag) { return tag.trim(); }).filter(function(tag) { return tag != ''; })
        .map(function(tag) { return '<span class="tagChip">'+escapeHtml(tag)+'</span>'; }).join('');
}


// the tooltip of an entry: when it was created, how it recurs, when it was done
function todoTooltip(it) {
    var createDate = parseDate(it.creationDate);
    var complDate = parseDate(it.completionDate);
    // label of the recurrence option (DOM text), goes into an HTML attribute:
    var repetition = escapeHtml(getRecurrenceString(it.recurrenceMode, it.recurrenceInterval));
    return $T('CREATED')+': '+formatDate(createDate, true)+'; '+$T('RECURRENCE')+': '+repetition+
        ((it.completed != 0)? '; '+$T('DONE')+': '+formatDate(complDate, true):'');
}


// the text of an entry and, below it, what else there is to know: a note, that it recurs, when it starts (if that
// is still to come), its tags
function todoTitleHtml(it) {
    var meta = '';
    if (it.notes != null && it.notes != '') {
        meta += '<span class="note" title="'+textToHtml(it.notes)+'">'+icon('note')+'</span>';
    }
    if (it.recurrenceMode != 0) {
        meta += '<span class="recurring" title="'+escapeHtml(getRecurrenceString(it.recurrenceMode, it.recurrenceInterval))+'">'+icon('repeat')+'</span>';
    }
    var start = parseDay(it.start);
    if (it.completed == 0 && start != null && start > new Date()) {
        meta += '<span class="todoStart">'+escapeHtml($T('START'))+' '+formatDate(start)+'</span>';
    }
    // shared one by one: the icon of sharing, in the view "Shared with me" the owner instead
    if (isSharedView() && it.owner) {
        var shareTitle = fillIn($T('LIST_SHARED_BY'), { owner: it.owner, role: $T('ROLE_' + String(it.role).toUpperCase()) });
        meta += '<span class="todoOwner" title="'+escapeHtml(shareTitle)+'">'+escapeHtml(it.owner)+'</span>';
    } else if (it.shared) {
        meta += '<span class="todoShared" title="'+escapeHtml($T('ENTRY_SHARED'))+'">'+icon('share')+'</span>';
    }
    if (it.tags.length > 0) {
        meta += '<span class="todo_item_tags">'+tagChipsHtml(it.tags)+'</span>';
    }
    return '<span class="todoTitle">'+textToHtml(it.todo)+'</span>'+(meta == '' ? '' : '<span class="todoMeta">'+meta+'</span>');
}


// an entry in the dialog of a tag
export function tagTodoHtml(it) {
    return '<div class="tagTodo" title="'+todoTooltip(it)+'">'+todoTitleHtml(it)+'</div>';
}


// date as YYYY-MM-DD; the year is in its own span, so that it can be hidden
// on narrow screens if it is the current one
function dateHtml(date) {
    var str = formatDate(date);
    if (date == null || date.getFullYear() != new Date().getFullYear()) {
        return str;
    }
    return '<span class="date_year">'+str.substring(0, 5)+'</span>'+str.substring(5);
}


// narrow screens show the due date of a new todo as text (or a calendar icon if
// there is none) over the invisible date input
export function updateEnterDueLabel() {
    $('#enter_due_label').html(dateHtml(parseDay($('#enter_due').val())));
}


// A "Fixed date" toggle button (a pin) next to a due date input: on, the due date is a real deadline (off, it only
// orders the list). Switched on without a due date, it enters today, so that one click makes an entry for "Today";
// switched off again, that date goes away (unless it was changed).
export function setFixedDate(button, dueInput, on) {
    var due = $(dueInput);
    if (on && due.val() == '') {
        due.val(formatDate(new Date()));
        due.data('filledIn', due.val());
    } else if (!on && due.val() != '' && due.val() == due.data('filledIn')) {
        due.val('');
    }
    if (!on || due.val() != due.data('filledIn')) {
        due.removeData('filledIn');
    }
    $(button).attr('aria-pressed', on ? 'true' : 'false');
}


export function fixedDatePressed(button) {
    return $(button).attr('aria-pressed') == 'true';
}


// "Fixed date" in the line to enter an entry (see setFixedDate()). It is on by default while only overdue and today
// are shown, where an entry without it would not be seen.
export function setEnterFixed(on) {
    setFixedDate('#enter_fixed', '#enter_due', on);
    $('#enterLine').toggleClass('enterFixed', on);
    updateEnterDueLabel();
}


export function enterFixedPressed() {
    return fixedDatePressed('#enter_fixed');
}


// what the due date of an open entry is, for its tooltip: soft (it only orders the list), fixed, or fixed and
// overdue for a number of days
function dueTitle(it, section, dueDate, today) {
    if (dueDate == null || it.completed != 0) {
        return '';
    }
    if (section == 'overdue') {
        return $T('OVERDUE_SINCE_PREFIX')+(-dateDiffInDays(today, dueDate))+$T('OVERDUE_SINCE_POSTFIX');
    }
    return $T(it.dueFixed == 1 ? 'DUE_FIXED_TITLE' : 'DUE_SOFT_TITLE');
}


function renderItem(it, section, today) {
    today = today || new Date();
    section = (section === undefined) ? dueSection(it, today) : section;
    var dueDate = parseDay(it.due);
    var complDate = parseDate(it.completionDate);
    // due date for open, completion date for completed todos
    var dueHtml = (it.completed == 0) ? dateHtml(dueDate): dateHtml(complDate);
    var title = dueTitle(it, section, dueDate, today);
    // only a fixed due date can be overdue; a soft one only orders the list and is shown muted
    var line = '<li class="todoItem'+
        ((it.completed==1)?' todo_completed':'')+
        ((it.deleted==1)?' todo_deleted':'')+
        (section == 'overdue' ? ' overdue' : '')+
        (section == 'today' ? ' dueToday' : '')+
        ((section != null && dueDate != null && it.dueFixed != 1) ? ' dueSoft' : '')+
        ((section != null && dueDate != null && it.dueFixed == 1) ? ' dueFixed' : '')+
        '" id="todo'+it.id+'">';
    // deleted todos cannot be completed or reopened, and a viewer changes nothing; the trash is for the editors of
    // the list (not for someone who has the entry alone)
    var editable = mayOnEntry('editor', it);
    var trashable = mayInListOfEntry('editor', it);
    line += '<span class="completed"><input type="checkbox" id="completed'+it.id+'" '+
        ((it.completed==1)?'checked="true" ':'')+((it.deleted==1 || !editable)?'disabled ':'')+
        'aria-label="'+escapeHtml($T('DONE'))+'" /></span>';
    line += '<span class="todoBody"><button type="button" class="todoMain" id="open'+it.id+'" title="'+todoTooltip(it)+'">'+todoTitleHtml(it)+'</button>';
    line += '<span class="todoDue"'+(title == '' ? '' : ' title="'+escapeHtml(title)+'"')+'>'+dueHtml+'</span></span>';
    line += '<span class="todoActions">';
    if (!trashable) {
        // (nothing: the place stays, so that the rows line up as in other lists)
    } else if (it.deleted == 0) {
        line += iconButton('trash'+it.id, 'deleteButton', 'delete', $T('DELETE'));
    } else {
        line += iconButton('restore'+it.id, 'undeleteButton', 'restore', $T('RESTORE'));
    }
    line += '</span></li>';
    $('#todoList').append(line);
    // a just added todo has no id yet, it is rendered again when it got one
    if (it.id != -1) {
        setListener(it.id);
    }
}


// the chips above the table: one for each tag of the entries which are shown (not of all entries of the list, as
// that are too many chips on a narrow screen), with the number of those entries; a chip filters the table when it
// is pressed. The filter itself does not hide tags (any of the pressed tags counts), so they are taken from all
// loaded entries, not just from the filtered ones.
export function renderTagBar()
{
    // (the entries may not be there yet; they are shown when they arrive)
    if (state.itemList === undefined) {
        return;
    }
    var counts = {};
    state.itemList.forEach(function(item) {
        item.tags.forEach(function(name) {
            counts[name] = (counts[name] || 0) + 1;
        });
    });
    // (a tag which was deleted, renamed or merged, or whose entries are not shown any more, is no filter any more)
    state.filterTags = state.filterTags.filter(function(name) { return counts[name] !== undefined; });
    // the most used first, tags with the same count by name
    var names = Object.keys(counts).sort(function(a, b) {
        return (counts[b] - counts[a]) || (a < b ? -1 : (a > b ? 1 : 0));
    });
    $('#tagbar').empty();
    names.forEach(function(name) {
        $('<button type="button" class="tagChip tagFilter"></button>')
            .text(name)
            .append($('<span class="tagCount"></span>').text(counts[name]))
            .attr('aria-pressed', state.filterTags.indexOf(name) != -1 ? 'true' : 'false')
            .attr('data-tag', name)
            .appendTo('#tagbar');
    });
    updateTagBarOverflow();
}


// the number of rows of chips which the tag bar shows when it is not expanded
const TAG_BAR_ROWS = 2;

// A list with many tags would take most of a narrow screen, so the tag bar shows TAG_BAR_ROWS rows of chips and a
// button ("+3 ▾") for the rest. The chips which do not fit are inert (not reachable by keyboard while hidden). The
// button is only there if some chips do not fit.
export function updateTagBarOverflow() {
    var bar = $('#tagbar');
    var toggle = $('#tagToggle');
    var chips = bar.children('.tagFilter');
    bar.css('max-height', '').find('.tagFilter').prop('inert', false);
    if (chips.length == 0) {
        toggle.prop('hidden', true);
        return;
    }
    var rowGap = parseFloat(bar.css('row-gap') || 0);
    var limit = TAG_BAR_ROWS * (chips[0].offsetHeight + rowGap);
    // the chips which are below the last row which is shown
    var findHidden = function() {
        var firstTop = chips[0].offsetTop;
        return chips.filter(function() { return this.offsetTop - firstTop >= limit - 1; });
    };
    var hidden = findHidden();
    if (hidden.length == 0) {
        toggle.prop('hidden', true);
        return;
    }
    toggle.prop('hidden', false).attr('aria-expanded', state.tagBarExpanded ? 'true' : 'false');
    if (state.tagBarExpanded) {
        toggle.text('\u25B4').attr({ title: $T('TAGS_SHOW_FEWER'), 'aria-label': $T('TAGS_SHOW_FEWER') });
        toggle.attr('data-active', null);
        return;
    }
    // (the button takes room from the chips, and its text depends on the number: so measure again with its text)
    toggle.text('+'+hidden.length+' \u25BE');
    hidden = findHidden();
    toggle.text('+'+hidden.length+' \u25BE').attr({ title: $T('TAGS_SHOW_ALL'), 'aria-label': $T('TAGS_SHOW_ALL') });
    // (the height of the rows without the gap below the last one)
    bar.css('max-height', (limit - rowGap)+'px');
    hidden.prop('inert', true);
    // a pressed chip which is hidden still filters, so the button shows that
    toggle.attr('data-active', hidden.filter('[aria-pressed="true"]').length > 0 ? 'true' : null);
}


export function toggleTagBarExpanded() {
    state.tagBarExpanded = !state.tagBarExpanded;
    updateTagBarOverflow();
}


// a chip of the tag bar was pressed: the tag is a filter, or not any more
export function toggleTagFilter(name) {
    var index = state.filterTags.indexOf(name);
    if (index == -1) {
        state.filterTags.push(name);
    } else {
        state.filterTags.splice(index, 1);
    }
    $('#tagbar .tagFilter').each(function() {
        $(this).attr('aria-pressed', state.filterTags.indexOf($(this).attr('data-tag')) != -1 ? 'true' : 'false');
    });
    updateTagBarOverflow();
    renderTable();
}
