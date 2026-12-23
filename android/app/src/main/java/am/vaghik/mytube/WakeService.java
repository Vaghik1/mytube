package am.vaghik.mytube;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Lets Claude turn on the TV. While the TV sleeps, this keeps one quiet connection open to a private
 * address (an ntfy topic made by the MyTube server) and waits for the word "wake". It then turns the
 * screen on and opens MyTube, which picks up what to play from the MyTube server as usual.
 * Off until the viewer turns it on in MyTube's Settings on the TV.
 */
public class WakeService extends Service {
    private static final String TAG = "MyTubeWake";
    private static final String PREFS = "wake";
    private static final String KEY_ADDRESS = "address";
    private static final String KEY_LAST = "last";
    private static final String CHANNEL = "wake";
    /** ntfy sends a keepalive every 45 s: this long without a byte means the connection is dead. */
    private static final int READ_TIMEOUT_MS = 120_000;
    /** An older message (missed while reconnecting) must not turn the TV on later. */
    private static final int MAX_AGE_S = 60;

    private volatile boolean running;
    private volatile HttpURLConnection connection;
    private Thread thread;
    private PowerManager.WakeLock cpu;
    private WifiManager.WifiLock wifi;

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    static String address(Context c) {
        return prefs(c).getString(KEY_ADDRESS, "");
    }

    /** Remembers the address to listen on ("" = off) and starts or stops listening. */
    static void setAddress(Context c, String address) {
        boolean changed = !address.equals(address(c));
        prefs(c).edit().putString(KEY_ADDRESS, address).apply();
        if (changed || address.isEmpty()) c.stopService(new Intent(c, WakeService.class));
        startIfEnabled(c);
    }

    static void startIfEnabled(Context c) {
        if (address(c).isEmpty()) return;
        Intent i = new Intent(c, WakeService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
            else c.startService(i);
        } catch (RuntimeException e) {
            // Android refused a start from the background: opening MyTube starts it again.
            Log.w(TAG, "Could not start", e);
        }
    }

    /** Android 10+ only lets an app open itself from the background with "Display over other apps". */
    static boolean canOpen(Context c) {
        return Build.VERSION.SDK_INT < 29 || Settings.canDrawOverlays(c);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        showNotification();
        if (address(this).isEmpty()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (thread == null) {
            keepAwake();
            running = true;
            thread = new Thread(this::listen, "mytube-wake");
            thread.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (thread != null) thread.interrupt();
        HttpURLConnection c = connection;
        // Closing a connection touches the network, which isn't allowed on the main thread.
        if (c != null) new Thread(c::disconnect).start();
        if (cpu != null && cpu.isHeld()) cpu.release();
        if (wifi != null && wifi.isHeld()) wifi.release();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    private void showNotification() {
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.createNotificationChannel(
                    new NotificationChannel(CHANNEL, "Turn on from Claude", NotificationManager.IMPORTANCE_MIN));
            b = new Notification.Builder(this, CHANNEL);
        } else {
            b = new Notification.Builder(this);
        }
        Notification n = b.setSmallIcon(R.drawable.icon)
                .setContentTitle("MyTube can turn on this TV")
                .setContentText("Waiting for Claude")
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(1, n);
    }

    /** The processor and Wi-Fi stay on with the screen off. TV sticks run on mains power. */
    @SuppressWarnings("deprecation")
    private void keepAwake() {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        cpu = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mytube:wake-listen");
        cpu.acquire();
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        if (wm != null) {
            wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "mytube:wake-listen");
            wifi.acquire();
        }
    }

    private void listen() {
        long wait = 5_000;
        while (running) {
            long started = System.currentTimeMillis();
            try {
                readMessages();
            } catch (IOException | RuntimeException e) {
                Log.i(TAG, "Connection ended: " + e);
            }
            if (!running) return;
            // A connection that lasted starts the waiting over; repeated failures wait longer.
            wait = System.currentTimeMillis() - started > 60_000 ? 5_000 : Math.min(wait * 2, 120_000);
            try {
                Thread.sleep(wait);
            } catch (InterruptedException e) {
                return;
            }
        }
    }

    private void readMessages() throws IOException {
        HttpURLConnection c =
                (HttpURLConnection) new URL(address(this) + "/json?since=" + MAX_AGE_S + "s").openConnection();
        connection = c;
        try {
            c.setConnectTimeout(20_000);
            c.setReadTimeout(READ_TIMEOUT_MS);
            if (c.getResponseCode() != 200) throw new IOException("HTTP " + c.getResponseCode());
            try (BufferedReader in =
                    new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while (running && (line = in.readLine()) != null) onLine(line);
            }
        } finally {
            connection = null;
            c.disconnect();
        }
    }

    private void onLine(String line) {
        try {
            JSONObject m = new JSONObject(line);
            if (!"message".equals(m.optString("event")) || !"wake".equals(m.optString("message"))) return;
            String id = m.optString("id");
            if (id.equals(prefs(this).getString(KEY_LAST, ""))) return; // sent again after reconnecting
            prefs(this).edit().putString(KEY_LAST, id).apply();
            wake();
        } catch (JSONException ignored) {
            // Not a message.
        }
    }

    @SuppressWarnings("deprecation")
    private void wake() {
        Log.i(TAG, "Turning on");
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP
                    | PowerManager.ON_AFTER_RELEASE, "mytube:wake-screen").acquire(15_000);
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not turn the screen on", e);
        }
        if (!canOpen(this)) return;
        try {
            startActivity(new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .putExtra(MainActivity.EXTRA_WAKE, true));
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not open MyTube", e);
        }
    }
}
