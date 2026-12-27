package dev.switchyard.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.os.Bundle;

/**
 * A question before a widget button does something that cannot be taken back: stopping work,
 * continuing work a limit stopped, starting a schedule, or putting the computer to sleep. Shown over the home screen, without opening the app.
 */
public class ConfirmActivity extends Activity {
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Intent intent = getIntent();
        String action = intent.getAction() == null ? "" : intent.getAction();
        String name = intent.getStringExtra("title");
        String question, button;
        switch (action) {
            case ActionReceiver.STOP_ALL:
                question = "Stop every running and queued task?";
                button = "Stop all";
                break;
            case ActionReceiver.CANCEL:
                question = "Stop " + (name == null ? "this task" : "“" + name + "”") + "?";
                button = "Stop";
                break;
            case ActionReceiver.SLEEP:
                question = "Put your computer to sleep?";
                button = "Sleep";
                break;
            case ActionReceiver.RESUME:
            case ActionReceiver.RESUME_SESSION:
                question = "Continue " + (name == null || name.isEmpty() ? "this work" : "“" + name + "”") + "?";
                button = "Continue";
                break;
            case ActionReceiver.RUN_SCHEDULE:
                question = "Run " + (name == null ? "this schedule" : "“" + name + "”") + " now?";
                button = "Run now";
                break;
            default:
                finish();
                return;
        }
        boolean night = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        new AlertDialog.Builder(this, night ? android.R.style.Theme_DeviceDefault_Dialog_Alert : android.R.style.Theme_DeviceDefault_Light_Dialog_Alert)
            .setTitle(question)
            .setPositiveButton(button, (dialog, which) -> {
                android.content.Context app = getApplicationContext();
                String task = intent.getStringExtra("task"), id = intent.getStringExtra("id");
                Sync.background(() -> ActionReceiver.run(app, action, task, null, id, name, null));
            })
            .setNegativeButton("Cancel", null)
            .setOnDismissListener(dialog -> finish())
            .show();
    }
}
