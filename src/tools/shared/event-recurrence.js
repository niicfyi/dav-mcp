import ICAL from 'ical.js';

/**
 * Rewrite RRULE on an existing calendar object.
 *
 * This cannot go through the flat fields -> updateFields interface. That
 * path hands every value to updatePropertyWithValue as a string, and ical.js
 * serializes a RECUR property from a string by iterating its characters:
 * "RRULE:0=F;1=R;2=E;...". A server that sanitizes on write then strips the
 * garbage, and the update has silently done nothing. A typed ICAL.Recur
 * value is the only safe route.
 *
 * ICAL.Recur.fromString parses leniently: unrecognizable input yields a rule
 * with a null frequency rather than an error, and serializing that emits
 * "FREQ=null". RFC 5545 3.3.10 makes FREQ mandatory, so a parsed rule
 * without one is rejected here rather than written.
 *
 * @param {string} iCalString - the current calendar object
 * @param {string} rrule - the recurrence rule, e.g. "FREQ=DAILY;COUNT=3"
 * @returns {string} the rewritten calendar object
 */
export function setEventRecurrence(iCalString, rrule) {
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

  let recur;
  try {
    recur = ICAL.Recur.fromString(rrule);
  } catch (error) {
    throw new Error(`Invalid RRULE "${rrule}": ${error.message}`);
  }
  if (!recur.freq) {
    throw new Error(`Invalid RRULE "${rrule}": FREQ is required (RFC 5545 3.3.10)`);
  }

  // RFC 5545 3.6.1: RRULE SHOULD NOT occur more than once; exactly one
  // fresh property replaces whatever was there
  vevent.removeAllProperties('rrule');
  vevent.addPropertyWithValue('rrule', recur);

  return component.toString();
}
