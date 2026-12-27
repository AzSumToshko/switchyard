package dev.switchyard.mobile;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

import java.util.ArrayList;
import java.util.List;

/**
 * Allow and Deny, from a notification or a widget, on every Android version. A widget's button
 * cannot ask for the phone to be unlocked by itself (a notification's can, from Android 12, and
 * does as well), so whoever picked up a locked phone could otherwise answer an agent. This
 * invisible screen asks Android to unlock first and sends the answer only once it is unlocked. Not
 * exported: only the app's own notifications and widgets start it.
 *
 * It is a single instance: a second answer tapped while the first waits for the unlock arrives
 * through onNewIntent and is queued, and every queued answer is sent once the phone is unlocked.
 */
public class UnlockActivity extends Activity {
    private final List<Intent> waiting = new ArrayList<>();
    /** True while Android shows the unlock and the answer is not back yet. */
    private boolean asking;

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

    /** Queues one answer and asks for the unlock, unless that is being asked already. */
    private void take(Intent intent) {
        if (intent != null && (ActionReceiver.ALLOW.equals(intent.getAction()) || ActionReceiver.DENY.equals(intent.getAction()))) waiting.add(intent);
        if (asking) return;
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        if (keyguard == null || !keyguard.isKeyguardLocked()) {
            sendAll();
            return;
        }
        asking = true;
        keyguard.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
            @Override
            public void onDismissSucceeded() {
                asking = false;
                sendAll();
            }

            @Override
            public void onDismissCancelled() {
                // Not unlocked: nothing is sent. The notification stays, to be answered later.
                asking = false;
                waiting.clear();
                finish();
            }

            @Override
            public void onDismissError() {
                asking = false;
                waiting.clear();
                finish();
            }
        });
    }

    /** Sends every answer that waited, in the background, and closes. */
    private void sendAll() {
        Context app = getApplicationContext();
        for (Intent intent : waiting) {
            String action = intent.getAction(), task = intent.getStringExtra("task"), ask = intent.getStringExtra("ask"), title = intent.getStringExtra("title"), body = intent.getStringExtra("body");
            Sync.urgent(() -> ActionReceiver.answerUnlocked(app, action, task, ask, title, body));
        }
        waiting.clear();
        finish();
    }
}
