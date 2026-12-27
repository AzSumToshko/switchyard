package dev.switchyard.mobile;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.Context;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.format.DateFormat;
import android.util.SizeF;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Draws the widgets. Each kind is drawn for the size it actually has: one cell shows a single
 * figure, a short strip shows figures side by side, and anything taller gets a header and as many
 * rows as fit, with "+N more" when some do not. From Android 12 the launcher is given a drawing for
 * each size the widget can take (portrait and landscape), so resizing never shows a stale layout.
 */
final class Render {
    private Render() {}

    // Colours that are set from code, as {light, dark}. From Android 12 the launcher picks the right one itself.
    static final int[] OK = { 0xFF1E8A4C, 0xFF4CB873 }, WARN = { 0xFFB26E00, 0xFFE0AE4E }, BAD = { 0xFFD03A46, 0xFFEA6B74 },
        INFO = { 0xFF3E63DD, 0xFF8EA6FF }, MUTED = { 0xFF62626C, 0xFFA3A3AD }, TEXT = { 0xFF18181B, 0xFFECECEF };

    /** The drawing for a widget, for every size the launcher may give it. */
    static RemoteViews views(Context c, Widgets.Family family, Bundle options) {
        if (Build.VERSION.SDK_INT >= 31 && options != null) {
            @SuppressWarnings("deprecation")
            ArrayList<SizeF> sizes = options.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES);
            if (sizes != null && !sizes.isEmpty()) {
                Map<SizeF, RemoteViews> map = new HashMap<>();
                for (SizeF size : sizes) if (!map.containsKey(size) && map.size() < 8) map.put(size, build(c, family, size.getWidth(), size.getHeight()));
                return new RemoteViews(map);
            }
        }
        // Older launchers give only a range: portrait is the narrowest width and the tallest height.
        int w = options == null ? 0 : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
        int h = options == null ? 0 : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
        return build(c, family, w > 0 ? w : 180, h > 0 ? h : 180);
    }

    /** What is drawn into, with the size it has. */
    private static final class Canvas {
        final Context c;
        final float w, h;
        final JSONObject g;

        Canvas(Context c, float w, float h, JSONObject g) {
            this.c = c;
            this.w = w;
            this.h = h;
            this.g = g;
        }

        /** One cell, or nearly: room for a single figure only. */
        boolean tile() {
            return w < 140;
        }

        /** One row of cells: no room for a header. */
        boolean strip() {
            return h < 135;
        }

        boolean wide() {
            return w >= 260;
        }

        JSONArray list(String key) {
            JSONArray a = g == null ? null : g.optJSONArray(key);
            return a == null ? new JSONArray() : a;
        }

        int count(String key) {
            JSONObject counts = g == null ? null : g.optJSONObject("counts");
            return counts == null ? 0 : counts.optInt(key);
        }
    }

    static RemoteViews build(Context c, Widgets.Family family, float w, float h) {
        Canvas k = new Canvas(c, w, h, Store.glance(c));
        String server = Store.server(c);
        if (server.isEmpty() || !Store.paired(c)) {
            return message(k, family, server.isEmpty() ? "Connect to your computer" : "Pair this phone", "Open Switchyard and follow the steps.", "Open", Notifier.open(c, ""));
        }
        if (k.g == null) {
            String failure = Store.failure(c);
            if (failure == null) return message(k, family, "Loading", "Asking your computer…", null, null);
            // Out of reach is often asleep: wake it, when the phone knows how.
            return Wake.known(c) ? message(k, family, "Offline", failure, "Wake computer", wake(c)) : message(k, family, "Offline", failure, "Try again", refresh(c));
        }
        switch (family) {
            case OVERVIEW: return overview(k);
            case NEEDS: return needs(k);
            case WORKING: return working(k);
            case LIMITS: return limits(k);
            case TODAY: return today(k);
            case ACTIONS: return actions(k);
            case PLANS: return plans(k);
            case SCHEDULES: return schedules(k);
            default: return recent(k);
        }
    }

    // ---- the parts every widget is made of ----

    private static boolean night(Context c) {
        return (c.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    private static void tint(Context c, RemoteViews rv, int id, String method, int[] tone) {
        if (Build.VERSION.SDK_INT >= 31) rv.setColorInt(id, method, tone[0], tone[1]);
        else rv.setInt(id, method, night(c) ? tone[1] : tone[0]);
    }

    private static void textColor(Context c, RemoteViews rv, int id, int[] tone) {
        tint(c, rv, id, "setTextColor", tone);
    }

    private static void dot(Context c, RemoteViews rv, int[] tone) {
        tint(c, rv, R.id.dot, "setColorFilter", tone);
    }

    private static void barColor(RemoteViews rv, int[] tone) {
        if (Build.VERSION.SDK_INT >= 31) rv.setColorStateList(R.id.bar, "setProgressTintList", ColorStateList.valueOf(tone[0]), ColorStateList.valueOf(tone[1]));
    }

    private static PendingIntent refresh(Context c) {
        return Notifier.act(c, ActionReceiver.REFRESH, new Bundle());
    }

    private static PendingIntent wake(Context c) {
        return Notifier.act(c, ActionReceiver.WAKE, new Bundle());
    }

    /** The frame with a header, or without one when the widget is a single row. */
    private static RemoteViews frame(Canvas k, String title, int icon, String route) {
        Context c = k.c;
        RemoteViews rv = new RemoteViews(c.getPackageName(), k.strip() ? R.layout.w_bare : R.layout.w_frame);
        // An update is applied over the widget already showing, so rows from the last one go first.
        rv.removeAllViews(R.id.body);
        rv.setOnClickPendingIntent(android.R.id.background, Notifier.open(c, route));
        if (k.strip()) return rv;
        rv.setTextViewText(R.id.title, title);
        rv.setImageViewResource(R.id.icon, icon);
        // Two cells wide leave room for the title or the mark, not both.
        if (k.w < 200) rv.setViewVisibility(R.id.icon, View.GONE);
        rv.setOnClickPendingIntent(R.id.header, Notifier.open(c, route));
        rv.setOnClickPendingIntent(R.id.refresh, refresh(c));
        // What the figures are worth: live, as of a time, or old because the computer is out of reach.
        long at = Store.glanceAt(c);
        boolean stale = Store.failure(c) != null;
        String meta = LiveService.connected ? "Live" : at == 0 ? "" : (stale ? "Offline · " : "") + time(c, at);
        rv.setTextViewText(R.id.meta, k.w < 200 && !LiveService.connected ? (stale ? "Offline" : time(c, at)) : meta);
        // Narrow and live: the title needs the room more than the word "Live" does.
        if (k.w < 200 && LiveService.connected) rv.setViewVisibility(R.id.meta, View.GONE);
        textColor(c, rv, R.id.meta, LiveService.connected ? OK : stale ? WARN : MUTED);
        return rv;
    }

    /** How much height the rows have. */
    private static float room(Canvas k) {
        return k.strip() ? k.h - 20 : k.h - 28 - 8 - 28;
    }

    private static RemoteViews tile(Canvas k, int icon, String figure, int[] tone, String label, String route) {
        Context c = k.c;
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_tile);
        rv.setImageViewResource(R.id.icon, icon);
        rv.setTextViewText(R.id.line1, figure);
        textColor(c, rv, R.id.line1, tone);
        rv.setTextViewText(R.id.line2, label);
        rv.setOnClickPendingIntent(android.R.id.background, Notifier.open(c, route));
        rv.setContentDescription(android.R.id.background, figure + " " + label);
        // A very short tile has no room for the symbol.
        if (k.h < 96) rv.setViewVisibility(R.id.icon, View.GONE);
        return rv;
    }

    private static RemoteViews empty(Canvas k, int icon, int[] tone, String title, String text, String button, PendingIntent click) {
        Context c = k.c;
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_empty);
        rv.setImageViewResource(R.id.icon, icon);
        tint(c, rv, R.id.icon, "setColorFilter", tone);
        rv.setTextViewText(R.id.line1, title);
        rv.setTextViewText(R.id.line2, text == null ? "" : text);
        rv.setViewVisibility(R.id.line2, text == null || text.isEmpty() || room(k) < 90 ? View.GONE : View.VISIBLE);
        if (k.strip() || room(k) < 70) rv.setViewVisibility(R.id.icon, View.GONE);
        if (button != null && click != null && room(k) >= 110) {
            rv.setViewVisibility(R.id.action, View.VISIBLE);
            rv.setTextViewText(R.id.action, button);
            rv.setOnClickPendingIntent(R.id.action, click);
        }
        return rv;
    }

    /** When there is nothing to show yet: what to do about it. */
    private static RemoteViews message(Canvas k, Widgets.Family family, String title, String text, String button, PendingIntent click) {
        Context c = k.c;
        if (k.tile()) return tile(k, R.drawable.ic_w_mark, "–", MUTED, title, "");
        RemoteViews rv = frame(k, "Switchyard", R.drawable.ic_w_mark, "");
        rv.addView(R.id.body, empty(k, R.drawable.ic_w_mark, MUTED, title, text, button, click));
        if (click != null) rv.setOnClickPendingIntent(android.R.id.background, click);
        return rv;
    }

    private static RemoteViews row(Context c, int[] tone, String line1, String line2, String route) {
        RemoteViews row = new RemoteViews(c.getPackageName(), R.layout.w_row);
        dot(c, row, tone);
        row.setTextViewText(R.id.line1, line1);
        row.setTextViewText(R.id.line2, line2 == null ? "" : line2);
        if (line2 == null || line2.isEmpty()) row.setViewVisibility(R.id.line2, View.GONE);
        if (route != null) row.setOnClickPendingIntent(R.id.row, Notifier.open(c, route));
        return row;
    }

    private static void trail(RemoteViews row, String text) {
        if (text == null || text.isEmpty()) return;
        row.setViewVisibility(R.id.trail, View.VISIBLE);
        row.setTextViewText(R.id.trail, text);
    }

    /** A clock in the row that counts up from a moment (how long something has run). */
    private static void since(RemoteViews row, long at) {
        if (at <= 0) return;
        long ran = System.currentTimeMillis() - at;
        // Past an hour a ticking clock reads like a time of day, and the seconds stop mattering.
        if (ran >= 3_600_000L) {
            long minutes = ran / 60_000L;
            trail(row, minutes >= 48 * 60 ? (minutes / 1440) + " d" : (minutes / 60) + "h " + (minutes % 60) + "m");
            return;
        }
        long base = SystemClock.elapsedRealtime() - Math.max(0, System.currentTimeMillis() - at);
        row.setViewVisibility(R.id.timer, View.VISIBLE);
        row.setChronometer(R.id.timer, base, null, true);
    }

    /** A clock that counts down to a moment (when a limit resets). */
    private static void until(RemoteViews row, long at, String format) {
        long base = SystemClock.elapsedRealtime() + Math.max(0, at - System.currentTimeMillis());
        row.setViewVisibility(R.id.timer, View.VISIBLE);
        row.setChronometer(R.id.timer, base, format, true);
        row.setChronometerCountDown(R.id.timer, true);
    }

    private static void button(Context c, RemoteViews row, String label, PendingIntent click) {
        row.setViewVisibility(R.id.action, View.VISIBLE);
        row.setTextViewText(R.id.action, label);
        row.setOnClickPendingIntent(R.id.action, click);
    }

    private static RemoteViews note(Context c, String text, String route) {
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_note);
        rv.setTextViewText(R.id.line1, text);
        rv.setOnClickPendingIntent(R.id.line1, Notifier.open(c, route));
        return rv;
    }

    private static RemoteViews stat(Context c, String figure, String label, int[] tone, String route) {
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_stat);
        rv.setTextViewText(R.id.line1, figure);
        rv.setTextViewText(R.id.line2, label);
        if (tone != null) textColor(c, rv, R.id.line1, tone);
        if (route != null) rv.setOnClickPendingIntent(R.id.row, Notifier.open(c, route));
        return rv;
    }

    private static RemoteViews hbox(Context c, RemoteViews... items) {
        RemoteViews box = new RemoteViews(c.getPackageName(), R.layout.w_hbox);
        for (RemoteViews item : items) box.addView(R.id.box, item);
        return box;
    }

    /** Adds rows while they fit, and says how many did not. */
    private static final class Rows {
        private final Canvas k;
        private final RemoteViews into;
        private float left;
        // Rows are mostly text, so larger system text makes each one taller.
        private final float scale;
        int added, skipped;

        Rows(Canvas k, RemoteViews into, float room) {
            this.k = k;
            this.into = into;
            this.left = room;
            this.scale = Math.max(1f, k.c.getResources().getConfiguration().fontScale);
        }

        boolean fits(float height) {
            return left >= height * scale;
        }

        void add(RemoteViews row, float height) {
            if (left < height * scale) {
                skipped++;
                return;
            }
            into.addView(R.id.body, row);
            left -= height * scale;
            added++;
        }

        void more(String route) {
            if (skipped == 0) return;
            into.addView(R.id.body, note(k.c, "+" + skipped + " more", route));
        }
    }

    // ---- words and numbers ----

    static String time(Context c, long at) {
        if (at <= 0) return "";
        Calendar then = Calendar.getInstance();
        then.setTimeInMillis(at);
        Calendar now = Calendar.getInstance();
        String clock = DateFormat.getTimeFormat(c).format(then.getTime());
        boolean sameDay = then.get(Calendar.YEAR) == now.get(Calendar.YEAR) && then.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR);
        if (sameDay) return clock;
        long days = Math.abs(at - System.currentTimeMillis()) / 86_400_000L;
        return days < 6 ? DateFormat.format("EEE", then) + " " + clock : DateFormat.format("d MMM", then).toString();
    }

    static String tokens(long n) {
        if (n >= 1_000_000) return String.format(Locale.US, n >= 10_000_000 ? "%.0fM" : "%.1fM", n / 1_000_000.0);
        if (n >= 1000) return String.format(Locale.US, "%.0fk", n / 1000.0);
        return String.valueOf(n);
    }

    private static String join(String... parts) {
        StringBuilder out = new StringBuilder();
        for (String part : parts) {
            if (part == null || part.isEmpty()) continue;
            if (out.length() > 0) out.append(" · ");
            out.append(part);
        }
        return out.toString();
    }

    private static String plural(int n, String one, String many) {
        return n + " " + (n == 1 ? one : many);
    }

    // ---- Overview ----

    private static RemoteViews overview(Canvas k) {
        Context c = k.c;
        int working = k.count("working"), needs = k.count("needsYou"), done = k.count("doneToday"), failed = k.count("failedToday");
        if (k.tile()) {
            if (needs > 0) return tile(k, R.drawable.ic_w_warn, String.valueOf(needs), WARN, needs == 1 ? "needs you" : "need you", "now");
            return tile(k, R.drawable.ic_w_mark, String.valueOf(working), working > 0 ? TEXT : MUTED, working > 0 ? "working" : "all quiet", "now");
        }
        RemoteViews rv = frame(k, "Switchyard", R.drawable.ic_w_mark, "now");
        RemoteViews workingStat = stat(c, String.valueOf(working), "working", null, "now");
        RemoteViews needsStat = stat(c, String.valueOf(needs), needs == 1 ? "needs you" : "need you", needs > 0 ? WARN : MUTED, "now");
        RemoteViews doneStat = stat(c, String.valueOf(done), "done today", done > 0 ? OK : MUTED, "more/day");
        RemoteViews failedStat = stat(c, String.valueOf(failed), "failed today", failed > 0 ? BAD : MUTED, "more/day");
        if (k.strip()) {
            rv.addView(R.id.body, k.wide() ? hbox(c, workingStat, needsStat, doneStat, failedStat) : hbox(c, workingStat, needsStat));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        if (k.wide()) {
            rows.add(hbox(c, workingStat, needsStat, doneStat, failedStat), 56);
        } else {
            rows.add(hbox(c, workingStat, needsStat), 56);
            rows.add(hbox(c, doneStat, failedStat), 56);
        }
        // Below the figures: what needs you first, then what is working.
        JSONArray need = k.list("needs"), busy = k.list("working");
        boolean any = false;
        for (int i = 0; i < need.length() && rows.fits(48); i++) {
            rows.add(needRow(k, need.optJSONObject(i), false), 48);
            any = true;
        }
        for (int i = 0; i < busy.length() && rows.fits(48); i++) {
            rows.add(workRow(k, busy.optJSONObject(i), false), 48);
            any = true;
        }
        // No room for a whole row: one line about the most pressing thing.
        if (!any && rows.fits(22)) {
            JSONObject first = need.length() > 0 ? need.optJSONObject(0) : busy.length() > 0 ? busy.optJSONObject(0) : null;
            String line = first == null ? "All quiet. Nothing is running." : (need.length() > 0 ? "Next: " : "Working on: ") + first.optString("title");
            rows.add(note(c, line, first != null && need.length() > 0 ? needRoute(first) : "now"), 22);
        }
        return rv;
    }

    // ---- Needs you ----

    private static String needRoute(JSONObject n) {
        String id = n.optString("id");
        switch (n.optString("type")) {
            case "plan": return "plan/" + id;
            case "session": return "live/" + id;
            case "collision": return "map";
            default: return "task/" + id;
        }
    }

    /** One thing waiting for the user, as a row with the one button that settles it. */
    private static RemoteViews needRow(Canvas k, JSONObject n, boolean buttons) {
        Context c = k.c;
        String type = n.optString("type");
        String who = join(n.optString("agent"), n.optString("project"));
        RemoteViews row;
        switch (type) {
            case "ask":
                row = row(c, WARN, n.optString("title"), join(who, n.optString("detail")), needRoute(n));
                // Nobody should allow what they cannot read, and a row has no room for what will run: it only opens the app.
                if (buttons) button(c, row, "Open", Notifier.open(c, needRoute(n)));
                break;
            case "limit":
                row = row(c, WARN, n.optString("title"), join(who, "stopped by a limit"), needRoute(n));
                if (buttons) button(c, row, "Continue", Notifier.carryOn(c, ActionReceiver.RESUME, Notifier.extras("task", n.optString("id"), "title", n.optString("title")), n.optBoolean("free")));
                break;
            case "session":
                row = row(c, WARN, n.optString("title"), join(who, n.optString("detail")), needRoute(n));
                if (buttons) button(c, row, "Continue", Notifier.carryOn(c, ActionReceiver.RESUME_SESSION, Notifier.extras("id", n.optString("id"), "title", n.optString("title")), n.optBoolean("free")));
                break;
            case "review":
                row = row(c, INFO, n.optString("title"), join(who, "ready to review"), needRoute(n));
                if (buttons) button(c, row, "Review", Notifier.open(c, needRoute(n)));
                break;
            case "plan":
                row = row(c, INFO, n.optString("title"), join("Plan", n.optString("project"), n.optString("detail")), needRoute(n));
                if (buttons) button(c, row, "Open", Notifier.open(c, needRoute(n)));
                break;
            default:
                row = row(c, BAD, n.optString("title"), n.optString("detail"), needRoute(n));
        }
        return row;
    }

    /**
     * True for a permission request the computer sent without its words (Settings, Notifications,
     * Hide what it is about), or without the request's id: it gets no answers on a widget.
     */
    private static boolean hidden(JSONObject n) {
        return n.optBoolean("hidden") || (n.optString("request").isEmpty() && n.optString("askId").isEmpty());
    }

    /** The request's id, as the computer sends it now (request) or did before 0.22.2 (askId). */
    private static String requestOf(JSONObject n) {
        return n.optString("request").isEmpty() ? n.optString("askId") : n.optString("request");
    }

    private static Bundle askExtras(JSONObject n) {
        return Notifier.extras("task", n.optString("id"), "ask", requestOf(n), "title", n.optString("agent", "An agent") + " needs your approval", "body", n.optString("title"), "command", n.optString("command"), "about", n.optString("detail"));
    }

    /**
     * True when the card shows the request's title and what it will run in full, so Allow may be
     * offered on it: about 8.5 dp a character at 14 sp for the title (two lines), 7.5 at 12 sp for
     * what will run (three lines), across the card less its padding.
     */
    private static boolean allowOnCard(Canvas k, JSONObject n, boolean commandShown) {
        int inner = Math.max(0, (int) (k.w - 24));
        String command = n.optString("command");
        if (!commandShown && !command.isEmpty()) return false;
        return Requests.mayAllowHere(hidden(n), n.optString("askId"), n.optBoolean("whole"), n.optString("title"), "", inner * 10 / 85, 2, 0)
            && Requests.fits(command, inner * 10 / 75, 3);
    }

    /**
     * A permission request with room for its answers: who asks, what for, and what will run. Allow
     * is offered only when all of that shows in full on the card (allowOnCard); otherwise Deny and
     * Open, and the request is decided on the page.
     */
    private static RemoteViews askCard(Canvas k, JSONObject n, boolean withCommand) {
        Context c = k.c;
        RemoteViews card = new RemoteViews(c.getPackageName(), R.layout.w_ask);
        String command = n.optString("command");
        card.setTextViewText(R.id.line1, join(n.optString("agent", "An agent") + " asks", n.optString("project")));
        card.setTextViewText(R.id.line2, n.optString("title"));
        card.setTextViewText(R.id.line3, command);
        if (!withCommand || command.isEmpty()) card.setViewVisibility(R.id.line3, View.GONE);
        boolean allow = allowOnCard(k, n, withCommand);
        card.setOnClickPendingIntent(R.id.row, Notifier.open(c, needRoute(n)));
        if (allow) card.setOnClickPendingIntent(R.id.allow, Notifier.allow(c, askExtras(n)));
        else card.setViewVisibility(R.id.allow, View.GONE);
        card.setOnClickPendingIntent(R.id.deny, Notifier.deny(c, askExtras(n)));
        card.setOnClickPendingIntent(R.id.open, Notifier.open(c, needRoute(n)));
        if (k.w < 220 && allow) {
            card.setViewVisibility(R.id.open, View.GONE);
            // Two cells wide: both answers still fit side by side, with less padding.
            int pad = (int) (10 * c.getResources().getDisplayMetrics().density);
            card.setViewPadding(R.id.allow, pad, 0, pad, 0);
            card.setViewPadding(R.id.deny, pad, 0, pad, 0);
        }
        return card;
    }

    private static RemoteViews needs(Canvas k) {
        Context c = k.c;
        JSONArray list = k.list("needs");
        int n = list.length(), working = k.count("working");
        if (k.tile()) return n > 0 ? tile(k, R.drawable.ic_w_warn, String.valueOf(n), WARN, n == 1 ? "needs you" : "need you", "now")
            : tile(k, R.drawable.ic_w_check, "0", OK, "need you", "now");
        RemoteViews rv = frame(k, n > 0 ? "Needs you · " + n : "Needs you", R.drawable.ic_w_bell, "now");
        if (n == 0) {
            rv.addView(R.id.body, empty(k, R.drawable.ic_w_check, OK, "Nothing needs you", working > 0 ? plural(working, "agent is", "agents are") + " working." : "All quiet.", null, null));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        for (int i = 0; i < n; i++) {
            JSONObject need = list.optJSONObject(i);
            if ("ask".equals(need.optString("type")) && !hidden(need) && !k.strip() && k.w >= 170 && rows.fits(rows.added == 0 ? 124 : 138)) {
                // What will run takes up to three more lines; without room for them the card offers no Allow.
                boolean withCommand = room(k) >= 160 && rows.fits(rows.added == 0 ? 174 : 188);
                rows.add(askCard(k, need, withCommand), withCommand ? 172 : 122);
            } else {
                rows.add(needRow(k, need, k.w >= 230), 48);
            }
        }
        rows.more("now");
        return rv;
    }

    // ---- Working now ----

    private static int[] workTone(String status) {
        switch (status) {
            case "needs_approval": return WARN;
            case "queued":
            case "scheduled": return MUTED;
            case "stalled": return BAD;
            default: return OK;
        }
    }

    private static RemoteViews workRow(Canvas k, JSONObject t, boolean stop) {
        Context c = k.c;
        String status = t.optString("status");
        boolean task = "task".equals(t.optString("source"));
        String route = (task ? "task/" : "live/") + t.optString("id");
        String activity = "stalled".equals(status) ? "Quiet for a while" : t.optString("activity");
        RemoteViews row = row(c, workTone(status), t.optString("title"), join(t.optString("agent"), k.wide() ? t.optString("project") : null, activity), route);
        if ("queued".equals(status)) trail(row, "Queued");
        else if ("scheduled".equals(status)) trail(row, "Later");
        // How long it has run; too narrow and the clock would read like a time of day.
        else if (k.w >= 230) since(row, t.optLong("startedAt"));
        if (stop && task && !"scheduled".equals(status)) {
            row.setViewVisibility(R.id.timer, View.GONE);
            button(c, row, "Stop", Notifier.confirm(c, ActionReceiver.CANCEL, Notifier.extras("task", t.optString("id"), "title", t.optString("title"))));
        }
        return row;
    }

    private static RemoteViews working(Canvas k) {
        Context c = k.c;
        JSONArray list = k.list("working");
        int n = list.length();
        if (k.tile()) return tile(k, R.drawable.ic_w_bolt, String.valueOf(n), n > 0 ? TEXT : MUTED, n == 0 ? "all quiet" : "working", "map");
        RemoteViews rv = frame(k, n > 0 ? "Working now · " + n : "Working now", R.drawable.ic_w_bolt, "map");
        if (n == 0) {
            rv.addView(R.id.body, empty(k, R.drawable.ic_w_bolt, MUTED, "Nothing running", "Start a task, or ask an agent in Zed to delegate one.", "New task", Notifier.open(c, "new")));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        for (int i = 0; i < n; i++) rows.add(workRow(k, list.optJSONObject(i), k.w >= 330), 48);
        rows.more("map");
        return rv;
    }

    // ---- Limits ----

    /** Every usage window, tightest first within each agent. */
    private static List<JSONObject> windows(Canvas k, boolean tightestOnly) {
        List<JSONObject> out = new ArrayList<>();
        JSONArray usage = k.list("usage");
        for (int i = 0; i < usage.length(); i++) {
            JSONObject agent = usage.optJSONObject(i);
            JSONArray ws = agent.optJSONArray("windows");
            JSONObject tightest = null;
            for (int j = 0; ws != null && j < ws.length(); j++) {
                JSONObject w = ws.optJSONObject(j);
                try {
                    JSONObject entry = new JSONObject(w.toString()).put("agent", agent.optString("label")).put("status", agent.optString("status"));
                    if (tightestOnly) {
                        if (tightest == null || entry.optDouble("used") > tightest.optDouble("used")) tightest = entry;
                    } else out.add(entry);
                } catch (Exception ignored) {
                    // a reading that cannot be copied is left out
                }
            }
            if (tightestOnly && tightest != null) out.add(tightest);
            if ((ws == null || ws.length() == 0) && !"ok".equals(agent.optString("status"))) {
                try {
                    out.add(new JSONObject().put("agent", agent.optString("label")).put("status", agent.optString("status")).put("label", "").put("used", -1));
                } catch (Exception ignored) {
                    // nothing to show for it
                }
            }
        }
        return out;
    }

    private static int[] level(double used) {
        return used >= 0.95 ? BAD : used >= 0.8 ? WARN : OK;
    }

    private static String shortLabel(String label) {
        return label.replace("-hour", "h").replace("Weekly", "week").replace("weekly", "week");
    }

    private static RemoteViews meter(Canvas k, JSONObject w) {
        Context c = k.c;
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_meter);
        double used = w.optDouble("used", -1);
        String status = w.optString("status");
        rv.setTextViewText(R.id.line1, join(w.optString("agent"), w.optString("label")));
        rv.setOnClickPendingIntent(R.id.row, Notifier.open(c, "usage"));
        if (used < 0) {
            rv.setTextViewText(R.id.trail, "");
            rv.setViewVisibility(R.id.bar, View.GONE);
            rv.setTextViewText(R.id.line2, "needsAuth".equals(status) ? "Sign in again on the computer" : "No reading yet");
            return rv;
        }
        int pct = (int) Math.round(used * 100);
        rv.setTextViewText(R.id.trail, pct + "%");
        textColor(c, rv, R.id.trail, level(used));
        rv.setProgressBar(R.id.bar, 100, Math.max(2, Math.min(100, pct)), false);
        barColor(rv, level(used));
        long resets = w.optLong("resetsAt"), runsOut = w.optLong("exhaustsAt");
        if (runsOut > System.currentTimeMillis() && (resets == 0 || runsOut < resets)) {
            rv.setTextViewText(R.id.line2, (k.w >= 260 ? "At this pace it runs out at " : "Runs out at ") + time(c, runsOut));
            textColor(c, rv, R.id.line2, WARN);
        } else if (resets > System.currentTimeMillis() + 10 * 3_600_000L) {
            // A weekly window would count down in hundreds of hours; its day and time say more.
            rv.setTextViewText(R.id.line2, ("stale".equals(status) ? "Last reading · " : "") + "Resets " + time(c, resets));
        } else if (resets > System.currentTimeMillis()) {
            rv.setTextViewText(R.id.line2, "stale".equals(status) ? "Last reading · " : "");
            until(rv, resets, "Resets in %s");
        } else {
            rv.setTextViewText(R.id.line2, "stale".equals(status) ? "Last known reading" : pct >= 100 ? "Used up" : "");
        }
        return rv;
    }

    private static RemoteViews limits(Canvas k) {
        Context c = k.c;
        List<JSONObject> tight = windows(k, true);
        if (k.tile()) {
            JSONObject top = null;
            for (JSONObject w : tight) if (top == null || w.optDouble("used") > top.optDouble("used")) top = w;
            if (top == null || top.optDouble("used", -1) < 0) return tile(k, R.drawable.ic_w_gauge, "–", MUTED, "no limits yet", "usage");
            return tile(k, R.drawable.ic_w_gauge, Math.round(top.optDouble("used") * 100) + "%", level(top.optDouble("used")), top.optString("agent") + " " + shortLabel(top.optString("label")), "usage");
        }
        RemoteViews rv = frame(k, "Limits", R.drawable.ic_w_gauge, "usage");
        List<JSONObject> all = k.strip() ? tight : windows(k, false);
        if (all.isEmpty()) {
            rv.addView(R.id.body, empty(k, R.drawable.ic_w_gauge, MUTED, "No limits known yet", "Switchyard reads them from Claude, Codex and Cursor once they have run.", null, null));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        for (JSONObject w : all) rows.add(meter(k, w), 58);
        rows.more("usage");
        return rv;
    }

    // ---- Today ----

    private static RemoteViews today(Canvas k) {
        Context c = k.c;
        JSONObject day = k.g.optJSONObject("today");
        if (day == null) day = new JSONObject();
        int tasks = day.optInt("tasks"), commits = day.optInt("commits"), sessions = day.optInt("sessions");
        long tokens = day.optLong("tokens");
        if (k.tile()) return tile(k, R.drawable.ic_w_today, tokens(tokens), TEXT, "tokens today", "more/day");
        RemoteViews rv = frame(k, "Today", R.drawable.ic_w_today, "more/day");
        RemoteViews t = stat(c, String.valueOf(tasks), tasks == 1 ? "task" : "tasks", null, null);
        RemoteViews m = stat(c, String.valueOf(commits), commits == 1 ? "commit" : "commits", null, null);
        RemoteViews x = stat(c, tokens(tokens), "tokens", null, null);
        RemoteViews s = stat(c, String.valueOf(sessions), sessions == 1 ? "session" : "sessions", null, null);
        if (k.strip()) {
            rv.addView(R.id.body, k.wide() ? hbox(c, t, m, x, s) : hbox(c, t, x));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        if (k.wide()) rows.add(hbox(c, t, m, x, s), 56);
        else {
            rows.add(hbox(c, t, m), 56);
            rows.add(hbox(c, x, s), 56);
        }
        JSONArray projects = day.optJSONArray("projects");
        for (int i = 0; projects != null && i < projects.length() && rows.fits(48); i++) {
            JSONObject p = projects.optJSONObject(i);
            RemoteViews row = row(c, INFO, p.optString("name"), join(plural(p.optInt("tasks"), "task", "tasks"), plural(p.optInt("commits"), "commit", "commits"), p.optInt("sessions") > 0 ? plural(p.optInt("sessions"), "conversation", "conversations") : null), "more/day");
            trail(row, tokens(p.optLong("tokens")));
            rows.add(row, 48);
        }
        return rv;
    }

    // ---- Quick actions ----

    private static RemoteViews action(Context c, int icon, int iconOn, String label, PendingIntent click, boolean primary) {
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_action);
        rv.setImageViewResource(R.id.icon, primary ? iconOn : icon);
        if (primary) rv.setInt(R.id.circle, "setBackgroundResource", R.drawable.w_circle_ink);
        rv.setTextViewText(R.id.line1, label);
        rv.setContentDescription(R.id.row, label);
        rv.setOnClickPendingIntent(R.id.row, click);
        return rv;
    }

    private static RemoteViews actions(Canvas k) {
        Context c = k.c;
        // Only Switchyard's own tasks can be stopped from here; sessions started elsewhere keep going.
        int working = 0;
        JSONArray busy = k.list("working");
        for (int i = 0; i < busy.length(); i++) if ("task".equals(busy.optJSONObject(i).optString("source"))) working++;
        List<RemoteViews> all = new ArrayList<>();
        // Out of reach and known how to wake: waking comes first, in the main action's place.
        boolean asleep = Store.failure(c) != null && Wake.known(c);
        if (asleep) all.add(action(c, R.drawable.ic_w_power, R.drawable.ic_w_power_on, "Wake", wake(c), true));
        all.add(action(c, R.drawable.ic_w_add, R.drawable.ic_w_add_on, "New task", Notifier.open(c, "new"), !asleep));
        all.add(action(c, R.drawable.ic_w_plan, 0, "New plan", Notifier.open(c, "plan"), false));
        all.add(action(c, R.drawable.ic_w_map, 0, "Map", Notifier.open(c, "map"), false));
        all.add(action(c, R.drawable.ic_w_stop, 0, working > 0 ? "Stop all " + working : "Stop all", Notifier.confirm(c, ActionReceiver.STOP_ALL, new Bundle()), false));
        all.add(action(c, R.drawable.ic_w_gauge, 0, "Usage", Notifier.open(c, "usage"), false));
        all.add(action(c, R.drawable.ic_w_today, 0, "Today", Notifier.open(c, "more/day"), false));
        all.add(action(c, R.drawable.ic_w_clock, 0, "Schedule", Notifier.open(c, "schedule"), false));
        all.add(action(c, R.drawable.ic_w_history, 0, "History", Notifier.open(c, "more/history"), false));
        if (!asleep) all.add(action(c, R.drawable.ic_w_sleep, 0, "Sleep", Notifier.confirm(c, ActionReceiver.SLEEP, new Bundle()), false));
        RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.w_grid);
        rv.removeAllViews(R.id.body);
        int cols = Math.max(1, Math.min(5, (int) (k.w / 76)));
        int lines = Math.max(1, Math.min(3, (int) ((k.h - 16) / 84)));
        // Two cells wide and one high fit two; a single cell holds only "New task".
        if (k.tile()) cols = 1;
        int next = 0;
        for (int line = 0; line < lines && next < all.size(); line++) {
            RemoteViews box = new RemoteViews(c.getPackageName(), R.layout.w_hbox_fill);
            for (int col = 0; col < cols && next < all.size(); col++) box.addView(R.id.box, all.get(next++));
            rv.addView(R.id.body, box);
        }
        return rv;
    }

    // ---- Plans ----

    private static RemoteViews plans(Canvas k) {
        Context c = k.c;
        JSONArray list = k.list("plans");
        int open = 0, ready = 0;
        for (int i = 0; i < list.length(); i++) {
            String state = list.optJSONObject(i).optString("state");
            if (!"applied".equals(state)) open++;
            if ("ready".equals(state)) ready++;
        }
        if (k.tile()) return ready > 0 ? tile(k, R.drawable.ic_w_plan, String.valueOf(ready), OK, "ready to apply", "more/plans")
            : tile(k, R.drawable.ic_w_plan, String.valueOf(open), open > 0 ? TEXT : MUTED, open == 1 ? "plan" : "plans", "more/plans");
        RemoteViews rv = frame(k, "Plans", R.drawable.ic_w_plan, "more/plans");
        if (list.length() == 0) {
            rv.addView(R.id.body, empty(k, R.drawable.ic_w_plan, MUTED, "No plans", "Describe a larger goal; agents draft the steps and build them in parallel.", "New plan", Notifier.open(c, "plan")));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        for (int i = 0; i < list.length(); i++) {
            JSONObject p = list.optJSONObject(i);
            RemoteViews m = new RemoteViews(c.getPackageName(), R.layout.w_meter);
            String state = p.optString("state");
            int done = p.optInt("done"), total = Math.max(1, p.optInt("total"));
            int[] tone = "ready".equals(state) || "applied".equals(state) ? OK : "blocked".equals(state) || "failed".equals(state) ? BAD : INFO;
            m.setTextViewText(R.id.line1, p.optString("goal"));
            m.setTextViewText(R.id.trail, stateWord(state));
            textColor(c, m, R.id.trail, tone);
            m.setProgressBar(R.id.bar, total, Math.max(done, 0), false);
            barColor(m, tone);
            m.setTextViewText(R.id.line2, join(p.optString("project"), done + " of " + p.optInt("total") + " steps merged", p.optInt("running") > 0 ? p.optInt("running") + " running" : null));
            m.setOnClickPendingIntent(R.id.row, Notifier.open(c, "plan/" + p.optString("id")));
            rows.add(m, 58);
        }
        rows.more("more/plans");
        return rv;
    }

    private static String stateWord(String state) {
        switch (state) {
            case "ready": return "Ready to apply";
            case "blocked": return "Needs you";
            case "running": return "Running";
            case "applied": return "Applied";
            case "failed": return "Failed";
            case "stopped": return "Stopped";
            default: return state.isEmpty() ? "" : Character.toUpperCase(state.charAt(0)) + state.substring(1);
        }
    }

    // ---- Schedules ----

    private static RemoteViews schedules(Canvas k) {
        Context c = k.c;
        JSONArray list = k.list("schedules");
        JSONObject next = null;
        for (int i = 0; i < list.length(); i++) {
            JSONObject s = list.optJSONObject(i);
            if (s.optBoolean("enabled") && s.optLong("nextRunAt") > 0 && (next == null || s.optLong("nextRunAt") < next.optLong("nextRunAt"))) next = s;
        }
        if (k.tile()) return next == null ? tile(k, R.drawable.ic_w_clock, "–", MUTED, "no schedules", "more/schedules")
            : tile(k, R.drawable.ic_w_clock, time(c, next.optLong("nextRunAt")), TEXT, next.optString("name"), "more/schedules");
        RemoteViews rv = frame(k, "Schedules", R.drawable.ic_w_clock, "more/schedules");
        if (list.length() == 0) {
            rv.addView(R.id.body, empty(k, R.drawable.ic_w_clock, MUTED, "No schedules", "Run a task every day, on weekdays, weekly or every few hours.", "New schedule", Notifier.open(c, "schedule")));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        for (int i = 0; i < list.length(); i++) {
            JSONObject s = list.optJSONObject(i);
            boolean on = s.optBoolean("enabled");
            String due = on ? time(c, s.optLong("nextRunAt")) : "Paused";
            boolean narrow = k.w < 230;
            // Narrow: when it runs next goes in the second line, so the name keeps its room.
            RemoteViews row = row(c, on ? OK : MUTED, s.optString("name"), narrow ? join(on ? "Next " + due : due, s.optString("when")) : join(s.optString("when"), k.wide() ? s.optString("project") : null), "more/schedules");
            if (k.w >= 250 && on) button(c, row, "Run", Notifier.confirm(c, ActionReceiver.RUN_SCHEDULE, Notifier.extras("id", s.optString("id"), "title", s.optString("name"))));
            if (!narrow && (k.w < 250 || k.w >= 330 || !on)) trail(row, due);
            rows.add(row, 48);
        }
        rows.more("more/schedules");
        return rv;
    }

    // ---- Recent results ----

    private static RemoteViews recent(Canvas k) {
        Context c = k.c;
        JSONArray list = k.list("recent");
        int done = k.count("doneToday"), failed = k.count("failedToday");
        if (k.tile()) return failed > 0 ? tile(k, R.drawable.ic_w_history, String.valueOf(failed), BAD, "failed today", "now")
            : tile(k, R.drawable.ic_w_check, String.valueOf(done), done > 0 ? OK : MUTED, "done today", "now");
        RemoteViews rv = frame(k, "Recent results", R.drawable.ic_w_history, "now");
        if (list.length() == 0) {
            rv.addView(R.id.body, empty(k, R.drawable.ic_w_history, MUTED, "Nothing finished yet", "Finished and failed tasks show up here.", null, null));
            return rv;
        }
        Rows rows = new Rows(k, rv, room(k));
        for (int i = 0; i < list.length(); i++) {
            JSONObject t = list.optJSONObject(i);
            String status = t.optString("status");
            boolean review = t.optBoolean("review");
            int[] tone = review ? WARN : "done".equals(status) ? ("failed".equals(t.optString("check")) ? WARN : OK) : "failed".equals(status) ? BAD : MUTED;
            String said = review ? "waiting for review" : "done".equals(status) ? ("failed".equals(t.optString("check")) ? "done, check failed" : "finished") : "failed".equals(status) ? "failed" : "stopped";
            boolean narrow = k.w < 230;
            String when = time(c, t.optLong("endedAt"));
            RemoteViews row = row(c, tone, t.optString("title"), narrow ? join(said, when) : join(t.optString("agent"), k.wide() ? t.optString("project") : null, said), "task/" + t.optString("id"));
            if (review && k.w >= 250) button(c, row, "Review", Notifier.open(c, "task/" + t.optString("id")));
            else if (!narrow) trail(row, when);
            rows.add(row, 48);
        }
        rows.more("now");
        return rv;
    }
}
