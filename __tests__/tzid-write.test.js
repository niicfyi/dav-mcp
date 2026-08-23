import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import ICAL from 'ical.js';

// The timezone parameter turns the UTC-only write path into RFC 5545 3.3.5
// form #3 (local time + TZID reference), which is what keeps a recurring
// event at the same wall-clock hour across DST changes. These tests assert
// the emitted bytes the same way all-day-events.test.js does: real handlers,
// stubbed DAV client.
const CALENDAR_URL = 'https://dav.example.com/calendars/user/work/';
const EVENT_URL = `${CALENDAR_URL}event.ics`;

const createCalendarObject = jest.fn(async () => ({ url: EVENT_URL, etag: '"1"' }));
const updateCalendarObject = jest.fn(async () => ({ etag: '"2"' }));

let storedEvent = '';

jest.unstable_mockModule('../src/tsdav-client.js', () => ({
  tsdavManager: {
    getCalDavClient: () => ({
      fetchCalendars: async () => [{ url: CALENDAR_URL, displayName: 'Work' }],
      createCalendarObject,
      fetchCalendarObjects: async () => [{ url: EVENT_URL, etag: '"1"', data: storedEvent }],
      updateCalendarObject,
    }),
  },
}));

const { createEvent } = await import('../src/tools/calendar/create-event.js');
const { updateEventFields } = await import('../src/tools/calendar/update-event-fields.js');

