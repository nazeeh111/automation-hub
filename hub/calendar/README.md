# Calendar

The page shows local events, optional Google calendars, imported ICS sources, and read-only n8n schedules. FullCalendar powers Month, Week, Day, and Agenda. The agenda rail follows the selected day and appears first on a narrow screen.

- **Create or edit:** use **New event**, **+ Add** on the selected day, or open an existing event. Clicking a timed slot starts a 30-minute draft; dragging across dates or times fills the start and end. Drag or resize an editable event to change its time. The same changes are available through the editor using the keyboard. Closing the editor returns focus to the opening control.
- **Search:** open **Search** and choose a date window of up to one year. It searches titles, locations and descriptions in available calendar data, and titles in the Hub schedule overlay. Selecting a result opens the event on its date.
- **Time zones:** open **Date & time zone** to change the display region or go to a date. Local timed events reject nonexistent local times and ask which offset to use when a wall time occurs twice. All-day events preserve their dates across display zones. Local recurrence keeps the time of day in the series' zone.
- **Repeat and exceptions:** local daily, weekly, monthly and yearly series support intervals and optional count or final date. Open an occurrence to edit or skip it, or choose **Edit entire series** for the rule and exception list. Restore skipped or edited occurrences from the series editor.
- **Reminders:** set an in-app reminder in the event editor. The Calendar shows reminders when due and remembers dismissal. The running Hub also records a deduplicated reminder signal without event details in the activity ledger.
- **ICS:** import an `.ics` file as a read-only source. **Sync ICS** replaces that source with a fresh export; the previous copy remains available if parsing fails. Source **Download** saves its original ICS. **Export ICS** saves local events, including recurrence rules, exceptions, and display alarms. The macOS app uses native file selection and download delegates.

## Google setup

Follow [the Google write integration contract](../google/CONTRACT.md#local-setup) to provision a private Desktop app OAuth client. First connect and sync to establish a baseline. A local event stays local unless Google is explicitly selected in the editor. Google moves and resizes require confirmation; any displayed conflict must be reviewed before the queued edit can proceed. Google series, guest events and other protected Google events remain read-only. Disconnection preserves the last local cache and queued work for the same account.

For a read-only Google snapshot, provision an offline Google OAuth refresh token scoped to `https://www.googleapis.com/auth/calendar.events.readonly` or `https://www.googleapis.com/auth/calendar.readonly`. Save the following fields in `$HUB_DATA_DIR/calendar/google-credentials.json` using a private editor and owner-only mode `0600`:

```json
{
  "client_id": "DESKTOP_CLIENT_ID",
  "client_secret": "DESKTOP_CLIENT_SECRET",
  "refresh_token": "READ_ONLY_REFRESH_TOKEN",
  "calendar_id": "primary"
}
```

Select **Refresh read-only snapshot** in **Calendar sources**. This reads a rolling window (past 180 and next 365 days) and retains the last complete snapshot on failure. An established two-way baseline is shown instead of duplicate Google snapshot events. OAuth credentials and provider errors are kept out of Calendar API results and activity logs.

## Integration and checks

- `hub/calendar/service.mjs` exports `calendarRoute({ method, path, body, directory, query })` and `startReminders({ directory, emit })`. The latter returns an async stop function. Calendar storage is under the supplied directory and uses an atomic snapshot; Google writes checkpoint the private outbox before sending.
- `hub/calendar/Calendar.jsx` exports `Calendar({ api, schedules })`. The versioned install list is in [dependencies.txt](dependencies.txt).
- From the project root, run `node --test checks/calendar.test.mjs`, then `npm run build` and `node checks/calendar-browser.mjs`. On macOS, `node checks/calendar-native.mjs` tests production Calendar content in a native WKWebView with fixture file selection and download delegates. It verifies the WebKit boundary and the file bytes; it does not automate clicking the macOS Open or Save panels themselves.
- Run `node checks/calendar-design.mjs` after building to reproduce the 1440, 768 and 390 px screenshots and the overlapping Week view. It checks the seven weekday columns against the inner calendar width and checks that the Week scroller opens at 8 a.m. Captures use fixture records only.
- Tests use isolated data directories and fixture accounts. They do not sign in to or update any live Google calendar.

| View | Before | After |
| --- | --- | --- |
| Desktop | [1440 px](../../checks/review-ui/calendar-desktop.png) | [1440 px](../../checks/calendar-design/after-1440.png) |
| Tablet | [768 px](../../checks/review-ui/calendar-768.png) | [768 px](../../checks/calendar-design/after-768.png) |
| Phone | [390 px](../../checks/review-ui/calendar-390.png) | [390 px](../../checks/calendar-design/after-390.png) |
| Overlapping events | | [Week](../../checks/calendar-design/after-week-1440.png) |

The Framed Sheet direction retains the Hub shell. The period and events now lead the view, with matching source marks in the grid and agenda. On phones, those marks leave the full month visible while the agenda above it shows complete event names and remains keyboard-operable.
