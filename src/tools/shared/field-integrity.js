import ICAL from 'ical.js';

/**
 * Assert that every requested field is present in the serialized object
 * about to be sent.
 *
 * The field writers report success from their own bookkeeping, not from what
 * actually serialized, and two silent failures have shipped through that
 * gap. Presence is the cheap invariant that catches an outright drop; a
 * value mangled but present is the underlying writer's type handling, which
 * this check cannot see.
 *
 * @param {string} iCalString - the serialized object about to be sent
 * @param {string[]} fieldNames - requested property names, any case
 */
export function assertFieldsPresent(iCalString, fieldNames) {
  if (fieldNames.length === 0) return;

  let component;
  try {
    component = new ICAL.Component(ICAL.parse(iCalString));
  } catch (error) {
    throw new Error(`The updated object does not parse: ${error.message}`);
  }

  const inner = component.name === 'vcalendar'
    ? component.getFirstSubcomponent('vevent')
      || component.getFirstSubcomponent('vtodo')
      || component.getFirstSubcomponent('vjournal')
    : component;

  if (!inner) {
    throw new Error('The updated object lost its inner component; nothing was sent');
  }

  for (const name of fieldNames) {
    if (!inner.getFirstProperty(name.toLowerCase())) {
      throw new Error(
        `Field ${name} did not survive serialization; nothing was sent to the server`
      );
    }
  }
}
