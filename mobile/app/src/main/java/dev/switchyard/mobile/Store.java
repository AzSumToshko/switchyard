package dev.switchyard.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.webkit.CookieManager;

import org.json.JSONObject;

/**
 * What the app keeps between runs: which computer it talks to, the pairing cookie (copied out of
 * the WebView, so the parts that run without a window can use it), the last glance at the computer,
 * how to wake it, and the user's choices about the live connection.
 */
final class Store {
    private Store() {}

    static SharedPreferences prefs(Context c) {
        return c.getApplicationContext().getSharedPreferences("switchyard", Context.MODE_PRIVATE);
    }

    /**
     * The address of the computer, written the one way it is compared everywhere (Hosts.server:
     * lower-case host, no default port, no trailing slash); empty until one is given. One kept as
     * typed by an earlier app is written again that way, once.
     */
    static String server(Context c) {
        String kept = prefs(c).getString("server", null);
        String raw = (kept == null ? BuildConfig.DEFAULT_SERVER : kept).trim();
        if (raw.isEmpty()) return "";
        String plain = Hosts.server(raw);
        // Not an address at all: kept as it is, and refused wherever it is used.
        if (plain == null) return raw.replaceAll("/+$", "");
        if (kept != null && !plain.equals(kept)) prefs(c).edit().putString("server", plain).apply();
        return plain;
    }

    /** Keeps the computer's address, written the one way (Hosts.server). */
    static void setServer(SharedPreferences.Editor edit, String value) {
        String plain = Hosts.server(value);
        edit.putString("server", plain == null ? value.trim() : plain);
    }

    /** The cookie that says this phone is paired, as a Cookie header, or null. */
    static String cookie(Context c) {
        String saved = prefs(c).getString("cookie", null);
        if (saved != null && !saved.isEmpty()) return saved;
        // A pairing made before the app copied it out: the WebView still has it.
        try {
            String fromWeb = CookieManager.getInstance().getCookie(server(c));
            if (fromWeb != null && fromWeb.contains("switchyard_session=")) {
                prefs(c).edit().putString("cookie", fromWeb).apply();
                return fromWeb;
            }
        } catch (Throwable ignored) {
            // no WebView in this process yet
        }
        return null;
    }

    /**
     * The pairing's second key, which the computer asks for with the cookie on every call. The page
     * hands it over when it pairs (MainActivity's bridge, paired): the cookie goes to every port of
     * the computer's address, the key only to the app and to the page's own origin.
     */
    static String key(Context c) {
        String key = prefs(c).getString("key", null);
        return key == null || key.isEmpty() ? null : key;
    }

    static void setKey(Context c, String key) {
        prefs(c).edit().putString("key", key).apply();
    }

    /** Copies the WebView's cookie after a page loaded. Returns true when the pairing changed. */
    static boolean rememberCookie(Context c) {
        String value;
        try {
            value = CookieManager.getInstance().getCookie(server(c));
        } catch (Throwable e) {
            return false;
        }
        if (value != null && !value.contains("switchyard_session=")) value = null;
        String before = prefs(c).getString("cookie", null);
        if (value == null ? before == null : value.equals(before)) return false;
        SharedPreferences.Editor edit = prefs(c).edit();
        if (value == null) edit.remove("cookie");
        else edit.putString("cookie", value).remove("unpaired");
        edit.apply();
        return true;
    }

    /**
     * The computer renewed the cookie in an answer to one of the app's own calls. Kept here, and
     * handed to the WebView too, so the page goes on with the same pairing.
     */
    static void renewCookie(Context c, String pair, String header) {
        prefs(c).edit().putString("cookie", pair).remove("unpaired").apply();
        try {
            CookieManager cookies = CookieManager.getInstance();
            cookies.setCookie(server(c), header);
            cookies.flush();
        } catch (Throwable ignored) {
            // no WebView in this process yet; the page renews its own when it loads
        }
    }

    /**
     * A random name for this installation of the app, sent when it pairs, so that pairing again
     * replaces this phone's old pairing on the computer instead of adding a second one. Not secret:
     * it only says "the same phone as before".
     */
    static String device(Context c) {
        String id = prefs(c).getString("device", null);
        if (id == null || id.isEmpty()) {
            byte[] bytes = new byte[16];
            new java.security.SecureRandom().nextBytes(bytes);
            StringBuilder hex = new StringBuilder();
            for (byte b : bytes) hex.append(String.format("%02x", b));
            id = hex.toString();
            prefs(c).edit().putString("device", id).apply();
        }
        return id;
    }

    static boolean paired(Context c) {
        String cookie = cookie(c);
        return !server(c).isEmpty() && cookie != null && !prefs(c).getBoolean("unpaired", false);
    }

    /** The computer said it does not know this phone any more. */
    static void unpaired(Context c) {
        prefs(c).edit().remove("cookie").remove("key").putBoolean("unpaired", true).apply();
    }

    /** Whether the app keeps a connection open for notifications and live widgets. On unless turned off. */
    static boolean live(Context c) {
        return prefs(c).getBoolean("live", true);
    }

    static void setLive(Context c, boolean on) {
        prefs(c).edit().putBoolean("live", on).apply();
    }

    static JSONObject glance(Context c) {
        String text = prefs(c).getString("glance", null);
        if (text == null) return null;
        try {
            return new JSONObject(text);
        } catch (Exception e) {
            return null;
        }
    }

    static void saveGlance(Context c, JSONObject glance) {
        prefs(c).edit().putString("glance", glance.toString()).putLong("glanceAt", System.currentTimeMillis()).remove("failure").remove("failedAt").apply();
    }

    static long glanceAt(Context c) {
        return prefs(c).getLong("glanceAt", 0);
    }

    /** Why the last attempt to reach the computer failed, when it failed after the last success. */
    static String failure(Context c) {
        return prefs(c).getString("failure", null);
    }

    static void failed(Context c, String why) {
        prefs(c).edit().putString("failure", why).putLong("failedAt", System.currentTimeMillis()).apply();
    }

    /** The newest event this phone has seen, so a reconnect asks only for what came after it. */
    static long lastSeq(Context c) {
        return prefs(c).getLong("seq", 0);
    }

    static void setLastSeq(Context c, long seq) {
        prefs(c).edit().putLong("seq", seq).apply();
    }

    /**
     * How to wake the computer, as it last said (GET /api/power): its MAC address, its network's
     * broadcast address, and the wake relay's address and secret. Kept for when it sleeps and cannot say.
     */
    static JSONObject wake(Context c) {
        String text = prefs(c).getString("wake", null);
        if (text == null) return null;
        try {
            return new JSONObject(text);
        } catch (Exception e) {
            return null;
        }
    }

    static void saveWake(Context c, JSONObject info) {
        prefs(c).edit().putString("wake", info.toString()).putLong("wakeAt", System.currentTimeMillis()).apply();
    }

    static long wakeAt(Context c) {
        return prefs(c).getLong("wakeAt", 0);
    }

    /** Asks once, then remembers it asked. */
    static boolean firstTime(Context c, String what) {
        if (prefs(c).getBoolean("asked." + what, false)) return false;
        prefs(c).edit().putBoolean("asked." + what, true).apply();
        return true;
    }
}
