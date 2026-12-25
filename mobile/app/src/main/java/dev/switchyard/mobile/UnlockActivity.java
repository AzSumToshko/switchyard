package dev.switchyard.mobile;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

/**
 * Allow, from a notification or a widget, on Android 11. From Android 12 the notification's button
 * itself asks for the phone to be unlocked (setAuthenticationRequired); before that nothing does,
 * so whoever picked up a locked phone could allow an agent's command. This invisible screen asks
 * Android to unlock first and sends the answer only once it is unlocked. Not exported: only the
 * app's own notifications and widgets start it.
 */
public class UnlockActivity extends Activity {
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        // Shown over the lock screen, so that the unlock can be asked for from here.
        setShowWhenLocked(true);
        Intent intent = getIntent();
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        if (keyguard == null || !keyguard.isKeyguardLocked()) {
            send(intent);
            return;
        }
        keyguard.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
            @Override
            public void onDismissSucceeded() {
                send(intent);
            }

            @Override
            public void onDismissCancelled() {
                finish();
            }

            @Override
            public void onDismissError() {
                finish();
            }
        });
    }

    /** Sends the Allow the button stood for, in the background, and closes. */
    private void send(Intent intent) {
        Context app = getApplicationContext();
        String task = intent.getStringExtra("task"), ask = intent.getStringExtra("ask"), title = intent.getStringExtra("title"), body = intent.getStringExtra("body");
        Sync.background(() -> ActionReceiver.run(app, ActionReceiver.ALLOW, task, ask, null, title, body));
        finish();
    }
}
