package dev.switchyard.mobile;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.net.Uri;

import java.net.InetAddress;
import java.util.ArrayList;
import java.util.List;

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
 * Tailscale address. Any VPN app can be that VPN, and any can give itself an address in Tailscale's
 * range, so it counts only when the VPN's own network has a Tailscale address (100.64.0.0/10 or
 * fd7a:115c:a1e0::/48), uses Tailscale's DNS (100.100.100.100), and has a route that covers the
 * computer's address, as Tailscale's does (Hosts.tailscaleNetwork).
 */
final class Net {
    private Net() {}

    /** Said wherever an address is turned away. */
    static final String REFUSED = "This address is not on your Tailscale network, so Switchyard does not connect to it over plain http. Use the address Switchyard shows on the computer under Settings, Phone.";
    /** Said when the address is on Tailscale but Tailscale is not on now. */
    static final String TAILSCALE_OFF = "Tailscale is off on this phone. Switch it on to reach your computer. If it is on, check that Switchyard is not among the apps it leaves out.";
    /** Said when a VPN carries this app's traffic, but not Tailscale's: another VPN app is on. */
    static final String OTHER_VPN = "Another VPN carries this phone's traffic, not Tailscale. Android runs one VPN at a time: switch Tailscale on to reach your computer.";
    /** Said when a VPN has a Tailscale address but not Tailscale's DNS: another VPN, or Tailscale with its DNS turned off. */
    static final String NO_TAILSCALE_DNS = "A VPN with a Tailscale address is on, but it does not use Tailscale's DNS, so Switchyard cannot tell it is Tailscale. If it is Tailscale, turn on Use Tailscale DNS in the Tailscale app.";
    /** Said when Tailscale is on, but has no way to the computer's address. */
    static final String NO_ROUTE = "Tailscale is on, but it does not lead to your computer's address. Check that the computer and this phone are on the same Tailscale network.";
    /** Said when Tailscale is on, but leaves this app out (its split tunneling, "Excluded apps"). */
    static final String TAILSCALE_SKIPS_APP = "Tailscale is on, but it leaves Switchyard out. In the Tailscale app, take Switchyard off the excluded apps (Settings, App-based split tunneling).";
    /** Said when Android holds this app's network back: Data Saver, or a background restriction. */
    static final String NETWORK_HELD_BACK = "Android is keeping Switchyard off the network right now (Data Saver or battery restrictions). Allow it unrestricted data and battery use in Android's settings for Switchyard.";
    /** Said when the phone rests (Doze) and lets no app use the network for now. */
    static final String PHONE_RESTING = "The phone is resting and holds back the network for now. Switchyard connects again when it wakes.";
    /** Said when the phone has no network at all. */
    static final String NO_NETWORK = "This phone has no network connection right now.";

    /** The reasons that mean Tailscale or the phone's network is in the way, not the address. */
    static boolean networkProblem(String problem) {
        return TAILSCALE_OFF.equals(problem) || OTHER_VPN.equals(problem) || NO_TAILSCALE_DNS.equals(problem) || NO_ROUTE.equals(problem) || TAILSCALE_SKIPS_APP.equals(problem) || NETWORK_HELD_BACK.equals(problem) || PHONE_RESTING.equals(problem) || NO_NETWORK.equals(problem);
    }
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
        // The computer's address, when it is written as one; a name is looked up once Tailscale is known to be on.
        long written = Hosts.ipv4(host);
        List<byte[]> computer = new ArrayList<>();
        if (written >= 0) computer.add(new byte[] { (byte) (written >> 24), (byte) (written >> 16), (byte) (written >> 8), (byte) written });
        String off = withoutTailscale(c, computer.isEmpty() ? null : computer);
        if (off != null) return off;
        if (Hosts.tailnetName(host)) {
            try {
                InetAddress[] found = InetAddress.getAllByName(host);
                if (found.length == 0) return NOT_TAILNET_NAME;
                for (InetAddress address : found) {
                    if (!Hosts.tailnetAddress(address.getAddress())) return NOT_TAILNET_NAME;
                    computer.add(address.getAddress());
                }
            } catch (Exception e) {
                return NOT_TAILNET_NAME;
            }
            return withoutTailscale(c, computer);
        }
        return null;
    }

    /** True when this app's traffic goes through a VPN now, as it does while Tailscale is on. */
    static boolean vpnOn(Context c) {
        return withoutTailscale(c, null) == null;
    }

    /**
     * Why this app's traffic does not go through Tailscale now, or null when it does. Android gives
     * an app no default network at all while it holds the app back (Data Saver, a background
     * restriction, the phone resting), so "no network" is not taken to mean Tailscale is off; and
     * Tailscale may be on and still leave this app out, when the app's own network is not the VPN
     * but a VPN is there. `computer`: the computer's addresses, which Tailscale's routes must cover,
     * or null when not known.
     */
    static String withoutTailscale(Context c, List<byte[]> computer) {
        try {
            ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
            if (cm == null) return TAILSCALE_OFF;
            Network active = cm.getActiveNetwork();
            NetworkCapabilities caps = active == null ? null : cm.getNetworkCapabilities(active);
            if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                switch (tailscale(cm, active, computer)) {
                    case Hosts.TAILSCALE: return null;
                    case Hosts.NO_TAILSCALE_DNS: return NO_TAILSCALE_DNS;
                    case Hosts.NO_ROUTE: return NO_ROUTE;
                    default: return OTHER_VPN;
                }
            }
            boolean vpnAround = false, anyNetwork = false;
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities other = cm.getNetworkCapabilities(n);
                if (other == null) continue;
                // Only Tailscale's VPN means Tailscale is on and leaves this app out.
                if (other.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) vpnAround |= tailscale(cm, n, null) == Hosts.TAILSCALE;
                else if (other.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) anyNetwork = true;
            }
            if (active == null) {
                android.os.PowerManager power = c.getSystemService(android.os.PowerManager.class);
                if (power != null && power.isDeviceIdleMode()) return PHONE_RESTING;
                if (cm.getRestrictBackgroundStatus() == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED) return NETWORK_HELD_BACK;
                // Networks are there, but none is this app's: Android holds it back for some other reason.
                if (anyNetwork || vpnAround) return NETWORK_HELD_BACK;
                return NO_NETWORK;
            }
            return vpnAround ? TAILSCALE_SKIPS_APP : TAILSCALE_OFF;
        } catch (Exception e) {
            return TAILSCALE_OFF;
        }
    }

    /**
     * Whether this network is Tailscale's VPN, not any VPN (Hosts.tailscaleNetwork): a Tailscale
     * address of the phone's own, Tailscale's DNS, and a route to each of the computer's addresses.
     */
    static int tailscale(ConnectivityManager cm, Network network, List<byte[]> computer) {
        LinkProperties link = cm.getLinkProperties(network);
        if (link == null) return Hosts.NO_TAILNET_ADDRESS;
        List<byte[]> addresses = new ArrayList<>();
        for (LinkAddress address : link.getLinkAddresses()) {
            if (address.getAddress() != null) addresses.add(address.getAddress().getAddress());
        }
        List<byte[]> dns = new ArrayList<>();
        for (InetAddress server : link.getDnsServers()) if (server != null) dns.add(server.getAddress());
        List<Hosts.Route> routes = new ArrayList<>();
        for (RouteInfo route : link.getRoutes()) {
            if (route.getDestination() != null && route.getDestination().getAddress() != null) routes.add(new Hosts.Route(route.getDestination().getAddress().getAddress(), route.getDestination().getPrefixLength()));
        }
        return Hosts.tailscaleNetwork(addresses, dns, routes, computer);
    }
}
