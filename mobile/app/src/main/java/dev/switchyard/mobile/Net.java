package dev.switchyard.mobile;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;

import java.net.InetAddress;

/**
 * Where the app may talk to. The page, the pairing cookie and the wake relay's secret travel over
 * plain http, which is private only inside Tailscale: Tailscale encrypts the way between the two
 * devices itself. So plain http goes only to a Tailscale address, or to the phone itself (the
 * emulator reaches the computer through adb reverse, or at 10.0.2.2 in a debug build). https may go anywhere. Android's network
 * security config cannot name an address range, so the app checks every address here first.
 *
 * A Tailscale address is private only while Tailscale is on: with it off, a mobile carrier may route
 * 100.64.0.0/10 itself (it is the range carriers use behind their own NAT), and the cookie would go
 * to whoever answers there. So before anything secret goes over plain http, `problem` also asks
 * Android whether a VPN carries the phone's traffic now, and a .ts.net name has to resolve to a
 * Tailscale address.
 */
final class Net {
    private Net() {}

    /** Said wherever an address is turned away. */
    static final String REFUSED = "This address is not on your Tailscale network, so Switchyard does not connect to it over plain http. Use the address Switchyard shows on the computer under Settings, Phone.";
    /** Said when the address is on Tailscale but Tailscale is not on now. */
    static final String TAILSCALE_OFF = "Tailscale is off on this phone. Switch it on to reach your computer.";
    /** Said when a .ts.net name leads somewhere outside Tailscale. */
    static final String NOT_TAILNET_NAME = "This name does not lead to an address on your Tailscale network right now, so Switchyard does not connect to it. Is Tailscale on?";

    /** True when the app may load this address, send its cookie there, or the relay's secret: by its spelling alone. */
    static boolean allowed(String url) {
        if (url == null) return false;
        Uri uri = Uri.parse(url.trim());
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (scheme.equals("https")) return uri.getHost() != null && !uri.getHost().isEmpty();
        if (!scheme.equals("http")) return false;
        String host = uri.getHost();
        if (tailnet(host) || Hosts.loopback(host)) return true;
        // The emulator's name for the computer it runs on; a debug build only, since on a real phone it is an ordinary private address.
        return BuildConfig.DEBUG && "10.0.2.2".equals(host);
    }

    /**
     * True when the wake relay's secret may be sent here. Never to the phone itself: a relay the
     * computer reaches at 127.0.0.1 is the computer's own, and on the phone that address is the phone,
     * where any app could be listening.
     */
    static boolean relayAllowed(String url) {
        if (!allowed(url)) return false;
        String host = Uri.parse(url.trim()).getHost();
        return !Hosts.loopback(host) && !"10.0.2.2".equals(host);
    }

    /** True for an address on a Tailscale network: 100.64.0.0/10 written the one plain way, or a name under .ts.net. */
    static boolean tailnet(String host) {
        return Hosts.tailnet(host);
    }

    /**
     * Why nothing secret may be sent to this address now, or null when it may. Looks at the network
     * and may look a name up, so call it off the main thread.
     */
    static String problem(Context c, String url) {
        if (!allowed(url)) return REFUSED;
        Uri uri = Uri.parse(url.trim());
        if (!"http".equalsIgnoreCase(uri.getScheme())) return null;
        String host = uri.getHost();
        // The phone itself, or the emulator's computer in a debug build: nothing leaves the device.
        if (!tailnet(host)) return null;
        if (!vpnOn(c)) return TAILSCALE_OFF;
        if (Hosts.tailnetName(host)) {
            try {
                InetAddress[] found = InetAddress.getAllByName(host);
                if (found.length == 0) return NOT_TAILNET_NAME;
                for (InetAddress address : found) if (!Hosts.tailnetAddress(address.getAddress())) return NOT_TAILNET_NAME;
            } catch (Exception e) {
                return NOT_TAILNET_NAME;
            }
        }
        return null;
    }

    /** True when the phone's traffic goes through a VPN now, as it does while Tailscale is on. */
    static boolean vpnOn(Context c) {
        try {
            ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
            if (cm == null) return false;
            Network active = cm.getActiveNetwork();
            if (active == null) return false;
            NetworkCapabilities caps = cm.getNetworkCapabilities(active);
            return caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
        } catch (Exception e) {
            return false;
        }
    }
}
