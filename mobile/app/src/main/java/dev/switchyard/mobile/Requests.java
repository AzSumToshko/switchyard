package dev.switchyard.mobile;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/**
 * Permission requests outside the app's page: when one may be allowed from a notification or a
 * widget, which notification is whose, and when one may go away. Plain Java, without Android, so a
 * test can run it on the computer.
 *
 * Each request has a notification of its own, by the request's id: an agent's own request and a
 * tool's request in the same task are two. What is cleared is decided by that id, never by the task
 * alone, and a look at the computer (a glance) taken before a request was made cannot say it is over.
 */
final class Requests {
    private Requests() {}

    /** About how many characters a line of an expanded notification holds on a narrow phone, and how many lines Allow needs shown. */
    static final int NOTE_PER_LINE = 36, NOTE_TITLE_LINES = 3, NOTE_COMMAND_LINES = 6;

    /** True when this text takes at most `lines` lines of `perLine` characters, each of its own lines wrapped. */
    static boolean fits(String text, int perLine, int lines) {
        if (text == null || text.isEmpty()) return true;
        if (perLine <= 0) return false;
        int used = 0;
        for (String line : text.split("\n", -1)) {
            used += Math.max(1, (line.length() + perLine - 1) / perLine);
            if (used > lines) return false;
        }
        return true;
    }

    /**
     * True when a request may be allowed from here, outside the app's page: its words are not hidden,
     * the computer sent the id to allow it with and says its words are whole (nothing cut, nothing
     * taken out), and the title and what will run both show in full in the room there is. Otherwise
     * only Deny and Open are offered, and the request is decided on the page, where all of it shows.
     */
    static boolean mayAllowHere(boolean hidden, String askId, boolean whole, String title, String command, int perLine, int titleLines, int commandLines) {
        if (hidden || askId == null || askId.isEmpty() || !whole) return false;
        return fits(title, perLine, titleLines) && fits(command, perLine, commandLines);
    }

    /** The same, in an expanded notification. */
    static boolean mayAllowInNotification(String askId, boolean whole, String title, String command) {
        return mayAllowHere(false, askId, whole, title, command, NOTE_PER_LINE, NOTE_TITLE_LINES, NOTE_COMMAND_LINES);
    }

    /** What a request's notification is kept by: its id, as the computer sends it now or did before 0.22.2, or else its task. */
    static String key(String request, String askId, String taskId) {
        if (request != null && !request.isEmpty()) return request;
        if (askId != null && !askId.isEmpty()) return askId;
        return "task:" + (taskId == null ? "" : taskId);
    }

    /**
     * The requests a glance lists that should get a notification now: those with none showing, that
     * were never shown before (one the user swiped away stays away), each once.
     */
    static List<String> toShow(List<String> listed, Set<String> showing, Set<String> shownBefore) {
        List<String> out = new ArrayList<>();
        for (String request : listed) {
            if (request == null || request.isEmpty() || showing.contains(request) || shownBefore.contains(request) || out.contains(request)) continue;
            out.add(request);
        }
        return out;
    }

    /** What becomes of a request's notification once Allow or Deny was sent. */
    enum AfterAnswer {
        /** Answered: it goes. */
        GONE,
        /**
         * The computer says the request is not open (409): answered elsewhere, or this id is not the
         * one it shows now. It stays until a glance says the request is over, so a request that is
         * still open is never lost from the phone.
         */
        CHECK,
        /** Failed: it stays, saying why, to be answered again. */
        KEEP
    }

    static AfterAnswer afterAnswer(int status) {
        if (status >= 200 && status < 300) return AfterAnswer.GONE;
        return status == 409 ? AfterAnswer.CHECK : AfterAnswer.KEEP;
    }

    /**
     * True when Allow, tapped outside the page, may be asked about on the phone: the answer carries
     * what will run (`command`, empty when the request names nothing more). A tap from a
     * notification made before the app sent it carries none, and opens the request on the page.
     */
    static boolean mayConfirm(String command) {
        return command != null;
    }

    /** What the question before Allow shows: what is asked, all of what will run, and the task, a blank line apart. */
    static String confirmText(String request, String command, String task) {
        StringBuilder out = new StringBuilder(request == null || request.isEmpty() ? "An agent asks for permission." : request);
        out.append("\n\n").append(command == null || command.isEmpty() ? "It names nothing more to run or change." : command);
        if (task != null && !task.isEmpty()) out.append("\n\nTask: ").append(task);
        return out.toString();
    }

    /** How far back a glance may be behind the one kept and still be a late answer to an earlier question, not a clock that moved. */
    static final long LATE_MS = 120_000;

    /**
     * True when a glance shows this request is over. The glance lists every request still waiting
     * (`waiting`, by id), or for a glance that hides what things are about, the tasks still asking
     * (`asking`). A request the computer made at or after the moment of the glance (both times are the
     * computer's own) is not in it yet, so it stays whatever the glance says.
     */
    static boolean over(String askId, String taskId, long askedAt, Set<String> waiting, Set<String> asking, long glanceAt) {
        if (askedAt > 0 && glanceAt > 0 && askedAt >= glanceAt) return false;
        return !waiting.contains(askId) && !asking.contains(taskId);
    }

    /**
     * True when a glance should replace the one kept. A refresh that waited on the network may bring
     * an answer older than one the live connection brought meanwhile; that one is left. A glance far
     * older than the kept one means the computer's clock moved (or another computer), and is taken.
     */
    static boolean newer(long glanceAt, long keptAt) {
        if (glanceAt <= 0 || keptAt <= 0) return true;
        return glanceAt >= keptAt || keptAt - glanceAt > LATE_MS;
    }
}
