package dev.switchyard.mobile;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;

import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URL;

/**
 * Wakes the computer. A sleeping computer cannot answer, so this is the app's own work and not the
 * page's. It sends a Wake-on-LAN magic packet as a broadcast on the Wi-Fi the phone is on, which
 * reaches the computer when that is the home network, and asks the wake relay at home to send one
 * too, which works from anywhere on the tailnet (a broadcast cannot cross Tailscale). Then it asks
 * the computer every few seconds until it answers, and says how it is going.
 *
 * What it needs (the computer's MAC address, its network's broadcast address, the relay's address
 * and secret) is copied from the computer whenever the computer is reachable.
 */
final class Wake {
    private Wake() {}

    /** Hears how waking is going. Called from a background thread. */
    interface Progress {
        void update(String text, boolean finished, boolean awake);
    }

    /** How long a sleeping computer is given to answer. Resuming, reconnecting the network and Tailscale take a while. */
    static final long WAIT_MS = 120_000;
    private static final long EVERY_MS = 3_000;
    private static final int[] PORTS = { 9, 7 };
    private static volatile boolean running;
    /** When the computer was last asked for its wake details in this run of the app. */
    private static volatile long asked;

    /** True when this phone knows enough to wake the computer. */
    static boolean known(Context c) {
        JSONObject info = Store.wake(c);
        return info != null && !info.optString("mac").isEmpty();
    }

    static boolean running() {
        return running;
    }

    /**
     * Copies what the computer says about waking it. Asks at most every few hours unless `force`, so a
     * computer too old to answer is not asked on every update. Call off the main thread.
     */
    static void remember(Context c, boolean force) {
        long now = System.currentTimeMillis();
        if (!force && (now - asked < 6 * 3_600_000L || now - Store.wakeAt(c) < 6 * 3_600_000L)) return;
        asked = now;
        try {
            JSONObject info = Api.get(c, "/power");
            if (!info.optString("mac").isEmpty()) Store.saveWake(c, info);
        } catch (Exception ignored) {
            // an older Switchyard has no /api/power; what was kept before stays
        }
    }

    static void rememberSoon(Context c, boolean force) {
        Context app = c.getApplicationContext();
        Sync.background(() -> remember(app, force));
    }

    /** Starts waking the computer, unless that is under way already. Returns false then. */
    static boolean start(Context c, Progress progress) {
        synchronized (Wake.class) {
            if (running) return false;
            running = true;
        }
        Context app = c.getApplicationContext();
        new Thread(() -> {
            try {
                run(app, progress);
            } catch (Exception e) {
                progress.update("Something went wrong: " + e.getMessage(), true, false);
            } finally {
                running = false;
            }
        }, "switchyard-wake").start();
        return true;
    }

    private static void run(Context c, Progress p) {
        JSONObject info = Store.wake(c);
        String mac = info == null ? "" : info.optString("mac");
        if (mac.isEmpty()) {
            p.update("This phone does not know how to wake your computer yet. Open Switchyard once while the computer is on.", true, false);
            return;
        }
        p.update("Sending the wake-up…", false, false);
        String broadcast = info.optString("broadcast");
        String local = sendHere(c, mac, broadcast);
        String[] relay = askRelay(c, info.optJSONObject("relay"));
        boolean relayed = relay != null && "ok".equals(relay[0]);
        String how = join(local, relay == null ? null : relay[1]);
        if (local == null && !relayed) {
            p.update("Could not send the wake-up. " + (relay == null
                ? "This phone is not on Wi-Fi, and no wake relay is set up for when you are away."
                : "This phone is not on Wi-Fi. " + relay[1]), true, false);
            return;
        }
        long start = System.currentTimeMillis();
        boolean again = false;
        while (System.currentTimeMillis() - start < WAIT_MS) {
            long waited = (System.currentTimeMillis() - start) / 1000;
            p.update("Waking your computer… " + waited + " s\n" + how, false, false);
            try {
                Thread.sleep(EVERY_MS);
            } catch (InterruptedException e) {
                return;
            }
            String answer = answers(c);
            if (answer != null) {
                p.update(answer, true, true);
                return;
            }
            // After half a minute, once more: a packet can be lost, and some adapters need a second one.
            if (!again && System.currentTimeMillis() - start > WAIT_MS / 4) {
                again = true;
                sendHere(c, mac, broadcast);
                askRelay(c, info.optJSONObject("relay"));
            }
        }
        p.update("Your computer did not answer within two minutes. It may be off rather than asleep, or not set up to wake: on the computer, see Settings, Health, Wake from the phone.", true, false);
    }

