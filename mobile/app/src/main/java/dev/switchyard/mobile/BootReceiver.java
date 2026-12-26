package dev.switchyard.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** After the phone starts, or after the app is updated: listen again, and keep the widgets fresh. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        Context c = context.getApplicationContext();
        RefreshJob.schedule(c);
        LiveService.startInBackground(c);
        Widgets.updateAll(c);
    }
}
