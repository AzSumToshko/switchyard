package dev.switchyard.mobile;

import android.net.Uri;

/**
 * Where the app may talk to. The page, the pairing cookie and the wake relay's secret travel over
 * plain http, which is private only inside Tailscale: Tailscale encrypts the way between the two
 * devices itself. So plain http goes only to a Tailscale address, or to the phone itself (the
 * emulator reaches the computer through adb reverse, or at 10.0.2.2 in a debug build). https may go anywhere. Android's network
 * security config cannot name an address range, so the app checks every address here first.
 */
final class Net {
    private Net() {}

    /** Said wherever an address is turned away. */
    static final String REFUSED = "This address is not on your Tailscale network, so Switchyard does not connect to it over plain http. Use the address Switchyard shows on the computer under Settings, Phone.";

    /** True when the app may load this address, send its cookie there, or the relay's secret. */
    static boolean allowed(String url) {
        if (url == null) return false;
        Uri uri = Uri.parse(url.trim());
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (scheme.equals("https")) return uri.getHost() != null && !uri.getHost().isEmpty();
        if (!scheme.equals("http")) return false;
        String host = uri.getHost();
        if (tailnet(host) || "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host)) return true;
        // The emulator's name for the computer it runs on; a debug build only, since on a real phone it is an ordinary private address.
        return BuildConfig.DEBUG && "10.0.2.2".equals(host);
    }

    /** True for an address on a Tailscale network: 100.64.0.0/10, or a name under .ts.net. */
    static boolean tailnet(String host) {
        if (host == null) return false;
        if (host.toLowerCase().endsWith(".ts.net")) return true;
        String[] parts = host.split("\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
            for (String part : parts) {
                int n = Integer.parseInt(part);
                if (n < 0 || n > 255 || !part.matches("\\d{1,3}")) return false;
            }
            return a == 100 && b >= 64 && b <= 127;
        } catch (NumberFormatException e) {
            return false;
        }
    }
}
