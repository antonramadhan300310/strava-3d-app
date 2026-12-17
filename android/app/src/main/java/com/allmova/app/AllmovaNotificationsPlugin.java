package com.allmova.app;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginHandle;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.List;

/**
 * Firebase Cloud Messaging readiness probe and crash-safe registration.
 *
 * <p>{@code PushNotifications.register()} calls {@code FirebaseMessaging.getInstance()}
 * on the native side. When the APK was built without {@code google-services.json} that
 * throws {@code IllegalStateException: Default FirebaseApp is not initialized}. Capacitor
 * runs every plugin method on a handler thread and rethrows any exception as an uncaught
 * {@code RuntimeException} (see {@code Bridge#callPluginMethod}), so a JavaScript
 * {@code try/catch} cannot stop the force close.
 *
 * <p>This plugin therefore exposes {@link #isFirebaseConfigured} (the web layer only
 * registers when it says yes) and {@link #registerForPush}, which invokes the
 * PushNotifications plugin's {@code register} inside a try/catch and rejects the call
 * instead of letting the exception escape.
 */
@CapacitorPlugin(name = "AllmovaNotifications")
public class AllmovaNotificationsPlugin extends Plugin {

    private static final String PUSH_PLUGIN_ID = "PushNotifications";

    /** `ready` | `missing_google_app_id` | `firebase_not_initialized`. */
    private static final String STATE_READY = "ready";
    private static final String STATE_MISSING_RESOURCE = "missing_google_app_id";
    private static final String STATE_NOT_INITIALIZED = "firebase_not_initialized";

    @PluginMethod
    public void isFirebaseConfigured(PluginCall call) {
        String state = firebaseState(getContext());
        JSObject result = new JSObject();
        result.put("configured", STATE_READY.equals(state));
        result.put("reason", state);
        call.resolve(result);
    }

    /**
     * Registers FCM through the PushNotifications plugin without ever throwing.
     * The token still arrives on that plugin's `registration` event, because
     * the call is forwarded to its own {@code register(PluginCall)} method.
     */
    @PluginMethod
    public void registerForPush(PluginCall call) {
        String state = firebaseState(getContext());
        if (!STATE_READY.equals(state)) {
            call.reject("FCM tidak tersedia (" + state + ").");
            return;
        }

        Object plugin = resolvePushPlugin();
        if (plugin == null) {
            call.reject("Plugin PushNotifications tidak tersedia.");
            return;
        }

        try {
            Method register = plugin.getClass().getMethod("register", PluginCall.class);
            register.invoke(plugin, call);
        } catch (InvocationTargetException error) {
            Throwable cause = error.getCause() == null ? error : error.getCause();
            call.reject("Registrasi FCM gagal: " + cause);
        } catch (Throwable error) {
            call.reject("Registrasi FCM gagal: " + error);
        }
    }

    private Object resolvePushPlugin() {
        PluginHandle handle = getBridge().getPlugin(PUSH_PLUGIN_ID);
        if (handle == null) return null;
        Object instance = handle.getInstance();
        if (instance != null) return instance;
        try {
            return handle.load();
        } catch (Exception error) {
            return null;
        }
    }

    static String firebaseState(Context context) {
        if (!hasGoogleServicesResource(context)) return STATE_MISSING_RESOURCE;
        return isFirebaseInitialized(context) ? STATE_READY : STATE_NOT_INITIALIZED;
    }

    /**
     * The google-services Gradle plugin generates {@code google_app_id} from
     * google-services.json, so the resource proves the file was present at build
     * time. It does not prove that firebase-common's {@code FirebaseInitProvider}
     * actually created the default app (a malformed file or a stripped provider
     * would not), which is the state that makes {@code FirebaseMessaging} throw.
     */
    static boolean hasGoogleServicesResource(Context context) {
        if (context == null) return false;
        return context
                .getResources()
                .getIdentifier("google_app_id", "string", context.getPackageName()) != 0;
    }

    /**
     * Firebase is on the classpath through the PushNotifications plugin only, so
     * the check uses reflection: the app module does not compile against
     * firebase-common and a missing class must mean "not configured", never a crash.
     */
    static boolean isFirebaseInitialized(Context context) {
        if (context == null) return false;
        try {
            Class<?> firebaseApp = Class.forName("com.google.firebase.FirebaseApp");
            Method getApps = firebaseApp.getMethod("getApps", Context.class);
            Object apps = getApps.invoke(null, context);
            return apps instanceof List && !((List<?>) apps).isEmpty();
        } catch (Throwable error) {
            return false;
        }
    }
}
