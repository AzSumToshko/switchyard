package dev.switchyard.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationChannelGroup;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * The phone's notifications: one channel per kind, so each can be tuned in Android's settings;
 * buttons that act on the computer (allow, deny, open); and a quiet ongoing one while the app
 * listens. A request answered anywhere disappears from the phone by itself.
 */
final class Notifier {
    private Notifier() {}

    static final String APPROVALS = "approvals", RESULTS = "results", ALERTS = "alerts", PLANS = "plans", UPDATES = "updates", STATUS = "status", WAKING = "waking";
    static final int STATUS_ID = 1;
    static final String TAG_ASK = "ask", TAG_TASK = "task", TAG_PLAN = "plan", TAG_ALERT = "alert", TAG_APP = "app", TAG_TEST = "test", TAG_WAKE = "wake";

    private static NotificationManager manager(Context c) {
        return c.getSystemService(NotificationManager.class);
    }

    static void channels(Context c) {
        NotificationManager nm = manager(c);
        nm.createNotificationChannelGroup(new NotificationChannelGroup("work", "Your agents"));
        nm.createNotificationChannelGroup(new NotificationChannelGroup("app", "The app"));
        channel(nm, APPROVALS, "Needs your approval", "An agent asks before it runs a command or edits a file. Allow or deny it from the notification.", NotificationManager.IMPORTANCE_HIGH, "work");
        channel(nm, RESULTS, "Finished work", "A task finished, failed, or ended its review loop.", NotificationManager.IMPORTANCE_DEFAULT, "work");
        channel(nm, ALERTS, "Agents and limits", "Agents you started yourself, two agents in one file, and limits that are about to run out.", NotificationManager.IMPORTANCE_DEFAULT, "work");
        channel(nm, PLANS, "Plans", "A plan is ready to apply, or a step needs you.", NotificationManager.IMPORTANCE_DEFAULT, "work");
        channel(nm, UPDATES, "App updates", "A newer Switchyard app is ready on your computer.", NotificationManager.IMPORTANCE_LOW, "app");
        channel(nm, WAKING, "Waking your computer", "How waking the computer from a widget or a notification is going.", NotificationManager.IMPORTANCE_LOW, "app");
        channel(nm, STATUS, "Live connection", "Shown while Switchyard keeps a connection to your computer open. You can hide it here; notifications keep arriving.", NotificationManager.IMPORTANCE_MIN, "app");
    }

