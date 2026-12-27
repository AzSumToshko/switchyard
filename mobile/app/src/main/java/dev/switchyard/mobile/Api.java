package dev.switchyard.mobile;

import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;

/** Calls to the computer's phone API, as the paired phone, from anywhere in the app but the page. */
final class Api {
    private Api() {}

    /** The computer answered, but not with what was asked for. */
    static final class Failure extends IOException {
        final int status;

        Failure(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    static JSONObject get(Context c, String path) throws IOException {
        return call(c, "GET", path, null);
    }

    static JSONObject post(Context c, String path, JSONObject body) throws IOException {
        return call(c, "POST", path, body == null ? new JSONObject() : body);
    }

    /** Opens a connection to the computer, with the pairing cookie. */
    static HttpURLConnection open(Context c, String path) throws IOException {
        String server = Store.server(c);
        if (server.isEmpty()) throw new Failure(0, "No computer is set yet. Open Switchyard to connect.");
        // The cookie is the pairing: it goes over plain http only inside Tailscale, and only while Tailscale is on.
        String problem = Net.problem(c, server);
        if (problem != null) throw new Failure(0, problem);
        String cookie = Store.cookie(c);
        if (cookie == null) throw new Failure(401, "This phone is not paired. Open Switchyard to pair it.");
        HttpURLConnection conn = (HttpURLConnection) new URL(server + "/api" + path).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(20000);
        conn.setUseCaches(false);
        conn.setInstanceFollowRedirects(false);
        conn.setRequestProperty("Cookie", cookie);
        // The pairing's second key: without it the computer takes the cookie for one that was taken.
        String key = Store.key(c);
        if (key != null) conn.setRequestProperty("X-Switchyard-Key", key);
        // Says the app keeps a renewed cookie from its own calls, so the computer may send one here and
        // not only to the page: a phone used through widgets and notifications alone stays paired.
        conn.setRequestProperty("X-Switchyard-Renew", "1");
        return conn;
    }

    /**
     * Keeps the cookie the computer renewed, for the app's own calls and for the page alike. Call
     * after the answer's status was read.
     */
    static void renewed(Context c, HttpURLConnection conn) {
        String header = conn.getHeaderField("Set-Cookie");
        if (header == null) return;
        String pair = header.split(";", 2)[0].trim();
        if (!pair.startsWith("switchyard_session=") || pair.length() <= "switchyard_session=".length()) return;
        Store.renewCookie(c, pair, header);
    }

    private static JSONObject call(Context c, String method, String path, JSONObject body) throws IOException {
        HttpURLConnection conn = open(c, path);
        try {
            conn.setRequestMethod(method);
            conn.setRequestProperty("Accept", "application/json");
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int status = conn.getResponseCode();
            if (status < 400) renewed(c, conn);
            String text = read(status >= 400 ? conn.getErrorStream() : conn.getInputStream());
            JSONObject json;
            try {
                json = text.isEmpty() ? new JSONObject() : new JSONObject(text);
            } catch (Exception e) {
                json = new JSONObject();
            }
            if (status == 401) {
                Store.unpaired(c);
                throw new Failure(401, "This phone is not paired any more. Open Switchyard to pair it again.");
            }
            if (status >= 400) throw new Failure(status, json.optString("error", "The computer did not accept that (" + status + ")."));
            return json;
        } finally {
            conn.disconnect();
        }
    }

    static String read(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int n; (n = stream.read(buffer)) > 0; ) out.write(buffer, 0, n);
            return out.toString("UTF-8");
        }
    }

    /** A failure in words a person can act on. */
    static String reason(Exception e) {
        if (e instanceof Failure) return e.getMessage();
        if (e instanceof SocketTimeoutException || e instanceof ConnectException || e instanceof NoRouteToHostException || e instanceof UnknownHostException)
            return "Can't reach your computer. Is Tailscale on and the computer awake?";
        return "Something went wrong: " + e.getMessage();
    }
}
