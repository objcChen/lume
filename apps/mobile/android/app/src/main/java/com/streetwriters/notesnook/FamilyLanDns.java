package com.streetwriters.notesnook;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.Collections;
import java.util.List;
import okhttp3.Dns;

final class FamilyLanDns implements Dns {
    private static final String FAMILY_HOST = "chenmacbookpro.local";
    private static final byte[] FAMILY_ADDRESS = { (byte) 172, 16, 28, 33 };
    private final Dns systemDns;

    FamilyLanDns(Dns systemDns) {
        this.systemDns = systemDns;
    }

    @Override
    public List<InetAddress> lookup(String hostname) throws UnknownHostException {
        try {
            return systemDns.lookup(hostname);
        } catch (UnknownHostException failure) {
            if (!FAMILY_HOST.equalsIgnoreCase(hostname)) {
                throw failure;
            }
            return Collections.singletonList(InetAddress.getByAddress(hostname, FAMILY_ADDRESS));
        }
    }
}
