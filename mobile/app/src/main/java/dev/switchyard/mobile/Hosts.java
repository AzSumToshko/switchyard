package dev.switchyard.mobile;

import java.util.Locale;

/**
 * Which host names are on a Tailscale network, decided the way a browser reads them. Plain Java,
 * without Android, so a test can run it on the computer.
 *
 * A browser (and the WebView) reads an address such as 100.064.0.1 as octal, which is 100.52.0.1, an
 * ordinary public address; 0x64.64.0.1 and 100.4194305 are other spellings of addresses too. So an
 * address that ends in a number is parsed exactly as the WHATWG URL standard does, and only its one
 * plain spelling (four decimal parts without leading zeros) is accepted. Anything else that looks
 * like an address is refused, never guessed at.
 */
final class Hosts {
    private Hosts() {}

    /** Not an IPv4 address at all: a name. */
    static final long NAME = -1;
    /** Looks like an IPv4 address but is not a valid one: a browser refuses it. */
    static final long INVALID = -2;

    /**
     * The IPv4 address a browser makes of this host, as a number from 0 to 2^32-1, or NAME or INVALID.
     * The host is taken as it stands in the URL; one with % in it is refused, since a browser decodes that first.
     */
    static long ipv4(String host) {
        if (host == null || host.isEmpty()) return INVALID;
        if (host.indexOf('%') >= 0) return INVALID;
        String[] parts = host.split("\\.", -1);
        int count = parts.length;
        // One dot at the end is allowed and ignored.
        if (count > 1 && parts[count - 1].isEmpty()) count--;
        if (!endsInNumber(parts[count - 1])) return NAME;
        if (count > 4) return INVALID;
        long[] numbers = new long[count];
        for (int i = 0; i < count; i++) {
            long n = number(parts[i]);
            if (n < 0) return INVALID;
            numbers[i] = n;
        }
        for (int i = 0; i < count - 1; i++) if (numbers[i] > 255) return INVALID;
        long last = numbers[count - 1];
        if (last >= (1L << (8 * (5 - count)))) return INVALID;
        long address = last;
        for (int i = 0; i < count - 1; i++) address += numbers[i] << (8 * (3 - i));
        return address;
    }

    /** True when the last part makes the host an IPv4 address for a browser: all digits, or 0x and hex digits. */
    private static boolean endsInNumber(String part) {
        if (part.isEmpty()) return false;
        if (part.matches("[0-9]+")) return true;
        return part.matches("0[xX][0-9a-fA-F]*");
    }

