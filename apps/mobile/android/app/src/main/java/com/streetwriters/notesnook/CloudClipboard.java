package com.streetwriters.notesnook;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import okhttp3.Dns;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

final class CloudClipboard {
    static final String PUSH = "clipboard.PUSH";
    static final String COPY = "clipboard.COPY";
    static final String REFRESH = "clipboard.REFRESH";
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final AtomicBoolean busy = new AtomicBoolean();
    private static final OkHttpClient http = new OkHttpClient.Builder()
            .dns(new FamilyLanDns(Dns.SYSTEM))
            .callTimeout(4, TimeUnit.SECONDS)
            .followRedirects(false)
            .retryOnConnectionFailure(false)
            .build();
    private static SharedPreferences storage;
    private static long generation;

    static final class Credentials {
        final String baseUrl, token, owner;
        Credentials(String baseUrl, String token, String owner) {
            this.baseUrl = baseUrl;
            this.token = token;
            this.owner = owner;
        }
    }

    private static synchronized SharedPreferences storage(Context context)
            throws GeneralSecurityException, IOException {
        if (storage == null) {
            Context app = context.getApplicationContext();
            MasterKey key = new MasterKey.Builder(app)
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
            storage = EncryptedSharedPreferences.create(app, "lume_cloud_clipboard", key,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
        }
        return storage;
    }

    static synchronized Credentials credentials(Context context) throws GeneralSecurityException, IOException {
        SharedPreferences prefs = storage(context);
        String token = prefs.getString("token", null);
        if (token == null) return null;
        return new Credentials(prefs.getString("baseUrl", ""), token, prefs.getString("owner", ""));
    }

    static synchronized void setCredentials(Context context, String baseUrl, String token, String owner)
            throws GeneralSecurityException, IOException {
        HttpUrl url = baseUrl == null ? null : HttpUrl.parse(baseUrl);
        if (url == null || !url.isHttps() || !url.username().isEmpty() || !url.password().isEmpty()
                || url.query() != null || url.fragment() != null || owner == null || owner.isEmpty()
                || token == null || !token.matches("lcb_[A-Za-z0-9_-]{43}")) {
            throw new IllegalArgumentException();
        }
        if (!storage(context).edit().putString("baseUrl", baseUrl.replaceAll("/+$", ""))
                .putString("owner", owner).putString("token", token).commit()) throw new IOException();
        generation++;
        ClipboardWidgetProvider.show(context, context.getString(R.string.cloud_clipboard_ready), null, 0);
    }

    static synchronized void clearCredentials(Context context) throws GeneralSecurityException, IOException {
        if (!storage(context).edit().remove("baseUrl").remove("owner").remove("token").commit())
            throw new IOException();
        generation++;
        ClipboardWidgetProvider.show(context, context.getString(R.string.cloud_clipboard_setup), null, 0);
    }

    private static final class Result {
        String content;
        boolean file;
        Date updated;
        long expires;
    }

    // API timestamps are ISO 8601 with an optional fractional part of up to six digits.
    private static Date timestamp(String iso) throws Exception {
        int dot = iso.indexOf('.');
        String normalized = iso;
        if (dot >= 0) {
            int zone = dot + 1;
            while (zone < iso.length() && Character.isDigit(iso.charAt(zone))) zone++;
            String millis = (iso.substring(dot + 1, zone) + "000").substring(0, 3);
            normalized = iso.substring(0, dot + 1) + millis + iso.substring(zone);
        }
        String format = normalized.contains(".") ? "yyyy-MM-dd'T'HH:mm:ss.SSSXXX" : "yyyy-MM-dd'T'HH:mm:ssXXX";
        return new SimpleDateFormat(format, Locale.ROOT).parse(normalized);
    }

    private static class ClipboardError extends Exception {
        ClipboardError(String message) { super(message); }
    }

    private static Result request(Context context, Credentials session, String action, String local) throws Exception {
        if (session == null) throw new ClipboardError(context.getString(R.string.cloud_clipboard_setup));
        Request.Builder request = new Request.Builder().url(session.baseUrl + (PUSH.equals(action) ? "/v2/clipboard" : "/v2/clipboard/item"))
                .header("Authorization", "Bearer " + session.token);
        if (PUSH.equals(action)) {
            if (local == null || local.isEmpty()) throw new ClipboardError("当前剪贴板无文本内容");
            if (local.indexOf('\0') >= 0) throw new ClipboardError("剪贴板文本含有空字符");
            if (local.getBytes(StandardCharsets.UTF_8).length > 65536)
                throw new ClipboardError("文本超出 64 KB 上限");
            String model = Build.MODEL;
            if (model == null || model.getBytes(StandardCharsets.UTF_8).length > 128) model = "Android";
            JSONObject json = new JSONObject().put("content", local).put("deviceName", model);
            request.put(RequestBody.create(MediaType.get("application/json; charset=utf-8"), json.toString()));
        }
        try (Response response = http.newCall(request.build()).execute()) {
            if (response.code() == 401) throw new ClipboardError("剪贴板凭证已失效，请在 Lume 设置中重新同步");
            Result result = new Result();
            if (response.code() == 204) return result;
            if (response.code() != 200 || response.body() == null)
                throw new ClipboardError("剪贴板请求失败（" + response.code() + "）");
            JSONObject json = new JSONObject(response.body().string());
            result.updated = timestamp(json.getString("updatedAt"));
            result.expires = json.isNull("expiresAt") ? 0 : timestamp(json.getString("expiresAt")).getTime();
            result.file = !PUSH.equals(action) && "file".equals(json.optString("kind"));
            result.content = PUSH.equals(action) ? local : json.getString(result.file ? "name" : "content");
            return result;
        }
    }

    private static String updateWidget(Context context, String action, Result result) {
        if (result.content == null || (result.expires != 0 && result.expires <= System.currentTimeMillis())) {
            String empty = context.getString(R.string.cloud_clipboard_empty);
            ClipboardWidgetProvider.show(context, empty, null, 0);
            return empty;
        }
        String content = result.content;
        int count = Math.min(100, content.codePointCount(0, content.length()));
        String preview = content.substring(0, content.offsetByCodePoints(0, count));
        ClipboardWidgetProvider.show(context, preview, result.updated, result.expires, result.file);
        if (result.file && COPY.equals(action)) return "请点「查看文件」打开跨设备剪贴板";
        if (COPY.equals(action)) {
            context.getSystemService(ClipboardManager.class)
                    .setPrimaryClip(ClipData.newPlainText("Lume", content));
            return "已复制";
        }
        return PUSH.equals(action) ? "已推送到云端剪贴板" : "已刷新";
    }

    static synchronized void perform(Context context, String action, String local, boolean feedback, Runnable done) {
        Context app = context.getApplicationContext();
        if (!busy.compareAndSet(false, true)) {
            if (feedback) Toast.makeText(app, "剪贴板操作进行中", Toast.LENGTH_SHORT).show();
            done.run();
            return;
        }
        long started = generation;
        worker.execute(() -> {
            Result result = null;
            String error = null;
            try {
                Credentials session;
                synchronized (CloudClipboard.class) {
                    if (generation != started) throw new ClipboardError("剪贴板账号已切换");
                    session = credentials(app);
                }
                result = request(app, session, action, local);
            } catch (ClipboardError e) {
                error = e.getMessage();
            } catch (InterruptedIOException e) {
                error = "剪贴板请求超时";
            } catch (IOException e) {
                error = "剪贴板连接失败，请检查网络";
            } catch (Exception e) {
                error = "无法读取剪贴板数据或凭证";
            }
            Result received = result;
            String failure = error;
            main.post(() -> {
                try {
                    synchronized (CloudClipboard.class) {
                        if (generation != started) return;
                        String message = failure;
                        if (failure == null) message = updateWidget(app, action, received);
                        else ClipboardWidgetProvider.show(app, failure, null, 0);
                        if (feedback) Toast.makeText(app, message, Toast.LENGTH_SHORT).show();
                    }
                } catch (RuntimeException e) {
                    if (feedback) Toast.makeText(app, "系统剪贴板或小组件暂不可用", Toast.LENGTH_SHORT).show();
                } finally {
                    busy.set(false);
                    done.run();
                }
            });
        });
    }

    private CloudClipboard() {}
}