const ical = (...lines) => [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//test//EN',
  'BEGIN:VEVENT',
  'UID:event-1@test',
  'DTSTAMP:20260101T000000Z',
  'SUMMARY:Sprint review',
  ...lines,
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const UTC_EVENT = ical('DTSTART:20260525T100000Z', 'DTEND:20260525T110000Z');
const TZID_EVENT = ical(
  'DTSTART;TZID=Europe/Berlin:20260525T100000',
  'DTEND;TZID=Europe/Berlin:20260525T110000'
);

/** Re-parse an emitted document the way a CalDAV server or client would. */
const reparse = (document) => {
  const vevent = new ICAL.Component(ICAL.parse(document)).getFirstSubcomponent('vevent');
  return {
    vevent,
    event: new ICAL.Event(vevent),
    dtstartCount: vevent.getAllProperties('dtstart').length,
    dtendCount: vevent.getAllProperties('dtend').length,
    dtstart: vevent.getFirstProperty('dtstart'),
    dtend: vevent.getFirstProperty('dtend'),
  };
};

const emittedCreate = () => createCalendarObject.mock.calls[0][0].iCalString;
const emittedUpdate = () => updateCalendarObject.mock.calls[0][0].calendarObject.data;

beforeEach(() => {
  createCalendarObject.mockClear();
  updateCalendarObject.mockClear();
  storedEvent = UTC_EVENT;
});

describe('create_event anchors timed values to a requested timezone', () => {
  test('a naive datetime is taken verbatim as the wall clock of the zone', async () => {
    await createEvent.handler({
      calendar_url: CALENDAR_URL,
      summary: 'Standup',
      start_date: '2026-05-25T16:00:00',
      end_date: '2026-05-25T17:00:00',
      timezone: 'Europe/Paris',
    });

    const iCalString = emittedCreate();
    expect(iCalString).toContain('DTSTART;TZID=Europe/Paris:20260525T160000');
    expect(iCalString).toContain('DTEND;TZID=Europe/Paris:20260525T170000');
    // RFC 5545 3.2.19 forbids TZID on a UTC value, so no Z may survive
    expect(iCalString).not.toMatch(/DT(START|END)[^\r\n]*Z\r?\n/);

    const parsed = reparse(iCalString);
    expect(parsed.dtstartCount).toBe(1);
    expect(parsed.dtstart.getParameter('tzid')).toBe('Europe/Paris');
    expect(parsed.event.startDate.hour).toBe(16);
  });

  test('an absolute instant is projected onto the zone wall clock, DST-aware', async () => {
    // 15:00Z in November is 16:00 in Paris (UTC+1); 14:00Z in July is
    // 16:00 as well (UTC+2). Same wall clock, two offsets: the projection
    // has consulted the DST rules, not a fixed offset.
    await createEvent.handler({
      calendar_url: CALENDAR_URL,
      summary: 'Winter',
      start_date: '2026-11-20T15:00:00Z',
      end_date: '2026-11-20T16:00:00Z',
      timezone: 'Europe/Paris',
    });
    expect(emittedCreate()).toContain('DTSTART;TZID=Europe/Paris:20261120T160000');

    createCalendarObject.mockClear();
    await createEvent.handler({
      calendar_url: CALENDAR_URL,
      summary: 'Summer',
      start_date: '2026-07-20T14:00:00Z',
      end_date: '2026-07-20T15:00:00Z',
      timezone: 'Europe/Paris',
    });
    expect(emittedCreate()).toContain('DTSTART;TZID=Europe/Paris:20260720T160000');
  });

  test('without a timezone the UTC form is unchanged', async () => {
    await createEvent.handler({
      calendar_url: CALENDAR_URL,
      summary: 'Standup',
      start_date: '2026-05-25T10:00:00Z',
      end_date: '2026-05-25T11:00:00Z',
    });

    const iCalString = emittedCreate();
    expect(iCalString).toContain('DTSTART:20260525T100000Z');
    expect(iCalString).not.toContain('TZID');
  });
});

describe('create_event rejects a timezone it cannot apply', () => {
  const rejects = (args, message) =>
    expect(createEvent.handler({
      calendar_url: CALENDAR_URL,
      summary: 'X',
      ...args,
    })).rejects.toThrow(message);

  test('timezone on an all-day event', async () => {
    await rejects(
      { start_date: '2026-05-25', end_date: '2026-05-26', timezone: 'Europe/Paris' },
      /timed events/
    );
  });

  test('a name the runtime cannot resolve', async () => {
    await rejects(
      {
        start_date: '2026-05-25T16:00:00',
        end_date: '2026-05-25T17:00:00',
        timezone: 'Europe/Metropolis',
      },
      /Unknown IANA timezone/
    );
    expect(createCalendarObject).not.toHaveBeenCalled();
  });
});

describe('update_event anchors rewritten dates to a requested timezone', () => {
  test('a UTC event becomes zone-anchored, with exactly one DTSTART', async () => {
    storedEvent = UTC_EVENT;

    await updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      start_date: '2026-05-25T16:30:00',
      end_date: '2026-05-25T17:30:00',
      timezone: 'Europe/Paris',
    });

    const data = emittedUpdate();
    expect(data).toContain('DTSTART;TZID=Europe/Paris:20260525T163000');
    expect(data).toContain('DTEND;TZID=Europe/Paris:20260525T173000');

    const parsed = reparse(data);
    expect(parsed.dtstartCount).toBe(1);
    expect(parsed.dtendCount).toBe(1);
    expect(parsed.dtstart.getParameter('tzid')).toBe('Europe/Paris');
    expect(parsed.event.startDate.isDate).toBe(false);
    expect(parsed.event.startDate.hour).toBe(16);
    expect(parsed.event.startDate.minute).toBe(30);
  });

  test('a new zone replaces the stored one rather than stacking', async () => {
    storedEvent = TZID_EVENT;

    await updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      start_date: '2026-05-25T09:00:00',
      end_date: '2026-05-25T10:00:00',
      timezone: 'Europe/Paris',
    });

    const data = emittedUpdate();
    expect(data).not.toContain('Europe/Berlin');
    expect(data).toContain('DTSTART;TZID=Europe/Paris:20260525T090000');
    expect(reparse(data).dtstartCount).toBe(1);
  });

  test('omitting the timezone still converts to UTC, the standing behavior', async () => {
    storedEvent = TZID_EVENT;

    await updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      start_date: '2026-05-25T10:00:00Z',
      end_date: '2026-05-25T11:00:00Z',
    });

    const data = emittedUpdate();
    expect(data).not.toContain('TZID');
    expect(data).toContain('DTSTART:20260525T100000Z');
  });
});

describe('update_event rejects a timezone it cannot apply', () => {
  const rejects = (args, message) =>
    expect(updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      ...args,
    })).rejects.toThrow(message);

  test('timezone with no dates to qualify', async () => {
    await rejects(
      { fields: { SUMMARY: 'Renamed' }, timezone: 'Europe/Paris' },
      /only accompanies start_date/
    );
  });

  test('timezone on an all-day rewrite', async () => {
    await rejects(
      { start_date: '2026-05-25', end_date: '2026-05-26', timezone: 'Europe/Paris' },
      /timed events/
    );
  });

  test('nothing is sent to the server when the timezone is refused', async () => {
    await rejects(
      {
        start_date: '2026-05-25T16:00:00',
        end_date: '2026-05-25T17:00:00',
        timezone: 'Europe/Metropolis',
      },
      /Unknown IANA timezone/
    );
    expect(updateCalendarObject).not.toHaveBeenCalled();
  });
});
