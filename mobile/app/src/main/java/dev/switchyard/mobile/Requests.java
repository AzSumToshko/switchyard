package dev.switchyard.mobile;

import java.util.Set;

/**
 * When a permission request's notification may go away. Plain Java, without Android, so a test can
 * run it on the computer.
 *
 * A task shows one request at a time: a newer question replaces the older one in the same place.
 * So what is cleared is decided by the request's own id, never by its task alone, and a look at the
 * computer (a glance) taken before a request was made cannot say it is over.
 */
final class Requests {
    private Requests() {}

    /** How far back a glance may be behind the one kept and still be a late answer to an earlier question, not a clock that moved. */
    static final long LATE_MS = 120_000;

    /**
     * True when the notification showing for a task may be cleared because this request was
     * answered: it shows that same request, or one whose id is not known (an older app's, or a
     * message about a failed answer). A newer request of the same task stays.
     */
    static boolean showsAnswered(String shownAsk, String answeredAsk) {
        if (shownAsk == null || shownAsk.isEmpty() || answeredAsk == null || answeredAsk.isEmpty()) return true;
        return shownAsk.equals(answeredAsk);
    }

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
