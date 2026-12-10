package com.streetwriters.notesnook;

import android.content.Context;
import android.database.Cursor;
import android.provider.CalendarContract.Events;
import android.provider.CalendarContract.Reminders;
import androidx.test.platform.app.InstrumentationRegistry;
import com.facebook.react.bridge.JavaOnlyArray;
import com.facebook.react.bridge.JavaOnlyMap;
import com.facebook.react.bridge.PromiseImpl;
import com.facebook.react.bridge.BridgeReactContext;
import org.junit.Test;
import static org.junit.Assert.*;

public class LumeCalendarTest {
    @Test public void createsUpdatesDisablesAndRemovesAnOwnedEvent() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        LumeCalendar calendar = new LumeCalendar(new BridgeReactContext(context));
        String key = "test-" + System.nanoTime();
        double start = System.currentTimeMillis() + 7200000;
        JavaOnlyMap event = JavaOnlyMap.of("id", key, "title", "Calendar check", "notes", "Test",
            "start", start, "end", start + 1800000, "alarm", 15, "frequency", "", "days", new JavaOnlyArray());
        JavaOnlyArray events = JavaOnlyArray.of(event);
        String owner = "instrumentation";
        sync(calendar, owner, events);
        sync(calendar, owner, events);
        long id = find(context, key, start);
        assertAlarm(context, id, 15);
        event.putDouble("start", start + 60000);
        event.putDouble("end", start + 1860000);
        event.putInt("alarm", -1);
        sync(calendar, owner, events);
        assertEquals(id, find(context, key, start + 60000));
        assertAlarm(context, id, -1);
        sync(calendar, owner, new JavaOnlyArray());
        assertEquals(-1, find(context, key, 0));
    }

    private void sync(LumeCalendar module, String owner, JavaOnlyArray events) {
        boolean[] ok = {false};
        module.reconcile(owner, events, new PromiseImpl(args -> ok[0] = true,
            args -> fail(java.util.Arrays.toString(args))));
        assertTrue(ok[0]);
    }

    private long find(Context context, String key, double time) {
        try (Cursor c = context.getContentResolver().query(Events.CONTENT_URI,
            new String[]{Events._ID, Events.DTSTART}, Events.CUSTOM_APP_URI + "=? AND " + Events.DELETED + "=0",
            new String[]{"lume://reminder/" + key}, null)) {
            if (!c.moveToFirst()) return -1;
            assertEquals(1, c.getCount());
            assertEquals((long)time, c.getLong(1));
            return c.getLong(0);
        }
    }

    private void assertAlarm(Context context, long id, int minutes) {
        try (Cursor c = context.getContentResolver().query(Reminders.CONTENT_URI,
            new String[]{Reminders.MINUTES, Reminders.METHOD}, Reminders.EVENT_ID + "=?",
            new String[]{String.valueOf(id)}, null)) {
            assertEquals(minutes < 0 ? 0 : 1, c.getCount());
            if (minutes >= 0) {
                assertTrue(c.moveToFirst());
                assertEquals(minutes, c.getInt(0));
                assertEquals(Reminders.METHOD_ALERT, c.getInt(1));
            }
        }
    }
}
