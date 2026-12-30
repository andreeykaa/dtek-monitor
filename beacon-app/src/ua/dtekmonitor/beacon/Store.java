package ua.dtekmonitor.beacon;

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.os.BatteryManager;

/** Збережене посилання, останній сигнал і стан живлення. */
final class Store {
    private Store() {}

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("beacon", Context.MODE_PRIVATE);
    }

    static String base(Context c) {
        return prefs(c).getString("base", null);
    }

    static void saveBase(Context c, String base) {
        prefs(c).edit().putString("base", base).remove("at").remove("result").commit();
    }

    static void saveResult(Context c, int result) {
        prefs(c).edit().putLong("at", System.currentTimeMillis()).putInt("result", result).apply();
    }

    static boolean plugged(Context c) {
        return plugged(c.getApplicationContext()
                .registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED)));
    }

    static boolean plugged(Intent battery) {
        return battery != null && battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
    }
}
