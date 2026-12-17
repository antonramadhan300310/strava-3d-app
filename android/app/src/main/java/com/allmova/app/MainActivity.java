package com.allmova.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(AllmovaTrackingPlugin.class);
        registerPlugin(AllmovaNotificationsPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
