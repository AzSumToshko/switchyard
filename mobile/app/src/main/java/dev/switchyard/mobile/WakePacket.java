package dev.switchyard.mobile;

/**
 * The Wake-on-LAN "magic packet": six 0xFF bytes, then the computer's MAC address sixteen times.
 * A network adapter armed for it wakes its computer when it sees one, whoever sent it. Plain Java,
 * with nothing from Android, so it can be checked on any computer (tests/power.test.ts does).
 */
final class WakePacket {
    private WakePacket() {}

    /** The six bytes of a MAC address written with colons, dashes, dots or nothing between the pairs. */
    static byte[] mac(String text) {
        String hex = text == null ? "" : text.replaceAll("[:\\-. ]", "");
        if (!hex.matches("[0-9A-Fa-f]{12}")) throw new IllegalArgumentException("Not a MAC address: " + text);
        byte[] out = new byte[6];
        for (int i = 0; i < 6; i++) out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        boolean zeros = true, ones = true;
        for (byte b : out) {
            zeros &= b == 0;
            ones &= b == (byte) 0xFF;
        }
        if (zeros || ones) throw new IllegalArgumentException("Not a usable MAC address: " + text);
        return out;
    }

    /** The 102 bytes that wake the computer with this MAC address. */
    static byte[] build(String macText) {
        byte[] mac = mac(macText);
        byte[] packet = new byte[6 + 16 * 6];
        for (int i = 0; i < 6; i++) packet[i] = (byte) 0xFF;
        for (int i = 0; i < 16; i++) System.arraycopy(mac, 0, packet, 6 + i * 6, 6);
        return packet;
    }

    /** The broadcast address of an IPv4 network, from one of its addresses and its prefix length. */
    static String broadcast(byte[] address, int prefix) {
        if (address == null || address.length != 4 || prefix < 0 || prefix > 32) return null;
        int ip = ((address[0] & 0xFF) << 24) | ((address[1] & 0xFF) << 16) | ((address[2] & 0xFF) << 8) | (address[3] & 0xFF);
        int mask = prefix == 0 ? 0 : -1 << (32 - prefix);
        int b = ip | ~mask;
        return ((b >>> 24) & 0xFF) + "." + ((b >>> 16) & 0xFF) + "." + ((b >>> 8) & 0xFF) + "." + (b & 0xFF);
    }
}
