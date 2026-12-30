package ua.dtekmonitor.beacon;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Один запит до бота. */
final class Sender {
    static final int OK = 1;
    static final int NO_CONNECTION = 2;
    static final int BAD_LINK = 3;

    private Sender() {}

    static int send(String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(10000);
            c.setReadTimeout(10000);
            c.setUseCaches(false);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "beacon-app");
            int code = c.getResponseCode();
            if (code == 403) return BAD_LINK;
            if (code != 200) return NO_CONNECTION;
            // тіло перевіряємо, бо сторінка входу чужого Wi-Fi теж відповідає 200
            byte[] buf = new byte[16];
            int n = 0;
            InputStream in = c.getInputStream();
            try {
                int r;
                while (n < buf.length && (r = in.read(buf, n, buf.length - n)) > 0) n += r;
            } finally {
                in.close();
            }
            return "ok".equals(new String(buf, 0, n, "UTF-8").trim()) ? OK : NO_CONNECTION;
        } catch (IOException e) {
            return NO_CONNECTION;
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
