package com.example.pokopop;

import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    private int safeTop = -1;
    private int safeBottom = -1;
    @Override protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PokeDeckPairingPlugin.class);
        registerPlugin(PokeDeckVoicePlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (bridge == null) return;
        View content = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            float density = view.getResources().getDisplayMetrics().density;
            int top=(int)Math.ceil(bars.top/density), bottom=(int)Math.ceil(bars.bottom/density);
            if(top!=safeTop||bottom!=safeBottom){safeTop=top;safeBottom=bottom;publishInsets();}
            return insets;
        });
        bridge.addWebViewListener(new WebViewListener() {
            @Override public void onPageLoaded(WebView webView) { publishInsets(); }
        });
        ViewCompat.requestApplyInsets(content);
    }
    @Override public void onResume() {
        super.onResume();
        if(bridge!=null){ViewCompat.requestApplyInsets(bridge.getWebView());publishInsets();}
    }
    private void publishInsets() {
        if (isDestroyed() || bridge == null) return;
        // Capacitor's SystemBars plugin consumes system insets before dispatching
        // them to content. Read the root copy as well so Android's native-padding
        // mode still reports the physical safe area to the deck.
        WindowInsetsCompat rootInsets = ViewCompat.getRootWindowInsets(getWindow().getDecorView());
        if (rootInsets != null) {
            Insets bars = rootInsets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            float density = getResources().getDisplayMetrics().density;
            safeTop = (int) Math.ceil(bars.top / density);
            safeBottom = (int) Math.ceil(bars.bottom / density);
        }
        if (safeTop < 0) return;
        bridge.getWebView().evaluateJavascript("window.__POKEDECK_SAFE_AREA__={top:"+safeTop+",bottom:"+safeBottom+"};window.dispatchEvent(new Event('pokedeck:safearea'));",null);
    }
}
