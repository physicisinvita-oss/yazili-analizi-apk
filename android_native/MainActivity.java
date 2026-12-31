package com.egitim.yazilipuananaliz;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Capacitor 6: Özel yerel eklenti super.onCreate() öncesinde kaydedilmelidir.
        registerPlugin(ExamOcrPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
