package dev.switchyard.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.widget.Button;

import java.util.ArrayDeque;

/**
 * Allow and Deny, from a notification or a widget, on every Android version, and continuing work
 * whose agent then acts without asking. A widget's button
 * cannot ask for the phone to be unlocked by itself (a notification's can, from Android 12, and
 * does as well), so whoever picked up a locked phone could otherwise answer an agent. This screen
 * asks Android to unlock first and sends the answer only once it is unlocked. Not exported: only
 * the app's own notifications and widgets start it.
 *
 * Allow is asked once more here, with the request and all of what will run shown in a window that
 * scrolls: a notification, a heads-up line or a widget may cut what it shows however the phone
 * wraps it, and nobody should allow what they could not read. Only "Allow this" sends it. Deny is
 * sent as it is tapped.
 *
 * It is a single instance: an answer tapped while another waits for the unlock or for its question
 * arrives through onNewIntent and is queued, and each is dealt with in turn once the phone is unlocked.
 */
public class UnlockActivity extends Activity {
    /** How long a question's yes stays off after it appears: as long as the phone page's (SETTLE_MS). */
    private static final long SETTLE_MS = 1000;
    private final ArrayDeque<Intent> waiting = new ArrayDeque<>();
    /** True while Android shows the unlock and the answer is not back yet. */
    private boolean unlocking;
    /** The question before an Allow, while it is shown. */
    private AlertDialog asking;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        // Shown over the lock screen, so that the unlock can be asked for from here.
        setShowWhenLocked(true);
        take(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        take(intent);
    }

    /** Queues one answer and goes on with the queue. */
    private void take(Intent intent) {
        if (intent != null && (ActionReceiver.ALLOW.equals(intent.getAction()) || ActionReceiver.DENY.equals(intent.getAction()) || carriesOn(intent))) waiting.add(intent);
        next();
    }

    /** Asks for the unlock, then sends each Deny and asks about each Allow, one at a time, and closes when none is left. */
    private void next() {
        if (unlocking || asking != null) return;
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        if (keyguard != null && keyguard.isKeyguardLocked()) {
            if (waiting.isEmpty()) {
                finish();
                return;
            }
            unlocking = true;
            keyguard.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                @Override
                public void onDismissSucceeded() {
                    unlocking = false;
                    next();
                }

                @Override
                public void onDismissCancelled() {
                    // Not unlocked: nothing is sent. The notification stays, to be answered later.
                    unlocking = false;
                    waiting.clear();
                    finish();
                }

                @Override
                public void onDismissError() {
                    unlocking = false;
                    waiting.clear();
                    finish();
                }
            });
            return;
        }
        while (!waiting.isEmpty()) {
            Intent intent = waiting.poll();
            if (ActionReceiver.DENY.equals(intent.getAction())) {
                send(intent);
                continue;
            }
            if (carriesOn(intent)) carryOn(intent);
            else confirm(intent);
            return;
        }
        finish();
    }

    /** Continuing work a limit stopped, whose agent then acts without asking (Notifier.carryOn). */
    private static boolean carriesOn(Intent intent) {
        return ActionReceiver.RESUME.equals(intent.getAction()) || ActionReceiver.RESUME_SESSION.equals(intent.getAction());
    }

    /** Asks before continuing work whose agent acts without asking, once the phone is unlocked. */
    private void carryOn(Intent intent) {
        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        String title = intent.getStringExtra("title");
        Context app = getApplicationContext();
        String action = intent.getAction(), task = intent.getStringExtra("task"), id = intent.getStringExtra("id");
        asking = new AlertDialog.Builder(this, night ? android.R.style.Theme_DeviceDefault_Dialog_Alert : android.R.style.Theme_DeviceDefault_Light_Dialog_Alert)
            .setTitle("Continue " + (title == null || title.isEmpty() ? "this work" : "“" + title + "”") + "?")
            .setMessage("Its agent is set to act without asking you.")
            .setPositiveButton("Continue", (dialog, which) -> Sync.background(() -> ActionReceiver.run(app, action, task, null, id, title, null)))
            .setNegativeButton("Not now", null)
            .setOnDismissListener(dialog -> {
                asking = null;
                next();
            })
            .show();
        settle(asking);
    }

    /** Shows what an Allow is for, in full, and sends it only on "Allow this". */
    private void confirm(Intent intent) {
        String command = intent.getStringExtra("command");
        String task = intent.getStringExtra("task");
        // From a notification made before the app carried what will run: the page shows the request whole.
        if (!Requests.mayConfirm(command)) {
            try {
                Notifier.open(this, "task/" + (task == null ? "" : task)).send();
            } catch (Exception ignored) {
                // the notification is still there, with Open
            }
            next();
            return;
        }
        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        String title = intent.getStringExtra("title");
        // The message of an AlertDialog scrolls when it is longer than the screen.
        asking = new AlertDialog.Builder(this, night ? android.R.style.Theme_DeviceDefault_Dialog_Alert : android.R.style.Theme_DeviceDefault_Light_Dialog_Alert)
            .setTitle(title == null || title.isEmpty() ? "Allow this?" : title)
            .setMessage(Requests.confirmText(intent.getStringExtra("body"), command, intent.getStringExtra("about")))
            .setPositiveButton("Allow this", (dialog, which) -> send(intent))
            .setNegativeButton("Not now", null)
            .setOnDismissListener(dialog -> {
                asking = null;
                next();
            })
            .show();
        settle(asking);
    }

    /**
     * Keeps a question's yes off for its first moment. The next queued question appears as soon as
     * one is answered, with its yes in the same place: a double tap would otherwise allow it unread.
     */
    private static void settle(AlertDialog dialog) {
        Button yes = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (yes == null) return;
        yes.setEnabled(false);
        yes.postDelayed(() -> {
            if (dialog.isShowing()) yes.setEnabled(true);
        }, SETTLE_MS);
    }

    /** Sends one answer in the background. */
    private void send(Intent intent) {
        Context app = getApplicationContext();
        String action = intent.getAction(), task = intent.getStringExtra("task"), ask = intent.getStringExtra("ask"), title = intent.getStringExtra("title"), body = intent.getStringExtra("body");
        Sync.urgent(() -> ActionReceiver.answerUnlocked(app, action, task, ask, title, body));
    }

    @Override
    protected void onDestroy() {
        // Leaving the screen (Home, Back) answers nothing: what was not sent stays in its notification.
        if (asking != null) {
            asking.setOnDismissListener(null);
            asking.dismiss();
            asking = null;
        }
        waiting.clear();
        super.onDestroy();
    }
}
