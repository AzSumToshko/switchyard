package dev.switchyard.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;

import org.json.JSONObject;

/**
 * Buttons in notifications and on widgets: answers a permission request, continues work a limit
 * stopped, runs a schedule, stops work, refreshes, or puts the computer to sleep and wakes it. Each goes straight to the computer; the app
 * does not open. What could not be done is said, in the notification or in a short message.
 */
public class ActionReceiver extends BroadcastReceiver {
    static final String ALLOW = "dev.switchyard.mobile.ALLOW";
    static final String DENY = "dev.switchyard.mobile.DENY";
    static final String RESUME = "dev.switchyard.mobile.RESUME";
    static final String RESUME_SESSION = "dev.switchyard.mobile.RESUME_SESSION";
    static final String RUN_SCHEDULE = "dev.switchyard.mobile.RUN_SCHEDULE";
    static final String CANCEL = "dev.switchyard.mobile.CANCEL";
    static final String STOP_ALL = "dev.switchyard.mobile.STOP_ALL";
    static final String REFRESH = "dev.switchyard.mobile.REFRESH";
    static final String SLEEP = "dev.switchyard.mobile.SLEEP";
    static final String WAKE = "dev.switchyard.mobile.WAKE";

    @Override
    public void onReceive(Context context, Intent intent) {
        Context c = context.getApplicationContext();
        String action = intent.getAction() == null ? "" : intent.getAction();
        // An answer to an agent is never taken here: Allow and Deny go through UnlockActivity, which
        // sends them only once the phone is unlocked (Notifier.allow, Notifier.deny). A broadcast that
        // names one anyway is ignored.
        if (ALLOW.equals(action) || DENY.equals(action)) return;
        // Continuing work is asked about first (ConfirmActivity, or UnlockActivity when its agent acts
        // without asking), which runs it itself: a broadcast that names it is ignored as well.
        if (RESUME.equals(action) || RESUME_SESSION.equals(action)) return;
        PendingResult pending = goAsync();
        String task = intent.getStringExtra("task");
        String ask = intent.getStringExtra("ask");
        String id = intent.getStringExtra("id");
        String title = intent.getStringExtra("title");
        String body = intent.getStringExtra("body");
        Runnable work = () -> {
            try {
                run(c, action, task, ask, id, title, body);
            } finally {
                pending.finish();
            }
        };
        Sync.background(work);
    }

    /** Does one action and says how it went. Runs off the main thread. Allow and Deny are not among them: see answerUnlocked. */
    static void run(Context c, String action, String task, String ask, String id, String title, String body) {
        if (ALLOW.equals(action) || DENY.equals(action)) return;
        perform(c, action, task, ask, id, title, body);
    }

    /** Allow or Deny, sent by UnlockActivity once Android says the phone is unlocked. Runs off the main thread. */
    static void answerUnlocked(Context c, String action, String task, String ask, String title, String body) {
        if (!ALLOW.equals(action) && !DENY.equals(action)) return;
        perform(c, action, task, ask, null, title, body);
    }

    private static void perform(Context c, String action, String task, String ask, String id, String title, String body) {
        if (REFRESH.equals(action)) {
            LiveService.start(c);
            say(c, Sync.refresh(c) ? null : Store.failure(c));
            return;
        }
        if (WAKE.equals(action)) {
            // Waking takes up to two minutes; a notification shows how it goes.
            if (!Wake.start(c, (text, finished, awake) -> Notifier.waking(c, text, finished, awake))) say(c, "Already waking your computer");
            return;
        }
        String done;
        try {
            switch (action) {
                case ALLOW:
                case DENY:
                    Api.post(c, "/tasks/" + task + "/permission", new JSONObject().put("allow", ALLOW.equals(action)).put("ask", ask));
                    Notifier.answered(c, task, ask, title, null, true);
                    done = ALLOW.equals(action) ? "Allowed" : "Denied";
                    break;
                case RESUME:
                    Api.post(c, "/tasks/" + task + "/resume", null);
                    done = "Continuing the work";
                    break;
                case RESUME_SESSION:
                    Api.post(c, "/live/resume", new JSONObject().put("id", id));
                    done = "Continuing as a task";
                    break;
                case RUN_SCHEDULE:
                    Api.post(c, "/schedules/" + id + "/run", null);
                    done = title == null || title.isEmpty() ? "Started" : "Started “" + title + "”";
                    break;
                case CANCEL:
                    Api.post(c, "/tasks/" + task + "/cancel", null);
                    done = "Stopping it";
                    break;
                case SLEEP:
                    Api.post(c, "/power/sleep", null);
                    done = "Your computer is going to sleep";
                    break;
                case STOP_ALL: {
                    int stopped = Api.post(c, "/stop-all", null).optInt("stopped");
                    done = stopped == 0 ? "Nothing was running" : "Stopped " + stopped + (stopped == 1 ? " task" : " tasks");
                    break;
                }
                default:
                    return;
            }
        } catch (Api.Failure f) {
            // Not open on the computer any more, it says: answered elsewhere, most likely. The
            // notification stays until a glance confirms the request is over (Requests.afterAnswer),
            // so one still open (another request of the same task) is never lost.
            if (Requests.afterAnswer(f.status) == Requests.AfterAnswer.CHECK && (ALLOW.equals(action) || DENY.equals(action))) {
                Notifier.answered(c, task, ask, title, "Switchyard says this was answered already. It goes away once that is confirmed.", false);
                done = "That was already answered";
            } else if (f.status == 409 && SLEEP.equals(action)) {
                // Work is running. Going ahead anyway is a choice made in the app, where it can be read in full.
                done = f.getMessage() + " To sleep anyway, open Switchyard: More, Sleep the computer.";
            } else {
                if (ALLOW.equals(action) || DENY.equals(action)) Notifier.answered(c, task, ask, title == null ? "Switchyard" : title, f.getMessage(), false);
                done = f.getMessage();
            }
        } catch (Exception e) {
            String why = Api.reason(e);
            if (ALLOW.equals(action) || DENY.equals(action)) Notifier.answered(c, task, ask, title == null ? "Switchyard" : title, why + (body == null ? "" : "\n" + body), false);
            done = why;
        }
        say(c, done);
        // Allow and Deny run on the answers' threads: the refresh that follows them waits its turn with the others.
        if (ALLOW.equals(action) || DENY.equals(action)) Sync.refreshSoon(c);
        else Sync.refresh(c);
    }

    private static void say(Context c, String text) {
        if (text == null || text.isEmpty()) return;
        new Handler(Looper.getMainLooper()).post(() -> Toast.makeText(c, text, Toast.LENGTH_SHORT).show());
    }
}
