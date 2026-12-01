package com.streetwriters.notesnook;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.view.View;
import android.widget.RemoteViews;

import java.util.Date;

public class ClipboardWidgetProvider extends AppWidgetProvider {
    private static final String EXPIRE = "clipboard.EXPIRE";

    private static PendingIntent broadcast(Context context, String action) {
        return PendingIntent.getBroadcast(context, 0,
                new Intent(context, ClipboardWidgetProvider.class).setAction(action),
                PendingIntent.FLAG_IMMUTABLE);
    }

    private static synchronized void expirePreview(Context context) {
        // A previously dispatched alarm may arrive after a new record or account was displayed.
        long displayedExpiry = context.getSharedPreferences("lume_clipboard_widget", Context.MODE_PRIVATE)
                .getLong("expires_at", 0);
        if (displayedExpiry > 0 && displayedExpiry <= System.currentTimeMillis()) {
            show(context, context.getString(R.string.cloud_clipboard_empty), null, 0);
        }
    }

    static synchronized void show(Context context, String preview, Date updated, long expires) {
        show(context, preview, updated, expires, false);
    }

    static synchronized void show(Context context, String preview, Date updated, long expires, boolean file) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        ComponentName provider = new ComponentName(context, ClipboardWidgetProvider.class);
        if (manager.getAppWidgetIds(provider).length == 0) return;
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.clipboard_widget);
        views.setTextViewText(R.id.clipboard_preview, preview);
        views.setViewVisibility(R.id.clipboard_updated, View.GONE);
        views.setOnClickPendingIntent(R.id.clipboard_push, ClipboardProxyActivity.pendingIntent(context, CloudClipboard.PUSH));
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse("lume://clipboard/open"))
                .setComponent(new ComponentName(context.getPackageName(), "com.streetwriters.notesnook.MainActivity"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openApp = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.clipboard_preview, openApp);
        views.setImageViewResource(R.id.clipboard_copy, file ? R.drawable.ic_clipboard_file : R.drawable.ic_clipboard_copy);
        views.setContentDescription(R.id.clipboard_copy, context.getString(file ? R.string.cloud_clipboard_file : R.string.cloud_clipboard_copy));
        views.setOnClickPendingIntent(R.id.clipboard_copy, file ? openApp : broadcast(context, CloudClipboard.COPY));
        views.setOnClickPendingIntent(R.id.clipboard_refresh, broadcast(context, CloudClipboard.REFRESH));
        context.getSharedPreferences("lume_clipboard_widget", Context.MODE_PRIVATE)
                .edit().putLong("expires_at", expires).apply();
        manager.updateAppWidget(provider, views);
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        PendingIntent expire = broadcast(context, EXPIRE);
        if (expires == 0) alarms.cancel(expire);
        else alarms.setAndAllowWhileIdle(AlarmManager.RTC, expires, expire);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        show(context, context.getString(R.string.cloud_clipboard_ready), null, 0);
        PendingResult result = goAsync();
        CloudClipboard.perform(context, CloudClipboard.REFRESH, null, false, result::finish);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (CloudClipboard.COPY.equals(action) || CloudClipboard.REFRESH.equals(action)) {
            PendingResult result = goAsync();
            CloudClipboard.perform(context, action, null, true, result::finish);
        } else if (EXPIRE.equals(action)) {
            expirePreview(context);
        } else {
            super.onReceive(context, intent);
        }
    }

    @Override
    public void onDisabled(Context context) {
        context.getSystemService(AlarmManager.class).cancel(broadcast(context, EXPIRE));
    }
}
