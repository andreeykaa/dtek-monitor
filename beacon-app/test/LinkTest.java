package ua.dtekmonitor.beacon;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import java.net.InetSocketAddress;

/** Перевірки без Android: розбір посилання, повтори, відповіді сервера. Запускає build.sh. */
public class LinkTest {
    static void eq(Object got, Object want) {
        if (got == null ? want != null : !got.equals(want)) throw new AssertionError(got + " != " + want);
    }

    public static void main(String[] a) throws Exception {
        String key = "0123456789abcdef0123456789abcdef0123456789abcdef";
        String base = "https://bot.example.dev/beacon/" + key + "/";
        eq(Link.base(base + "on"), base);
        eq(Link.base("  " + base + "off\n"), base);
        eq(Link.url(base, true, -1), base + "on");
        eq(Link.url(base, false, 0), base + "off?ago=0");
        eq(Link.url(base, true, 240), base + "on?ago=240");
        for (String bad : new String[] {null, "", "привіт", base, base + "on/x", base.replace("https", "http") + "on",
                "https://bot.example.dev/beacon/" + key.substring(1) + "/on", base + "on " + base + "off"}) {
            eq(Link.base(bad), null);
        }
        int[] want = {5, 1, 2, 4, 5, 5};
        for (int i = 0; i < want.length; i++) eq(Link.nextMinutes(i), want[i]);
        eq(Link.nextMinutes(1000), 5);

        HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        reply(s, "/ok", 200, "ok");
        reply(s, "/portal", 200, "<html>Увійдіть у Wi-Fi</html>");
        reply(s, "/403", 403, "forbidden");
        reply(s, "/500", 500, "error");
        reply(s, "/302", 302, "");
        s.start();
        String u = "http://127.0.0.1:" + s.getAddress().getPort();
        eq(Sender.send(u + "/ok"), Sender.OK);
        eq(Sender.send(u + "/portal"), Sender.NO_CONNECTION);
        eq(Sender.send(u + "/403"), Sender.BAD_LINK);
        eq(Sender.send(u + "/500"), Sender.NO_CONNECTION);
        eq(Sender.send(u + "/302"), Sender.NO_CONNECTION);
        s.stop(0);
        eq(Sender.send(u + "/ok"), Sender.NO_CONNECTION);
        System.out.println("Тести застосунку: ок");
    }

    static void reply(HttpServer s, String path, final int code, final String body) {
        s.createContext(path, new HttpHandler() {
            @Override
            public void handle(HttpExchange x) throws java.io.IOException {
                byte[] b = body.getBytes("UTF-8");
                x.sendResponseHeaders(code, b.length == 0 ? -1 : b.length);
                if (b.length > 0) x.getResponseBody().write(b);
                x.close();
            }
        });
    }
}
