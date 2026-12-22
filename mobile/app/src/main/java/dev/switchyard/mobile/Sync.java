package dev.switchyard.mobile;

import android.content.Context;

import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Brings what the widgets and notifications show up to date. */
public final class Sync {
    private Sync() {}

    private static final ExecutorService WORK = Executors.newSingleThreadExecutor();

    /** Runs a piece of network work off the main thread, one at a time. */
    public static void background(Runnable work) {
        WORK.execute(() -> {
            try {
                work.run();
            } catch (Throwable ignored) {
                // a failed refresh shows as "offline" on the widgets; it must never crash the app
            }
        });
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

    /** A glance arrived, by asking or through the live connection. */
    static void apply(Context c, JSONObject glance) {
        Store.saveGlance(c, glance);
        // The computer is reachable: a good moment to note how to wake it, for when it sleeps.
        Wake.rememberSoon(c, false);
        Widgets.updateAll(c);
        Notifier.reconcile(c, glance);
        Notifier.status(c);
    }
}
