package dev.switchyard.mobile;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

/**
 * Every 15 minutes (as often as Android allows): refreshes the widgets when the live connection is
 * not open, and starts that connection again if Android stopped it.
 */
public class RefreshJob extends JobService {
    private static final int ID = 1;

    static void schedule(Context c) {
        JobScheduler jobs = c.getSystemService(JobScheduler.class);
        if (jobs == null || jobs.getPendingJob(ID) != null) return;
        jobs.schedule(new JobInfo.Builder(ID, new ComponentName(c, RefreshJob.class))
            .setPeriodic(15 * 60_000L)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build());
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        Context c = getApplicationContext();
        Sync.background(() -> {
            try {
                if (!LiveService.connected) Sync.refresh(c);
                if (!LiveService.running) LiveService.startInBackground(c);
            } finally {
                jobFinished(params, false);
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
