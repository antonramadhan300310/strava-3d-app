package com.allmova.app;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Reports whether this APK can use Firebase Cloud Messaging.
 *
 * <p>{@code PushNotifications.register()} calls {@code FirebaseMessaging.getInstance()}
 * on the native side. When the APK was built without {@code google-services.json} that
 * throws {@code IllegalStateException: Default FirebaseApp is not initialized} on
 * Capacitor's plugin thread, which rethrows it as an uncaught {@code RuntimeException}
 * and force-closes the app. The web layer asks this plugin first and skips FCM
 * registration when Firebase is not configured.
 */
@CapacitorPlugin(name = "AllmovaNotifications")
public class AllmovaNotificationsPlugin extends Plugin {

    @PluginMethod
    public void isFirebaseConfigured(PluginCall call) {
        JSObject result = new JSObject();
        result.put("configured", hasGoogleServicesResource(getContext()));
        call.resolve(result);
    }

    /**
     * The google-services Gradle plugin generates {@code google_app_id} from
     * google-services.json, and firebase-common's FirebaseInitProvider initialises the
     * default app from it, so the resource is the reliable marker. No Firebase class is
     * referenced here on purpose: the app module does not compile against firebase-common.
     */
    static boolean hasGoogleServicesResource(Context context) {
        if (context == null) return false;
        return context
                .getResources()
                .getIdentifier("google_app_id", "string", context.getPackageName()) != 0;
    }
}
