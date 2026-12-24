// The viewer-request CloudFront Function (cloudfront-js-2.0), kept as source here so the tests can run
// it with a stand-in for the key value store.
//
// Redirects are real 301s. Their map is the build's _redirects.json (every redirect page the build
// writes: the old Buttondown slugs, /thingy/ and /librarian/), copied into the distribution's key value
// store by each deploy, so a redirect page added to the build needs no infrastructure change. A
// redirect keeps the query string as the viewer sent it (?prompt= for Thingy, ?ref= anywhere).
//
// S3 behind Origin Access Control serves no directory indexes, so "/archive/351/" is rewritten to its
// index.html and "/archive/351" is sent to the slash form. A path whose last segment has a dot is a file
// and passes through, and so do the extensionless files the build writes (FILES, which a test keeps
// equal to the build).
//
// A path that starts with more than one slash is sent to its one-slash form first, so the slash
// redirect can never answer with a scheme-relative Location that leaves the site.
export const FILES = ['/rss'];

// Addresses feed readers guess for the feed, each answered with a 301 to /feed.xml (2026-12-24: about
// 1,170 requests a week were getting a 404 at these three). They are fixed, so they live here and not
// in the redirect store, whose keys are the build's redirect pages.
export const ALIASES = { '/rss.xml': '/feed.xml', '/feed': '/feed.xml', '/feed/': '/feed.xml' };

export const viewerRequestCode = `import cf from 'cloudfront';

const redirects = cf.kvs();
const files = ${JSON.stringify(Object.fromEntries(FILES.map((file) => [file, true])))};
const aliases = ${JSON.stringify(ALIASES)};

function search(querystring) {
  var parts = [];
  for (var name in querystring) {
    var item = querystring[name];
    var values = item.multiValue ? item.multiValue : [item];
    for (var i = 0; i < values.length; i++) parts.push(values[i].value === '' ? name : name + '=' + values[i].value);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function moved(location) {
  return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: location } } };
}

// The path with any run of leading slashes (or backslashes, which browsers read as slashes) cut to one.
function local(uri) {
  var i = 0;
  while (i < uri.length && (uri.charAt(i) === '/' || uri.charCodeAt(i) === 92)) i++;
  return '/' + uri.slice(i);
}

// A CORS preflight never reaches S3: behind origin access control it would answer 403, which the
// distribution turns into the 404 page, and a browser reads a 404 as "not allowed". The headers policy
// already promises every file to any origin for GET and HEAD, so this says the same thing up front.
function preflight() {
  return {
    statusCode: 204,
    statusDescription: 'No Content',
    headers: {
      'access-control-allow-origin': { value: '*' },
      'access-control-allow-methods': { value: 'GET, HEAD' },
      'access-control-allow-headers': { value: '*' },
      'access-control-max-age': { value: '86400' }
    }
  };
}

async function handler(event) {
  var request = event.request;
  if (request.method === 'OPTIONS') return preflight();
  var uri = request.uri;
  // "//example.com/x" must never reach the slash redirect below: "Location: //example.com/x/" is
  // another site. It goes to its one-slash form on this site instead.
  var clean = local(uri);
  if (clean !== uri) return moved(clean + search(request.querystring));
  if (aliases[uri]) return moved(aliases[uri] + search(request.querystring));
  if (files[uri]) return request;
  var bare = !uri.endsWith('/') && !uri.split('/').pop().includes('.');
  var path = bare ? uri + '/' : uri;
  if (path.endsWith('/') && path !== '/') {
    var to = null;
    try {
      to = await redirects.get(path);
    } catch (missing) {}
    if (to) return moved(to + search(request.querystring));
  }
  if (bare) return moved(path + search(request.querystring));
  if (uri.endsWith('/')) request.uri = uri + 'index.html';
  return request;
}
`;
