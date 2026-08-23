import ICAL from 'ical.js';
import { wallTimeParts, assertTimeZone } from './helpers.js';

/**
 * Rewrite DTSTART/DTEND on an existing calendar object.
 *
 * This cannot go through the flat fields -> updateFields interface the rest of
 * update_event uses. updateFields calls updatePropertyWithValue(name, value),
 * which keys on the property NAME: a key of "DTSTART;VALUE=DATE" does not
 * replace the existing DTSTART, it appends a second one. RFC 5545 3.6.1 says
 * DTSTART MUST NOT occur twice, and on re-parse the first value wins — so the
 * conversion would silently do nothing while corrupting the object.
 *
 * Removing the property and building a fresh one is what makes the two
 * directions symmetric, and it is why no stale parameter can survive:
 *
 *  - all-day -> timed keeps no VALUE=DATE, which would otherwise re-parse as a
 *    date and discard the requested time
 *  - timed with a TZID -> UTC keeps no TZID, which RFC 5545 3.2.19 forbids on
 *    a UTC value
 *
 * @param {string} iCalString - the current calendar object
 * @param {Object} dates
 * @param {string} dates.startDate - YYYY-MM-DD when allDay, else ISO 8601
 * @param {string} dates.endDate - same form as startDate; exclusive when allDay
 * @param {boolean} dates.allDay - emit DATE values rather than DATE-TIME
 * @param {string} [dates.timezone] - IANA name; anchor the values to this zone
 *   (DTSTART;TZID=...) instead of converting to UTC. A naive datetime is read
 *   as wall time in this zone.
 * @returns {string} the rewritten calendar object
 */
export function setEventDates(iCalString, { startDate, endDate, allDay, timezone }) {
  if (timezone) assertTimeZone(timezone);
  let component;
  try {
    component = new ICAL.Component(ICAL.parse(iCalString));
  } catch (error) {
    throw new Error(`Failed to parse iCal data: ${error.message}`);
  }

  const vevent = component.name === 'vcalendar'
    ? component.getFirstSubcomponent('vevent')
    : component;

  if (!vevent || vevent.name !== 'vevent') {
    throw new Error('No VEVENT found in the calendar object');
  }

  setDateProperty(vevent, 'dtstart', toICalTime(startDate, allDay, timezone), timezone);
  setDateProperty(vevent, 'dtend', toICalTime(endDate, allDay, timezone), timezone);

  // RFC 5545 3.6.1: "'dtend' and 'duration' MUST NOT occur in the same
  // 'eventprop'". An event stored as DTSTART + DURATION has just been given an
  // explicit end, so the DURATION is both redundant and illegal here — and a
  // server is entitled to refuse the PUT.
  vevent.removeAllProperties('duration');

  return component.toString();
}

/**
 * Replace every occurrence of a date property with exactly one fresh property,
 * carrying only the parameters the new value implies.
 */
function setDateProperty(vevent, name, time, tzid) {
  vevent.removeAllProperties(name);
  const property = new ICAL.Property(name, vevent);
  // setValue on an ICAL.Time resets the property type, which is what writes
  // (or omits) the VALUE=DATE parameter
  property.setValue(time);
  // A zone-anchored value is a floating time plus an explicit TZID parameter:
  // ical.js serializes the floating value without Z, and RFC 5545 3.2.19
  // forbids TZID on a UTC value, so the two halves only compose this way
  if (tzid && !time.isDate) {
    property.setParameter('tzid', tzid);
  }
  vevent.addProperty(property);
}

function toICalTime(value, allDay, timezone) {
  if (allDay) {
    // fromDateString gives isDate = true, which is the whole point: no time,
    // no zone, and no host-timezone reinterpretation of the day
    return ICAL.Time.fromDateString(value);
  }
  if (timezone) {
    // Wall clock in the target zone, built as a floating time; the TZID
    // parameter added in setDateProperty is what anchors it
    return new ICAL.Time({ ...wallTimeParts(value, timezone), isDate: false });
  }
  // true = UTC. The instant is what the caller asked for; a naive datetime is
  // read in the host timezone, matching what create_event already does.
  return ICAL.Time.fromJSDate(new Date(value), true);
}
