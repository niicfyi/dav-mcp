import { describe, test, expect, beforeEach, jest } from '@jest/globals';

// Two halves of the same defect. A server replies with hrefs percent-encoded
// ("%40" for "@"); the client matches responses to requested URLs by string
// compare; an unmatched response yields a placeholder object with no data.
// update_event would then "update" the placeholder and report success while
// writing nothing. The guard makes that loud, and safe filenames keep new
// objects out of the broken compare entirely.
const CALENDAR_URL = 'https://dav.example.com/calendars/user/work/';
const EVENT_URL = `${CALENDAR_URL}event-123%40tsdav-mcp.ics`;

const createCalendarObject = jest.fn(async () => ({ url: EVENT_URL, etag: '"1"' }));
const updateCalendarObject = jest.fn(async () => ({ etag: '"2"' }));

// what fetchCalendarObjects hands back; each test sets it
let fetchedObjects = [];

jest.unstable_mockModule('../src/tsdav-client.js', () => ({
  tsdavManager: {
    getCalDavClient: () => ({
      fetchCalendars: async () => [{ url: CALENDAR_URL, displayName: 'Work' }],
      createCalendarObject,
      fetchCalendarObjects: async () => fetchedObjects,
      updateCalendarObject,
    }),
  },
}));

const { createEvent } = await import('../src/tools/calendar/create-event.js');
const { updateEventFields } = await import('../src/tools/calendar/update-event-fields.js');
const { safeFilename } = await import('../src/tools/shared/helpers.js');
const { assertFieldsPresent } = await import('../src/tools/shared/field-integrity.js');

const eventData = (...lines) => [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//test//EN',
  'BEGIN:VEVENT',
  'UID:event-123@tsdav-mcp',
  'DTSTAMP:20260101T000000Z',
  'DTSTART:20260525T100000Z',
  'DTEND:20260525T110000Z',
  'SUMMARY:Sprint review',
  ...lines,
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

beforeEach(() => {
  createCalendarObject.mockClear();
  updateCalendarObject.mockClear();
  fetchedObjects = [];
});

describe('new objects get filenames that survive href round-trips', () => {
  test('safeFilename keeps unreserved characters and replaces the rest', () => {
    expect(safeFilename('event-123@tsdav-mcp', 'ics')).toBe('event-123-tsdav-mcp.ics');
    expect(safeFilename('plain-name', 'vcf')).toBe('plain-name.vcf');
  });

  test('create_event names the file without the UID\'s "@"', async () => {
    await createEvent.handler({
      calendar_url: CALENDAR_URL,
      summary: 'Standup',
      start_date: '2026-05-25T10:00:00Z',
      end_date: '2026-05-25T11:00:00Z',
    });

    const { filename, iCalString } = createCalendarObject.mock.calls[0][0];
    expect(filename).not.toContain('@');
    expect(filename).toMatch(/^event-\d+-tsdav-mcp\.ics$/);
    // the UID itself keeps its form — only the filename changes
    expect(iCalString).toMatch(/UID:event-\d+@tsdav-mcp/);
  });
});

describe('update_event refuses a fetch that came back empty', () => {
  test('a placeholder object without data is a loud error, not a no-op', async () => {
    fetchedObjects = [{}];

    await expect(updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      fields: { RRULE: 'FREQ=DAILY;COUNT=3' },
    })).rejects.toThrow(/returned no data/);

    expect(updateCalendarObject).not.toHaveBeenCalled();
  });

  test('an object with data still updates', async () => {
    fetchedObjects = [{ url: EVENT_URL, etag: '"1"', data: eventData() }];

    await expect(updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      fields: { SUMMARY: 'Renamed' },
    })).resolves.toBeDefined();

    expect(updateCalendarObject).toHaveBeenCalledTimes(1);
    expect(updateCalendarObject.mock.calls[0][0].calendarObject.data).toContain('SUMMARY:Renamed');
  });
});

describe('fields.RRULE goes through a typed recurrence value', () => {
  test('the rule serializes as a rule, not as iterated characters', async () => {
    fetchedObjects = [{ url: EVENT_URL, etag: '"1"', data: eventData() }];

    await updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      fields: { RRULE: 'FREQ=DAILY;COUNT=2' },
    });

    const data = updateCalendarObject.mock.calls[0][0].calendarObject.data;
    expect(data).toContain('RRULE:FREQ=DAILY;COUNT=2');
    // the string path serialized a RECUR as "RRULE:0=F;1=R;..."
    expect(data).not.toMatch(/RRULE:0=/);
  });

  test('a new rule replaces the stored one, exactly once', async () => {
    fetchedObjects = [{
      url: EVENT_URL,
      etag: '"1"',
      data: eventData('RRULE:FREQ=WEEKLY;COUNT=9'),
    }];

    await updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      fields: { RRULE: 'FREQ=DAILY;COUNT=2' },
    });

    const data = updateCalendarObject.mock.calls[0][0].calendarObject.data;
    expect(data).not.toContain('WEEKLY');
    expect(data.match(/RRULE/g)).toHaveLength(1);
  });

  test('lenient parsing does not smuggle in a rule without FREQ', async () => {
    fetchedObjects = [{ url: EVENT_URL, etag: '"1"', data: eventData() }];

    await expect(updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      fields: { RRULE: 'NOT A RULE' },
    })).rejects.toThrow(/FREQ is required/);

    expect(updateCalendarObject).not.toHaveBeenCalled();
  });

  test('an invalid frequency is rejected loudly', async () => {
    fetchedObjects = [{ url: EVENT_URL, etag: '"1"', data: eventData() }];

    await expect(updateEventFields.handler({
      event_url: EVENT_URL,
      event_etag: '"1"',
      fields: { RRULE: 'FREQ=BOGUS' },
    })).rejects.toThrow(/Invalid RRULE/);

    expect(updateCalendarObject).not.toHaveBeenCalled();
  });
});

describe('assertFieldsPresent is the last gate before the PUT', () => {
  test('a present field passes', () => {
    expect(() => assertFieldsPresent(eventData(), ['SUMMARY'])).not.toThrow();
  });

  test('a dropped field throws instead of shipping', () => {
    expect(() => assertFieldsPresent(eventData(), ['RRULE']))
      .toThrow(/RRULE did not survive serialization/);
  });

  test('no requested fields means nothing to assert', () => {
    expect(() => assertFieldsPresent('not even ical', [])).not.toThrow();
  });
});
