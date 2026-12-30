package com.allmova.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.List;
import java.util.Locale;

/**
 * Keeps the CPU, the GPS chip and the location callback alive while a recording
 * runs, so Android's battery optimisations cannot suspend tracking when the
 * screen is locked or the phone is in a pocket.
 *
 * Besides the wake lock, the service owns its own high-accuracy location
 * request (1 s interval, 500 ms fastest, no batching) and copies every fix into
 * {@link GpsFixBuffer}. The web layer drains that buffer when it comes back to
 * the foreground, so a throttled WebView can never punch a hole in the track.
 *
 * The same fix also drives the native turn-by-turn engine
 * ({@link NavigationEngine}): while a guide route is set, every fix is projected
 * onto the polyline and the resulting maneuvers are posted on a watch-mirrored
 * HIGH channel and spoken through Android TTS. That is what keeps navigation
 * working with the screen off, when no JavaScript is running at all.
 */
public class AllmovaTrackingService extends Service {

    public static final String CHANNEL_ID = "allmova_tracking_channel";
    /** Separate HIGH channel: Android only mirrors HIGH channels to a watch. */
    public static final String NAVIGATION_CHANNEL_ID = "allmova_navigation_turns";
    /** Fixed id so a new maneuver replaces the previous card instead of stacking. */
    public static final int NAVIGATION_NOTIFICATION_ID = 1002;

    private static final String TAG = "AllmovaTrackingService";
    private static final int NOTIFICATION_ID = 1001;
    private static final String WAKE_LOCK_TAG = "ALLMOVA::TrackingWakeLock";
    private static final String NOTIFICATION_TITLE = "ALLMOVA sedang merekam aktivitas…";
    private static final String NOTIFICATION_BODY =
            "GPS aktif — rekaman tetap berjalan meski layar mati";
    private static final String TTS_UTTERANCE_ID = "allmova-navigation";

    /** Location updates requested once per second, at most twice per second. */
    private static final long UPDATE_INTERVAL_MS = 1000L;
    private static final long FASTEST_INTERVAL_MS = 500L;
    /** A fix older than this is a cached position, not the athlete's location. */
    private static final long MAX_FIX_AGE_MS = 30000L;
    /** Anything worse is a cell/Wi-Fi position and is not worth buffering. */
    private static final float MAX_BUFFERED_ACCURACY_METERS = 100f;

    private PowerManager.WakeLock wakeLock;
    private FusedLocationProviderClient fusedLocationClient;
    private LocationCallback locationCallback;
    private HandlerThread locationThread;
    private boolean locationUpdatesActive = false;

    /** `null` until the web layer sets a guide route. Guarded by `this`. */
    private NavigationEngine.Session navigation;

    private TextToSpeech textToSpeech;
    private volatile boolean ttsReady;
    private volatile boolean ttsUnavailable;
    private volatile String pendingSpeech;

    /**
     * The running instance, so the plugin can push a guide route into an
     * already-started service without binding to it.
     */
    private static volatile AllmovaTrackingService instance;

    /**
     * The route outlives the plugin call: the web layer usually sets it before
     * `startForegroundService` reaches `onCreate`, and the service re-applies it
     * on every (re)start so navigation survives an activity recreation.
     */
    private static final Object NAVIGATION_LOCK = new Object();
    private static String pendingRouteJson;
    private static boolean pendingNotificationsEnabled = true;
    private static boolean pendingVoiceEnabled = true;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        createNavigationChannel();
        // Load the persisted buffer before the first fix so a restart appends.
        GpsFixBuffer.get(this);
        instance = this;
        applyPendingNavigation();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        acquireWakeLock();

