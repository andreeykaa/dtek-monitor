package ua.dtekmonitor.beacon;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Єдиний екран: посилання, стан, дві кнопки. */
public class MainActivity extends Activity {
    private final Handler ui = new Handler();
    private EditText link;
    private TextView status;
    private Button send;
    private Button awake;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            show();
            ui.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = Math.round(20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad, pad, pad);

        text(box, 16).setText("Посилання «Світло є» або «Світла немає»");
        link = new EditText(this);
        link.setSingleLine(true);
        link.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        box.addView(link);
        button(box, "Зберегти", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                save();
            }
        });
        status = text(box, 18);
        status.setPadding(0, pad, 0, pad);
        status.setLineSpacing(0, 1.3f);
        send = button(box, "Надіслати зараз", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                BeaconService.start(MainActivity.this, null);
            }
        });
        awake = button(box, "Не присипляти застосунок", new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                askAwake();
            }
        });
        ScrollView scroll = new ScrollView(this);
        scroll.addView(box);
        setContentView(scroll);
        if (Store.base(this) != null) BeaconService.start(this, null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        ui.post(tick);
    }

    @Override
    protected void onPause() {
        ui.removeCallbacks(tick);
        super.onPause();
    }

    private TextView text(LinearLayout box, int size) {
        TextView t = new TextView(this);
        t.setTextSize(size);
        t.setTextColor(0xFF212121);
        box.addView(t);
        return t;
    }

    private Button button(LinearLayout box, String label, View.OnClickListener onClick) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setOnClickListener(onClick);
        box.addView(b);
        return b;
    }

    private void save() {
        String base = Link.base(link.getText().toString());
        if (base == null) {
            Toast.makeText(this, "Це не схоже на посилання маячка", Toast.LENGTH_LONG).show();
            return;
        }
        Store.saveBase(this, base);
        link.setText(""); // у посиланні секретний ключ — на екрані його не лишаємо
        BeaconService.start(this, null);
        show();
    }

    private void show() {
        boolean on = Store.base(this) != null;
        link.setHint(on ? "Посилання збережено" : "");
        send.setVisibility(on ? View.VISIBLE : View.GONE);
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        awake.setVisibility(pm.isIgnoringBatteryOptimizations(getPackageName()) ? View.GONE : View.VISIBLE);
        status.setText((on ? "🟢 Працює" : "⚪ Вставте посилання з бота")
                + "\nЖивлення: " + (Store.plugged(this) ? "підключено" : "відключено")
                + (on ? "\n" + last() : ""));
    }

    private String last() {
        SharedPreferences p = Store.prefs(this);
        long at = p.getLong("at", 0);
        if (at == 0) return "Останній сигнал: ще не було";
        int result = p.getInt("result", 0);
        return "Останній сигнал: " + new SimpleDateFormat("HH:mm", Locale.ROOT).format(new Date(at)) + ", "
                + (result == Sender.OK ? "доставлено"
                : result == Sender.BAD_LINK ? "посилання не підходить" : "немає зв'язку, повторюю");
    }

    private void askAwake() {
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException e) {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
    }
}
