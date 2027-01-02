[Architecture](README.md) › Calendar

# Calendar

## Backend

### `calendar/`: reading and syncing

Tauri-free Calendar mode backend (the UI is `src/calendar/`; reads and writes). `service.rs` answers calendars, the events in a range (each with `canEdit`) and searches over them (`search_calendar_events`, every word in title, place, description or guests; past 500 matches, the oldest are left out first) from the cache and runs its own sync loop (60 s, 15 s while Calendar mode is in front), apart from mail sync; `sync.rs` syncs each calendar with its Calendar API `syncToken` (`singleEvents=false`; 410 Gone means a full re-sync); `recurrence.rs` expands repeating events locally (`rrule`) and is the one place that turns stored rows into what shows in a range (`instances_of`: a series' occurrences minus its changed or cancelled ones, any other row itself unless cancelled); `gmail/calendar.rs` is the API client.

### Access

Access is an incremental consent (`ClientChoice::Calendar`, `auth::CALENDAR_SCOPES`) asked only when the user opens the calendar; status changes emit `calendar:access`, cache changes `calendar:updated`.

### Writes

Writes go straight to the Calendar API, not the outbox, and reach the cache only after Google confirms: `writes.rs` (create, edit, delete, move, copy, with `If-Match` etags; a 412 refetches and fails with `conflict`), `repeating.rs` (edits and deletes of repeating events in three scopes: this, this and following, all), `rsvp.rs` (answers an invite, always `sendUpdates=all`; `respond_to_invite` serves Mail's invite card) and `edit.rs` (`EventEdit` validation and body building).

### Invitations

`ics.rs` parses the invitations emails carry (RFC 5545: METHOD, UID, SEQUENCE, `TZID` including Outlook's Windows names and unknown zones matched by their `VTIMEZONE`'s rules to an IANA one, else read through its offsets, all-day, RRULE, RECURRENCE-ID, guests' PARTSTAT, meeting links; fixtures from Google, Outlook and Apple in `calendar/fixtures/`), and `invite.rs` answers `message_invite`: the invitation with the live event from the cache by iCalUID (primary calendar only, the occurrence for a RECURRENCE-ID) and the resource to import when it isn't there.

### Video calls

`meeting.rs` is the one video-call detector (Google Meet, Zoom, Microsoft Teams, Webex, FaceTime, …): an event's conference (`conferenceData`, `hangoutLink`) whatever the provider, else the first join link in its location, then its description (Safe Links and Google redirects unwrapped; a provider's other links, like Zoom's local numbers, don't count); events carry it as `meeting`, invitations and reminders use it too, and `open_meeting_link` opens it. `MailService::invite_text` reads the message's `text/calendar` part (else its `.ics` file) from the attachment cache or Gmail. `sendUpdates` defaults to `none`.

### Calendar colours

`colors.rs` recolours a calendar for the account (`calendarList.patch` with `colorRgbFormat`, so every device shows it), then caches Google's answer; it needs its own incremental consent (`ClientChoice::CalendarColors`, `auth::CALENDAR_LIST_SCOPES`: `calendar.calendarlist`), `missing_scope` until allowed (the sidebar's palette button, `src/calendar/CalendarColor.tsx`, asks for it and saves the colour after).

### Availability

`availability.rs` answers the editor's planner live, never cached: one `freeBusy.query` for the account (`primary`) and each guest, per person busy intervals or `unknown` with Google's reason; it needs its own incremental consent (`ClientChoice::Availability`, `auth::FREEBUSY_SCOPES`: `calendar.events.freebusy`, since `freeBusy` doesn't accept `calendar.events`), `missing_scope` until allowed. It also holds the cached-calendar rules the assistants' `find_free_time` uses (`busy`: timed, not declined or marked free, merged; `free_slots`: inside working hours per day), apart from the planner's own. Commands wrap in `user_action`.

### Reminders

`reminders.rs` fires each shown event's notification reminders (its own, else the calendar's defaults; all-day events only their own) as desktop notifications: planned from the cache 24 h ahead, re-planned on `calendar:updated`/`calendar:access` and before each fires, a reminder up to 5 min late still fires once (sleep, late launch), what fired is kept in `calendar_reminders_fired`; declined events, hidden calendars, Settings › Notifications (Event reminders switch, schedule) and OS permission skip it (a setting that can't be read doesn't: a missed event is worse than an unwanted alert). `desktop.rs` shows it (`NotifyTarget::Event`); a click opens Calendar mode on the event's day with its popover, and an event with a video call gets a Join button (D-Bus action, `UNNotificationAction`, toast button) that opens the call.

### Event templates (storage)

`templates.rs` keeps event templates in SQLite (`event_templates`): save (a taken name, ignoring case, is `exists` unless replacing), rename, delete and list, local only, behind the `event_templates` commands

### `weather.rs`

Calendar weather, off until Settings › Calendar turns it on: daily and hourly forecasts (16 days, kept an hour) and town search from Open-Meteo (free, no key, CC BY 4.0) through `http.rs`, and the town an event's location names (its address parts searched last first, an exact name match scored by the region and country it mentions). Only a place name or coordinates leave the computer. The UI is `src/weather/`

## Window

### Calendar mode

Calendar mode (`src/calendar/`) replaces the mail panes when `calendarStore.mode` is `calendar` (Mail | Calendar switch in the sidebar footer, `mod+1`/`mod+2`). Dates are `YYYY-MM-DD` strings and times UTC ms shown in the first account's Google Calendar time zone (`dates.ts`); `layout.ts` places events (overlap columns, all-day band, month cells with "+N more"). In Calendar mode the conversation commands aren't registered and mailbox commands lose their keys, so `d`/`w`/`m`/`t`/`j`/`k`/`g` are free for the calendar.

### Creating and editing

Editing follows the website: click or drag empty hours/days for the quick-create popover (`QuickCreate.tsx`); `c` and Create open quick add (`QuickAdd.tsx`), where a sentence like "Lunch with Sam Friday at noon at Joe's /work" becomes the event, highlighted as it's read (`sentence.ts`: chrono-node and rules, no AI; time, repeat, length, place after "at", people after "with" offered from contacts and invited only when picked, `/calendar`, and "todo …" for a Google Task), with Undo on the toast; More options or `e` for the editor dialog (`EventEditor.tsx`, its model and the only-what-changed `EventEdit` in `eventForm.ts`; for a timed event with guests, Check availability opens `AvailabilityPlanner.tsx`: you and each guest as busy rows across 7:00–21:00 of a day, click or arrow keys to move the event, and Next available time, the first slot within 9:00–17:00 Mon–Fri over 14 days where everyone whose availability is known is free; the constants and the slot search live in `availability.ts`), drag to move or the bottom edge to resize (`drag.ts`, targets marked `data-cal-drop`), Delete/Backspace, Duplicate, Save as template… and Copy to from the popover, `/` to search (`CalendarSearch.tsx`).

### Event templates

Event templates (`templates.ts`, `templatesStore.ts`; kept by Rust's `calendar/templates.rs`, never sent to Google) hold an event's details but not its time or repeat: Save as template… names them (`SaveTemplate.tsx`), a quick add sentence starting with a template's name starts from it (the `template` span; the rest of the sentence still sets the time, place, people and `/calendar`) and the templates show as buttons under the field, the palette has "New event from template: …" per template (`calendar.template:<id>`, counted in usage stats only as `calendar.template`), and Settings › Calendar renames and deletes them (`TemplateSettings.tsx`).

### Guests' answers, calls and conflicts

Guests' answers (the Yes/Maybe/No options and the "2 yes, 1 maybe" tally) are `rsvp.ts`, shared by the popover and the invite card. Events with a video call show a camera before their title, and the popover a Join button for any provider (`meeting.ts`; `shift+j`, `calendar.join`). `actions.ts` asks the repeating-event and send-to-guests questions (`EditPrompt.tsx`), writes, and on `conflict` reloads; only events with `canEdit` show edit affordances.

### Time zones

Other time zones (up to two, Settings › Calendar, `zoneSettings.ts`, localStorage; names and offsets in `zones.ts`): Day and Week give each its own column of hour labels left of the calendar's (`gutterTimes`, :30/:45 where the zone is off the hour; `--cal-zone-columns` widens `--cal-gutter`), and the popover gives a timed event's time in each, plus its own zone when that keeps another clock. Typing a time in the command palette ("3pm PT in Athens", "15:00 London to Tokyo", "noon in New York") answers in a first row that Enter copies (`zoneConvert.ts`: chrono-node, IANA city names and a few abbreviations; `convertCommand.ts`). When the computer's zone keeps another clock than the calendar's, `TravelNote.tsx` says so at the foot of the sidebar, offers to add the computer's zone, and stays dismissed for that zone pair; the Google Calendar zone itself is never changed. The preview's calendar zone is `?calendarZone=`.

### Calendar sets

Calendar sets (`src/calendar/sets/`): saved groups of shown calendars and task lists across accounts ("Work", "Personal"), kept in localStorage (`pheeme.calendar-sets`) and listed in the sidebar's Sets section, where a click, the palette's "Show set: …" (`calendar.set.N`) or the keys 1 to 9 apply one through the stores' batched `setHiddenMany`/`setListsHidden` (so the grid and event reminders follow); `sets.ts` holds the rules: a set changes only the calendars and lists it was saved with, so ones added since are left alone and ones from a removed account are skipped, and the set matching what's shown is marked. Naming one (new or rename) turns its row into the field in place.

### Meet with

Meet with (`src/calendar/meetWith/`) is a section of the calendar sidebar: pick up to four people from contacts (`MeetWithSection.tsx`, compose's `RecipientField`) and the editor planner's `calendar_availability` query (free/busy only, never their events) for the days on screen, on the account chosen there (else where new events go), is asked by `useMeetWithSync` (mounted by `CalendarScreen`, again every 5 min) and kept in memory only (`meetWithStore.ts`; who you looked up is never saved). Day and Week shade where anyone is busy and draw a lane per person, in their colour, along each day's free right edge (`MeetWithOverlay.tsx`; it takes no clicks). While anyone is picked, a new event from the grid (`startDraft`) has them as guests on that account and the quick-create popover says who is busy then (`clashNote`); Find a time opens the first free half hour in working hours over 14 days (`availability.ts`'s search). Someone whose calendar isn't shared shows "Not shared" and shades nothing; a missing free/busy consent puts Allow in the section's status line. The section keeps its size in every state (room for four people, a two-line status slot).

### Weather

Weather (`src/weather/`, off by default): Settings › Calendar holds the switch, the home location (typed, or found from the calendar's time zone) and °F/°C (`weatherSettings.ts`, localStorage). The weather is drawn by `WeatherArt.tsx`: an SVG scene per kind, clouds as clusters of shaded spheres laid out from a seed (the day, so each day's sky differs but redraws the same), a glowing sun, rain and snow as particles (more the heavier it falls), a flickering bolt. With Settings › Calendar › Animate weather on (or the pause/play button on the popover's forecast), it moves in the popover and on the day or month week pointed at; off, or with reduced motion, it holds still. `DayWeather` puts the home forecast in each day's header (a fixed slot from the first frame; high and low, the high alone, or the icon as the day narrows) and a month cell's date row; `EventWeather` adds a card with the forecast for an event's place to its popover (the same box loading, loaded or not found) when its location could name a town and its day is in the forecast. In Day and Week, the hourly forecast (the same request, Rust turning each hour into a UTC instant) is drawn in the hours themselves: `hourly.ts` turns it into runs per day in the calendar's zone (sun in daylight, rain, snow, storm, fog; cloudy hours draw nothing), `HourWeather.tsx` puts one faded band per run behind the events, each seen through a window pane (`pane/`: one seeded scene per kind that `Pane.tsx` draws on a canvas: rain as beads of water, drops hitting and drips running down; a storm's lightning; snow falling outside with crystals on the glass; fog as misted glass with mist drifting behind; sun as slanting light and dust), and the header's tooltip says them in words. The bands are still pictures; `motion.ts` plays a day's for 8 s when the grid shows new days or the pointer moves into it (then each scene winds down by itself: drips come to rest, snow and mist slow to a stop), never with Animate weather off, reduced motion or the window in the background, so a calendar at rest runs no animation.

### Calendar inside Mail

Calendar inside Mail: a message with a `text/calendar` part or `.ics` file (`src/mail/invitePart.ts`, from its attachment list, so the card holds its place from the first frame) gets the invite card at the top of the conversation (`InviteCard.tsx`): what, when, where (Join for a meeting link), organizer and guests' answers, Yes / Maybe / No and More options (a note; "only this event" for a series), and a mini day view of the hours around it from every shown calendar with clashes named (an all-day invitation names what else is on that day) (`invite.ts` holds the rules: the live event over the email's, the cancelled/moved/updated notice, clashes). It answers on the calendar's copy when cached, else by UID through `respond_to_calendar_invite`; an account without calendar access sees the invitation and an Allow button. **Open … in Calendar** and **Create event from email** (`mailActions.ts`; toolbar, More actions, palette, `shift+e`) switch to Calendar mode on that day with the email pinned in a left column (`PinnedEmail.tsx`: the card, the start of the text, Unpin, Back to Mail). Create event fills the event editor from the latest email that isn't a draft (`fromEmail.ts`): the subject without `Re:`/`Fwd:`, the thread's people but you (any of your send-as addresses), the start of the email's new text (the quoted thread and signature left out) and a labelled link back to Gmail, and the first time `chrono-node` finds in the subject and new text (then the quoted thread, minus its "On … wrote:" lines and a forward's From/Date/To headers) (relative to when it was sent; a date alone is all-day), else the next half hour, on the receiving account's calendar. The unnamed `text/calendar` part isn't listed as an attachment. Clicking an `.ics` file (or the card's Add to calendar, for a file that isn't an invitation you're a guest of) opens **Add to Google Calendar** (`AddFromFile.tsx`, rules in `calendarFile.ts`): every event in the file (Rust's `calendar/file.rs`, `ics::parse_all`), ticked, on a calendar you pick, added as plain copies through `events.import` (no organizer or guests, nobody emailed); a single invitation you're a guest of is accepted instead, and events already on a calendar (same iCalUID) show where.
