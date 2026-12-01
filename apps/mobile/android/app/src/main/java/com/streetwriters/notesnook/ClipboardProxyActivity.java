package com.streetwriters.notesnook;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.widget.Toast;

/** The foreground window supplies the focus Android requires for reading clipboard text. */
public class ClipboardProxyActivity extends Activity {
    static final String CHOOSE = "clipboard.CHOOSE";
    private String pending;
    private boolean started;

    static Intent intent(Context context, String action) {
        return new Intent(context, ClipboardProxyActivity.class).setAction(action)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_MULTIPLE_TASK);
    }

    static PendingIntent pendingIntent(Context context, String action) {
        return PendingIntent.getActivity(context, 0, intent(context, action), PendingIntent.FLAG_IMMUTABLE);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null && state.getBoolean("started")) {
            finish();
            return;
        }
        pending = getIntent().getAction();
        if (CHOOSE.equals(pending)) {
            pending = null;
            new AlertDialog.Builder(this)
                    .setTitle(R.string.cloud_clipboard)
                    .setItems(new String[]{"推送本机文本", "复制云端文本"}, (dialog, which) ->
                            pending = which == 0 ? CloudClipboard.PUSH : CloudClipboard.COPY)
                    .setOnDismissListener(dialog -> {
                        if (pending == null) finish();
                        else getWindow().getDecorView().post(this::startWhenFocused);
                    }).show();
        }
    }

    @Override
    public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) startWhenFocused();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putBoolean("started", started);
    }

    private void startWhenFocused() {
        if (!hasWindowFocus() || isFinishing() || started || pending == null) return;
        started = true;
        String local = null;
        if (CloudClipboard.PUSH.equals(pending)) {
            try {
                ClipData clip = getSystemService(ClipboardManager.class).getPrimaryClip();
                if (clip != null && clip.getItemCount() > 0) {
                    ClipData.Item item = clip.getItemAt(0);
                    if (item.getText() != null) local = item.getText().toString();
                    else if (item.getUri() != null && ("http".equalsIgnoreCase(item.getUri().getScheme())
                            || "https".equalsIgnoreCase(item.getUri().getScheme()))) local = item.getUri().toString();
                }
            } catch (RuntimeException e) {
                Toast.makeText(this, "系统暂不允许读取剪贴板", Toast.LENGTH_SHORT).show();
                finish();
                return;
            }
        }
        CloudClipboard.perform(this, pending, local, true, this::finish);
    }
}
