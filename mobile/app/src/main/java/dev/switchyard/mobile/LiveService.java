package dev.switchyard.mobile;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;

/**
 * Keeps a connection to the computer open (GET /api/events, server-sent events) and turns what it
 * hears into notifications and widget updates. There is no push service between the phone and the
 * computer: both are on the user's tailnet, so the phone listens to the computer directly. Android
 * lets an app keep such a connection only as a foreground service, which is why a quiet ongoing
 * notification shows while it runs.
 *
 * When the computer cannot be reached it tries again, a little less often each time (up to five
 * minutes apart), and at once when the phone's network changes, which is when Tailscale comes up.
 */
public class LiveService extends Service {
    static final String POKE = "dev.switchyard.mobile.POKE";
    /** True while a connection is open and the computer has spoken. */
    static volatile boolean connected;
    /** True while the service runs. */
    static volatile boolean running;

    private volatile boolean stopping;
    private volatile HttpURLConnection conn;
    private final Object wake = new Object();
    private Thread worker;
    private ConnectivityManager.NetworkCallback network;

    /**
     * Starts listening again from the background (after the phone starts, from the periodic job).
     * Not in the Play build: there the connection starts only with the app open or a button the user
     * pressed, as Google Play asks of a foreground service.
     */
    static void startInBackground(Context c) {
        if (BuildConfig.STORE) return;
        start(c);
    }

    /** Starts listening, when the user wants it and the phone is paired. Safe to call often. */
    static void start(Context c) {
        if (!Store.live(c) || !Store.paired(c)) return;
        try {
            c.startForegroundService(new Intent(c, LiveService.class).setAction(POKE));
        } catch (Exception e) {
            // Android does not let it start from the background right now; the next refresh job tries again.
        }
    }

    static void stop(Context c) {
        c.stopService(new Intent(c, LiveService.class));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(Notifier.STATUS_ID, Notifier.statusNotification(this), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(Notifier.STATUS_ID, Notifier.statusNotification(this));
        } catch (Exception e) {
            running = false;
            stopSelf();
            return;
        }
        network = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) {
                wakeUp();
            }

            @Override
            public void onLost(Network n) {
                HttpURLConnection open = conn;
                if (open != null) open.disconnect();
            }
        };
        try {
            getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(network);
        } catch (Exception ignored) {
            network = null;
        }
        worker = new Thread(this::loop, "switchyard-live");
        worker.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!Store.live(this) || !Store.paired(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // Opening the app or a change of network is a good moment to try again at once.
        wakeUp();
        // Android starts it again by itself after stopping it, except in the Play build (startInBackground).
        return BuildConfig.STORE ? START_NOT_STICKY : START_STICKY;
    }

    private void wakeUp() {
        synchronized (wake) {
            wake.notifyAll();
        }
    }

    private void loop() {
        int failures = 0;
        while (!stopping) {
            boolean heard = listen();
            connected = false;
            if (stopping) break;
            Notifier.status(this);
            Widgets.updateAll(this);
            failures = heard ? 0 : failures + 1;
            long delay = heard ? 1000 : Math.min(300_000L, 5000L << Math.min(failures - 1, 6));
            synchronized (wake) {
                try {
                    wake.wait(delay);
                } catch (InterruptedException e) {
                    break;
                }
            }
        }
    }

    /** One connection, for as long as it lasts. Returns true when the computer answered. */
    private boolean listen() {
        boolean heard = false;
        try {
            HttpURLConnection c = Api.open(this, "/events?after=" + Store.lastSeq(this));
            conn = c;
            // The computer sends something at least every 45 seconds; silence for longer means the connection is gone.
            c.setReadTimeout(120_000);
            c.setRequestProperty("Accept", "text/event-stream");
            int status = c.getResponseCode();
            if (status == 401) {
                Store.unpaired(this);
                stopping = true;
                stopSelf();
                return false;
            }
            if (status == 404) {
                Store.failed(this, "Update Switchyard on your computer for live notifications.");
                return false;
            }
            if (status != 200) return false;
            Api.renewed(this, c);
            BufferedReader reader = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8));
            String event = "message";
            StringBuilder data = new StringBuilder();
            for (String line; !stopping && (line = reader.readLine()) != null; ) {
                if (line.isEmpty()) {
                    if (data.length() > 0) heard |= dispatch(event, data.toString());
                    event = "message";
                    data.setLength(0);
                } else if (line.startsWith("event:")) {
                    event = line.substring(6).trim();
                } else if (line.startsWith("data:")) {
                    if (data.length() > 0) data.append('\n');
                    data.append(line.substring(5).trim());
                }
            }
        } catch (Exception e) {
            if (!heard) Store.failed(this, Api.reason(e));
        } finally {
            HttpURLConnection c = conn;
            conn = null;
            if (c != null) c.disconnect();
        }
        return heard;
    }

    private boolean dispatch(String event, String data) {
        try {
            JSONObject json = new JSONObject(data);
            switch (event) {
                case "hello": {
                    // The first connection starts from now: what happened before is not news.
                    if (Store.lastSeq(this) == 0) Store.setLastSeq(this, json.optLong("seq"));
                    connected = true;
                    JSONObject glance = json.optJSONObject("glance");
                    if (glance != null) Sync.apply(this, glance);
                    else Notifier.status(this);
                    return true;
                }
                case "notify": {
                    long seq = json.optLong("seq");
                    boolean shown;
                    if (seq > Store.lastSeq(this)) {
                        Store.setLastSeq(this, seq);
                        shown = Notifier.show(this, json);
                    } else {
                        shown = Notifier.canShow(this, Notifier.channelOf(json));
                    }
                    // Says it arrived; without that the computer sends it through ntfy as well, in case
                    // this connection died without either side noticing. Not when notifications are
                    // blocked here: then it did not arrive, and ntfy may still bring it. Never on Allow
                    // and Deny's threads.
                    if (shown) Sync.ack(this, seq);
                    return true;
                }
                case "caught-up": {
                    // Everything missed while away is here. A request answered meanwhile may have come
                    // back with it from an older computer: what is shown follows the glance once more.
                    JSONObject glance = Store.glance(this);
                    if (glance != null) Notifier.reconcile(this, glance);
                    return true;
                }
                case "glance":
                    Sync.apply(this, json);
                    return true;
                default:
                    return true;
            }
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    public void onDestroy() {
        stopping = true;
        running = false;
        connected = false;
        wakeUp();
        HttpURLConnection open = conn;
        if (open != null) Sync.background(open::disconnect);
        if (network != null) {
            try {
                getSystemService(ConnectivityManager.class).unregisterNetworkCallback(network);
            } catch (Exception ignored) {
                // already gone
            }
        }
        Widgets.updateAll(this);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
