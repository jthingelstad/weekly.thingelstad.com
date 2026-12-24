// The break the site is in now, or the last one (Jamie, 2026-12-24). Until `ends`, midnight Central
// on the day of the first issue back, the home page and /subscribed/ say when issues return. The
// pages compare it with the reader's clock (partials/winter-break.njk), so both go back to their
// usual words by themselves, with no deploy.
const ends = '2027-01-16T00:00:00-06:00';

module.exports = {
  ends,
  returns: new Date(ends).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/Chicago' }),
};