    /** What to say when the computer answers, or null while it does not. */
    private static String answers(Context c) {
        try {
            Sync.apply(c, Api.get(c, "/glance"));
            LiveService.start(c);
            return "Your computer is awake.";
        } catch (Api.Failure f) {
            // Answered, though not as hoped (an older Switchyard, or a pairing it forgot): it is awake all the same.
            if (f.status == 0) return null;
            LiveService.start(c);
            return f.status == 401 ? "Your computer is awake. " + f.getMessage() : "Your computer is awake.";
        } catch (Exception e) {
            return null;
        }
    }

    private static String join(String a, String b) {
        if (a == null) return b == null ? "" : b;
        return b == null ? a : a + " " + b;
    }

    // ---- on the network the phone is on ----

    /** Broadcasts the packet on the phone's Wi-Fi. Returns what it did, or null when the phone is not on Wi-Fi. */
    private static String sendHere(Context c, String mac, String broadcast) {
        ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
        Network wifi = wifi(cm);
        if (wifi == null) return null;
        byte[] packet = WakePacket.build(mac);
        String here = here(cm, wifi);
        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setBroadcast(true);
            // Out through the Wi-Fi itself: with Tailscale on, the phone's default network is the tunnel.
            try {
                wifi.bindSocket(socket);
            } catch (IOException ignored) {
                // the default route will do
            }
            for (int round = 0; round < 3; round++) {
                for (String target : broadcast.isEmpty() || broadcast.equals("255.255.255.255") ? new String[] { "255.255.255.255" } : new String[] { "255.255.255.255", broadcast }) {
                    for (int port : PORTS) {
                        try {
                            socket.send(new DatagramPacket(packet, packet.length, InetAddress.getByName(target), port));
                        } catch (IOException ignored) {
                            // one address or port refused; the others may get through
                        }
                    }
                }
                Thread.sleep(100);
            }
        } catch (Exception e) {
            return null;
        }
        return broadcast.isEmpty() || broadcast.equals(here) ? "Sent on your home Wi-Fi." : "Sent on this Wi-Fi, which is not the computer's network.";
    }

    /** The Wi-Fi (or wired) network the phone is on, under any VPN. */
    @SuppressWarnings("deprecation")
    private static Network wifi(ConnectivityManager cm) {
        if (cm == null) return null;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities caps = cm.getNetworkCapabilities(n);
            if (caps == null || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return n;
        }
        return null;
    }

    /** The broadcast address of the network the phone's Wi-Fi is on, to tell whether it is the computer's. */
    private static String here(ConnectivityManager cm, Network n) {
        LinkProperties link = cm.getLinkProperties(n);
        if (link == null) return "";
        for (LinkAddress address : link.getLinkAddresses()) {
            if (address.getAddress() instanceof Inet4Address) {
                String b = WakePacket.broadcast(address.getAddress().getAddress(), address.getPrefixLength());
                if (b != null) return b;
            }
        }
        return "";
    }

    // ---- through the relay at home ----

    /**
     * Asks the relay to send the packet on the home network. Returns {"ok" or "failed", what happened},
     * or null when no relay is set up.
     */
    private static String[] askRelay(Context c, JSONObject relay) {
        String url = relay == null ? "" : relay.optString("url").replaceAll("/+$", "");
        String secret = relay == null ? "" : relay.optString("secret");
        if (url.isEmpty() || secret.isEmpty()) return null;
        // The secret is a bearer token: over plain http it goes only inside Tailscale, never to this phone's own 127.0.0.1.
        if (!Net.relayAllowed(url)) return new String[] { "failed", "The wake relay's address is not on your Tailscale network, so its secret is not sent there. Set it again on the computer: Settings, Phone." };
        // And only while Tailscale is on: without it, the relay's Tailscale address may lead somewhere else.
        String problem = Net.problem(c, url);
        if (problem != null) return new String[] { "failed", problem };
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url + "/wake").openConnection();
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Authorization", "Bearer " + secret);
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(0);
            try (OutputStream out = conn.getOutputStream()) {
                out.flush();
            }
            int status = conn.getResponseCode();
            if (status == 200) return new String[] { "ok", "The relay at home sent it too." };
            if (status == 429) return new String[] { "ok", "The relay at home sent one moments ago." };
            if (status == 401) return new String[] { "failed", "The wake relay did not accept the secret. Set it again on the computer: Settings, Phone." };
            return new String[] { "failed", "The wake relay answered with an error (" + status + ")." };
        } catch (Exception e) {
            return new String[] { "failed", "The wake relay could not be reached. Is Tailscale on?" };
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
