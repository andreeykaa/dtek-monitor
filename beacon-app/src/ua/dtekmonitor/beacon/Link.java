package ua.dtekmonitor.beacon;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Посилання маячка: https://адреса/beacon/ключ/on або /off. Без Android — щоб перевіряти тестами. */
final class Link {
    private static final Pattern FORMAT =
            Pattern.compile("(https://[A-Za-z0-9.-]+/beacon/[0-9a-f]{48}/)(on|off)");
    static final int PULSE_MIN = 5;

    private Link() {}

    /** Спільна частина обох посилань або null, якщо це не посилання маячка. */
    static String base(String text) {
        if (text == null) return null;
        Matcher m = FORMAT.matcher(text.trim());
        return m.matches() ? m.group(1) : null;
    }

    /** agoSec — скільки секунд тому змінилося живлення; менше нуля — невідомо. */
    static String url(String base, boolean plugged, long agoSec) {
        return base + (plugged ? "on" : "off") + (agoSec < 0 ? "" : "?ago=" + agoSec);
    }

    /** Через скільки хвилин надсилати знову: пульс, а після невдач поспіль — 1, 2, 4, далі як пульс. */
    static int nextMinutes(int failures) {
        if (failures <= 0) return PULSE_MIN;
        return failures > 3 ? PULSE_MIN : 1 << (failures - 1);
    }
}
