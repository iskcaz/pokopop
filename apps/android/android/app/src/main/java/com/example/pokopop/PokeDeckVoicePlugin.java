package com.example.pokopop;

import android.Manifest;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;

@CapacitorPlugin(
    name = "PokeDeckVoice",
    permissions = @Permission(alias = "microphone", strings = Manifest.permission.RECORD_AUDIO)
)
public final class PokeDeckVoicePlugin extends Plugin {
    private static final int MAX_DURATION_MS = 45_000;
    private static final int MAX_BYTES = 512 * 1024;

    // Calls, timers and recorder callbacks run on Capacitor's plugin looper.
    // Filter late callbacks by identity after cancellation or a new recording.
    private volatile boolean backgrounded;
    private Handler worker;
    private PluginCall pendingStart;
    private MediaRecorder recorder;
    private RandomAccessFile file;
    private long startedAt;
    private JSObject clip;
    private String failure;

    @PluginMethod
    public void startRecording(PluginCall call) {
        if (recorder != null || pendingStart != null) {
            call.reject("正在录音，请稍后重试。", "VOICE_BUSY");
            return;
        }
        if (worker == null) worker = new Handler(Looper.myLooper());
        clip = null;
        failure = null;
        pendingStart = call;
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            begin(call);
        } else {
            // Don't start the microphone from a stale permission sheet after
            // the frontend's 12-second start deadline.
            worker.postDelayed(this::cancelPending, 11_500);
            bridge.executeOnMainThread(() -> {
                try {
                    requestPermissionForAlias("microphone", call, "microphoneResult");
                } catch (RuntimeException error) {
                    bridge.execute(() -> {
                        if (pendingStart == call) cancelPending();
                    });
                }
            });
        }
    }

    @PermissionCallback
    private void microphoneResult(PluginCall call) {
        if (call != null) bridge.execute(() -> begin(call));
    }

    @SuppressWarnings("deprecation")
    private void begin(PluginCall call) {
        if (pendingStart != call) return;
        worker.removeCallbacksAndMessages(null);
        if (backgrounded) {
            cancelPending();
            return;
        }
        pendingStart = null;
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.resolve(new JSObject().put("ok", false).put("denied", true));
            return;
        }

        try {
            File temporary = File.createTempFile("pokopop-", ".m4a", getContext().getCacheDir());
            try {
                file = new RandomAccessFile(temporary, "rw");
            } finally {
                // MediaRecorder accepts an open FD. Unlink now so even a killed
                // process cannot leave the audio behind as an orphan cache file.
                if (!temporary.delete()) throw new IOException();
            }
            recorder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? new MediaRecorder(getContext()) : new MediaRecorder();
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            recorder.setAudioSamplingRate(16_000);
            recorder.setAudioChannels(1);
            recorder.setAudioEncodingBitRate(24_000);
            recorder.setOutputFile(file.getFD());
            recorder.setMaxDuration(MAX_DURATION_MS);
            recorder.setOnInfoListener((source, what, extra) -> {
                if (source == recorder && what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                    finish(true, true);
                }
            });
            recorder.setOnErrorListener((source, what, extra) -> {
                if (source != recorder) return;
                finish(false, false);
                failure = "RECORDING_FAILED";
            });
            recorder.prepare();
            recorder.start();
            startedAt = SystemClock.elapsedRealtime();
            worker.postDelayed(meter, 55);
            worker.postDelayed(() -> finish(true, true), MAX_DURATION_MS);
            call.resolve(new JSObject().put("ok", true));
        } catch (IOException | RuntimeException error) {
            release();
            call.reject("无法开始录音，请检查麦克风和可用空间。", "RECORDING_FAILED");
        }
    }

    private final Runnable meter = new Runnable() {
        @Override
        public void run() {
            if (recorder == null) return;
            try {
                double amplitude = Math.max(1, recorder.getMaxAmplitude()) / 32767.0;
                double normalized = (20 * Math.log10(amplitude) + 48) / 42;
                double level = Math.pow(Math.max(0, Math.min(1, normalized)), 1.25);
                notifyListeners("audioLevel", new JSObject().put("level", level));
                worker.postDelayed(this, 55);
            } catch (IllegalStateException ignored) {
                // An automatic stop can precede the max-duration callback.
            }
        }
    };

    private void release() {
        worker.removeCallbacksAndMessages(null);
        if (recorder != null) {
            try { recorder.release(); } catch (RuntimeException ignored) {}
            recorder = null;
        }
        if (file != null) {
            try { file.close(); } catch (IOException ignored) {}
            file = null;
        }
        notifyListeners("audioLevel", new JSObject().put("level", 0));
    }

    private void finish(boolean keep, boolean atLimit) {
        if (recorder == null) return;
        int duration = (int) Math.min(MAX_DURATION_MS, SystemClock.elapsedRealtime() - startedAt);
        try {
            try {
                recorder.stop();
            } catch (RuntimeException error) {
                // On some devices setMaxDuration has already stopped the recorder.
                if (!atLimit) {
                    if (keep && duration >= 250) failure = "RECORDING_FAILED";
                    return;
                }
            }
            if (!keep || duration < 250) return;
            long size = file.length();
            if (size > MAX_BYTES) {
                failure = "AUDIO_TOO_LARGE";
                return;
            }
            if (size == 0) return;
            byte[] bytes = new byte[(int) size];
            file.seek(0);
            file.readFully(bytes);
            clip = new JSObject().put("ok", true).put("mime", "audio/mp4")
                .put("durationMs", duration).put("audioBase64", Base64.encodeToString(bytes, Base64.NO_WRAP));
        } catch (IOException | RuntimeException error) {
            failure = "RECORDING_FAILED";
        } finally {
            release();
        }
    }

    @PluginMethod
    public void stopRecording(PluginCall call) {
        cancelPending();
        finish(true, false);
        if (!"mac_audio".equals(call.getString("mode", "mac_audio"))) {
            call.reject("此设备不支持手机离线转写。", "INVALID_MODE");
        } else if (failure != null) {
            call.reject("AUDIO_TOO_LARGE".equals(failure) ? "录音超过 512 KB，请缩短后重试。" : "录音中断或保存失败，请重试。", failure);
        } else {
            call.resolve(clip != null ? clip : new JSObject().put("ok", true).put("empty", true));
        }
        clip = null;
        failure = null;
    }

    private void cancelPending() {
        if (pendingStart == null) return;
        worker.removeCallbacksAndMessages(null);
        pendingStart.resolve(new JSObject().put("ok", false).put("cancelled", true));
        pendingStart = null;
    }

    private void cancel() {
        cancelPending();
        finish(false, false);
        clip = null;
        failure = null;
    }

    @PluginMethod
    public void cancelRecording(PluginCall call) {
        cancel();
        call.resolve(new JSObject().put("ok", true));
    }

    @Override
    protected void handleOnStart() {
        backgrounded = false;
    }

    @Override
    protected void handleOnStop() {
        backgrounded = true;
        bridge.execute(this::cancel);
    }

    @Override
    protected void handleOnDestroy() {
        backgrounded = true;
        bridge.execute(this::cancel);
    }

    @PluginMethod
    public void getLocalModelStatus(PluginCall call) {
        call.resolve(new JSObject().put("ok", true).put("supported", false)
            .put("state", "idle").put("variant", "small").put("progress", 0)
            .put("downloadedVariants", new JSArray()).put("activeVariant", "small"));
    }

    @PluginMethod
    public void downloadLocalModel(PluginCall call) {
        getLocalModelStatus(call);
    }

    @PluginMethod
    public void deleteLocalModel(PluginCall call) {
        getLocalModelStatus(call);
    }
}