        Notification notification = buildNotification();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception error) {
            // e.g. the location permission was revoked while recording: never
            // leave a half-started foreground service behind.
            Log.w(TAG, "Gagal memulai foreground service", error);
            releaseWakeLock();
            stopSelf();
            return START_NOT_STICKY;
        }

        startLocationUpdates();
        // The service may already exist when the web layer starts a new session.
        applyPendingNavigation();

        // Not sticky: a restart without the location permission would throw on
        // Android 12+ when the app is in the background.
        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        stopLocationUpdates();
        clearNavigation();
        stopSpeaking();
        if (textToSpeech != null) {
            try {
                textToSpeech.shutdown();
            } catch (Exception error) {
                Log.w(TAG, "Gagal mematikan mesin TTS", error);
            }
            textToSpeech = null;
        }
        ttsReady = false;
        if (instance == this) instance = null;
        synchronized (NAVIGATION_LOCK) {
            pendingRouteJson = null;
        }
        releaseWakeLock();
        stopForeground(true);
        super.onDestroy();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Perekaman Aktivitas ALLMOVA",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Notifikasi persisten selama GPS merekam aktivitas.");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    /**
     * The navigation channel is deliberately separate and HIGH: the tracking
     * channel must stay silent, while a maneuver has to buzz the wrist and be
     * mirrored by Wear OS, Garmin, Amazfit, Huawei and Mi Band.
     */
    private void createNavigationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        NotificationChannel channel = new NotificationChannel(
                NAVIGATION_CHANNEL_ID,
                "Navigasi Belokan",
                NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Belokan navigasi Follow Route ALLMOVA (mirror ke smartwatch).");
        channel.enableVibration(true);
        channel.enableLights(true);
        channel.setLightColor(0xFFB9F51E);
        channel.setShowBadge(false);
        channel.setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build());
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);

        PendingIntent contentIntent =
                PendingIntent.getActivity(this, 0, launchIntent, pendingIntentFlags());

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(NOTIFICATION_TITLE)
                .setContentText(NOTIFICATION_BODY)
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .build();
    }

    private static int pendingIntentFlags() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    /**
     * Requests the highest accuracy the platform offers through Google's fused
     * location provider — the same engine Strava uses. It merges GPS, Wi-Fi and
     * cell signals, keeps the satellite stream alive while the screen is off and
     * degrades to the network provider instead of going silent.
     *
     * A 1 s interval, a 500 ms fastest interval and zero batching delay keep the
     * track continuous inside a jacket pocket. Callbacks run on a dedicated
     * HandlerThread so a buffer write never blocks the main thread.
     */
    private void startLocationUpdates() {
        if (locationUpdatesActive) return;
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }

        try {
            if (fusedLocationClient == null) {
                fusedLocationClient = LocationServices.getFusedLocationProviderClient(this);
            }

            LocationRequest request =
                    new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, UPDATE_INTERVAL_MS)
                            .setMinUpdateIntervalMillis(FASTEST_INTERVAL_MS)
                            .setMaxUpdateDelayMillis(0L)
                            .build();

            locationCallback = new LocationCallback() {
                @Override
                public void onLocationResult(@NonNull LocationResult result) {
                    for (Location location : result.getLocations()) {
                        handleLocation(location);
                    }
                }
            };

            locationThread = new HandlerThread("allmova-location");
            locationThread.start();
            fusedLocationClient.requestLocationUpdates(
                    request, locationCallback, locationThread.getLooper());
            locationUpdatesActive = true;
        } catch (Exception error) {
            Log.w(TAG, "Gagal meminta pembaruan lokasi", error);
            stopLocationUpdates();
        }
    }

    private void stopLocationUpdates() {
        if (fusedLocationClient != null && locationCallback != null) {
            try {
                fusedLocationClient.removeLocationUpdates(locationCallback);
            } catch (Exception error) {
                Log.w(TAG, "Gagal menghentikan pembaruan lokasi", error);
            }
        }
        locationCallback = null;

        if (locationThread != null) {
            locationThread.quitSafely();
            locationThread = null;
        }
        locationUpdatesActive = false;
    }

    /**
     * Buffers a fresh, accurate fix; cached and cell-tower fixes are dropped.
     * The same fix is pushed to the web layer when the WebView is awake and to
     * the native navigation engine, so a single location client feeds both the
     * live HUD and the screen-off guidance.
     */
    private void handleLocation(Location location) {
        if (location == null) return;

        long ageMs =
                (SystemClock.elapsedRealtimeNanos() - location.getElapsedRealtimeNanos())
                        / 1_000_000L;
        if (ageMs < 0 || ageMs > MAX_FIX_AGE_MS) return;
        if (!location.hasAccuracy()) return;

        float accuracy = location.getAccuracy();
        if (accuracy <= 0 || accuracy > MAX_BUFFERED_ACCURACY_METERS) return;

        Double altitude = null;
        if (location.hasAltitude()) altitude = (double) location.getAltitude();

        Double speed = null;
        if (location.hasSpeed()) speed = (double) location.getSpeed();

        Double bearing = null;
        if (location.hasBearing()) bearing = (double) location.getBearing();

        JSONObject fix = GpsFixBuffer.get(this).append(
                location.getLatitude(),
                location.getLongitude(),
                (double) accuracy,
                altitude,
                speed,
                bearing,
                location.getTime());
        if (fix != null) AllmovaTrackingPlugin.emitLocation(fix);

        handleNavigation(location);
    }

    /**
     * Runs the native turn-by-turn engine for one fix: the projection, the
     * off-route hysteresis, the arrival check and the adaptive maneuver trigger
     * all live in {@link NavigationEngine}. Every alert is posted on the HIGH
     * navigation channel (watch mirror) and optionally spoken.
     */
    private void handleNavigation(Location location) {
        NavigationEngine.Session session;
        synchronized (this) {
            session = navigation;
        }
        if (session == null) return;

        List<NavigationEngine.Alert> alerts = session.onFix(
                location.getLatitude(), location.getLongitude(), System.currentTimeMillis());
        if (alerts.isEmpty()) return;

        for (NavigationEngine.Alert alert : alerts) {
            if (session.notificationsEnabled) {
                String[] text = NavigationEngine.cardText(alert);
                if (text != null) postNavigationNotification(text[0], text[1]);
            }
            if (session.voiceEnabled) {
                speak(NavigationEngine.spokenText(alert));
            }
        }
    }

    private void postNavigationNotification(String title, String body) {
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, NAVIGATION_NOTIFICATION_ID, launchIntent, pendingIntentFlags());

        Notification notification = new NotificationCompat.Builder(this, NAVIGATION_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(contentIntent)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(false)
                .setAutoCancel(false)
                .setOngoing(false)
                .build();

        try {
            // The fixed id guarantees the next maneuver replaces this card, so
            // the watch always shows the current instruction instead of a stack.
            manager.notify(NAVIGATION_NOTIFICATION_ID, notification);
        } catch (Exception error) {
            Log.w(TAG, "Gagal menampilkan notifikasi navigasi", error);
        }
    }

    private void cancelNavigationNotification() {
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            manager.cancel(NAVIGATION_NOTIFICATION_ID);
        } catch (Exception error) {
            Log.w(TAG, "Gagal membersihkan notifikasi navigasi", error);
        }
    }

    // ----------------------------------------------------------------- TTS --

    /**
     * Lazily starts the platform TextToSpeech engine with the Indonesian
     * locale. No extra dependency is needed and `id-ID` is the voice every
     * Google TTS install ships with; when a device only has the default voice
     * the engine falls back to it instead of staying silent.
     */
    private void ensureTextToSpeech() {
        if (textToSpeech != null || ttsUnavailable) return;

        textToSpeech = new TextToSpeech(getApplicationContext(), new TextToSpeech.OnInitListener() {
            @Override
            public void onInit(int status) {
                TextToSpeech engine = textToSpeech;
                if (engine == null) return;
                if (status != TextToSpeech.SUCCESS) {
                    ttsUnavailable = true;
                    return;
                }

                try {
                    int result = engine.setLanguage(new Locale("id", "ID"));
                    if (result == TextToSpeech.LANG_MISSING_DATA
                            || result == TextToSpeech.LANG_NOT_SUPPORTED) {
                        engine.setLanguage(Locale.getDefault());
                    }
                    // Navigation guidance usage keeps the cue loud and routed to
                    // the headset/speaker even while the screen is off.
                    engine.setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build());
                } catch (Exception error) {
                    Log.w(TAG, "TTS tidak dapat dikonfigurasi", error);
                    ttsUnavailable = true;
                    return;
                }

                ttsReady = true;
                String queued = pendingSpeech;
                pendingSpeech = null;
                if (queued != null) speak(queued);
            }
        });
    }

    private void speak(String text) {
        if (text == null || text.isEmpty()) return;

        ensureTextToSpeech();
        if (ttsUnavailable) return;
        if (!ttsReady) {
            // The engine is still initialising: keep only the freshest cue.
            pendingSpeech = text;
            return;
        }

        TextToSpeech engine = textToSpeech;
        if (engine == null) return;
        try {
            // FLUSH: a new maneuver replaces the previous sentence instead of
            // queueing behind it.
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, TTS_UTTERANCE_ID);
        } catch (Exception error) {
            Log.w(TAG, "TTS gagal mengucapkan panduan", error);
        }
    }

    private void stopSpeaking() {
        pendingSpeech = null;
        if (textToSpeech != null && ttsReady) {
            try {
                textToSpeech.stop();
            } catch (Exception error) {
                Log.w(TAG, "TTS gagal berhenti", error);
            }
        }
    }

    // ------------------------------------------------------------ Navigation --

    /** Called by the plugin; safe before or after the service is created. */
    static void setNavigationRoute(String payloadJson) {
        AllmovaTrackingService service;
        synchronized (NAVIGATION_LOCK) {
            pendingRouteJson = payloadJson;
            if (payloadJson != null) {
                try {
                    JSONObject payload = new JSONObject(payloadJson);
                    pendingNotificationsEnabled =
                            payload.optBoolean("notificationsEnabled", pendingNotificationsEnabled);
                    pendingVoiceEnabled =
                            payload.optBoolean("voiceEnabled", pendingVoiceEnabled);
                } catch (JSONException ignored) {
                    // The parser that applies the route rejects a malformed payload.
                }
            }
            service = instance;
        }
        if (service != null) service.applyPendingNavigation();
    }

    static void setNavigationPreferences(boolean notificationsEnabled, boolean voiceEnabled) {
        AllmovaTrackingService service;
        synchronized (NAVIGATION_LOCK) {
            pendingNotificationsEnabled = notificationsEnabled;
            pendingVoiceEnabled = voiceEnabled;
            service = instance;
        }
        if (service != null) {
            service.applyNavigationPreferences(notificationsEnabled, voiceEnabled);
        }
    }

    static void clearNavigationRoute() {
        AllmovaTrackingService service;
        synchronized (NAVIGATION_LOCK) {
            pendingRouteJson = null;
            service = instance;
        }
        if (service != null) service.clearNavigation();
    }

    private void applyPendingNavigation() {
        String json;
        boolean notificationsEnabled;
        boolean voiceEnabled;
        synchronized (NAVIGATION_LOCK) {
            json = pendingRouteJson;
            notificationsEnabled = pendingNotificationsEnabled;
            voiceEnabled = pendingVoiceEnabled;
        }

        NavigationEngine.Session session = null;
        if (json != null) {
            try {
                session = NavigationEngine.Session.fromPayload(new JSONObject(json));
            } catch (Exception error) {
                Log.w(TAG, "Rute navigasi tidak dapat dibaca", error);
            }
        }

        if (session == null) {
            if (json != null) {
                Log.w(TAG, "Rute navigasi diabaikan: polyline kurang dari dua titik");
            }
            clearNavigation();
            return;
        }

        session.notificationsEnabled = notificationsEnabled;
        session.voiceEnabled = voiceEnabled;
        synchronized (this) {
            navigation = session;
        }
    }

    private void applyNavigationPreferences(boolean notificationsEnabled, boolean voiceEnabled) {
        NavigationEngine.Session session;
        synchronized (this) {
            session = navigation;
        }
        if (session == null) return;

        session.notificationsEnabled = notificationsEnabled;
        session.voiceEnabled = voiceEnabled;
        if (!notificationsEnabled) cancelNavigationNotification();
        if (!voiceEnabled) stopSpeaking();
    }

    private void clearNavigation() {
        synchronized (this) {
            navigation = null;
        }
        cancelNavigationNotification();
        stopSpeaking();
    }

    private void acquireWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) return;

        PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (powerManager == null) return;

        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG);
        wakeLock.setReferenceCounted(false);
        // Held for the whole recording: a timeout would silently stop the GPS.
        wakeLock.acquire();
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        wakeLock = null;
    }
}
