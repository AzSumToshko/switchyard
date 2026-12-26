package dev.switchyard.mobile;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/** Brings what the widgets and notifications show up to date. */
public final class Sync {
    private Sync() {}

    private static final ExecutorService WORK = Executors.newSingleThreadExecutor();
    /**
     * Allow and Deny, and nothing else. Kept apart from WORK, where a refresh or a wake lookup can
     * wait twenty seconds on a computer that does not answer, and from ACKS, which a reconnect fills
     * with words about every event it caught up on: an agent stands still until its question is
     * answered. Two threads, so one slow answer does not hold up the next.
     */
    private static final ExecutorService ANSWERS = Executors.newFixedThreadPool(2);
    /**
     * "These notifications arrived", for the computer, which sends through ntfy when no word comes
     * within a few seconds. Words that come close together (a reconnect brings every event missed)
     * go in one request, a moment after the first.
     */
    private static final ScheduledExecutorService ACKS = Executors.newSingleThreadScheduledExecutor();
    private static final long ACK_GATHER_MS = 150;
    private static final List<Long> acks = new ArrayList<>();
    private static boolean ackSending;

    /** Runs a piece of network work off the main thread, one at a time. */
    public static void background(Runnable work) {
        WORK.execute(() -> guarded(work));
    }

    /** Runs an answer to the computer (Allow, Deny) off the main thread, never behind refreshes or acks. */
    public static void urgent(Runnable work) {
        ANSWERS.execute(() -> guarded(work));
    }

    /** Tells the computer this event was shown, together with any others that arrive in the next moment. */
    static void ack(Context c, long seq) {
        Context app = c.getApplicationContext();
        synchronized (acks) {
            acks.add(seq);
            if (ackSending) return;
            ackSending = true;
        }
        ACKS.schedule(() -> guarded(() -> sendAcks(app)), ACK_GATHER_MS, TimeUnit.MILLISECONDS);
    }

    private static void sendAcks(Context c) {
        List<Long> batch;
        synchronized (acks) {
            batch = new ArrayList<>(acks);
            acks.clear();
            ackSending = false;
        }
        if (batch.isEmpty()) return;
        try {
            JSONArray seqs = new JSONArray();
            for (long seq : batch) seqs.put(seq);
            // "seq" too, for a computer from before 0.20.1, which reads one at a time: it hears of the newest.
            Api.post(c, "/events/ack", new JSONObject().put("seqs", seqs).put("seq", batch.get(batch.size() - 1)));
        } catch (Exception ignored) {
            // The computer falls back to ntfy on its own.
        }
    }

    private static void guarded(Runnable work) {
        try {
            work.run();
        } catch (Throwable ignored) {
            // a failed refresh shows as "offline" on the widgets; it must never crash the app
        }
    }

    public static void refreshSoon(Context c) {
        Context app = c.getApplicationContext();
        background(() -> refresh(app));
    }

    /** Asks the computer for a new glance and redraws everything that shows it. Call off the main thread. */
    public static boolean refresh(Context c) {
        boolean ok = false;
        if (!Store.paired(c)) {
            Widgets.updateAll(c);
            return false;
        }
        try {
            apply(c, Api.get(c, "/glance"));
            ok = true;
        } catch (Api.Failure f) {
            Store.failed(c, f.status == 404 ? "Update Switchyard on your computer to use the widgets." : f.getMessage());
        } catch (Exception e) {
            Store.failed(c, Api.reason(e));
        }
        if (!ok) {
            Widgets.updateAll(c);
            Notifier.status(c);
        }
        return ok;
    }

    /**
     * A glance arrived, by asking or through the live connection. One older than the glance kept
     * (a refresh that waited on the network while the live connection brought a newer one) is left
     * out: it would show requests as over that are not, and take their notifications away.
     */
    static void apply(Context c, JSONObject glance) {
        synchronized (Sync.class) {
            JSONObject kept = Store.glance(c);
            if (kept != null && !Requests.newer(glance.optLong("at", 0), kept.optLong("at", 0))) return;
            Store.saveGlance(c, glance);
        }
        // The computer is reachable: a good moment to note how to wake it, for when it sleeps.
        Wake.rememberSoon(c, false);
        Widgets.updateAll(c);
        Notifier.reconcile(c, glance);
        Notifier.status(c);
    }
}
