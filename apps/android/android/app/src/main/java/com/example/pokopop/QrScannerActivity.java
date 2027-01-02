package com.example.pokopop;

import android.Manifest;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.os.Bundle;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.ImageProxy;
import androidx.camera.core.Preview;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.BarcodeFormat;
import java.nio.ByteBuffer;
import java.util.Collections;
import java.util.EnumMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public final class QrScannerActivity extends AppCompatActivity {
    public static final String EXTRA_VALUE = "com.example.pokopop.QR_VALUE";
    public static final int RESULT_UNAVAILABLE = 2;
    private final ExecutorService cameraExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean finished = new AtomicBoolean(false);
    private ProcessCameraProvider provider;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        window.setStatusBarColor(Color.BLACK);
        window.setNavigationBarColor(Color.BLACK);
        window.getDecorView().setSystemUiVisibility(0);
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            finishScan(false); return;
        }
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(12, 14, 19));
        PreviewView preview = new PreviewView(this);
        preview.setImplementationMode(PreviewView.ImplementationMode.COMPATIBLE);
        root.addView(preview, new FrameLayout.LayoutParams(-1, -1));

        View overlay = new View(this) {
            private final Paint shade = new Paint(3);
            private final Paint edge = new Paint(3);
            @Override protected void onDraw(Canvas canvas) {
                super.onDraw(canvas);
                float side=dp(284), left=(getWidth()-side)/2, top=(getHeight()-side)/2;
                RectF cut=new RectF(left,top,left+side,top+side);
                Path path=new Path();path.setFillType(Path.FillType.EVEN_ODD);
                path.addRect(0,0,getWidth(),getHeight(),Path.Direction.CW);
                path.addRoundRect(cut,dp(22),dp(22),Path.Direction.CW);
                shade.setColor(0xaa05070a);canvas.drawPath(path,shade);
                edge.setColor(Color.WHITE);edge.setStyle(Paint.Style.STROKE);edge.setStrokeWidth(dp(3));
                canvas.drawRoundRect(cut,dp(22),dp(22),edge);
            }
        };
        root.addView(overlay, new FrameLayout.LayoutParams(-1,-1));

        TextView prompt = new TextView(this);
        prompt.setText(R.string.scan_prompt); prompt.setTextColor(Color.WHITE); prompt.setTextSize(16);
        prompt.setGravity(Gravity.CENTER); prompt.setPadding(dp(20), dp(10), dp(20), dp(10));
        FrameLayout.LayoutParams promptlp = new FrameLayout.LayoutParams(-1, -2, Gravity.CENTER_HORIZONTAL | Gravity.CENTER_VERTICAL);
        promptlp.topMargin = dp(340); root.addView(prompt, promptlp);

        Button cancel = new Button(this);
        cancel.setText(R.string.scan_cancel); cancel.setTextColor(Color.WHITE);
        cancel.setBackgroundColor(Color.TRANSPARENT); cancel.setOnClickListener(v -> finishScan(false));
        FrameLayout.LayoutParams cancellp = new FrameLayout.LayoutParams(dp(80), dp(56), Gravity.TOP | Gravity.END);
        cancellp.setMargins(0, getResources().getIdentifier("status_bar_height", "dimen", "android") > 0
            ? getResources().getDimensionPixelSize(getResources().getIdentifier("status_bar_height", "dimen", "android")) : dp(8), dp(12), 0);
        root.addView(cancel, cancellp);
        setContentView(root);

        ListenableFuture<ProcessCameraProvider> future = ProcessCameraProvider.getInstance(this);
        future.addListener(() -> {
            if (finished.get()) return;
            try {
                provider = future.get();
                Preview useCase = new Preview.Builder().build();
                useCase.setSurfaceProvider(preview.getSurfaceProvider());
                ImageAnalysis analysis = new ImageAnalysis.Builder()
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build();
                analysis.setAnalyzer(cameraExecutor, this::analyze);
                provider.unbindAll();
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, useCase, analysis);
            } catch (Exception e) { finishScan(true); }
        }, ContextCompat.getMainExecutor(this));
    }

    private void analyze(ImageProxy proxy) {
        try {
            ImageProxy.PlaneProxy[] planes = proxy.getPlanes();
            if (planes.length == 0) return;
            ByteBuffer buffer = planes[0].getBuffer();
            int width=proxy.getWidth(), height=proxy.getHeight();
            byte[] data=new byte[width*height];
            ImageProxy.PlaneProxy luma=planes[0];int rowStride=luma.getRowStride(),pixelStride=luma.getPixelStride();
            int base=buffer.position();
            for(int y=0;y<height;y++)for(int x=0;x<width;x++)data[y*width+x]=buffer.get(base+y*rowStride+x*pixelStride);
            int rotation=proxy.getImageInfo().getRotationDegrees();
            if(rotation==90||rotation==270){byte[] rotated=new byte[data.length];for(int y=0;y<height;y++)for(int x=0;x<width;x++){
                int target=rotation==90?x*height+(height-1-y):(width-1-x)*height+y;rotated[target]=data[y*width+x];
            }data=rotated;int swap=width;width=height;height=swap;
            }else if(rotation==180){byte[] rotated=new byte[data.length];for(int i=0;i<data.length;i++)rotated[data.length-1-i]=data[i];data=rotated;}
            PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false);
            MultiFormatReader reader = new MultiFormatReader();
            EnumMap<DecodeHintType,Object> hints = new EnumMap<>(DecodeHintType.class);
            hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
            hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE); reader.setHints(hints);
            Result result;
            try { result=reader.decodeWithState(new BinaryBitmap(new HybridBinarizer(source))); }
            finally { reader.reset(); }
            if (result != null && result.getText() != null && finished.compareAndSet(false, true)) {
                runOnUiThread(() -> {
                    Object service=getSystemService(VIBRATOR_SERVICE);
                    if (service instanceof Vibrator vibrator) {
                        if (android.os.Build.VERSION.SDK_INT >= 26) vibrator.vibrate(VibrationEffect.createOneShot(45, VibrationEffect.DEFAULT_AMPLITUDE));
                        else vibrator.vibrate(45);
                    }
                    IntentResult(result.getText());
                });
            }
        } catch (com.google.zxing.NotFoundException ignored) {
        } catch (RuntimeException ignored) {
        } finally { proxy.close(); }
    }

    private void IntentResult(String value) {
        android.content.Intent data = new android.content.Intent().putExtra(EXTRA_VALUE, value);
        setResult(RESULT_OK, data); releaseCamera(); finish();
    }
    private int dp(float value) { return (int) (value * getResources().getDisplayMetrics().density + .5f); }
    private void finishScan(boolean unavailable) {
        if (!finished.compareAndSet(false, true) && isFinishing()) return;
        if (unavailable) setResult(RESULT_UNAVAILABLE);
        else setResult(RESULT_CANCELED);
        releaseCamera(); finish();
    }
    private void releaseCamera() { if(provider!=null){provider.unbindAll();provider=null;} }
    @Override protected void onDestroy() {
        releaseCamera(); cameraExecutor.shutdownNow(); super.onDestroy();
    }
    @Override public void onBackPressed() { finishScan(false); }
}