    /** One part as a browser reads it: 0x... hex, 0... octal, otherwise decimal. -1 when it is not a number. */
    private static long number(String part) {
        if (part.isEmpty()) return -1;
        int radix = 10;
        String digits = part;
        if (part.length() >= 2 && (part.startsWith("0x") || part.startsWith("0X"))) {
            radix = 16;
            digits = part.substring(2);
        } else if (part.length() >= 2 && part.startsWith("0")) {
            radix = 8;
            digits = part.substring(1);
        }
        if (digits.isEmpty()) return 0;
        // Longer than any address needs: refused rather than overflowing.
        if (digits.length() > 12) return -1;
        try {
            return Long.parseLong(digits, radix);
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    /** The plain spelling of an address: four decimal parts. */
    static String dotted(long address) {
        return ((address >> 24) & 255) + "." + ((address >> 16) & 255) + "." + ((address >> 8) & 255) + "." + (address & 255);
    }

    /** True for an address in 100.64.0.0/10, the range Tailscale gives its devices. */
    static boolean tailnetAddress(long address) {
        return address >= 0x64400000L && address <= 0x647FFFFFL;
    }

    /** True for an address Tailscale gives: 100.64.0.0/10, or fd7a:115c:a1e0::/48 for IPv6. */
    static boolean tailnetAddress(byte[] address) {
        if (address == null) return false;
        if (address.length == 4) {
            long value = ((address[0] & 255L) << 24) | ((address[1] & 255L) << 16) | ((address[2] & 255L) << 8) | (address[3] & 255L);
            return tailnetAddress(value);
        }
        return address.length == 16 && (address[0] & 255) == 0xfd && (address[1] & 255) == 0x7a && (address[2] & 255) == 0x11
            && (address[3] & 255) == 0x5c && (address[4] & 255) == 0xa1 && (address[5] & 255) == 0xe0;
    }

    /** True for a name under .ts.net (a MagicDNS name), made only of the letters a name may have. */
    static boolean tailnetName(String host) {
        if (host == null) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        return lower.endsWith(".ts.net") && lower.length() > ".ts.net".length() && lower.matches("[a-z0-9.-]+") && ipv4(lower) == NAME && !lower.contains("..");
    }

    /**
     * True for a host on a Tailscale network: an address in 100.64.0.0/10 written the one plain way,
     * or a .ts.net name (which still has to resolve to such an address when it is used).
     */
    static boolean tailnet(String host) {
        if (host == null) return false;
        if (tailnetName(host)) return true;
        long address = ipv4(host);
        return address >= 0 && dotted(address).equals(host) && tailnetAddress(address);
    }

    /** True when any of these addresses is one Tailscale gives: a network carrying one is Tailscale's own. */
    static boolean tailnetAmong(Iterable<byte[]> addresses) {
        if (addresses == null) return false;
        for (byte[] address : addresses) if (tailnetAddress(address)) return true;
        return false;
    }

    /** What a VPN network lacks to be taken for Tailscale's: nothing, a Tailscale address, Tailscale's DNS, or a route to the computer. */
    static final int TAILSCALE = 0, NO_TAILNET_ADDRESS = 1, NO_TAILSCALE_DNS = 2, NO_ROUTE = 3;

    /** A route a network has: the addresses it covers, as a prefix and its length in bits. */
    static final class Route {
        final byte[] prefix;
        final int length;

        Route(byte[] prefix, int length) {
            this.prefix = prefix;
            this.length = length;
        }
    }

    /** True for Tailscale's own DNS resolver (MagicDNS): 100.100.100.100, or fd7a:115c:a1e0::53. */
    static boolean tailscaleDns(byte[] address) {
        if (address == null) return false;
        if (address.length == 4) return (address[0] & 255) == 100 && (address[1] & 255) == 100 && (address[2] & 255) == 100 && (address[3] & 255) == 100;
        if (address.length != 16 || !tailnetAddress(address)) return false;
        for (int i = 6; i < 15; i++) if (address[i] != 0) return false;
        return (address[15] & 255) == 0x53;
    }

    /** True when the route covers this address: same family, and the first `length` bits agree. */
    static boolean covers(Route route, byte[] address) {
        if (route == null || route.prefix == null || address == null || route.prefix.length != address.length) return false;
        int bits = Math.max(0, Math.min(route.length, address.length * 8));
        for (int i = 0; i < bits; i++) {
            int mask = 0x80 >> (i % 8);
            if ((route.prefix[i / 8] & mask) != (address[i / 8] & mask)) return false;
        }
        return true;
    }

    /**
     * Whether a VPN's network is Tailscale's, and if not, what it lacks. Any VPN app can give itself
     * an address in Tailscale's range, so that alone does not do: the network must also use
     * Tailscale's DNS resolver, and when the computer's addresses are known (`computer`, null when
     * not), have a route that covers each of them, as Tailscale's routes to the devices of the
     * tailnet do. Plain Java, so a test can run it on the computer.
     */
    static int tailscaleNetwork(Iterable<byte[]> addresses, Iterable<byte[]> dns, Iterable<Route> routes, Iterable<byte[]> computer) {
        if (!tailnetAmong(addresses)) return NO_TAILNET_ADDRESS;
        boolean resolver = false;
        if (dns != null) for (byte[] server : dns) resolver |= tailscaleDns(server);
        if (!resolver) return NO_TAILSCALE_DNS;
        if (computer == null) return TAILSCALE;
        boolean any = false;
        for (byte[] target : computer) {
            any = true;
            boolean covered = false;
            if (routes != null) for (Route route : routes) covered |= covers(route, target);
            if (!covered) return NO_ROUTE;
        }
        return any ? TAILSCALE : NO_ROUTE;
    }

    /**
     * The computer's address written the one way the app keeps and compares it: scheme and host in
     * lower case, without the scheme's own port (80, 443) and without a slash at the end. A browser
     * and the WebView write a host in lower case, so an address kept as typed (a capital letter in
     * the name) would never be recognised as the computer's, and the check made on every request to
     * it would be skipped. Null when it is not an http or https address of a host.
     */
    static String server(String typed) {
        if (typed == null) return null;
        String value = typed.trim();
        int mark = value.indexOf("://");
        if (mark <= 0) return null;
        String scheme = value.substring(0, mark).toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) return null;
        String rest = value.substring(mark + 3);
        int end = rest.length();
        for (char stop : new char[] { '/', '?', '#' }) {
            int at = rest.indexOf(stop);
            if (at >= 0 && at < end) end = at;
        }
        String authority = rest.substring(0, end);
        String path = rest.substring(end);
        // A user name before the host, a backslash, a query or a fragment: not an address of a computer.
        if (authority.isEmpty() || authority.contains("@") || authority.contains("\\") || path.contains("?") || path.contains("#") || path.contains("\\")) return null;
        String host = authority, port = "";
        if (authority.startsWith("[")) {
            int close = authority.indexOf(']');
            if (close < 0) return null;
            host = authority.substring(0, close + 1);
            String after = authority.substring(close + 1);
            if (!after.isEmpty()) {
                if (!after.startsWith(":")) return null;
                port = after.substring(1);
            }
        } else {
            int colon = authority.lastIndexOf(':');
            if (colon >= 0) {
                host = authority.substring(0, colon);
                port = authority.substring(colon + 1);
            }
        }
        if (host.isEmpty() || host.contains(":") && !host.startsWith("[")) return null;
        if (!port.isEmpty()) {
            if (!port.matches("[0-9]{1,5}")) return null;
            int number = Integer.parseInt(port);
            if (number < 1 || number > 65535) return null;
            boolean usual = scheme.equals("http") ? number == 80 : number == 443;
            port = usual ? "" : String.valueOf(number);
        }
        return scheme + "://" + host.toLowerCase(Locale.ROOT) + (port.isEmpty() ? "" : ":" + port) + path.replaceAll("/+$", "");
    }

    /** True for this device itself: 127.0.0.1 or localhost, as the app writes them. */
    static boolean loopback(String host) {
        return "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host);
    }
}