    private static void channel(NotificationManager nm, String id, String name, String description, int importance, String group) {
        NotificationChannel channel = new NotificationChannel(id, name, importance);
        channel.setDescription(description);
        channel.setGroup(group);
        if (importance <= NotificationManager.IMPORTANCE_LOW) channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    static boolean enabled(Context c) {
        return manager(c).areNotificationsEnabled();
    }

    /** The channel an event from the computer shows in. */
    static String channelOf(JSONObject e) {
        switch (e.optString("kind")) {
            case "approval": return APPROVALS;
            case "finished": case "failed": case "loop": case "test": return RESULTS;
            case "plan": return PLANS;
            case "app": return UPDATES;
            default: return ALERTS;
        }
    }

    /**
     * True when a notification in this channel reaches the user: notifications are allowed for the
     * app, and neither the channel nor its group is turned off. Otherwise the computer is not told it
     * arrived, and sends it the other way (ntfy) when that is set up.
     */
    static boolean canShow(Context c, String channelId) {
        try {
            NotificationManager nm = manager(c);
            if (!nm.areNotificationsEnabled()) return false;
            NotificationChannel channel = nm.getNotificationChannel(channelId);
            if (channel == null) return true;
            if (channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
            NotificationChannelGroup group = channel.getGroup() == null ? null : nm.getNotificationChannelGroup(channel.getGroup());
            return group == null || !group.isBlocked();
        } catch (Exception e) {
            return true;
        }
    }

    // ---- what opens what ----

    /** Opens the app at a page of its own: "task/<id>", "plan/<id>", "usage", "new"... */
    static PendingIntent open(Context c, String route) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse("switchyard://open/" + (route == null ? "" : route)), c, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(c, ("open:" + route).hashCode(), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Does something on the computer without opening the app. */
    static PendingIntent act(Context c, String action, Bundle extras) {
        Intent intent = new Intent(action, Uri.parse("switchyard://act/" + action + "/" + extras.toString().hashCode()), c, ActionReceiver.class);
        intent.putExtras(extras);
        return PendingIntent.getBroadcast(c, (action + extras).hashCode(), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /**
     * Allow, which lets an agent do what it asked: only with the phone unlocked. The answer always
     * goes through UnlockActivity, which asks Android to unlock first: a widget's button has no other
     * way to ask, and a notification's (setAuthenticationRequired, from Android 12) asks as well.
     */
    static PendingIntent allow(Context c, Bundle extras) {
        return unlocked(c, ActionReceiver.ALLOW, extras);
    }

    /** Deny, the same way: whoever picked up a locked phone does not answer an agent either way. */
    static PendingIntent deny(Context c, Bundle extras) {
        return unlocked(c, ActionReceiver.DENY, extras);
    }

    private static PendingIntent unlocked(Context c, String action, Bundle extras) {
        Intent intent = new Intent(action, Uri.parse("switchyard://unlock/" + action.hashCode() + "/" + extras.toString().hashCode()), c, UnlockActivity.class);
        intent.putExtras(extras);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_HISTORY | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
        return PendingIntent.getActivity(c, ("unlock:" + action + extras).hashCode(), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /**
     * Continuing work a limit stopped: asked first, and, when its agent then acts without asking
     * (`free`, the computer says so), only with the phone unlocked (UnlockActivity).
     */
    static PendingIntent carryOn(Context c, String action, Bundle extras, boolean free) {
        return free ? unlocked(c, action, extras) : confirm(c, action, extras);
    }

    /** Asks first, then does it: for what cannot be taken back. */
    static PendingIntent confirm(Context c, String action, Bundle extras) {
        Intent intent = new Intent(action, Uri.parse("switchyard://confirm/" + action + "/" + extras.toString().hashCode()), c, ConfirmActivity.class);
        intent.putExtras(extras);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_HISTORY | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS);
        return PendingIntent.getActivity(c, ("confirm:" + action + extras).hashCode(), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static Bundle extras(String... pairs) {
        Bundle b = new Bundle();
        for (int i = 0; i + 1 < pairs.length; i += 2) b.putString(pairs[i], pairs[i + 1]);
        return b;
    }

    // ---- events from the computer ----

    private static Notification.Builder base(Context c, String channel, String title, String text, int color) {
        return new Notification.Builder(c, channel)
            .setSmallIcon(R.drawable.ic_stat)
            .setColor(color)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            .setShowWhen(true);
    }

    /**
     * Shows one event the computer sent. Returns true when it reached the user, or was left out on
     * purpose (a newer app, in the Play build, which Google Play updates); false when notifications
     * are blocked, so the computer is not told it arrived.
     */
    static boolean show(Context c, JSONObject e) {
        channels(c);
        // The Play build is updated by Google Play: it never says a newer app waits on the computer.
        if ("app".equals(e.optString("kind")) && BuildConfig.STORE) return true;
        if (!canShow(c, channelOf(e))) return false;
        String kind = e.optString("kind");
        String title = e.optString("title", "Switchyard");
        String body = e.optString("body", "");
        String taskId = e.optString("taskId", "");
        long at = e.optLong("at", System.currentTimeMillis());
        NotificationManager nm = manager(c);

        switch (kind) {
            case "approval": {
                // The request's id (from 0.22.2 always, before only as askId), and the id to allow it
                // with, which the computer sends only when what will run is shown whole.
                String askId = e.optString("askId", "");
                String request = Requests.key(e.optString("request", ""), askId, taskId);
                String command = e.optString("command", "");
                String task = e.optString("task", "");
                String text = body + (command.isEmpty() ? "" : "\n\n" + command) + (task.isEmpty() ? "" : "\n\n" + task);
                boolean mayAllow = Requests.mayAllowInNotification(askId, e.optBoolean("whole"), body, command);
                // What will run and the task go with the answer: Allow shows them in full and asks once more (UnlockActivity).
                Bundle ids = extras("task", taskId, "ask", request, "title", title, "body", body, "command", command, "about", task);
                Notification.Action deny = new Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_w_close), "Deny", deny(c, ids)).build();
                if (Build.VERSION.SDK_INT >= 31) deny = new Notification.Action.Builder(deny).setAuthenticationRequired(true).build();
                Bundle keep = new Bundle();
                keep.putString("askId", request);
                keep.putString("taskId", taskId);
                // The computer's time of the request: a glance taken before it cannot say it is over.
                keep.putLong("at", at);
                Notification.Builder b = base(c, APPROVALS, title, command.isEmpty() ? body : command, c.getColor(R.color.w_warn))
                    .setStyle(new Notification.BigTextStyle().bigText(text))
                    .setSubText(task.isEmpty() ? null : task)
                    .setCategory(Notification.CATEGORY_REMINDER)
                    .setWhen(at)
                    .setContentIntent(open(c, "task/" + taskId));
                // Allow only for what the notification shows in full; anything longer is decided on the page.
                if (mayAllow) {
                    Notification.Action allow = new Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_w_check), "Allow", allow(c, ids)).build();
                    if (Build.VERSION.SDK_INT >= 31) allow = new Notification.Action.Builder(allow).setAuthenticationRequired(true).build();
                    b.addAction(allow);
                }
                b.addAction(deny)
                    .addAction(new Notification.Action.Builder(null, mayAllow ? "Open" : "Open to allow", open(c, "task/" + taskId)).build())
                    .setAutoCancel(false)
                    .setExtras(keep)
                    // The command itself is not shown on the lock screen.
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setPublicVersion(base(c, APPROVALS, title, "Unlock to see what it asks.", c.getColor(R.color.w_warn)).build());
                // One notification per request: an agent's own request and a tool's request in the same task are two.
                nm.notify(TAG_ASK, request.hashCode(), b.build());
                noted(c, request);
                // A newer question replaces an older result for the same task.
                nm.cancel(TAG_TASK, taskId.hashCode());
                break;
            }
            case "finished":
            case "failed":
            case "loop": {
                int color = c.getColor("failed".equals(kind) ? R.color.w_bad : R.color.w_ok);
                Notification.Builder b = base(c, RESULTS, title, body, color).setWhen(at).setContentIntent(open(c, "task/" + taskId))
                    .addAction(new Notification.Action.Builder(null, "failed".equals(kind) ? "See what happened" : "Open", open(c, "task/" + taskId)).build());
                cancelAsksOf(nm, taskId);
                nm.notify(TAG_TASK, taskId.hashCode(), b.build());
                break;
            }
            case "plan": {
                String plan = e.optString("planId", "");
                nm.notify(TAG_PLAN, plan.hashCode(), base(c, PLANS, title, body, c.getColor(R.color.w_info)).setWhen(at)
                    .setContentIntent(open(c, plan.isEmpty() ? "more/plans" : "plan/" + plan))
                    .addAction(new Notification.Action.Builder(null, "Open the plan", open(c, plan.isEmpty() ? "more/plans" : "plan/" + plan)).build()).build());
                break;
            }
            case "app":
                nm.notify(TAG_APP, 1, base(c, UPDATES, title, body, c.getColor(R.color.w_info)).setWhen(at).setContentIntent(open(c, "now")).build());
                break;
            case "test":
                nm.notify(TAG_TEST, 1, base(c, RESULTS, title, body, c.getColor(R.color.w_ok)).setWhen(at).setContentIntent(open(c, "more/day")).build());
                break;
            default: {
                String alert = e.optString("alert", "");
                String route = "forecast".equals(alert) ? "usage" : "collision".equals(alert) || "outside".equals(alert) ? "map" : "now";
                int color = c.getColor("collision".equals(alert) ? R.color.w_bad : "forecast".equals(alert) ? R.color.w_warn : R.color.w_info);
                nm.notify(TAG_ALERT, (int) e.optLong("seq", at), base(c, ALERTS, title, body, color).setWhen(at).setContentIntent(open(c, route)).build());
            }
        }
        return true;
    }

    /**
     * Takes away requests that were answered somewhere else, or whose task is over, and shows any
     * request the glance lists that has no notification yet and never had one (an event missed while
     * the phone was away). A glance that hides what things are about carries no request ids; then a
     * task still asking keeps its own. A request the computer made after the glance was taken is not
     * in it yet and stays (Requests.over).
     */
    static void reconcile(Context c, JSONObject glance) {
        long glanceAt = glance.optLong("at", 0);
        Set<String> waiting = new HashSet<>();
        Set<String> asking = new HashSet<>();
        List<JSONObject> listed = new ArrayList<>();
        JSONArray needs = glance.optJSONArray("needs");
        for (int i = 0; needs != null && i < needs.length(); i++) {
            JSONObject need = needs.optJSONObject(i);
            if (need == null || !"ask".equals(need.optString("type"))) continue;
            if (need.optBoolean("hidden")) {
                asking.add(need.optString("id"));
                continue;
            }
            waiting.add(requestOf(need));
            listed.add(need);
        }
        NotificationManager nm = manager(c);
        Set<String> showing = new HashSet<>();
        try {
            for (StatusBarNotification shown : nm.getActiveNotifications()) {
                if (!TAG_ASK.equals(shown.getTag())) continue;
                String askId = shown.getNotification().extras.getString("askId", "");
                String taskId = shown.getNotification().extras.getString("taskId", "");
                long askedAt = shown.getNotification().extras.getLong("at", 0);
                if (Requests.over(askId, taskId, askedAt, waiting, asking, glanceAt)) nm.cancel(TAG_ASK, shown.getId());
                else showing.add(askId);
            }
        } catch (Exception ignored) {
            // the list is only a courtesy
            return;
        }
        // Only while the computer tells this phone about requests now: not in quiet hours, nor with them turned off.
        if (!glance.optBoolean("askAlerts", false) || !canShow(c, APPROVALS)) return;
        List<String> ids = new ArrayList<>();
        for (JSONObject need : listed) ids.add(requestOf(need));
        List<String> missing = Requests.toShow(ids, showing, notedBefore(c));
        for (JSONObject need : listed) {
            String request = requestOf(need);
            if (!missing.remove(request)) continue;
            try {
                show(c, new JSONObject()
                    .put("kind", "approval").put("title", need.optString("agent", "An agent") + " needs your approval").put("body", need.optString("title"))
                    .put("task", need.optString("detail")).put("taskId", need.optString("id")).put("request", request).put("askId", need.optString("askId", ""))
                    .put("command", need.optString("command", "")).put("whole", need.optBoolean("whole")).put("at", glanceAt));
            } catch (Exception ignored) {
                // the page shows it all the same
            }
        }
    }

    /** A request's id in the glance, as the computer sends it now or did before 0.22.2. */
    private static String requestOf(JSONObject need) {
        return Requests.key(need.optString("request", ""), need.optString("askId", ""), need.optString("id"));
    }

    /** The requests that had a notification on this phone, so one the user swiped away is not shown again. */
    private static final String NOTED = "notedAsks";

    private static Set<String> notedBefore(Context c) {
        return new HashSet<>(Store.prefs(c).getStringSet(NOTED, new HashSet<>()));
    }

    private static void noted(Context c, String request) {
        Set<String> kept = notedBefore(c);
        if (kept.size() > 200) kept.clear();
        kept.add(request);
        Store.prefs(c).edit().putStringSet(NOTED, kept).apply();
    }

    /** Takes away every request's notification of this task: it is over. */
    private static void cancelAsksOf(NotificationManager nm, String taskId) {
        try {
            for (StatusBarNotification shown : nm.getActiveNotifications()) {
                if (TAG_ASK.equals(shown.getTag()) && taskId.equals(shown.getNotification().extras.getString("taskId", ""))) nm.cancel(TAG_ASK, shown.getId());
            }
        } catch (Exception ignored) {
            // what is left goes with the next glance
        }
    }

    /**
     * After a button in a notification: done, or why not. Done takes that request's notification
     * away, and no other. A failure keeps it, with its buttons and what it asks, and says why at the
     * top, so the request can still be answered; a glance takes it away only once it is over.
     */
    static void answered(Context c, String taskId, String askId, String title, String text, boolean ok) {
        NotificationManager nm = manager(c);
        String request = Requests.key(askId, "", taskId);
        if (ok) {
            nm.cancel(TAG_ASK, request.hashCode());
            return;
        }
        StatusBarNotification shown = shownRequest(nm, request);
        if (shown == null) return;
        Notification before = shown.getNotification();
        CharSequence said = before.extras.getCharSequence(Notification.EXTRA_BIG_TEXT, before.extras.getCharSequence(Notification.EXTRA_TEXT, ""));
        String why = text == null || text.isEmpty() ? "That did not work." : text;
        nm.notify(TAG_ASK, request.hashCode(), Notification.Builder.recoverBuilder(c, before)
            .setContentText(why)
            .setStyle(new Notification.BigTextStyle().bigText(why + "\n\n" + said))
            .setColor(c.getColor(R.color.w_bad))
            .setOnlyAlertOnce(true)
            .build());
    }

    /** The notification showing this request, or null. */
    private static StatusBarNotification shownRequest(NotificationManager nm, String request) {
        try {
            for (StatusBarNotification shown : nm.getActiveNotifications()) {
                if (TAG_ASK.equals(shown.getTag()) && request.equals(shown.getNotification().extras.getString("askId", ""))) return shown;
            }
        } catch (Exception ignored) {
            // not known
        }
        return null;
    }

    // ---- waking the computer ----

    /** How waking the computer is going, for a wake started outside the app. Done goes away by itself; a failure stays, with Try again. */
    static void waking(Context c, String text, boolean finished, boolean awake) {
        channels(c);
        String title = !finished ? "Waking your computer" : awake ? "Your computer is awake" : "Your computer did not wake";
        String body = finished && awake && text.equals("Your computer is awake.") ? "Notifications and widgets follow it again." : text;
        Notification.Builder b = base(c, WAKING, title, body, c.getColor(awake ? R.color.w_ok : finished ? R.color.w_warn : R.color.w_ink))
            .setOnlyAlertOnce(true)
            .setContentIntent(open(c, "now"));
        if (!finished) b.setOngoing(true).setAutoCancel(false).setProgress(0, 0, true);
        else if (awake) b.setTimeoutAfter(15_000);
        else b.addAction(new Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_w_power), "Try again", act(c, ActionReceiver.WAKE, new Bundle())).build());
        try {
            manager(c).notify(TAG_WAKE, 1, b.build());
        } catch (Exception ignored) {
            // notifications are off; the widget shows the outcome once the computer answers
        }
    }

    // ---- the ongoing one ----

    static Notification statusNotification(Context c) {
        channels(c);
        JSONObject glance = Store.glance(c);
        String title, text;
        if (!LiveService.connected) {
            title = "Looking for your computer";
            text = "Notifications arrive again once Tailscale and Switchyard are reachable.";
        } else if (glance == null) {
            title = "Connected";
            text = "Waiting for news from your computer.";
        } else {
            JSONObject counts = glance.optJSONObject("counts");
            int working = counts == null ? 0 : counts.optInt("working"), needs = counts == null ? 0 : counts.optInt("needsYou");
            title = needs > 0 ? needs + (needs == 1 ? " thing needs you" : " things need you") : working > 0 ? working + " working" : "All quiet";
            text = needs > 0 && working > 0 ? working + " working · connected to your computer" : "Connected to your computer";
        }
        Notification.Builder b = new Notification.Builder(c, STATUS);
        // Out of reach is often asleep: the computer can be woken from here.
        if (!LiveService.connected && Wake.known(c))
            b.addAction(new Notification.Action.Builder(Icon.createWithResource(c, R.drawable.ic_w_power), "Wake computer", act(c, ActionReceiver.WAKE, new Bundle())).build());
        return b
            .setSmallIcon(R.drawable.ic_stat)
            .setColor(c.getColor(R.color.w_ink))
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setShowWhen(false)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(open(c, "now"))
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    /** Redraws the ongoing notification, while the live connection runs. */
    static void status(Context c) {
        if (!LiveService.running) return;
        try {
            manager(c).notify(STATUS_ID, statusNotification(c));
        } catch (Exception ignored) {
            // not allowed to notify: the service still runs
        }
    }
}
