package com.streetwriters.notesnook

import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Reminders
import com.facebook.react.bridge.*
import java.util.TimeZone

class LumeCalendar(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = "LumeCalendar"
    private val resolver get() = context.contentResolver

    private fun calendarId(owner: String, create: Boolean): Long? {
        val name = "Lume-" + owner
        resolver.query(Calendars.CONTENT_URI, arrayOf(Calendars._ID),
            "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=? AND ${Calendars.NAME}=?",
            arrayOf(context.packageName, CalendarContract.ACCOUNT_TYPE_LOCAL, name), null)?.use {
            if (it.moveToFirst()) return it.getLong(0)
        }
        if (!create) return null
        val uri = Calendars.CONTENT_URI.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, context.packageName)
            .appendQueryParameter(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL).build()
        val values = ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, context.packageName)
            put(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            put(Calendars.NAME, name)
            put(Calendars.CALENDAR_DISPLAY_NAME, "Lume")
            put(Calendars.OWNER_ACCOUNT, context.packageName)
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.CALENDAR_COLOR, 0xff397867.toInt())
            put(Calendars.ALLOWED_REMINDERS, Reminders.METHOD_ALERT.toString())
            put(Calendars.VISIBLE, 1)
            put(Calendars.SYNC_EVENTS, 1)
        }
        return ContentUris.parseId(checkNotNull(resolver.insert(uri, values)))
    }

    private fun rule(event: ReadableMap): String? {
        val days = event.getArray("days")!!.toArrayList().map { (it as Number).toInt() }
        return when (event.getString("frequency")) {
            "day" -> "FREQ=DAILY"
            "week" -> "FREQ=WEEKLY;BYDAY=" + days.joinToString(",") { arrayOf("SU","MO","TU","WE","TH","FR","SA")[it] }
            "month" -> "FREQ=MONTHLY;BYMONTHDAY=" + (1..days.last()).joinToString(",") +
                ";BYSETPOS=" + (days.dropLast(1) + -1).joinToString(",")
            "year" -> "FREQ=YEARLY"
            else -> null
        }
    }

    @ReactMethod
    fun reconcile(owner: String, events: ReadableArray, promise: Promise) {
        try {
            val calendar = calendarId(owner, events.size() > 0)
            if (calendar != null) updateEvents(calendar, events)
            promise.resolve(null)
        } catch (e: Exception) { promise.reject("calendar_write", e) }
    }

    private fun matches(id: Long, values: ContentValues, alarm: Int): Boolean {
        val columns = values.keySet().toTypedArray()
        val same = resolver.query(ContentUris.withAppendedId(Events.CONTENT_URI, id), columns, null, null, null)?.use { c ->
            c.moveToFirst() && columns.indices.all { c.getString(it) == values.getAsString(columns[it]) }
        } ?: false
        if (!same) return false
        return resolver.query(Reminders.CONTENT_URI, arrayOf(Reminders.MINUTES, Reminders.METHOD),
            "${Reminders.EVENT_ID}=?", arrayOf(id.toString()), null)?.use { c ->
            if (alarm < 0) c.count == 0 else c.count == 1 && c.moveToFirst() &&
                c.getInt(0) == alarm && c.getInt(1) == Reminders.METHOD_ALERT
        } ?: false
    }

    private fun updateEvents(calendar: Long, events: ReadableArray) {
        val known = mutableMapOf<String, Long>()
        checkNotNull(resolver.query(Events.CONTENT_URI, arrayOf(Events.CUSTOM_APP_URI, Events._ID),
            "${Events.CALENDAR_ID}=? AND ${Events.CUSTOM_APP_PACKAGE}=? AND ${Events.DELETED}=0",
            arrayOf(calendar.toString(), context.packageName), null)).use { c ->
            while (c.moveToNext()) known[c.getString(0)] = c.getLong(1)
        }
        for (index in 0 until events.size()) {
            val event = events.getMap(index)!!
            val key = "lume://reminder/" + Uri.encode(event.getString("id"))
            val id = known.remove(key)
            val start = event.getDouble("start").toLong()
            val end = event.getDouble("end").toLong()
            val alarm = event.getInt("alarm")
            val recurrence = rule(event)
            val values = ContentValues().apply {
                put(Events.CALENDAR_ID, calendar)
                put(Events.CUSTOM_APP_PACKAGE, context.packageName)
                put(Events.CUSTOM_APP_URI, key)
                put(Events.TITLE, event.getString("title"))
                put(Events.DESCRIPTION, event.getString("notes"))
                put(Events.DTSTART, start)
                put(Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
                put(Events.RRULE, recurrence)
                put(Events.HAS_ALARM, if (alarm >= 0) 1 else 0)
                if (recurrence == null) { put(Events.DTEND, end); putNull(Events.DURATION) }
                else { putNull(Events.DTEND); put(Events.DURATION, "PT" + (end-start)/1000 + "S") }
            }
            if (id != null && matches(id, values, alarm)) continue
            val ops = ArrayList<ContentProviderOperation>()
            if (id == null) ops.add(ContentProviderOperation.newInsert(Events.CONTENT_URI).withValues(values).build())
            else {
                ops.add(ContentProviderOperation.newUpdate(ContentUris.withAppendedId(Events.CONTENT_URI, id)).withValues(values).build())
                ops.add(ContentProviderOperation.newDelete(Reminders.CONTENT_URI)
                    .withSelection("${Reminders.EVENT_ID}=?", arrayOf(id.toString())).build())
            }
            if (alarm >= 0) {
                val insert = ContentProviderOperation.newInsert(Reminders.CONTENT_URI)
                    .withValue(Reminders.MINUTES, alarm).withValue(Reminders.METHOD, Reminders.METHOD_ALERT)
                if (id == null) insert.withValueBackReference(Reminders.EVENT_ID, 0) else insert.withValue(Reminders.EVENT_ID, id)
                ops.add(insert.build())
            }
            resolver.applyBatch(CalendarContract.AUTHORITY, ops)
        }
        for (id in known.values) resolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, id), null, null)
    }
}
