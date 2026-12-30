package ua.dtekmonitor.beacon;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Зміна живлення, пульс, увімкнення телефона, оновлення застосунку -> служба. */
public class EventReceiver extends BroadcastReceiver {
    static final String PULSE = "ua.dtekmonitor.beacon.PULSE";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (Store.base(context) == null) return;
        BeaconService.start(context, intent.getAction());
    }
}
