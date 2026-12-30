package ua.dtekmonitor.beacon;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Постійна служба: надсилає боту стан живлення при кожній зміні та раз на 5 хв. */
public class BeaconService extends Service {
    private static final int TRIES = 3;
    private static final long WAKE_MS = 90000;
    private static PowerManager.WakeLock wake;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile boolean plugged;
    private volatile long changedAt = -1; // коли змінилося живлення (elapsedRealtime); -1 — не бачили
    private volatile int failures;
    private boolean ready;

    /** Не дає телефону заснути, доки служба не надішле сигнал. */
    private static synchronized void stayAwake(Context c) {
        if (wake == null) {
            PowerManager pm = (PowerManager) c.getApplicationContext().getSystemService(POWER_SERVICE);
            wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "beacon:send");
            wake.setReferenceCounted(false);
        }
        wake.acquire(WAKE_MS);
    }

    static void start(Context c, String action) {
        stayAwake(c);
        c.startService(new Intent(c, BeaconService.class).setAction(action));
    }

    // Рівень заряду міняється часто; сигнал — лише коли змінилося саме живлення
    private final BroadcastReceiver battery = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent i) {
            if (setPlugged(Store.plugged(i), false)) signal();
        }
    };

    private final ConnectivityManager.NetworkCallback network = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network n) {
            if (failures > 0) signal(); // зв'язок повернувся — не чекаємо наступного разу
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        plugged = Store.plugged(this);
        startForeground(1, notification());
        registerReceiver(battery, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        connectivity().registerNetworkCallback(new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), network);
        ready = true;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (Store.base(this) == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent == null ? null : intent.getAction();
        // подія приходить раніше, ніж система оновлює стан батареї, тож віримо події
        if (Intent.ACTION_POWER_CONNECTED.equals(action)) setPlugged(true, true);
        else if (Intent.ACTION_POWER_DISCONNECTED.equals(action)) setPlugged(false, true);
        else setPlugged(Store.plugged(this), false);
        signal();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        if (ready) {
            unregisterReceiver(battery);
            connectivity().unregisterNetworkCallback(network);
        }
        worker.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    /** event — система щойно повідомила про зміну: це її час, навіть якщо службу запустила саме ця подія. */
    private boolean setPlugged(boolean now, boolean event) {
        boolean changed = now != plugged;
        if (changed || (event && changedAt < 0)) changedAt = SystemClock.elapsedRealtime();
        plugged = now;
        return changed;
    }

    private long agoSec() {
        long at = changedAt;
        return at < 0 ? -1 : (SystemClock.elapsedRealtime() - at) / 1000;
    }

    private ConnectivityManager connectivity() {
        return (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
    }

    private void signal() {
        stayAwake(this);
        schedule(Link.PULSE_MIN); // наступний пульс не залежить від того, чи вдасться надіслати
        if (worker.isShutdown()) return;
        worker.execute(new Runnable() {
            @Override
            public void run() {
                deliver();
            }
        });
    }

    private void deliver() {
        String base = Store.base(this);
        if (base == null) return;
        int result = Sender.NO_CONNECTION;
        for (int i = 1; i <= TRIES; i++) {
            boolean state = plugged; // завжди найсвіжіший стан
            result = Sender.send(Link.url(base, state, agoSec()));
            if (result == Sender.OK && state == plugged) break;
            if (result == Sender.BAD_LINK) break;
            if (i < TRIES && result != Sender.OK) SystemClock.sleep(3000L * i);
        }
        if (!base.equals(Store.base(this))) return; // тим часом зберегли інше посилання
        failures = result == Sender.OK ? 0 : failures + 1;
        Store.saveResult(this, result);
        if (failures > 0) schedule(Link.nextMinutes(failures));
    }

    private void schedule(int minutes) {
        PendingIntent pi = PendingIntent.getBroadcast(this, 0,
                new Intent(this, EventReceiver.class).setAction(EventReceiver.PULSE), PendingIntent.FLAG_UPDATE_CURRENT);
        ((AlarmManager) getSystemService(ALARM_SERVICE)).setExactAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + minutes * 60000L, pi);
    }

    private Notification notification() {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), 0);
        return new Notification.Builder(this)
                .setSmallIcon(R.drawable.ic_bolt)
                .setContentTitle("Маячок працює")
                .setContentIntent(open)
                .setPriority(Notification.PRIORITY_LOW)
                .setShowWhen(false)
                .setOngoing(true)
                .build();
    }
}
