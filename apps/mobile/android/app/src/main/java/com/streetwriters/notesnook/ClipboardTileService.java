package com.streetwriters.notesnook;

import android.annotation.SuppressLint;
import android.os.Build;
import android.service.quicksettings.TileService;

public class ClipboardTileService extends TileService {
    @Override
    public void onClick() {
        super.onClick();
        if (isLocked()) unlockAndRun(this::openActions);
        else openActions();
    }

    @SuppressLint("StartActivityAndCollapseDeprecated")
    private void openActions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startActivityAndCollapse(ClipboardProxyActivity.pendingIntent(this, ClipboardProxyActivity.CHOOSE));
        } else {
            startActivityAndCollapse(ClipboardProxyActivity.intent(this, ClipboardProxyActivity.CHOOSE));
        }
    }
}
