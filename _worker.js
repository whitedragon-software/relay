// Cloudflare Workers forwarding proxy — path-embedded scheme.
//
// Target URLs are embedded directly in the proxy's path instead of a query
// param: https://proxy.dev/https://example.com/page?x=1
// (Old bookmarks using ?url=... still work as a fallback.)
//
// Why: putting the real URL in the *path* preserves real directory
// structure, so the browser's native relative-URL resolution — used by ES
// module imports, webpack/rollup chunk loading, CSS url()/@import, etc. —
// resolves correctly on its own. None of that is reachable by rewriting
// HTML or by JS interception, since it happens inside already-fetched JS/CSS
// files we never parse. A query-string scheme collapses everything to the
// proxy's root path, so any such relative reference breaks.
//
// Root-relative references (a raw "/api/x") still can't be fixed by path
// structure alone — a leading "/" always resolves against the *origin*,
// discarding any path prefix, by spec. Click/submit/fetch/XHR are handled by
// injected JS. Direct `location.href = '/x'` or `location.assign('/x')`
// calls made by page JS can't be — you can't intercept assignment to
// `window.location` from a page script (redefining it throws in modern
// browsers).
//
// Every request that reaches the Worker without a properly embedded target
// is corrected server-side using the request's Referer header (see below) —
// this is the primary fix and works immediately, on the very first request.
// A Service Worker is also registered as a backstop for cases where a
// Referer isn't sent (stripped by a privacy setting, etc).
//
// Hardening notes:
// - The real request method/body/relevant headers are forwarded upstream
//   (previously every upstream fetch was an implicit GET, silently
//   dropping POST bodies from proxied fetch/XHR calls).
// - Relative URLs are resolved against upstream.url (the FINAL URL after
//   any redirects), not the originally-requested one, so a target that
//   redirects elsewhere doesn't break every relative link on the result.
// - A self-referential target (proxying the relay's own origin) is refused
//   to avoid recursive self-fetches.
// - WebSocket connections are bridged (see handleWebSocketUpgrade and the
//   client-side WebSocket override below) — browser <-> Worker <-> real
//   target, including converting the handshake's Origin header to the real
//   target's own origin, since many WS servers reject a mismatched one.
// - Every regex inside the injected-script template below is DOUBLE-escaped
//   (\\/ etc.): the template literal consumes one level of backslashes, so
//   single-escaped regexes arrive at the browser corrupted (\\/ck\\/a$ //
//   collapsing to a line comment, killing the whole injected script).
//
// v0.12 changes:
// - The IP widget is toggle-only: it stays hidden until the header's IP
//   button is pressed, is never fetched or shown automatically, and every
//   fresh page load starts from off again (no persistence, by design).
// - Mobile pass: 16px form inputs (stops iOS focus-zoom), safe-area padding,
//   larger tap targets, wrap-tolerant header, no keyboard pop-up on load.
// - Speed pass: non-blocking web fonts, no automatic /__relay_ip round trip
//   on the homepage, 304 revalidation for the Service Worker script,
//   memoized homepage HTML, and the SW sends the relay's own pages straight
//   to the network without waking the worker.
//
// v0.13 changes (stability-first pass; no feature changes):
// - Rewritten search-data payloads no longer inherit stale
//   Content-Encoding / Content-Length headers — .text() had already decoded
//   the body, so claiming gzip could make the browser fail the response.
// - A 3xx whose Location the relay cannot safely wrap (custom scheme,
//   unparseable value) has the header dropped, so the browser renders the
//   body instead of silently escaping the relay.
// - Static-asset caching respects explicit upstream directives
//   (no-store / no-cache / private / a real max-age) instead of
//   blanket-overriding them with a 24 h browser cache.
// - Referrer-Policy is dropped from non-HTML passthrough: on a CSS file it
//   strips the Referer from that file's own subrequests, which is exactly
//   what the server-side escape recovery depends on.
// - cache.put failures (e.g. a Vary: * response) are swallowed instead of
//   surfacing as unhandled rejections; a malformed form POST to /login or
//   /cookies redirects back instead of throwing a Cloudflare 1101; and the
//   whole fetch handler is wrapped so an unexpected error renders the
//   relay's own error page.
// - resolveAndProxy() refuses to re-wrap an already-proxied URL
//   (defensive; keeps the injected <base> safe from double-wrapping).
// - Client: fetch(Request, init) merges init like the spec (previously a
//   body/method conflict threw TypeError); GET forms with a target
//   attribute now open in the requested target; and the idle stale-link
//   sweep runs only in debug mode — it was pure diagnostics, costing
//   main-thread time on every page load.
//
// UNRELEASED changes (on top of v0.13; version number not bumped yet):
// Stability
// - Upstream response headers that would act on the RELAY'S origin are now
//   stripped from every passthrough: Strict-Transport-Security (could pin
//   the relay's whole parent domain), Clear-Site-Data (could wipe the relay's
//   cookie jar and storage), Content-Security-Policy / X-Frame-Options (break
//   workers and framed documents), Link (raw preload URLs bypass the relay),
//   Report-To / NEL / Alt-Svc / Expect-CT / Public-Key-Pins.
// - upstream.url is captured BEFORE any header re-wrap. Re-wrapping a
//   Response (which every site sending Referrer-Policy triggered) used to
//   blank .url, silently losing the final-URL <base> and redirect handling
//   whenever the cookie jar was off.
// - Null-body statuses (204 / 205 / 304) that carry a text/html type are no
//   longer pushed through HTMLRewriter (a Response constructor TypeError ->
//   relay 500 page instead of the real 304).
// - Range requests no longer hit the edge cache (a cached full 200 could be
//   returned for a Range request, breaking media seeking and big downloads),
//   and a throwing cache.match is treated as a miss.
// - Upstream retry only for GET/HEAD (a bodyless POST could be sent twice);
//   a timed-out target is not retried and reports a readable timeout.
// - WebSocket bridge: invalid close codes (1005/1006/...) made close() throw
//   and left the other half-open forever; they are now mapped to valid ones.
//   Self-reference check also compares host, not just origin.
// - <meta http-equiv="Content-Security-Policy"> is removed: once everything is
//   served from the relay's origin, a site's meta CSP blocks its own scripts.
// - More client-identifying / loop headers are not forwarded upstream
//   (True-Client-IP, X-Real-IP, Forwarded, Via, CDN-Loop, cf-geo headers).
// Speed
// - The injected client script is no longer inlined in every HTML page. It is
//   served once from /__relay_inject.js?v=<hash> with a one-year immutable
//   cache (the page only carries a tiny config script + a <script src>), and
//   it also survives sites with a meta CSP that forbids inline scripts.
// Settings page + per-site browsing mode
// - New /settings page, reached from the "Settings" button on the homepage. It
//   now holds everything that used to sit in the homepage header: light/dark
//   theme, the debug bar, the IP check, the cookie jar, log out - and the
//   browsing mode.
// - Every site opens in ORIGINAL mode (the target embedded in the path) unless
//   it was switched. Real-path mode is chosen per site in Settings and
//   remembered in an HttpOnly cookie (__relay_rp) on the relay's origin, so the
//   Worker still needs no storage. The old hard-coded REAL_PATH_HOSTS list is
//   gone; its sites (poki.com, github.com, ...) are one-tap suggestions.
// - The debug panel has a "Mode" button that opens Settings for the current
//   site; switching modes also clears the stale real-path context cookie.
// Gaming sites (Poki, PlayHop and similar; see GAME_MODE below)
// - Ad / analytics hosts are refused (403, so the SDK's own ad-blocker path
//   runs) when the page or the target is a game portal.
// - Game assets (.wasm, .data, .unityweb, .pck, audio, 3D formats...) are
//   edge-cached and long-cached in the browser even though they are fetched
//   with fetch()/XHR; .wasm is served as application/wasm so
//   WebAssembly.instantiateStreaming works.
// - Client: Worker / SharedWorker URLs and navigator.sendBeacon go through the
//   relay, document.referrer shows the real referring URL, and the red
//   "relay" debug button no longer covers the game (debug mode still shows it).
// Speed test, IP widget, stability (second pass)
// - The speed test is time-boxed and reports real rates in Mbit/s and Gbit/s (with
//   MB/s): one connection, several connections, upload, and a real file pulled
//   THROUGH the relay (site -> Worker -> you). A data limit per stage bounds it.
// - The "relay" panel on every page has a Speed button: a small popup runs a quick
//   ping / download / upload test and shows the results in place.
// - The IP lines (Settings and the panel) have a "hide" button; a late answer can no
//   longer bring a hidden IP box back.
// - Cookie lookups are parsed once per request (no RegExp per lookup, and a
//   malformed percent-escape in a cookie no longer throws), and the speed-test
//   download stream uses larger chunks.
// Speed test, fifth pass (what "your line, direct" really measured)
// - Fast.com picks its servers by the address that ASKS. The Worker asked, so the servers
//   were the ones nearest the WORKER; reading those directly measured your path to a far
//   Netflix server, far below what fast.com shows you. The browser now asks fast.com's
//   API itself (the Worker hands over the public token) and reads servers near YOU for the
//   direct number; the relay rows still use the Worker's servers, as the relay really does.
//   If the API cannot be read from the browser the page says so and falls back.
// - The page measures direct and through-the-relay in two interleaved rounds (direct, relay,
//   direct, relay) and keeps the best of each, so a drifting connection does not favour
//   whichever was measured first; the relay stage is 8 s, long enough for a high round trip
//   to fill the pipe. Every stage reports the median time to first byte and its requests.
// Speed test, fourth pass (accuracy on slow, high-latency links)
// - A rate is the best sustained window of the run (at least 2 s, 40% of the stage), not
//   an average that includes TCP ramp-up: a 500 ms round trip (a VPN, say) needs seconds
//   to fill a connection, and the old short, averaged runs read half the real speed.
// - Stages are longer (8 s on six connections), a failed request is retried on the next
//   server instead of ending the stage, and every failure shows its reason.
// - Upload is measured with XMLHttpRequest upload progress (bytes leaving the browser),
//   not by waiting for whole requests to finish: a slow uplink used to finish nothing in
//   time and read "no data". Bodies start at 256 KB and double while a request finishes in
//   under 2 s, so it also works where the browser reports no progress events.
// - The verdict compares the BEST relay rate with the direct one and says "close", "lower"
//   or "much lower"; it recognises a VPN / hosting network as the likely source of latency.
// Speed test, third pass
// - The panel's "Full test" opens /speedtest?from=panel in a NEW tab. A bare
//   /speedtest requested from a proxied page (original or real-path mode) looked like
//   that site's own escaped link and was repaired into the site's /speedtest.
// - The speed popup can be dragged by its title bar (mouse and touch).
// - Fast.com (Netflix) servers are the default source for the proxy measurement:
//   /__relay_speed/fast returns their targets; the test reads them directly from the
//   browser (your own line) and through the relay (the proxy path) and compares them.
// - Every timed stage has a stall guard (it is aborted shortly after its time is up) and
//   reports WHY it failed (HTTP status, error) instead of an empty or zero result. The
//   Worker's own download bytes come from one prebuilt 8 MB buffer, not a stream.
// - Navigation escapes: inside a click/key/submit handler, reading a link's href (or a
//   form's action) now returns the PROXIED address, so page code that does
//   location.href = link.href (Google's result and paging handlers) stays on the relay in
//   every browser, not only where the Navigation API can catch it. Not applied in
//   real-path mode. COOP / COEP headers are stripped like the other relay-origin headers.

// v0.14.0 changes (heavy sites, speed through the relay, captchas)
// - Upstream requests look like the browser's own: cross-origin Referer is the origin
//   only, cross-origin CORS requests carry the page's Origin, and a relay address left in a
//   header value or a host=/origin= query parameter is put back to the real one.
// - Fingerprinted build files (app.3f9a1c2e.js) are fetched without cookies and cached.
// - Captcha frames: the site name they report is the EMBEDDING page's (query and POST
//   body), and the relay button is never drawn over a captcha or another small frame.
// - URL objects / Trusted Types values given to setAttribute are proxied; Response.url and
//   xhr.responseURL report the real address.

const SW_PATH = '/__proxy_sw.js';
const INJECT_PATH = '/__relay_inject.js';
const SETTINGS_PATH = '/settings';
const HEALTH_PATH = '/__relay_health';
// Speed test: the page, and the endpoints it measures (see handleSpeedApi).
const SPEED_PATH = '/speedtest';
const SPEED_API = '/__relay_speed/';
// Privacy switches chosen in Settings (cookie on the relay's origin).
const PRIV_COOKIE = '__relay_priv';
// Security headers for the relay's OWN pages (home, settings, cookies, login):
// no MIME sniffing, no framing by another origin, and no Referer to other sites.
const OWN_PAGE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "frame-ancestors 'self'",
  'Referrer-Policy': 'same-origin'
};
// Targets the relay refuses to connect to, besides the built-in ones (localhost,
// private / loopback / link-local / reserved IP ranges, .local / .internal ...).
// Put your own hostnames here as a regex, for example /(^|\.)example\.corp$/i.
const TARGET_DENY_HOSTS = /^$/;

// "Real path" mode (EXPERIMENTAL). Sites whose client-side router reads
// location.pathname (Next.js, React Router, GitHub's React apps) can't work
// under a path-embedded scheme: they see "/https://host/page" instead of
// "/page", fail to match their routes, and crash or leave widgets inert.
// For these hosts the injected script rewrites the ADDRESS BAR to the real
// path right after load (relative-URL resolution uses our <base> tag, not the
// address bar, so loading is unaffected) and remembers the real origin in a
// short-lived cookie so a reload of the bare path can be routed back.
// Trade-off: the address bar no longer contains the embedded target.
// Which sites use it is the visitor's choice, per site, made in Settings
// (/settings -> Browsing mode) and remembered in the MODE_COOKIE cookie. Every
// site starts in original mode.
const MODE_COOKIE = '__relay_rp';
// Optional second hostname for GAME FRAMES, chosen in Settings (Game frames) and
// remembered in this cookie. See the iframe redirect in handleRelayRequest.
const FRAME_COOKIE = '__relay_gfo';
const MODE_MAX_SITES = 40;
// Sites known to need real-path mode (client-side routers that read
// location.pathname). Offered as one-tap buttons in Settings, never applied
// automatically.
const SUGGESTED_REAL_PATH = ['google.com', 'openfront.io', 'poki.com', 'playhop.com', 'crazygames.com', 'github.com', 'bbc.com', 'bbc.co.uk', 'react.dev'];
const CTX_COOKIE = '__relay_ctx';
const DEBUG_PATH = '/__relay_debug';
// OPTIONAL speed switch, OFF by default: hostnames matching this are answered
// with an empty 204 instead of being fetched, which removes analytics and ad
// requests (each one is a full Worker round trip) from every page. Blocking
// can break pages that expect these scripts to exist, which is why it is off.
// To try it, replace /^$/ with something like:
//   /(^|\.)(google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|facebook\.net|hotjar\.com|scorecardresearch\.com)$/
const BLOCKED_HOSTS = /^$/;
const COOKIES_PATH = '/cookies';

// ---- Gaming sites -------------------------------------------------------------
// Game portals (Poki, PlayHop, ...) host each game in a cross-origin iframe, load
// big wasm/data bundles with fetch()/XHR, talk to an ad SDK and to the portal
// through postMessage, and spend most of their load time on ad and analytics
// requests that rarely survive a relay. Set GAME_MODE to false to turn all of
// this off.
// A request is in "game context" when its target host OR the page that made it
// (from the Referer) matches GAME_HOSTS. Add portals here.
const GAME_MODE = true;
const GAME_HOSTS = /(^|\.)(openfront\.io|poki\.com|poki-gdn\.com|poki-cdn\.com|playhop\.com|games\.yandex\.(ru|com)|yandex\.net|yastatic\.net|crazygames\.com|gamedistribution\.com|gamemonetize\.com|y8\.com|itch\.io|itch\.zone|kongregate\.com|newgrounds\.com|ungrounded\.net|miniclip\.com|armorgames\.com|addictinggames\.com)$/i;
// Ad and analytics hosts, refused in game context (GAME_BLOCK_ADS). Header bidding
// (Prebid) fires a dozen auctions at once at page load, each with a ~2 s timeout,
// and through a relay they time out ("signal is aborted without reason"), so a
// game's start waited on ads that were never going to arrive. Refusing them at once
// is faster: a POST (an auction, a log beacon) is answered 204 - OpenRTB's own "no
// bid" - and anything else (a script, a pixel, an ad frame) gets an empty 403, which
// is what a browser ad-blocker looks like to an SDK (the script's error event
// fires), so the SDK takes its "no ads" path. Settings -> Privacy and sign-ins ->
// "Allow ads on game sites" turns it off for one browser; set GAME_BLOCK_ADS to
// false to turn it off for everyone.
// Game PORTALS built as client-side apps (poki.com, playhop.com, crazygames.com)
// need real-path mode (Settings -> Browsing mode), because their routers read
// location.pathname. Only the portal belongs there, never the game's own host
// (poki-gdn.com...): real-path mode keeps ONE real origin in a cookie shared by
// every frame.
const GAME_BLOCK_ADS = true;
const GAME_AD_HOSTS = /(^|\.)(googlesyndication\.com|doubleclick\.net|googleadservices\.com|googletagservices\.com|googletagmanager\.com|google-analytics\.com|imasdk\.googleapis\.com|2mdn\.net|adnxs\.com|appnexus\.com|amazon-adsystem\.com|rubiconproject\.com|pubmatic\.com|openx\.net|casalemedia\.com|indexww\.com|smartadserver\.com|adsafeprotected\.com|moatads\.com|doubleverify\.com|iasds01\.com|scorecardresearch\.com|hotjar\.com|connect\.facebook\.net|media\.net|a-mo\.net|richaudience\.com|unrulymedia\.com|3lift\.com|triplelift\.com|ay\.delivery|sonobi\.com|33across\.com|yellowblue\.io|connectad\.io|nexx360\.io|ingage\.tech|4dex\.io|marphezis\.com|presage\.io|intentiq\.com|fuseplatform\.net|adform\.net|improvedigital\.com|onetag-sys\.com|teads\.tv|sharethrough\.com|gumgum\.com|yieldmo\.com|taboola\.com|outbrain\.com|bidswitch\.net|adsrvr\.org|liveintent\.com|id5-sync\.com|bluekai\.com|krxd\.net|permutive\.com|lijit\.com|sovrn\.com|adkernel\.com|mgid\.com|adsco\.re|bat\.bing\.com|t\.poki\.io|an\.yandex\.ru|adfox\.yandex\.ru|adfox\.ru|yandexadexchange\.net|yabs\.yandex\.ru|adfstat\.yandex\.ru|criteo\.(com|net)|mc\.yandex\.(ru|com))$/i;
// File types that count as game assets: edge-cached and long-cached even when
// fetched via fetch()/XHR (which the normal rules treat as uncacheable).
// Hosts that serve the GAME ITSELF (the iframe document), as opposed to the
// portal around it. Their pages are a canvas and a script: the client script
// runs in "lean" mode there (no DOM mutation watcher, which only costs frame
// time on a page that keeps updating its own DOM). A host missing from this list
// still gets lean mode at runtime when it has a canvas and almost no links.
const GAME_FRAME_HOSTS = /(^|\.)(poki-gdn\.com|html5\.gamedistribution\.com|itch\.zone|ungrounded\.net|gamemonetize\.co|games\.crazygames\.com|openfront\.io|yandex\.net|yastatic\.net)$/i;
// Game traffic is retried more eagerly than ordinary browsing: one server-side
// retry of a GET that failed with a transient 5xx / Cloudflare edge status, and
// up to two client-side retries of a game's fetch() on a network error or such a
// status. A game that fails to load one asset usually stops loading altogether.
const GAME_RETRY = true;
// A content hash in the file name: a public build file that never changes under that name.
const HASHED_ASSET = /[.\-_](?=[a-f]*\d)[0-9a-f]{8,}([.\-](min|chunk))?\.(js|mjs|css|woff2?|ttf)$/i;
const GAME_ASSET_PATH = /\.(wasm|unityweb|data|bundle|pck|mem|symbols|glb|gltf|ktx2|basis|atlas|skel|fnt|ogg|mp3|wav|m4a|br|gz)$/i;

// ---- IP widget ----------------------------------------------------------------
// A small widget on the homepage (and behind an "IP" button in the diagnostic
// panel) showing the visitor's real IP, as Cloudflare sees it, and the IP that
// sites see when the relay fetches for you. /__relay_ip returns both as JSON.
//  - "you": the CF-Connecting-IP of this request, with the country and network
//    Cloudflare derived from it.
//  - "sites see": the relay's outbound address, found by asking an IP-echo
//    service from inside the Worker (so it is what an outside site sees right
//    now; Cloudflare may use several outbound addresses, so it can vary).
//    The lookup runs in the background, never blocks a page, and is cached for
//    a minute. The echo services only ever see the Worker's own address.
// PRIVACY: pages the relay serves share its origin, so a script on a proxied
// page can fetch /__relay_ip as well - see the README. Set IP_WIDGET to false
// to remove the endpoint and both widgets.
// TOGGLE-ONLY (v0.12): the homepage widget is hidden until its header button
// is pressed, and it never restores itself — every fresh page load starts
// with it off, so no /__relay_ip request (and no outbound echo lookup) ever
// happens until the visitor asks for one.
const IP_WIDGET = true;
const IP_PATH = '/__relay_ip';
const IP_ECHO_URLS = ['https://api64.ipify.org', 'https://icanhazip.com', 'https://checkip.amazonaws.com'];
const IP_LOOKUP_MS = 2500;
const IP_BUDGET_MS = 5000;
const IP_CACHE_MS = 60000;
let relayEgressCache = { at: 0, value: null };
let relayEgressInflight = null;

function cleanIp(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 45) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) return t;
  if (t.includes(':') && /^[0-9a-fA-F:.]+$/.test(t)) return t;
  return null;
}

async function lookupEgressIp() {
  const now = Date.now();
  if (relayEgressCache.value && now - relayEgressCache.at < IP_CACHE_MS) return relayEgressCache.value;
  if (relayEgressInflight) return relayEgressInflight;
  relayEgressInflight = (async () => {
    const deadline = Date.now() + IP_BUDGET_MS;
    for (const u of IP_ECHO_URLS) {
      const left = deadline - Date.now();
      if (left < 300) break;
      try {
        const res = await fetchWithTimeout(u, { headers: { 'Accept': 'text/plain', 'Cache-Control': 'no-cache' } }, Math.min(IP_LOOKUP_MS, left));
        if (!res.ok) continue;
        const ip = cleanIp(await res.text());
        if (ip) {
          const value = { ip, source: new URL(u).hostname };
          relayEgressCache = { at: Date.now(), value };
          return value;
        }
      } catch {
        // try the next echo service
      }
    }
    return null;
  })();
  try {
    return await relayEgressInflight;
  } finally {
    relayEgressInflight = null;
  }
}

async function ipInfoResponse(request) {
  const cf = request.cf || {};
  const ip = request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || null;
  const relay = await lookupEgressIp();
  const body = {
    you: { ip, country: cf.country || null, city: cf.city || null, region: cf.region || null, asn: cf.asn || null, org: cf.asOrganization || null },
    relay: relay ? { ip: relay.ip, source: relay.source } : null,
    colo: cf.colo || null
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

// Derived-host aliasing. Some sites build server names from location.hostname
// - Proton turns account.proton.me into account-api.proton.me - and under the
// relay location.hostname is the RELAY'S host, so the page asks for names like
// relay-api.<your domain>, which do not exist. When the page's real site is
// known (from the Referer), such a name is translated by applying the same
// derivation to the page's real host:
//   <relay label>-<suffix>.<relay rest>  ->  <page label>-<suffix>.<page rest>
//   <prefix>.<relay host>                ->  <prefix>.<page host>
// (relay-api.whitedragon.us.ci seen from account.proton.me becomes
// account-api.proton.me). Set to false to turn it off.
const DERIVED_HOST_ALIASES = true;

function mapDerivedHost(targetHost, relayHost, pageHost) {
  if (!targetHost || !relayHost || !pageHost || targetHost === relayHost || pageHost === relayHost) return null;
  const rd = relayHost.indexOf('.');
  const pd = pageHost.indexOf('.');
  if (rd < 1 || pd < 1) return null;
  const rLabel = relayHost.slice(0, rd);
  const rRest = relayHost.slice(rd + 1);
  const pLabel = pageHost.slice(0, pd);
  const pRest = pageHost.slice(pd + 1);
  if (targetHost.endsWith('.' + relayHost)) return targetHost.slice(0, targetHost.length - relayHost.length) + pageHost;
  const td = targetHost.indexOf('.');
  if (td > rLabel.length && targetHost.slice(td + 1) === rRest) {
    const tLabel = targetHost.slice(0, td);
    if (tLabel.startsWith(rLabel + '-')) return pLabel + tLabel.slice(rLabel.length) + '.' + pRest;
  }
  return null;
}

// A hint for the error page when an address is a name under the relay's own
// domain that nothing could translate.
function derivedHostHint(targetHost, proxyOrigin) {
  try {
    const relayHost = new URL(proxyOrigin).hostname.toLowerCase();
    const rd = relayHost.indexOf('.');
    if (rd < 1) return '';
    const rest = relayHost.slice(rd + 1);
    const h = String(targetHost).toLowerCase();
    if (h !== relayHost && h.endsWith('.' + rest)) {
      return 'This name sits under the relay\'s own domain (' + rest + '). Some pages build server names from the address they are shown at, ' +
        'and the relay can only translate those when it knows which site the page really belongs to.';
    }
  } catch {
    // no hint
  }
  return '';
}
// ---- Cookie jar -------------------------------------------------------------
// Per-site cookies, so logins and sessions work. The Worker has no storage of
// its own, so the jar lives in the VISITOR'S BROWSER as cookies on the relay's
// origin: every upstream cookie becomes ONE relay cookie, named
//
//   __rj_h.<b64u host>.<b64u path>.<b64u name>   HttpOnly - marked HttpOnly upstream
//   __rj_s.<b64u host>.<b64u path>.<b64u name>   readable - the rest; document.cookie
//                                                 in the injected script is a shim over these
//
// with the value base64url(JSON [value, expiresMs (0 = session), secure,
// hostOnly, sameSite]) (sameSite: 0 None, 1 Lax - also the default, 2 Strict).
// One relay cookie per upstream cookie matters: parallel responses (a page and
// its XHRs all setting cookies at once) each touch only their own cookies, so
// none can overwrite another's - a blob per site would lose cookies, and with
// them logins, to that race. The host part is the cookie's Domain attribute
// (or the exact host for host-only cookies), so a request to a.example.com
// finds cookies filed under a.example.com, example.com, ... On each request
// the matching cookies become an ordinary Cookie header for the target, and
// each upstream Set-Cookie becomes one relay Set-Cookie (set or expire).
// Requests that carry jar cookies are personalized and bypass every cache.
// Set COOKIE_JAR to false to turn the jar off.
const COOKIE_JAR = true;
const JAR_PREFIX = '__rj_';
const JAR_COOKIE_MAX = 3800;      // one relay cookie, name + value (browsers cap a cookie near 4 KB)
const JAR_SITE_MAX = 10000;       // all of one site's cookies together (large sign-in providers set many)
const JAR_MAX_CHUNKS = 5;         // a value too big for one relay cookie is split over up to this many
const JAR_BUDGET = 14000;         // every jar cookie together; keeps the Cookie header under Cloudflare's 16 KB per-header limit
const JAR_MAX_AGE_MS = 400 * 24 * 3600 * 1000;
// There is no public-suffix list in a single-file Worker; these multi-label
// suffixes are the common ones, so a site cannot set a cookie for "co.uk".
const TWO_LEVEL_SUFFIXES = new Set([
  // second-level registries of country domains
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp', 'ed.jp', 'gr.jp',
  'co.nz', 'org.nz', 'ac.nz', 'govt.nz', 'net.nz', 'school.nz',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'edu.in', 'nic.in', 'res.in', 'firm.in', 'gen.in', 'ind.in',
  'co.kr', 'or.kr', 'ne.kr', 'ac.kr', 'go.kr', 're.kr', 'pe.kr',
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.mx', 'org.mx', 'gob.mx', 'edu.mx', 'net.mx', 'com.tr', 'org.tr', 'gov.tr', 'edu.tr', 'net.tr', 'gen.tr', 'web.tr', 'biz.tr',
  'com.sg', 'edu.sg', 'gov.sg', 'org.sg', 'net.sg', 'com.hk', 'org.hk', 'gov.hk', 'edu.hk', 'net.hk',
  'com.tw', 'org.tw', 'edu.tw', 'gov.tw', 'net.tw', 'com.ar', 'org.ar', 'gob.ar', 'net.ar', 'edu.ar',
  'co.za', 'org.za', 'gov.za', 'ac.za', 'net.za', 'web.za', 'co.id', 'or.id', 'ac.id', 'go.id', 'web.id',
  'co.il', 'org.il', 'ac.il', 'gov.il', 'net.il', 'muni.il', 'com.my', 'org.my', 'gov.my', 'edu.my', 'net.my',
  'com.ph', 'org.ph', 'gov.ph', 'edu.ph', 'net.ph', 'com.vn', 'org.vn', 'gov.vn', 'edu.vn', 'net.vn',
  'com.ua', 'org.ua', 'gov.ua', 'edu.ua', 'net.ua', 'in.ua', 'kiev.ua',
  'com.pl', 'org.pl', 'net.pl', 'edu.pl', 'gov.pl', 'waw.pl', 'com.pt', 'org.pt', 'gov.pt', 'edu.pt',
  'com.es', 'org.es', 'nom.es', 'gob.es', 'edu.es', 'com.gr', 'org.gr', 'gov.gr', 'edu.gr', 'net.gr',
  'co.at', 'or.at', 'gv.at', 'ac.at', 'co.hu', 'org.hu', 'co.th', 'or.th', 'ac.th', 'go.th', 'in.th', 'net.th',
  'com.co', 'org.co', 'net.co', 'edu.co', 'gov.co', 'com.pe', 'org.pe', 'gob.pe', 'edu.pe', 'com.ve', 'org.ve',
  'com.uy', 'com.ec', 'com.gt', 'com.pa', 'com.do', 'com.py', 'com.bo', 'com.ni', 'com.sv', 'com.hn', 'co.cr', 'co.ve',
  'com.eg', 'org.eg', 'gov.eg', 'edu.eg', 'com.sa', 'org.sa', 'gov.sa', 'edu.sa', 'com.pk', 'org.pk', 'gov.pk', 'edu.pk', 'net.pk',
  'com.bd', 'org.bd', 'gov.bd', 'edu.bd', 'net.bd', 'com.ng', 'org.ng', 'gov.ng', 'edu.ng', 'com.gh',
  'co.ke', 'or.ke', 'go.ke', 'ac.ke', 'co.tz', 'co.ug', 'co.zw', 'co.zm', 'co.bw', 'com.np', 'com.lk', 'com.kh', 'com.mm',
  'com.kw', 'com.qa', 'com.lb', 'com.jo', 'com.om', 'com.bh', 'com.dz', 'com.tn', 'com.ma', 'co.ma', 'com.cy', 'com.mt',
  // private suffixes, where unrelated people host sites: a cookie must never be
  // set for the suffix itself, and two sites under it are different sites
  'github.io', 'gitlab.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app',
  'firebaseapp.com', 'appspot.com', 'blogspot.com', 'azurewebsites.net', 'cloudfront.net', 'glitch.me', 'repl.co',
  'replit.app', 'replit.dev', 'onrender.com', 'fly.dev', 'surge.sh', 'neocities.org', 'webflow.io', 'railway.app',
  'deno.dev', 'ngrok.io', 'ngrok-free.app', 'trycloudflare.com', 'duckdns.org', 'ddns.net', 'cloudapp.net',
  'azureedge.net', 'googleusercontent.com', 'bubbleapps.io', 'carrd.co', 'notion.site', 'codesandbox.io', 'csb.app',
  'stackblitz.io', 'webcontainer.io', 'wixsite.com'
]);

function b64uEnc(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDec(b) {
  try {
    let t = String(b).replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    const bin = atob(t);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function parseCookieHeader(header) {
  const out = [];
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out.push([part.slice(0, i).trim(), part.slice(i + 1).trim()]);
  }
  return out;
}

function isPublicSuffix(domain) {
  return !domain.includes('.') || TWO_LEVEL_SUFFIXES.has(domain);
}

// Approximate "site" (registrable domain) for SameSite decisions.
function siteOf(host) {
  host = String(host || '').toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const last2 = labels.slice(-2).join('.');
  return TWO_LEVEL_SUFFIXES.has(last2) ? labels.slice(-3).join('.') : last2;
}

function jarPathMatch(reqPath, cookiePath) {
  if (reqPath === cookiePath) return true;
  if (!reqPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || reqPath.charAt(cookiePath.length) === '/';
}

function jarCookieName(kind, key, path, name) {
  return JAR_PREFIX + kind + '.' + b64uEnc(key) + '.' + b64uEnc(path) + '.' + b64uEnc(name);
}

function parseJarName(rawName) {
  if (!rawName.startsWith(JAR_PREFIX)) return null;
  const parts = rawName.split('.');
  if (parts.length !== 4 && parts.length !== 5) return null;
  const kind = parts[0].slice(JAR_PREFIX.length);
  if (kind !== 'h' && kind !== 's') return null;
  const key = b64uDec(parts[1]);
  const path = b64uDec(parts[2]);
  const name = b64uDec(parts[3]);
  if (!key || !path || !name) return null;
  // A fifth part is a chunk number: one upstream cookie whose value did not fit in
  // one relay cookie (browsers cap a cookie near 4 KB, and a value stored as
  // base64url JSON is a third larger than the original) is split over several.
  let chunk = 0;
  if (parts.length === 5) {
    if (!/^\d{1,2}$/.test(parts[4])) return null;
    chunk = parseInt(parts[4], 10);
    if (chunk < 1) return null;
  }
  return { kind, key, path, name, chunk, base: parts.slice(0, 4).join('.') };
}

function jarExpireHeader(name) {
  return name + '=; Path=/; Max-Age=0; Secure; SameSite=Lax';
}

// `forHost` (a lowercase hostname) skips decoding the cookies of other sites -
// they still count toward the size budget, but a visitor with many sites'
// cookies does not pay to decode them all on every request.
function decodeJarRecord(text) {
  const json = b64uDec(text);
  if (!json) return null;
  let v;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || typeof v[0] !== 'string') return null;
  return v;
}

function loadJar(request, forHost) {
  const jar = { records: [], raw: new Map(), ops: [], touched: new Set() };
  const bases = new Map();   // base relay-cookie name -> { meta, parts }
  for (const [rawName, value] of parseCookieHeader(request.headers.get('Cookie'))) {
    const meta = parseJarName(rawName);
    if (!meta) continue;
    jar.raw.set(rawName, { size: rawName.length + value.length + 3, key: meta.key });
    if (forHost && !(forHost === meta.key || forHost.endsWith('.' + meta.key))) continue;
    let entry = bases.get(meta.base);
    if (!entry) {
      entry = { meta: null, parts: [] };
      bases.set(meta.base, entry);
    }
    entry.parts[meta.chunk] = value;
    if (meta.chunk === 0) entry.meta = meta;
  }
  for (const [base, entry] of bases) {
    const meta = entry.meta;
    if (!meta) continue;                       // chunks without their first part
    let v = null;
    if (entry.parts.length > 1) {
      let whole = true;
      for (let i = 0; i < entry.parts.length; i++) if (typeof entry.parts[i] !== 'string') whole = false;
      if (whole) v = decodeJarRecord(entry.parts.join(''));
    }
    if (!v) v = decodeJarRecord(entry.parts[0]);   // a single cookie, or a stale chunk set
    if (!v) continue;
    jar.records.push({
      kind: meta.kind, key: meta.key, path: meta.path, name: meta.name, value: v[0],
      exp: Number(v[1]) || 0, secure: v[2] ? 1 : 0, hostOnly: v[3] ? 1 : 0,
      sameSite: v[4] === 0 ? 0 : v[4] === 2 ? 2 : 1, rawName: base
    });
  }
  return jar;
}

// The Cookie header for one request to `target` (a URL).
function jarCookieHeader(jar, target, crossSite, topLevelNav) {
  const host = target.hostname.toLowerCase();
  const path = target.pathname || '/';
  const https = target.protocol === 'https:';
  const now = Date.now();
  const picked = [];
  for (const r of jar.records) {
    if (!(host === r.key || host.endsWith('.' + r.key))) continue;
    if (r.key !== host && isPublicSuffix(r.key)) continue;   // never a cookie filed under "co.uk" / "com"
    if (r.exp && r.exp <= now) continue;                      // expired
    if (r.hostOnly && host !== r.key) continue;
    if (r.secure && !https) continue;
    if (!jarPathMatch(path, r.path)) continue;
    if (crossSite) {
      // A cross-site request carries only SameSite=None cookies, plus Lax ones
      // on a top-level navigation - as a browser would.
      if (r.sameSite === 2) continue;
      if (r.sameSite === 1 && !topLevelNav) continue;
    }
    picked.push(r);
  }
  picked.sort((a, b) => b.path.length - a.path.length);
  return picked.map((r) => r.name + '=' + r.value).join('; ');
}

// One Set-Cookie line -> a normalized cookie, or null if a browser would reject it.
function parseSetCookie(line, target, now) {
  const parts = String(line).split(';');
  const first = parts.shift() || '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;
  let domain = '';
  let path = '';
  let maxAge = null;
  let expires = null;
  let secure = false;
  let httpOnly = false;
  let sameSite = 1;
  for (const p of parts) {
    const i = p.indexOf('=');
    const k = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase();
    const v = i < 0 ? '' : p.slice(i + 1).trim();
    if (k === 'domain') domain = v;
    else if (k === 'path') path = v;
    else if (k === 'max-age') { const n = parseInt(v, 10); if (!Number.isNaN(n)) maxAge = n; }
    else if (k === 'expires') expires = v;
    else if (k === 'secure') secure = true;
    else if (k === 'httponly') httpOnly = true;
    else if (k === 'samesite') { const sv = v.toLowerCase(); sameSite = sv === 'none' ? 0 : sv === 'strict' ? 2 : 1; }
  }
  const host = target.hostname.toLowerCase();
  let key = host;
  let hostOnly = true;
  if (domain) {
    const d = domain.replace(/^\./, '').toLowerCase();
    if (!(host === d || host.endsWith('.' + d))) return null;
    if (isPublicSuffix(d) && d !== host) return null;
    key = d;
    hostOnly = false;
  }
  if (!path || path.charAt(0) !== '/') {
    const pp = target.pathname || '/';
    const idx = pp.lastIndexOf('/');
    path = idx <= 0 ? '/' : pp.slice(0, idx);
  }
  if (secure && target.protocol !== 'https:') return null;
  if (name.startsWith('__Secure-') && !secure) return null;
  if (name.startsWith('__Host-') && !(secure && path === '/' && hostOnly)) return null;
  let del = false;
  let exp = 0;
  if (maxAge !== null) {
    if (maxAge <= 0) del = true;
    else exp = now + Math.min(maxAge * 1000, JAR_MAX_AGE_MS);
  } else if (expires) {
    const t = Date.parse(expires);
    if (!Number.isNaN(t)) {
      if (t <= now) del = true;
      else exp = Math.min(t, now + JAR_MAX_AGE_MS);
    }
  }
  return { name, value, path, key, hostOnly, secure, httpOnly, sameSite, exp, del };
}

// Several Set-Cookie headers, however the runtime exposes them.
function getSetCookies(headers) {
  try {
    if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
    if (typeof headers.getAll === 'function') return headers.getAll('Set-Cookie');
  } catch {
    // fall through
  }
  const raw = headers.get('Set-Cookie');
  return raw ? raw.split(/,(?=\s*[^;,=\s]+=)/) : [];
}

// Turn each upstream Set-Cookie into one relay Set-Cookie (set or expire).
function storeSetCookies(jar, target, lines, persistMs) {
  const now = Date.now();
  for (const line of lines) {
    const c = parseSetCookie(line, target, now);
    if (!c) continue;
    // Settings -> Privacy -> Keep sign-ins: a session cookie (no expiry) is kept
    // for persistMs instead of until the browser closes.
    if (persistMs && !c.exp && !c.del) c.exp = now + persistMs;
    const kind = c.httpOnly ? 'h' : 's';
    const nameK = jarCookieName(kind, c.key, c.path, c.name);
    const nameO = jarCookieName(kind === 'h' ? 's' : 'h', c.key, c.path, c.name);
    // Every relay cookie that belongs to one upstream cookie: the base one and its
    // numbered chunks.
    const family = (base) => {
      const out = [];
      for (const n of jar.raw.keys()) {
        if (n === base || (n.startsWith(base + '.') && /^\d{1,2}$/.test(n.slice(base.length + 1)))) out.push(n);
      }
      return out;
    };
    if (c.del) {
      // Always expire both flavours: a concurrent response may have set one
      // that this request's Cookie header does not show yet.
      for (const base of [nameK, nameO]) {
        jar.ops.push(jarExpireHeader(base));
        for (const n of family(base)) {
          if (n !== base) jar.ops.push(jarExpireHeader(n));
          jar.raw.delete(n);
        }
        jar.raw.delete(base);
      }
      continue;
    }
    for (const n of family(nameO)) {               // the same cookie, other flavour
      jar.ops.push(jarExpireHeader(n));
      jar.raw.delete(n);
    }
    const full = b64uEnc(JSON.stringify([c.value, c.exp, c.secure ? 1 : 0, c.hostOnly ? 1 : 0, c.sameSite]));
    const room = JAR_COOKIE_MAX - nameK.length - 8;
    if (room < 200) continue;
    const pieces = [];
    for (let i = 0; i < full.length; i += room) pieces.push(full.slice(i, i + room));
    if (pieces.length > JAR_MAX_CHUNKS) continue;  // too big even in pieces: dropped
    const names = pieces.map((_, i) => (i === 0 ? nameK : nameK + '.' + i));
    let total = 0;
    names.forEach((n, i) => { total += n.length + pieces[i].length + 3; });
    const own = new Set(family(nameK));
    let siteSize = 0;
    for (const [n, m] of jar.raw) if (m.key === c.key && !own.has(n)) siteSize += m.size;
    if (siteSize + total > JAR_SITE_MAX) continue; // one site cannot hog the budget
    for (const n of own) {                         // chunks the new value no longer needs
      if (names.indexOf(n) === -1) {
        jar.ops.push(jarExpireHeader(n));
        jar.raw.delete(n);
      }
    }
    let attrs = '; Path=/; Secure; SameSite=Lax' + (httpOnly(kind) ? '; HttpOnly' : '');
    if (c.exp) attrs += '; Max-Age=' + Math.max(1, Math.floor((c.exp - now) / 1000));
    names.forEach((n, i) => {
      jar.ops.push(n + '=' + pieces[i] + attrs);
      jar.raw.set(n, { size: n.length + pieces[i].length + 3, key: c.key });
    });
    jar.touched.add(c.key);
  }
}

function httpOnly(kind) {
  return kind === 'h';
}

// The relay Set-Cookie lines for this request's jar changes. Also keeps the
// total jar size inside JAR_BUDGET by expiring the largest untouched sites, so
// a long browsing history can never bloat the Cookie header past what
// Cloudflare accepts (which would lock the visitor out of the relay).
function jarSetCookieHeaders(jar) {
  const out = jar.ops.slice();
  let total = 0;
  const bySite = new Map();
  for (const [n, m] of jar.raw) {
    total += m.size;
    if (jar.touched.has(m.key)) continue;
    const g = bySite.get(m.key) || { size: 0, names: [] };
    g.size += m.size;
    g.names.push(n);
    bySite.set(m.key, g);
  }
  if (total > JAR_BUDGET) {
    const victims = [...bySite.values()].sort((a, b) => b.size - a.size);
    for (const g of victims) {
      if (total <= JAR_BUDGET) break;
      for (const n of g.names) out.push(jarExpireHeader(n));
      total -= g.size;
    }
  }
  return out;
}

function withJarCookies(headers, setCookies) {
  headers.delete('Set-Cookie');
  for (const c of setCookies) headers.append('Set-Cookie', c);
}

function rebuildWithJarCookies(response, setCookies) {
  const headers = new Headers(response.headers);
  withJarCookies(headers, setCookies);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Status for a "this request escaped to the relay's origin, go here instead"
// redirect: a POST (a login form, say) must keep its method and body, which
// only 307/308 do.
function recoverStatus(request) {
  return request.method === 'GET' || request.method === 'HEAD' ? 302 : 307;
}

// Is this request for one of the relay's own pages (/login, /logout, /cookies)
// rather than a proxied site's root-relative link of the same name that
// escaped to the relay's origin? A request whose Referer is a proxied page is
// an escape (the Referer logic then repairs it); the login redirect, which
// always carries ?redirect=, is the relay's. A POST is judged the same way: the
// relay's own forms post from the relay's own pages, a proxied site's form
// posts from a proxied page.
const RELAY_ROUTE_PATHS = new Set(['/', '/login', '/logout', '/cookies', SETTINGS_PATH, SPEED_PATH]);

function looksLikeProxiedPageReferer(request, proxyOrigin) {
  const ref = request.headers.get('Referer');
  if (!ref) return false;
  if (recoverRealUrl(ref, proxyOrigin)) return true;
  if (!getCtxOrigin(request)) return false;
  try {
    const r = new URL(ref);
    return r.origin === proxyOrigin && !RELAY_ROUTE_PATHS.has(r.pathname);
  } catch {
    return false;
  }
}

function isRelayOwnRequest(request, url, proxyOrigin) {
  if (url.searchParams.has('redirect') || url.searchParams.has('error')) return true;
  // The panel's "Full test" opens /speedtest?from=panel: a bare /speedtest asked for
  // from a proxied page would be read as that site's escaped link.
  if (url.pathname === SPEED_PATH && url.searchParams.has('from')) return true;
  // The debug panel's "Mode" button and the settings redirects come from a
  // proxied page / carry a note: those are the relay's own.
  if (url.pathname === SETTINGS_PATH && (url.searchParams.has('site') || url.searchParams.has('note'))) return true;
  return !looksLikeProxiedPageReferer(request, proxyOrigin);
}
function cookiesPage(jar) {
  const sites = new Map();
  const now = Date.now();
  for (const r of jar.records) {
    if (r.exp && r.exp <= now) continue;
    const cur = sites.get(r.key) || { n: 0, names: [] };
    cur.n += 1;
    cur.names.push(r.name + (r.kind === 'h' ? ' (HttpOnly)' : ''));
    sites.set(r.key, cur);
  }
  const rows = [...sites.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([h, c]) => {
    const shown = c.names.slice(0, 12).map(escapeHtml).join(', ') + (c.names.length > 12 ? ', …' : '');
    return '<tr><td>' + escapeHtml(h) + '<div class="names">' + shown + '</div></td><td>' + c.n + '</td><td>' +
      '<form method="POST" action="' + COOKIES_PATH + '"><input type="hidden" name="host" value="' + escapeHtml(h) + '">' +
      '<button type="submit">Clear</button></form></td></tr>';
  }).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0A0A0C" media="(prefers-color-scheme: dark)">
<title>Relay — Cookies</title>
<style>
  :root { --bg:#FFFFFF; --surface:#F6F6F5; --border:#E1E1DE; --text:#131316; --text-dim:#6C6C72; --accent:#2547F4; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0A0A0C; --surface:#151517; --border:#29292D; --text:#F1F1EF; --text-dim:#8B8B91; --accent:#6C89FF; }
  }
  * { box-sizing: border-box; }
  button, a, input { touch-action: manipulation; }
  [hidden] { display: none !important; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; -webkit-tap-highlight-color:transparent; }
  .wrap { max-width:560px; margin:0 auto; padding:max(32px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) max(60px, calc(40px + env(safe-area-inset-bottom))) max(24px, env(safe-area-inset-left)); }
  h1 { font-size:22px; margin:0 0 8px; }
  p { font-size:14px; line-height:1.5; color:var(--text-dim); margin:0 0 20px; }
  a { color:var(--accent); }
  table { width:100%; border-collapse:collapse; font-size:14px; margin-bottom:20px; }
  td, th { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); word-break:break-all; vertical-align:top; }
  th { color:var(--text-dim); font-weight:500; }
  .names { font-size:12px; color:var(--text-dim); margin-top:4px; }
  button { border:1px solid var(--border); background:var(--surface); color:var(--text); border-radius:4px; padding:9px 14px; cursor:pointer; font-size:13px; }
  button:hover { border-color:var(--text-dim); }
  form { margin:0; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>Cookies</h1>
    <p>Cookies for the sites you browse are kept in this browser, on the relay's own address, and sent to each site as if they had been set by it. Only cookie names are shown here, never values. Clearing them signs you out of those sites. <a href="/">Back to relay</a></p>
    ${rows ? '<table><tr><th>Site</th><th>Cookies</th><th></th></tr>' + rows + '</table>' : '<p>No site cookies stored.</p>'}
    ${rows ? '<form method="POST" action="' + COOKIES_PATH + '"><input type="hidden" name="host" value="*"><button type="submit">Clear all cookies</button></form>' : ''}
  </div>
</body>
</html>`;
}

// Real origin of a real-path-mode page, from the cookie its injected script
// sets (null when absent or malformed).
function getCtxOrigin(request) {
  try {
    const raw = relayGetCookie(request, CTX_COOKIE);
    if (raw && /^https?:\/\/[^/\s]+$/i.test(raw)) return raw;
  } catch {
    // ignore malformed cookie
  }
  return null;
}

// What the visiting page's real URL/origin is, as best the request can say.
// Normal pages: the Referer is embedded (relay/https://site/page), so recover
// it. Real-path-mode pages: the Referer is a bare relay path (relay/news), so
// pair it with the real origin from the cookie. Used to restore Referer and
// Origin upstream (hotlink-protected media CDNs check them) and to repair
// URLs the page put in a query string.
function resolvePageContext(request, proxyOrigin) {
  const ref = request.headers.get('Referer');
  const real = recoverRealUrl(ref, proxyOrigin);
  if (real) {
    try {
      return { referer: real, origin: new URL(real).origin };
    } catch {
      // fall through
    }
  }
  const ctx = getCtxOrigin(request);
  if (ctx && ref) {
    try {
      const r = new URL(ref);
      if (r.origin === proxyOrigin) return { referer: ctx + r.pathname + r.search, origin: ctx };
    } catch {
      // fall through
    }
  }
  return { referer: null, origin: null };
}

// A first path segment that looks like a bare domain ("/example.com") is the
// "typed a domain straight after the relay URL" feature, not a real path.
function looksLikeBareDomain(pathname) {
  const seg = pathname.split('/')[1] || '';
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(seg) &&
    !/\.(ico|txt|html?|js|mjs|css|json|png|jpe?g|gif|svg|webp|xml|map|woff2?|ttf|wasm)$/i.test(seg);
}

const SW_SCRIPT = `
// Without these, a newly-deployed version of this script doesn't take over
// an already-open tab until every tab using the OLD version is closed —
// standard SW lifecycle behavior, but it means a redeploy can silently
// leave a browser running stale logic indefinitely, causing confusing
// behavior that only a hard reload (forcing a fresh update check) fixes.
self.addEventListener('install', (event) => {
  // Chromium's static routing API: a request whose path already starts with an
  // embedded http(s) URL never needs this worker, so send it straight to the
  // network instead of waking the worker for every single subresource.
  // Browsers without the API ignore this and behave exactly as before.
  try {
    if (typeof event.addRoutes === 'function') {
      const routed = event.addRoutes({ condition: { urlPattern: { pathname: '/http*' } }, source: 'network' });
      if (routed && typeof routed.catch === 'function') routed.catch(() => {});
      // The relay's own pages: the fetch handler below no-ops for all of
      // these (letting them hit the network is exactly what it would do),
      // so routing them statically skips waking the worker at all — a
      // visible difference on phones, where each SW wake-up adds latency
      // to the homepage and to the SW's own update checks.
      const ownPaths = ['/', '/login', '/logout', '/cookies', '/__relay_ip', '/__relay_debug', '/__proxy_sw.js', '${INJECT_PATH}', '${SETTINGS_PATH}', '${SPEED_PATH}', '${SPEED_API}*'];
      for (const p of ownPaths) {
        try {
          const r2 = event.addRoutes({ condition: { urlPattern: { pathname: p } }, source: 'network' });
          if (r2 && typeof r2.catch === 'function') r2.catch(() => {});
        } catch (e2) {
          // this pattern is optional too
        }
      }
    }
  } catch (e) {
    // the routing API is optional
  }
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Some routers (Next.js) collapse "//" in paths: /https://host -> /https:/host.
  // Restore the double slash instead of treating it as a root-relative path.
  const collapsed = url.pathname.match(/^\\/(https?):\\/(?!\\/)(.*)$/i);
  if (collapsed) {
    event.respondWith(Response.redirect(self.location.origin + '/' + collapsed[1] + '://' + collapsed[2] + url.search,
      (req.method === 'GET' || req.method === 'HEAD') ? 302 : 307));
    return;
  }

  // The relay's own pages: the server decides whether one is the relay's or a
  // proxied site's escaped link of the same name.
  if (url.pathname === '/login' || url.pathname === '/logout' || url.pathname === '/cookies' || url.pathname === '/__relay_ip' || url.pathname === '/__relay_debug' || url.pathname === '${INJECT_PATH}' || url.pathname === '${SETTINGS_PATH}' || url.pathname === '${SPEED_PATH}' || url.pathname.indexOf('${SPEED_API}') === 0) return;

  // Already correctly path-embedded, or the SW script/root usage page — leave alone.
  if (/^\\/https?:\\/\\//.test(url.pathname)) return;
  if (url.pathname === '${SW_PATH}') return;
  if (url.pathname === '/' && !url.search) return;

  // A request landed at our bare origin with no embedded target — recover
  // the real site from whichever proxied page issued it.
  const ref = req.referrer;
  if (!ref) return;
  try {
    const refUrl = new URL(ref);
    const embedded = refUrl.pathname.slice(1);
    const m = embedded.match(/^(https?:\\/\\/[^/]+)/);
    if (!m) return;
    const corrected = self.location.origin + '/' + m[1] + url.pathname + url.search;
    // 307 for a POST (a login form) so its method and body survive.
    event.respondWith(Response.redirect(corrected, (req.method === 'GET' || req.method === 'HEAD') ? 302 : 307));
  } catch (e) {
    // fall through to default handling
  }
});
`;
const HOME_HTML = `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="format-detection" content="telephone=no">
<meta name="theme-color" content="#FFFFFF">
<title>Relay</title>
<script>try{var t=localStorage.getItem('relay-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t);}catch(e){}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<noscript><link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet"></noscript>
<style>
  :root {
    --bg: #FFFFFF;
    --surface: #F6F6F5;
    --border: #E1E1DE;
    --text: #131316;
    --text-dim: #6C6C72;
    --accent: #2547F4;
    --accent-dim: #E9ECFE;
    --warn: #C7431E;
  }
  html[data-theme="dark"] {
    --bg: #0A0A0C;
    --surface: #151517;
    --border: #29292D;
    --text: #F1F1EF;
    --text-dim: #8B8B91;
    --accent: #6C89FF;
    --accent-dim: #16193A;
    --warn: #FF8A63;
  }
  * { box-sizing: border-box; }
  button, a, input { touch-action: manipulation; }
  [hidden] { display: none !important; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: 'Space Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    -webkit-font-smoothing: antialiased;
    -webkit-tap-highlight-color: transparent;
    transition: background 0.25s ease, color 0.25s ease;
  }
  .wrap {
    min-height: 100%;
    display: flex;
    flex-direction: column;
    max-width: 640px;
    margin: 0 auto;
    padding: max(28px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) max(60px, calc(40px + env(safe-area-inset-bottom))) max(24px, env(safe-area-inset-left));
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: clamp(48px, 12vh, 96px);
  }
  .mark {
    display: flex;
    align-items: center;
    gap: 10px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    letter-spacing: 0.08em;
    color: var(--text-dim);
    text-transform: uppercase;
  }
  .mark .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
  }
  .theme-toggle {
    width: 38px;
    height: 38px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--surface);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    color: var(--text);
    transition: border-color 0.15s ease;
  }
  .theme-toggle:hover { border-color: var(--text-dim); }
  .theme-toggle svg { width: 15px; height: 15px; }

  main { flex: 1; }

  .header-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; }
  .header-btn {
    display: flex;
    align-items: center;
    height: 38px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--surface);
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    text-decoration: none;
    transition: border-color 0.15s ease;
  }
  .header-btn:hover { border-color: var(--text-dim); }
  .header-btn[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
  button.header-btn { cursor: pointer; }
  .header-form { margin: 0; }
  .ipbox {
    margin: 28px 0 0;
    max-width: 52ch;
    padding: 10px 14px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--surface);
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
  }
  .ip-row { display: flex; gap: 12px; padding: 4px 0; }
  .ip-label { flex: 0 0 78px; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.08em; font-size: 11px; }
  .ip-val { word-break: break-all; }
  .ip-foot { display: flex; justify-content: space-between; margin-top: 6px; color: var(--text-dim); font-size: 11px; }
  .ip-foot a { color: var(--text-dim); }
  .note {
    margin: 28px 0 0;
    max-width: 52ch;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-dim);
  }

  .eyebrow {
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--accent);
    margin: 0 0 14px;
  }
  h1 {
    font-size: clamp(36px, 7vw, 52px);
    font-weight: 600;
    line-height: 1.05;
    letter-spacing: -0.02em;
    margin: 0 0 16px;
  }
  .sub {
    font-size: 16px;
    line-height: 1.5;
    color: var(--text-dim);
    max-width: 46ch;
    margin: 0 0 40px;
  }

  form { margin-bottom: 56px; }
  .field {
    display: flex;
    align-items: center;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--surface);
    transition: border-color 0.15s ease;
  }
  .field:focus-within { border-color: var(--accent); }
  .field input {
    flex: 1;
    border: 0;
    background: transparent;
    outline: none;
    padding: 16px 4px 16px 16px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 16px;
    color: var(--text);
  }
  .field input::placeholder { color: var(--text-dim); }
  .field button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 46px;
    height: 46px;
    margin: 4px;
    border: 0;
    border-radius: 3px;
    background: var(--accent);
    color: var(--bg);
    cursor: pointer;
    flex-shrink: 0;
    transition: opacity 0.15s ease;
  }
  html[data-theme="dark"] .field button { color: #0A0A0C; }
  .field button:hover { opacity: 0.85; }
  .field button svg { width: 17px; height: 17px; }
  .hint {
    margin: 10px 2px 0;
    font-size: 13px;
    color: var(--text-dim);
    min-height: 18px;
  }
  .hint.error { color: var(--warn); }

  .trace {
    display: flex;
    align-items: center;
    gap: 0;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-dim);
  }
  .trace .node { display: flex; flex-direction: column; align-items: center; gap: 8px; flex-shrink: 0; }
  .trace .node span.sq {
    width: 9px; height: 9px;
    border: 1px solid var(--text-dim);
  }
  .trace .node.active span.sq { background: var(--accent); border-color: var(--accent); }
  .trace .line {
    flex: 1;
    height: 1px;
    background: var(--border);
    position: relative;
    margin: 0 -1px;
    top: -13px;
  }
  .trace .line .pulse {
    position: absolute;
    top: -2px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent);
    animation: travel 3.2s linear infinite;
  }
  @keyframes travel {
    0% { left: 0%; opacity: 0; }
    8% { opacity: 1; }
    92% { opacity: 1; }
    100% { left: 100%; opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .trace .line .pulse { animation: none; opacity: 0.6; left: 50%; }
  }

  footer {
    margin-top: 64px;
    padding-top: 20px;
    border-top: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--text-dim);
    letter-spacing: 0.04em;
  }

  @media (max-width: 460px) {
    .trace .node span.label { display: none; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="mark"><span class="dot"></span>relay</div>
      <div class="header-right">
      __RELAY_HEADER_ACTIONS__
      </div>
    </header>

    <main>
      <p class="eyebrow">// relay</p>
      <h1>Route any address<br>through here.</h1>
      <p class="sub">Enter a URL. It loads through this relay, links and scripts included, without leaving the address bar.</p>

      <form id="goForm" autocomplete="off">
        <div class="field">
          <input id="urlInput" type="text" inputmode="url" placeholder="example.com/path" spellcheck="false" autocomplete="off" autocapitalize="none" autocorrect="off" enterkeyhint="go">
          <button type="submit" aria-label="Go">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square">
              <path d="M4 12h15M13 6l6 6-6 6"></path>
            </svg>
          </button>
        </div>
        <p class="hint" id="hint">Prefix is optional — https:// is assumed.</p>
      </form>

      <div class="trace" id="trace">
        <div class="node active"><span class="sq"></span><span class="label">you</span></div>
        <div class="line"><span class="pulse"></span></div>
        <div class="node"><span class="sq"></span><span class="label">relay</span></div>
        <div class="line"><span class="pulse" style="animation-delay: 1.6s;"></span></div>
        <div class="node"><span class="sq"></span><span class="label">target</span></div>
      </div>
      __RELAY_NOTICE__
    </main>

    <footer>
      <span id="originLabel"></span>
      <span>build v0.14.0 · path-embedded</span>
    </footer>
  </div>

<script>
(function() {
  document.getElementById('originLabel').textContent = location.origin.replace(/^https?:\\/\\//, '');

  var input = document.getElementById('urlInput');
  var hint = document.getElementById('hint');
  var trace = document.getElementById('trace');

  // Desktop-only autofocus: on phones, stealing focus on load pops the
  // keyboard up over the page before the visitor has chosen to type. Focus
  // is still automatic for mouse/trackpad devices (precise pointers).
  try {
    if (!window.matchMedia || window.matchMedia('(pointer: fine)').matches) input.focus();
  } catch (e) {}

  function go() {
    var val = input.value.trim();
    if (!val) { hint.textContent = 'Enter an address first.'; hint.className = 'hint error'; return; }
    if (!/^https?:\\/\\//i.test(val)) val = 'https://' + val;
    try {
      var u = new URL(val);
      if (u.origin === location.origin) {
        hint.textContent = "That's this relay's own address — enter the site you want to visit instead.";
        hint.className = 'hint error';
        return;
      }
      trace.classList.add('sending');
      window.location.href = location.origin + '/' + u.href;
    } catch (e) {
      hint.textContent = 'That address doesn\\'t look valid.';
      hint.className = 'hint error';
    }
  }

  document.getElementById('goForm').addEventListener('submit', function(e) {
    e.preventDefault();
    go();
  });

  input.addEventListener('input', function() {
    hint.textContent = 'Prefix is optional — https:// is assumed.';
    hint.className = 'hint';
  });
})();
</script>
</body>
</html>`;
// Shared error page — same design tokens, fonts, and theme toggle as
// HOME_HTML, kept as a separate template so the working homepage is never
// touched by changes here. status/title/message/detail/targetUrl are all
// escaped before interpolation.
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function errorPage({ status, title, message, detail, targetUrl, proxyOrigin }) {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeDetail = detail ? escapeHtml(detail) : '';
  const safeTarget = targetUrl ? escapeHtml(targetUrl) : '';
  const homeUrl = escapeHtml(proxyOrigin + '/');

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="format-detection" content="telephone=no">
<meta name="theme-color" content="#FFFFFF">
<title>${status} — Relay</title>
<script>try{var t=localStorage.getItem('relay-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t);}catch(e){}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<noscript><link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet"></noscript>
<style>
  :root {
    --bg: #FFFFFF;
    --surface: #F6F6F5;
    --border: #E1E1DE;
    --text: #131316;
    --text-dim: #6C6C72;
    --accent: #2547F4;
    --accent-dim: #E9ECFE;
    --warn: #C7431E;
  }
  html[data-theme="dark"] {
    --bg: #0A0A0C;
    --surface: #151517;
    --border: #29292D;
    --text: #F1F1EF;
    --text-dim: #8B8B91;
    --accent: #6C89FF;
    --accent-dim: #16193A;
    --warn: #FF8A63;
  }
  * { box-sizing: border-box; }
  button, a, input { touch-action: manipulation; }
  [hidden] { display: none !important; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: 'Space Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    -webkit-font-smoothing: antialiased;
    -webkit-tap-highlight-color: transparent;
    transition: background 0.25s ease, color 0.25s ease;
  }
  .wrap {
    min-height: 100%;
    display: flex;
    flex-direction: column;
    max-width: 640px;
    margin: 0 auto;
    padding: max(28px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) max(60px, calc(40px + env(safe-area-inset-bottom))) max(24px, env(safe-area-inset-left));
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: clamp(48px, 12vh, 96px);
  }
  .mark {
    display: flex;
    align-items: center;
    gap: 10px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    letter-spacing: 0.08em;
    color: var(--text-dim);
    text-transform: uppercase;
    text-decoration: none;
  }
  .mark .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--warn);
  }
  .theme-toggle {
    width: 38px;
    height: 38px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--surface);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    color: var(--text);
    transition: border-color 0.15s ease;
  }
  .theme-toggle:hover { border-color: var(--text-dim); }
  .theme-toggle svg { width: 15px; height: 15px; }

  main { flex: 1; }

  .code {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--warn);
    margin: 0 0 14px;
  }
  h1 {
    font-size: clamp(30px, 6vw, 44px);
    font-weight: 600;
    line-height: 1.1;
    letter-spacing: -0.02em;
    margin: 0 0 16px;
  }
  .sub {
    font-size: 16px;
    line-height: 1.5;
    color: var(--text-dim);
    max-width: 50ch;
    margin: 0 0 8px;
  }
  .detail {
    font-size: 14px;
    line-height: 1.5;
    color: var(--text-dim);
    max-width: 50ch;
    margin: 0 0 32px;
  }
  .target {
    display: block;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 12px 14px;
    margin: 0 0 32px;
    word-break: break-all;
  }
  .actions {
    display: flex;
    gap: 12px;
    margin-bottom: 56px;
  }
  .btn {
    font-family: 'Space Grotesk', sans-serif;
    font-size: 14px;
    font-weight: 500;
    text-decoration: none;
    padding: 13px 22px;
    border-radius: 4px;
    cursor: pointer;
    border: 1px solid transparent;
  }
  .btn.primary {
    background: var(--accent);
    color: var(--bg);
    border: 0;
  }
  html[data-theme="dark"] .btn.primary { color: #0A0A0C; }
  .btn.primary:hover { opacity: 0.85; }
  .btn.secondary {
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
  }
  .btn.secondary:hover { border-color: var(--text-dim); }

  .trace {
    display: flex;
    align-items: center;
    gap: 0;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--text-dim);
  }
  .trace .node { display: flex; flex-direction: column; align-items: center; gap: 8px; flex-shrink: 0; }
  .trace .node span.sq { width: 9px; height: 9px; border: 1px solid var(--text-dim); }
  .trace .node.active span.sq { background: var(--accent); border-color: var(--accent); }
  .trace .node.broken span.sq { background: var(--warn); border-color: var(--warn); }
  .trace .line { flex: 1; height: 1px; background: var(--border); margin: 0 -1px; top: -13px; position: relative; }
  .trace .line.broken { background: repeating-linear-gradient(90deg, var(--warn), var(--warn) 4px, transparent 4px, transparent 8px); }

  footer {
    margin-top: auto;
    padding-top: 20px;
    border-top: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    font-family: 'JetBrains Mono', monospace;
    font-size: 11px;
    color: var(--text-dim);
    letter-spacing: 0.04em;
  }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="mark" href="/"><span class="dot"></span>relay</a>
      <button class="theme-toggle" id="themeToggle" aria-label="Switch theme" type="button">
        <svg id="themeIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
          <circle cx="12" cy="12" r="4.6"></circle>
          <path d="M12 2.4v2.4M12 19.2v2.4M4.4 12H2M22 12h-2.4M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M5.6 18.4l1.7-1.7M16.7 7.3l1.7-1.7"></path>
        </svg>
      </button>
    </header>

    <main>
      <p class="code">// error ${status}</p>
      <h1>${safeTitle}</h1>
      <p class="sub">${safeMessage}</p>
      ${safeDetail ? `<p class="detail">${safeDetail}</p>` : ''}
      ${safeTarget ? `<code class="target">${safeTarget}</code>` : ''}

      <div class="actions">
        <a class="btn primary" href="${homeUrl}">Back to relay</a>
        <button class="btn secondary" id="goBackBtn" type="button">Go back</button>
      </div>

      <div class="trace">
        <div class="node active"><span class="sq"></span><span>you</span></div>
        <div class="line"></div>
        <div class="node active"><span class="sq"></span><span>relay</span></div>
        <div class="line broken"></div>
        <div class="node broken"><span class="sq"></span><span>target</span></div>
      </div>
    </main>

    <footer>
      <span id="originLabel"></span>
      <span>status ${status}</span>
    </footer>
  </div>

<script>
(function() {
  var root = document.documentElement;
  var sunPath = 'M12 2.4v2.4M12 19.2v2.4M4.4 12H2M22 12h-2.4M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M5.6 18.4l1.7-1.7M16.7 7.3l1.7-1.7';
  var moonPath = 'M20 14.6A8.4 8.4 0 1 1 9.4 4a6.7 6.7 0 0 0 10.6 10.6z';

  function applyIcon(theme) {
    var circle = document.querySelector('#themeIcon circle');
    var path = document.querySelector('#themeIcon path');
    if (theme === 'dark') {
      if (circle) circle.setAttribute('r', '0');
      path.setAttribute('d', moonPath);
    } else {
      if (circle) circle.setAttribute('r', '4.6');
      path.setAttribute('d', sunPath);
    }
  }

  var saved = null;
  try { saved = localStorage.getItem('relay-theme'); } catch (e) {}
  var theme = saved || 'light';
  root.setAttribute('data-theme', theme);
  applyIcon(theme);

  // Keep the mobile browser's chrome (address-bar / status-bar tint) in sync
  // with the theme, instead of always advertising the light color.
  var metaTheme = document.querySelector('meta[name="theme-color"]');
  function applyThemeColor(t) {
    if (metaTheme) metaTheme.setAttribute('content', t === 'dark' ? '#0A0A0C' : '#FFFFFF');
  }
  applyThemeColor(theme);

  document.getElementById('themeToggle').addEventListener('click', function() {
    theme = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', theme);
    applyIcon(theme);
    applyThemeColor(theme);
    try { localStorage.setItem('relay-theme', theme); } catch (e) {}
  });

  document.getElementById('originLabel').textContent = location.origin.replace(/^https?:\\/\\//, '');

  document.getElementById('goBackBtn').addEventListener('click', function() {
    // history.length > 1 means there's actually somewhere to go back to —
    // if this page was the first entry in the tab (a directly pasted or
    // bookmarked URL), history.back() would otherwise silently do nothing.
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = '${homeUrl}';
    }
  });
})();
</script>
</body>
</html>`;
}

function errorResponse(proxyOrigin, status, title, message, detail, targetUrl) {
  return new Response(errorPage({ status, title, message, detail, targetUrl, proxyOrigin }), {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

// The homepage is identical for every request with the same feature flags, so
// it is built once per isolate instead of re-running template replacements on
// every visit. Keyed on the only input it has.
const HOME_HTML_CACHE = { key: '', html: '' };
function buildHomeHtml(hasPassword) {
  const key = hasPassword ? 'P' : 'p';
  if (HOME_HTML_CACHE.key === key) return HOME_HTML_CACHE.html;
  // Everything else (theme, debug bar, IP, cookies, log out, browsing mode)
  // lives on the Settings page.
  const headerButtons = ['<a class="header-btn" href="' + SETTINGS_PATH + '">Settings</a>'];
  const notice = hasPassword
    ? ''
    : '<p class="note">Password protection is off, so anyone with this address can use this relay, and there is no relay login to log out of. Set the <code>PASSWORD</code> secret to turn on a login — a <b>Log out</b> button then appears in Settings.</p>';
  const html = HOME_HTML
    .replace('__RELAY_HEADER_ACTIONS__', headerButtons.join(''))
    .replace('__RELAY_NOTICE__', notice);
  HOME_HTML_CACHE.key = key;
  HOME_HTML_CACHE.html = html;
  return html;
}

// ---- Speed test ---------------------------------------------------------------
// The page (/speedtest) measures the relay one hop at a time, so a slow number can
// be pinned to a hop instead of guessed at:
//   ping   browser <-> Cloudflare edge <-> Worker (and where the edge is)
//   down   Worker -> browser throughput (random bytes made in the Worker)
//   up     browser -> Worker throughput (bytes counted and dropped)
//   fetch  Worker -> a site: time to first byte and speed, measured IN the Worker
//   ws     a WebSocket echo in the Worker (the browser <-> Worker round trip)
// Everything sits behind the password gate, and a request that declares itself
// cross-site is refused (a page on another site must not be able to make the relay
// stream megabytes at you).
// The bytes the speed test downloads. One 8 MB buffer, built once per isolate from a
// random 64 KB block (a memcpy fill, so a cold start costs next to no CPU), and handed
// to the runtime as a plain body: no per-chunk JavaScript runs while it is sent, so the
// Worker's own CPU cannot be what a fast line measures. octet-stream, no-transform.
let SPEED_BUF = null;
function speedBuffer() {
  if (!SPEED_BUF) {
    const block = new Uint8Array(65536);
    crypto.getRandomValues(block);
    SPEED_BUF = new Uint8Array(8388608);
    for (let i = 0; i < SPEED_BUF.length; i += block.length) SPEED_BUF.set(block, i);
  }
  return SPEED_BUF;
}

function speedJson(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

function speedAllowed(request, proxyOrigin) {
  const sfs = request.headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  const origin = request.headers.get('Origin');
  if (origin && origin !== proxyOrigin) return false;
  return true;
}

// ---- Fast.com servers ---------------------------------------------------------
// Fast.com (Netflix) measures against Netflix's own cache servers, which makes a far
// better reference than a test file on one CDN. Its page carries a token; with it the
// API names a few servers (targets), each with a signed URL. The Worker asks for them
// (so the browser needs no key and no CORS to the API) and hands back the download
// URLs; the speed test then reads them directly (your own line) and through the relay
// (the proxy path) and compares the two. The token is read from fast.com's script, with
// the long-published public token as a fallback; targets are cached for two minutes and
// only Netflix hostnames are accepted.
const FAST_FALLBACK_TOKEN = 'YXNkZmFzZGxmbnNkYWZoYXNkZmhrYWxm';
const FAST_HOSTS = /(^|\.)(nflxvideo\.net|netflix\.com)$/i;
let fastCache = { at: 0, value: null };
let fastInflight = null;

async function fastToken() {
  try {
    const home = await fetchWithTimeout('https://fast.com/', { headers: { 'User-Agent': FALLBACK_USER_AGENT, 'Accept': 'text/html' } }, 5000);
    const m = /src="(\/app-[^"]+\.js)"/.exec(await home.text());
    if (m) {
      const js = await fetchWithTimeout('https://fast.com' + m[1], { headers: { 'User-Agent': FALLBACK_USER_AGENT } }, 5000);
      const t = /token:"([^"]+)"/.exec(await js.text());
      if (t) return t[1];
    }
  } catch {
    // use the fallback token
  }
  return FAST_FALLBACK_TOKEN;
}

async function fastTargets() {
  const now = Date.now();
  if (fastCache.value && now - fastCache.at < 120000) return fastCache.value;
  if (fastInflight) return fastInflight;
  fastInflight = (async () => {
    const token = await fastToken();
    const res = await fetchWithTimeout('https://api.fast.com/netflix/speedtest/v2?https=true&token=' + encodeURIComponent(token) + '&urlCount=5',
      { headers: { 'User-Agent': FALLBACK_USER_AGENT, 'Accept': 'application/json' } }, 8000);
    if (!res.ok) throw new Error('fast.com answered HTTP ' + res.status);
    const j = await res.json();
    const targets = [];
    for (const t of (j && j.targets) || []) {
      try {
        const u = new URL(String(t.url || ''));
        if (u.protocol !== 'https:' || !FAST_HOSTS.test(u.hostname) || isBlockedTarget(u.hostname)) continue;
        u.pathname = u.pathname.replace(/\/+$/, '') + '/range/0-26214400';
        const loc = t.location || {};
        targets.push({ url: u.href, city: String(loc.city || ''), country: String(loc.country || '') });
      } catch {
        // skip a malformed target
      }
    }
    if (!targets.length) throw new Error('fast.com returned no usable servers');
    const c = (j && j.client && j.client.location) || {};
    const value = { targets, token, client: { city: String(c.city || ''), country: String(c.country || '') } };
    fastCache = { at: Date.now(), value };
    return value;
  })();
  try {
    return await fastInflight;
  } finally {
    fastInflight = null;
  }
}

async function handleSpeedApi(request, url, proxyOrigin) {
  if (!speedAllowed(request, proxyOrigin)) return forbiddenPage();
  const op = url.pathname.slice(SPEED_API.length);
  const cf = request.cf || {};

  if (op === 'ping' && (request.method === 'GET' || request.method === 'HEAD')) {
    return speedJson({
      ok: true, colo: cf.colo || null, country: cf.country || null, city: cf.city || null,
      asn: cf.asn || null, org: cf.asOrganization || null, http: cf.httpProtocol || null, tls: cf.tlsVersion || null
    });
  }

  if (op === 'down' && request.method === 'GET') {
    const total = Math.max(1, Math.min(8388608, parseInt(url.searchParams.get('bytes') || '1048576', 10) || 1048576));
    return new Response(speedBuffer().slice(0, total), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff' }
    });
  }

  if (op === 'fast' && request.method === 'GET') {
    try {
      return speedJson(Object.assign({ ok: true }, await fastTargets()));
    } catch (err) {
      return speedJson({ ok: false, error: String((err && err.message) || err).slice(0, 200) }, 502);
    }
  }

  if (op === 'up' && request.method === 'POST') {
    const t0 = Date.now();
    let bytes = 0;
    if (request.body) {
      const reader = request.body.getReader();
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        bytes += r.value.length;
        if (bytes > 64 * 1024 * 1024) {
          try { await reader.cancel(); } catch { /* done */ }
          break;
        }
      }
    }
    return speedJson({ ok: true, bytes, ms: Date.now() - t0 });
  }

  if (op === 'fetch' && request.method === 'GET') {
    let target;
    try {
      target = new URL(url.searchParams.get('url') || '');
    } catch {
      return speedJson({ ok: false, error: 'bad address' }, 400);
    }
    if (!/^https?:$/.test(target.protocol) || target.host === url.host || isBlockedTarget(target.hostname)) {
      return speedJson({ ok: false, error: 'address not allowed' }, 400);
    }
    const cap = Math.max(1000, Math.min(8 * 1024 * 1024, parseInt(url.searchParams.get('bytes') || '2000000', 10) || 2000000));
    const t0 = Date.now();
    try {
      const res = await fetchWithTimeout(target.href, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': request.headers.get('User-Agent') || FALLBACK_USER_AGENT, 'Accept': '*/*', 'Cache-Control': 'no-cache' },
        cf: { cacheTtl: 0 }
      }, 15000);
      const ttfb = Date.now() - t0;
      let bytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          bytes += r.value.length;
          if (bytes >= cap) {
            try { await reader.cancel(); } catch { /* done */ }
            break;
          }
        }
      }
      const total = Date.now() - t0;
      return speedJson({
        ok: true, status: res.status, finalUrl: res.url || target.href, ttfb, total, bytes,
        mbps: total > ttfb && bytes > 50000 ? (bytes * 8) / ((total - ttfb) / 1000) / 1e6 : null,
        type: res.headers.get('content-type') || '', colo: cf.colo || null
      });
    } catch (err) {
      return speedJson({ ok: false, error: String((err && err.message) || err).slice(0, 200), ttfb: Date.now() - t0 });
    }
  }

  return speedJson({ ok: false, error: 'unknown operation' }, 404);
}

// A WebSocket that sends every message straight back, for round-trip timing.
function speedWsEcho(request, proxyOrigin) {
  if (!speedAllowed(request, proxyOrigin)) return forbiddenPage();
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener('message', (e) => {
    try {
      const size = typeof e.data === 'string' ? e.data.length : (e.data.byteLength || 0);
      if (size > 65536) {
        wsSafeClose(server, 4009, 'message too big');
        return;
      }
      server.send(e.data);
    } catch {
      // the other side is gone
    }
  });
  server.addEventListener('close', (e) => wsSafeClose(server, e.code, e.reason));
  return new Response(null, { status: 101, webSocket: client });
}

function speedPage() {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FFFFFF">
<title>Relay — Speed test</title>
<script>try{var t=localStorage.getItem('relay-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t);}catch(e){}</script>
<style>
  :root { --bg:#FFFFFF; --surface:#F6F6F5; --border:#E1E1DE; --text:#131316; --text-dim:#6C6C72; --accent:#2547F4; --warn:#C7431E; --good:#1A7F4B; }
  html[data-theme="dark"] { --bg:#0A0A0C; --surface:#151517; --border:#29292D; --text:#F1F1EF; --text-dim:#8B8B91; --accent:#6C89FF; --warn:#FF8A63; --good:#4CC38A; }
  * { box-sizing: border-box; }
  button, a, input, textarea { touch-action: manipulation; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; -webkit-tap-highlight-color:transparent; }
  .wrap { max-width:720px; margin:0 auto; padding:max(28px, env(safe-area-inset-top)) max(20px, env(safe-area-inset-right)) max(60px, calc(40px + env(safe-area-inset-bottom))) max(20px, env(safe-area-inset-left)); }
  .top a { color:var(--text-dim); text-decoration:none; font-family:ui-monospace,monospace; font-size:13px; letter-spacing:.08em; text-transform:uppercase; }
  h1 { font-size:28px; margin:18px 0 10px; letter-spacing:-0.02em; }
  h2 { font-size:14px; margin:0 0 8px; text-transform:uppercase; letter-spacing:.08em; font-family:ui-monospace,monospace; color:var(--accent); font-weight:500; }
  section { border-top:1px solid var(--border); padding:18px 0; }
  p { font-size:14px; line-height:1.5; color:var(--text-dim); margin:0 0 12px; }
  .sub { font-size:12px; color:var(--text-dim); }
  button, .btn { border:1px solid var(--border); background:var(--surface); color:var(--text); border-radius:4px; padding:10px 16px; cursor:pointer; font-size:14px; font-family:inherit; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button:disabled { opacity:.5; cursor:default; }
  .actions { display:flex; flex-wrap:wrap; gap:10px; margin:12px 0 0; }
  label { display:inline-flex; align-items:center; gap:6px; font-size:14px; margin:0 14px 6px 0; }
  textarea, input[type=text] { width:100%; border:1px solid var(--border); background:var(--surface); color:var(--text); border-radius:4px; padding:10px 12px; font-size:14px; font-family:ui-monospace,monospace; }
  table { width:100%; border-collapse:collapse; font-size:13px; margin:6px 0 4px; }
  td, th { text-align:left; padding:7px 6px; border-bottom:1px solid var(--border); vertical-align:top; overflow-wrap:break-word; }
  th { color:var(--text-dim); font-weight:500; font-size:12px; }
  td.num, th.num { text-align:right; white-space:nowrap; font-family:ui-monospace,monospace; }
  /* The two-column result tables (label, value): a long value (a rate with a failure note) used to
     take the whole width and squeeze the label into a one-letter column. The label keeps a real
     width and never breaks inside a word; the value may wrap. The sites table keeps its nowrap numbers. */
  #rLat td:first-child, #rXfer td:first-child, #rProxy td:first-child, #rWs td:first-child { width:48%; min-width:12ch; word-break:normal; overflow-wrap:normal; }
  #rLat td.num, #rXfer td.num, #rProxy td.num, #rWs td.num { white-space:normal; overflow-wrap:anywhere; }
  .status { font-family:ui-monospace,monospace; font-size:13px; color:var(--text-dim); min-height:20px; margin-top:10px; }
  .bar { height:4px; background:var(--border); border-radius:2px; overflow:hidden; margin-top:8px; }
  .bar > div { height:100%; width:0; background:var(--accent); transition:width .2s; }
  .good { color:var(--good); } .warn { color:var(--warn); }
  .verdict li { font-size:14px; line-height:1.5; margin:0 0 6px; }
  .scroll { overflow-x:auto; }
  .big { font-size:22px; font-weight:600; margin:4px 0 10px; letter-spacing:-0.01em; line-height:1.35; }
  .big small { font-size:13px; font-weight:400; color:var(--text-dim); }
  select { border:1px solid var(--border); background:var(--surface); color:var(--text); border-radius:4px; padding:6px 8px; font-size:14px; font-family:inherit; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top"><a href="/settings">&larr; Settings</a></div>
  <h1>Speed test</h1>
  <p>Measures the relay one hop at a time: your connection to Cloudflare, the Worker's download and upload speed, Cloudflare to the sites you list (compared with reaching them directly), and a WebSocket round trip, which is what multiplayer games feel. A full run takes about a minute and moves as much data as your connection carries in about thirty seconds, bounded by the data limit below. Nothing is stored.</p>

  <section>
    <h2>What to run</h2>
    <label><input type="checkbox" id="gLat" checked> Latency</label>
    <label><input type="checkbox" id="gXfer" checked> Download / upload</label>
    <label><input type="checkbox" id="gProxy" checked> Fast.com / file</label>
    <label><input type="checkbox" id="gSites" checked> Sites</label>
    <label><input type="checkbox" id="gWs" checked> WebSocket</label>
    <p class="sub" style="margin-top:10px">Sites to compare, one address per line (up to 6). Each is timed directly from your browser, through the relay, and from the Worker.</p>
    <textarea id="siteList" rows="4" spellcheck="false" autocapitalize="none" autocorrect="off">https://example.com/
https://www.wikipedia.org/
https://www.cloudflare.com/cdn-cgi/trace</textarea>
    <label style="margin-top:8px"><input type="checkbox" id="bust" checked> add a cache-busting parameter</label>
    <p class="sub" style="margin:10px 0 6px">Optional: a WebSocket echo server to time through the relay's bridge (the full path a game uses).</p>
    <input type="text" id="wsCustom" placeholder="wss://ws.postman-echo.com/raw" spellcheck="false" autocapitalize="none" autocorrect="off">
    <p class="sub" style="margin:10px 0 6px">Source for the proxy measurement: <b>fast.com</b> (Netflix's servers; also reads your own line directly, for comparison) or the address of any big file pulled through the relay. Empty skips it.</p>
    <input type="text" id="proxyFile" value="fast.com" spellcheck="false" autocapitalize="none" autocorrect="off">
    <label style="margin-top:10px">Data limit per stage <select id="dataCap"><option value="100">100 MB</option><option value="500" selected>500 MB</option><option value="2000">2 GB</option><option value="8000">8 GB</option></select></label>
    <div class="actions">
      <button class="primary" id="runBtn" type="button">Run test</button>
      <button id="stopBtn" type="button" disabled>Stop</button>
      <button id="copyBtn" type="button" disabled>Copy results</button>
    </div>
    <div class="status" id="status"></div>
    <div class="bar"><div id="barFill"></div></div>
  </section>

  <section id="sLat" hidden><h2>Latency</h2><div id="rLat"></div></section>
  <section id="sXfer" hidden><h2>Download and upload</h2><div id="rXfer"></div></section>
  <section id="sProxy" hidden><h2>Through the relay: Fast.com or a real file</h2><div id="rProxy"></div></section>
  <section id="sSites" hidden><h2>Sites</h2><div class="scroll" id="rSites"></div></section>
  <section id="sWs" hidden><h2>WebSocket round trip</h2><div id="rWs"></div></section>
  <section id="sVerdict" hidden><h2>What this means</h2><ul class="verdict" id="rVerdict" style="padding-left:18px;margin:0"></ul></section>
</div>

<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var running = false;
  var ctl = null;
  var report = [];
  var R = {};

  function now() { return performance.now(); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function median(a) {
    if (!a.length) return null;
    var b = a.slice().sort(function (x, y) { return x - y; });
    var m = Math.floor(b.length / 2);
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }
  function ms(v) { return v == null ? 'n/a' : (v < 10 ? v.toFixed(1) : String(Math.round(v))) + ' ms'; }
  function mbps(v) {
    if (v == null || !isFinite(v)) return 'n/a';
    if (v >= 1000) return (v / 1000).toFixed(2) + ' Gbit/s';
    return (v < 10 ? v.toFixed(2) : v.toFixed(1)) + ' Mbit/s';
  }
  function both(v) {
    if (v == null || !isFinite(v)) return 'n/a';
    var m = v / 8;
    return mbps(v) + ' (' + (m >= 100 ? Math.round(m) : m.toFixed(1)) + ' MB/s)';
  }
  function status(t) { $('status').textContent = t; }
  function bar(f) { $('barFill').style.width = Math.max(0, Math.min(1, f)) * 100 + '%'; }
  function show(id) { $(id).hidden = false; }
  function row(label, value, cls) { return '<tr><td>' + esc(label) + '</td><td class="num ' + (cls || '') + '">' + value + '</td></tr>'; }
  function note(line) { report.push(line); }
  function signal() { return ctl ? ctl.signal : undefined; }

  // ---- latency ----------------------------------------------------------------
  async function doLatency() {
    status('Latency...');
    var first = null, info = null, times = [];
    for (var i = 0; i < 12; i++) {
      var t0 = now();
      var r = await fetch('/__relay_speed/ping?i=' + i + '&r=' + Math.random(), { cache: 'no-store', signal: signal() });
      var j = await r.json();
      var dt = now() - t0;
      if (i === 0) { first = dt; info = j; } else { times.push(dt); }
      bar(0.1 * (i + 1) / 12);
      await sleep(60);
    }
    var jit = 0;
    for (var k = 1; k < times.length; k++) jit += Math.abs(times[k] - times[k - 1]);
    jit = times.length > 1 ? jit / (times.length - 1) : 0;
    R.lat = { first: first, min: Math.min.apply(null, times), median: median(times), max: Math.max.apply(null, times), jitter: jit, info: info || {} };
    var inf = R.lat.info;
    var html = '<table>' +
      row('Cloudflare location serving you', esc(inf.colo || 'unknown') + (inf.country ? ' (' + esc(inf.country) + (inf.city ? ', ' + esc(inf.city) : '') + ')' : '')) +
      row('Your network', esc(inf.org || 'unknown')) +
      row('Connection', esc((inf.http || '?') + ' / ' + (inf.tls || '?'))) +
      row('First request (includes connecting)', ms(first)) +
      row('Round trip: best', ms(R.lat.min)) +
      row('Round trip: typical (median)', ms(R.lat.median), R.lat.median < 80 ? 'good' : (R.lat.median > 150 ? 'warn' : '')) +
      row('Round trip: worst', ms(R.lat.max)) +
      row('Jitter (average change between requests)', ms(jit), jit > 30 ? 'warn' : '') + '</table>';
    $('rLat').innerHTML = html;
    show('sLat');
    note('Latency: edge ' + (inf.colo || '?') + ', first ' + ms(first) + ', best ' + ms(R.lat.min) + ', median ' + ms(R.lat.median) + ', worst ' + ms(R.lat.max) + ', jitter ' + ms(jit) + ', ' + (inf.http || '?') + ', network ' + (inf.org || '?'));
  }

  // ---- download / upload ------------------------------------------------------
  // Time-boxed, several connections, and the RATE IS THE BEST SUSTAINED WINDOW of the run
  // (at least 2 s, 40% of the stage), not an average over the whole of it: a connection
  // needs time to fill (a 500 ms round trip needs seconds), and an average that includes
  // that ramp-up reads far below the real speed. The best 1 s window is shown too. Every
  // stage stops at the data limit, has a stall guard, keeps the reason of any failure, and
  // a failed request is retried (on the next server for Fast.com) instead of ending it.
  var UPBUF = null;
  function upBuffer() {
    if (!UPBUF) {
      UPBUF = new Uint8Array(4194304);
      for (var i = 0; i < UPBUF.length; i += 65536) crypto.getRandomValues(UPBUF.subarray(i, i + 65536));
    }
    return UPBUF;
  }
  function capBytes() { return (parseInt($('dataCap').value, 10) || 500) * 1048576; }
  function stopErr() { var e = new Error('Stopped'); e.name = 'AbortError'; return e; }
  function megabytes(b) { return (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB'; }
  function failText(r) { return 'failed (' + esc(r.err || (r.status ? 'HTTP ' + r.status : 'no data came back')) + ')'; }
  function rate(r) {
    if (r.sustained == null) return '<span class="warn">' + failText(r) + '</span>';
    return both(r.sustained) + (r.fails ? ' <span class="warn">(' + r.fails + ' failed request' + (r.fails === 1 ? '' : 's') + (r.err ? ': ' + esc(r.err) : '') + ')</span>' : '');
  }
  function bestWindow(samples, minMs) {
    var best = null;
    for (var a = 0; a < samples.length; a++) {
      for (var b = a + 1; b < samples.length; b++) {
        var w = samples[b][0] - samples[a][0];
        if (w >= minMs) {
          var m = (samples[b][1] - samples[a][1]) * 8 / (w / 1000) / 1e6;
          if (best == null || m > best) best = m;
          break;
        }
      }
    }
    return best;
  }
  function summarize(samples, total, elapsed, fails, httpStatus, err) {
    var res = { bytes: total, seconds: elapsed / 1000, sustained: null, peak: null, fails: fails, status: httpStatus, err: err };
    if (!total) return res;
    var win = Math.min(Math.max(2000, elapsed * 0.4), elapsed * 0.98);
    var sustained = bestWindow(samples, win);
    if (sustained == null && elapsed > 50) sustained = total * 8 / (elapsed / 1000) / 1e6;
    var peak = bestWindow(samples, 1000);
    if (peak == null || (sustained != null && peak < sustained)) peak = sustained;
    res.sustained = sustained;
    res.peak = peak;
    return res;
  }
  async function timedStreams(makeUrl, streams, ms, maxBytes) {
    var outer = signal();
    var inner = new AbortController();
    if (outer) outer.addEventListener('abort', function () { inner.abort(); });
    var guard = setTimeout(function () { inner.abort(); }, ms + 2500);
    var t0 = now();
    var end = t0 + ms;
    var total = 0;
    var fails = 0;
    var lastStatus = null;
    var lastErr = '';
    var ttfbs = [];
    var samples = [[t0, 0]];
    var timer = setInterval(function () { samples.push([now(), total]); }, 200);
    async function worker() {
      var mine = 0;
      while (now() < end && mine < 4 && total < maxBytes && !inner.signal.aborted) {
        try {
          var q0 = now();
          var r = await fetch(makeUrl(), { cache: 'no-store', signal: inner.signal });
          ttfbs.push(now() - q0);
          lastStatus = r.status;
          if (!r.ok || !r.body) {
            fails++;
            mine++;
            lastErr = 'HTTP ' + r.status;
            try { if (r.body) r.body.cancel(); } catch (e) {}
            await sleep(300);
            continue;
          }
          var reader = r.body.getReader();
          for (;;) {
            var c = await reader.read();
            if (c.done) break;
            total += c.value.length;
            if (now() >= end || total >= maxBytes) {
              try { await reader.cancel(); } catch (e) {}
              break;
            }
          }
        } catch (e) {
          if (inner.signal.aborted) return;
          fails++;
          mine++;
          lastErr = (e && e.message) || 'network error';
          await sleep(300);
        }
      }
    }
    var list = [];
    for (var i = 0; i < streams; i++) list.push(worker());
    await Promise.all(list);
    clearInterval(timer);
    clearTimeout(guard);
    var tEnd = now();
    samples.push([tEnd, total]);
    if (outer && outer.aborted) throw stopErr();
    var res = summarize(samples, total, tEnd - t0, fails, lastStatus, lastErr);
    res.ttfb = ttfbs.length ? median(ttfbs) : null;
    res.requests = ttfbs.length;
    return res;
  }
  // Upload progress is the bytes the browser has handed to the network, reported by
  // XMLHttpRequest while the request is still going; a whole request does not have to
  // finish for the bytes to count (a slow uplink may not finish one in the time).
  function xhrPost(url, body, onBytes, sig) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      var last = 0;
      x.open('POST', url);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.upload.onprogress = function (e) {
        var d = e.loaded - last;
        if (d > 0) { onBytes(d); last = e.loaded; }
      };
      x.onload = function () {
        if (body.length > last) { onBytes(body.length - last); last = body.length; }
        resolve(x.status);
      };
      x.onerror = function () { reject(new Error('network error')); };
      x.onabort = function () { reject(new Error('aborted')); };
      if (sig) sig.addEventListener('abort', function () { try { x.abort(); } catch (e) {} });
      x.send(body);
    });
  }
  async function timedUpload(streams, ms, maxBytes) {
    var outer = signal();
    var inner = new AbortController();
    if (outer) outer.addEventListener('abort', function () { inner.abort(); });
    var stopTimer = setTimeout(function () { inner.abort(); }, ms);
    var buf = upBuffer();
    var size = 262144;
    var t0 = now();
    var end = t0 + ms;
    var total = 0;
    var fails = 0;
    var lastStatus = null;
    var lastErr = '';
    var samples = [[t0, 0]];
    var timer = setInterval(function () { samples.push([now(), total]); }, 200);
    async function worker() {
      var mine = 0;
      while (now() < end && mine < 4 && total < maxBytes && !inner.signal.aborted) {
        try {
          var s0 = now();
          var st = await xhrPost('/__relay_speed/up', buf.subarray(0, size), function (n) { total += n; }, inner.signal);
          lastStatus = st;
          if (st === 200 && now() - s0 < 2000) size = Math.min(size * 2, 4194304);
          if (st !== 200) {
            fails++;
            mine++;
            lastErr = 'HTTP ' + st;
            await sleep(300);
          }
        } catch (e) {
          if (inner.signal.aborted) return;
          fails++;
          mine++;
          lastErr = (e && e.message) || 'network error';
          await sleep(300);
        }
      }
    }
    var list = [];
    for (var i = 0; i < streams; i++) list.push(worker());
    await Promise.all(list);
    clearInterval(timer);
    clearTimeout(stopTimer);
    var tEnd = now();
    samples.push([tEnd, total]);
    if (outer && outer.aborted) throw stopErr();
    return summarize(samples, total, tEnd - t0, fails, lastStatus, lastErr);
  }
  async function doTransfer() {
    var cap = capBytes();
    var url = function () { return '/__relay_speed/down?bytes=8388608&r=' + Math.random(); };
    status('Download, one connection (4 s)...');
    var one = await timedStreams(url, 1, 4000, cap);
    bar(0.12);
    status('Download, 6 connections (8 s)...');
    var many = await timedStreams(url, 6, 8000, cap);
    bar(0.24);
    status('Upload, 4 connections (8 s)...');
    var up = await timedUpload(4, 8000, cap);
    bar(0.34);
    var best = Math.max(one.sustained || 0, many.sustained || 0) || null;
    R.xfer = { down: { mbps: one.sustained }, par: { mbps: many.sustained }, up: { mbps: up.sustained }, best: best, peak: many.peak };
    var head = best != null
      ? '<div class="big">Download ' + both(best) + '<br>Upload ' + rate(up) +
        '<br><small>peak download second: ' + mbps(Math.max(one.peak || 0, many.peak || 0) || null) + '</small></div>'
      : '<p class="warn">No download data came back from the Worker: ' + failText(many.bytes ? many : (one.err ? one : many)) + '.</p>';
    var html = head + '<table>' +
      row('Download, one connection (sustained)', rate(one)) +
      row('Download, one connection (best second)', mbps(one.peak)) +
      row('Download, 6 connections (sustained)', rate(many), many.sustained > 25 ? 'good' : (many.sustained != null && many.sustained < 5 ? 'warn' : '')) +
      row('Download, 6 connections (best second)', mbps(many.peak)) +
      row('Upload, 4 connections (sustained)', rate(up), up.sustained != null && up.sustained < 3 ? 'warn' : '') +
      row('First byte of a download (median of ' + (one.requests + many.requests) + ' requests)', ms(median([one.ttfb, many.ttfb].filter(function (v) { return v != null; })))) +
      row('Data moved', megabytes(one.bytes + many.bytes + up.bytes)) + '</table>' +
      '<p class="sub">Each rate is the best sustained window of the run (at least 2 s), after the connections have filled, in megabits per second (Mbit/s, Gbit/s) with megabytes per second in brackets. This is the speed between you and the Worker; the Fast.com section below includes the sites on the other side as well. Upload counts bytes as they leave the browser.</p>';
    $('rXfer').innerHTML = html;
    show('sXfer');
    note('Transfer: download ' + (best != null ? both(best) : 'failed (' + (many.err || one.err || 'no data') + ')') + ' (best of one / six connections), upload ' + (up.sustained != null ? both(up.sustained) : 'failed (' + (up.err || 'no data') + ')') + ', peak ' + mbps(many.peak) + ', moved ' + megabytes(one.bytes + many.bytes + up.bytes));
  }
  async function fastSource() {
    var r = await fetch('/__relay_speed/fast', { cache: 'no-store', signal: signal() });
    var j = null;
    try { j = await r.json(); } catch (e) {}
    if (!j || !j.ok || !j.targets || !j.targets.length) throw new Error((j && j.error) || ('HTTP ' + r.status));
    return j;
  }
  function hostIs(h, d) { return h === d || h.slice(-(d.length + 1)) === '.' + d; }
  // Fast.com chooses servers by the address that asks. The Worker asked, so its list is the
  // servers near the WORKER (what the relay really uses). For the direct reading the browser
  // asks the API itself, which names the servers near YOU, as fast.com does.
  async function nearTargets(token) {
    var r = await fetch('https://api.fast.com/netflix/speedtest/v2?https=true&token=' + encodeURIComponent(token) + '&urlCount=5', { cache: 'no-store', credentials: 'omit', signal: signal() });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    var j = await r.json();
    var out = [];
    var list = (j && j.targets) || [];
    for (var i = 0; i < list.length; i++) {
      try {
        var u = new URL(String(list[i].url || ''));
        if (u.protocol !== 'https:' || !(hostIs(u.hostname, 'nflxvideo.net') || hostIs(u.hostname, 'netflix.com'))) continue;
        var p = u.pathname;
        while (p.length && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
        u.pathname = p + '/range/0-26214400';
        var loc = list[i].location || {};
        out.push({ url: u.href, city: String(loc.city || ''), country: String(loc.country || '') });
      } catch (e) {}
    }
    if (!out.length) throw new Error('no usable servers');
    return out;
  }
  function place(list) {
    var t = list && list[0];
    return t && t.city ? t.city + (t.country ? ', ' + t.country : '') : 'unknown place';
  }
  function bestOf(list) {
    var b = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].sustained != null && (b == null || list[i].sustained > b.sustained)) b = list[i];
    }
    return b || list[0];
  }
  async function doProxied() {
    var u = $('proxyFile').value.trim();
    if (!u) return;
    var cap = capBytes();
    var isFast = u.toLowerCase() === 'fast.com' || u.toLowerCase() === 'fast';
    var direct = null;
    var directRounds = [];
    var relayRounds = [];
    var one;
    var many;
    var where;
    var nearNote = '';
    if (isFast) {
      status('Looking up Fast.com servers...');
      var src;
      try {
        src = await fastSource();
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        $('rProxy').innerHTML = '<p class="warn">Fast.com servers are not available right now (' + esc(e && e.message ? e.message : 'unknown') + '). Put the address of a big file in the field above to test the proxy path with that instead.</p>';
        show('sProxy');
        note('Fast.com: unavailable (' + (e && e.message) + ')');
        return;
      }
      var relayList = src.targets;
      var nearList = null;
      try {
        nearList = await nearTargets(src.token);
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        nearNote = e && e.message ? e.message : 'blocked';
      }
      var directList = nearList || relayList;
      var rn = 0;
      var dn = 0;
      var nextRelay = function () { return relayList[rn++ % relayList.length].url; };
      var nextDirect = function () { return directList[dn++ % directList.length].url; };
      var mk = function () { return '/' + nextRelay(); };
      where = 'direct: ' + place(directList) + (nearList ? ' (servers near you)' : ' (servers near the Worker: the Fast.com API could not be read from the browser: ' + nearNote + ')') + '; through the relay: ' + place(relayList) + ' (servers near the Worker)';
      for (var round = 1; round <= 2; round++) {
        status('Direct from your browser, 6 connections, round ' + round + ' of 2 (6 s)...');
        directRounds.push(await timedStreams(nextDirect, 6, 6000, cap));
        bar(0.45 + round * 0.04);
        if (round === 1) {
          status('Through the relay: one connection (6 s)...');
          one = await timedStreams(mk, 1, 6000, cap);
        }
        status('Through the relay, 6 connections, round ' + round + ' of 2 (8 s)...');
        relayRounds.push(await timedStreams(mk, 6, 8000, cap));
        bar(0.5 + round * 0.05);
      }
      direct = bestOf(directRounds);
      many = bestOf(relayRounds);
    } else {
      if (u.indexOf('http') !== 0) u = 'https://' + u;
      var mk2 = function () { return '/' + bust(u); };
      where = u;
      status('Through the relay: one connection (6 s)...');
      one = await timedStreams(mk2, 1, 6000, cap);
      status('Through the relay: 6 connections (8 s)...');
      many = await timedStreams(mk2, 6, 8000, cap);
      relayRounds.push(many);
    }
    R.proxy = { one: one, many: many, direct: direct, directRounds: directRounds, relayRounds: relayRounds };
    var best = Math.max(one.sustained || 0, many.sustained || 0) || null;
    var html;
    if (best == null) {
      html = '<p class="warn">Nothing came down through the relay: ' + failText(many.err || many.status ? many : one) + '. ' + (isFast ? '' : 'Check the address: it must be a file big enough to download for a few seconds.') + '</p>';
    } else {
      var directBest = direct && direct.sustained != null ? direct.sustained : null;
      var rows = '';
      for (var a = 0; a < directRounds.length; a++) rows += row('Your line, direct, round ' + (a + 1) + ' (6 connections)', rate(directRounds[a]));
      rows += row('Through the relay, one connection', rate(one));
      for (var b = 0; b < relayRounds.length; b++) rows += row('Through the relay, 6 connections' + (relayRounds.length > 1 ? ', round ' + (b + 1) : ''), rate(relayRounds[b]));
      html = '<div class="big">' + (directBest != null ? 'Your line, direct: ' + both(directBest) + '<br>' : '') + 'Through the relay: ' + both(best) +
        (directBest != null ? '<br><small>the relay delivers ' + Math.round(best / directBest * 100) + '% of your direct speed (best round of each)</small>' : '') + '</div><table>' +
        rows +
        row('Through the relay, 6 connections (best second)', mbps(many.peak)) +
        row('First byte through the relay (median of ' + (one.requests + many.requests) + ' requests)', ms(median([one.ttfb, many.ttfb].filter(function (v) { return v != null; })))) +
        (direct ? row('First byte direct (median of ' + direct.requests + ' requests)', ms(direct.ttfb)) : '') +
        row('Servers', esc(where)) +
        row('Data moved', megabytes((direct ? directRounds.reduce(function (t, x) { return t + x.bytes; }, 0) : 0) + one.bytes + relayRounds.reduce(function (t, x) { return t + x.bytes; }, 0))) + '</table>' +
        '<p class="sub">' + (isFast ? 'The Netflix Fast.com servers. "Direct" is your browser straight to servers near you (the speed of your own connection); "through the relay" is files from servers near the Worker, fetched by the Worker and streamed to you: the whole proxy path. Direct and relay are measured in two interleaved rounds and the best round of each is used, so a drifting connection does not favour one. Do not run Fast.com or anything heavy in another tab while this runs. If the direct row failed, the servers did not allow the browser to read them (CORS) and only the relay rows count.' : 'A real file, fetched by the Worker from the site and streamed to you: this is the whole proxy path.') + '</p>';
    }
    $('rProxy').innerHTML = html;
    show('sProxy');
    note((isFast ? 'Fast.com' : 'Proxied file ' + u) + ': ' + (direct ? 'direct ' + (direct.sustained != null ? both(direct.sustained) : 'failed (' + (direct.err || 'no data') + ')') + ' (rounds: ' + directRounds.map(function (x) { return x.sustained != null ? mbps(x.sustained) : 'failed'; }).join(', ') + '; first byte ' + ms(direct.ttfb) + '), ' : '') + 'through the relay one connection ' + (one.sustained != null ? both(one.sustained) : 'failed (' + (one.err || 'no data') + ')') + ', 6 connections ' + (many.sustained != null ? both(many.sustained) : 'failed (' + (many.err || 'no data') + ')') + ' (rounds: ' + relayRounds.map(function (x) { return x.sustained != null ? mbps(x.sustained) : 'failed'; }).join(', ') + '; first byte ' + ms(many.ttfb) + '), peak ' + mbps(many.peak) + '; ' + where);
  }

  // ---- sites ------------------------------------------------------------------
  function bust(u) {
    if (!$('bust').checked) return u;
    return u + (u.indexOf('?') === -1 ? '?' : '&') + '__speed=' + Math.random().toString(36).slice(2, 10);
  }
  async function timeDirect(u) {
    var t0 = now();
    try {
      await fetch(bust(u), { mode: 'no-cors', cache: 'no-store', signal: signal() });
      return { ttfb: now() - t0 };
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { error: 'blocked or failed' };
    }
  }
  async function timeRelay(u) {
    var t0 = now();
    try {
      var r = await fetch('/' + bust(u), { cache: 'no-store', signal: signal() });
      var ttfb = now() - t0;
      var buf = await r.arrayBuffer();
      return { ttfb: ttfb, total: now() - t0, status: r.status, bytes: buf.byteLength };
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { error: 'failed' };
    }
  }
  async function timeWorker(u) {
    try {
      var r = await fetch('/__relay_speed/fetch?url=' + encodeURIComponent(bust(u)) + '&bytes=2000000', { cache: 'no-store', signal: signal() });
      return await r.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { ok: false, error: 'failed' };
    }
  }
  async function doSites() {
    var urls = $('siteList').value.split('\\n').map(function (l) { return l.trim(); }).filter(function (l) { return l; }).slice(0, 6);
    var rows = [];
    R.sites = [];
    for (var i = 0; i < urls.length; i++) {
      var u = urls[i];
      if (u.indexOf('http') !== 0) u = 'https://' + u;
      status('Site ' + (i + 1) + ' of ' + urls.length + ': ' + u);
      await timeDirect(u);
      var d = [], v = [], vt = [], w = [], wt = [];
      var st = null, bytes = null, err = null;
      for (var k = 0; k < 3; k++) {
        var a = await timeDirect(u);
        if (a.ttfb != null) d.push(a.ttfb);
        var b = await timeRelay(u);
        if (b.ttfb != null) { v.push(b.ttfb); vt.push(b.total); st = b.status; bytes = b.bytes; } else { err = b.error; }
        var c = await timeWorker(u);
        if (c && c.ok) { w.push(c.ttfb); wt.push(c.total); } else if (c && c.error) { err = c.error; }
        bar(0.4 + 0.4 * ((i * 3 + k + 1) / (urls.length * 3)));
      }
      var dm = median(d), vm = median(v), vtm = median(vt), wm = median(w);
      var over = dm != null && vm != null ? vm - dm : null;
      R.sites.push({ url: u, direct: dm, relay: vm, relayTotal: vtm, worker: wm, overhead: over, status: st });
      rows.push('<tr><td>' + esc(u) + (err && vm == null ? '<div class="sub warn">' + esc(err) + '</div>' : '') + '</td><td class="num">' + ms(dm) + '</td><td class="num">' + ms(vm) + '</td><td class="num">' + ms(vtm) + '</td><td class="num">' + ms(wm) + '</td><td class="num ' + (over != null && over > 250 ? 'warn' : '') + '">' + (over == null ? 'n/a' : (over >= 0 ? '+' : '') + Math.round(over) + ' ms') + '</td></tr>');
      note('Site ' + u + ': direct ' + ms(dm) + ', via relay first byte ' + ms(vm) + ', via relay total ' + ms(vtm) + ', Worker to site first byte ' + ms(wm) + ', relay overhead ' + (over == null ? 'n/a' : Math.round(over) + ' ms') + (st ? ', HTTP ' + st : ''));
    }
    $('rSites').innerHTML = '<table><tr><th>Site</th><th class="num">Direct, first byte</th><th class="num">Via relay, first byte</th><th class="num">Via relay, whole</th><th class="num">Worker to site, first byte</th><th class="num">Relay overhead</th></tr>' + rows.join('') + '</table>' +
      '<p class="sub">Median of three runs. "Direct" is your browser straight to the site (no-cors, first byte only). The overhead is via-relay minus direct: your connection to Cloudflare plus the Worker\\'s work, minus any shortcut Cloudflare has to the site.</p>';
    show('sSites');
  }

  // ---- WebSocket --------------------------------------------------------------
  function wsEcho(url, count, gap) {
    return new Promise(function (resolve) {
      var res = { ok: false, openMs: null, rtts: [], sent: 0, error: null, code: null };
      var ws, timer, t0 = now();
      try { ws = new WebSocket(url); } catch (e) { res.error = String(e && e.message ? e.message : e); resolve(res); return; }
      ws.onopen = function () {
        res.ok = true;
        res.openMs = now() - t0;
        var i = 0;
        timer = setInterval(function () {
          if (i >= count) {
            clearInterval(timer);
            setTimeout(function () { try { ws.close(); } catch (e) {} }, 1200);
            return;
          }
          try { ws.send('rt:' + i + ':' + now()); res.sent++; } catch (e) {}
          i++;
        }, gap);
      };
      ws.onmessage = function (ev) {
        var d = String(ev.data);
        if (d.indexOf('rt:') === 0) {
          var p = d.split(':');
          var t = parseFloat(p[2]);
          if (!isNaN(t)) res.rtts.push(now() - t);
        }
      };
      ws.onerror = function () { if (!res.ok) res.error = 'could not connect'; };
      ws.onclose = function (ev) { clearInterval(timer); res.code = ev.code; res.reason = ev.reason; resolve(res); };
      setTimeout(function () { try { ws.close(); } catch (e) {} }, count * gap + 9000);
    });
  }
  function wsSummary(r) {
    if (!r.ok) return null;
    var a = r.rtts;
    var jit = 0;
    for (var k = 1; k < a.length; k++) jit += Math.abs(a[k] - a[k - 1]);
    jit = a.length > 1 ? jit / (a.length - 1) : 0;
    return { open: r.openMs, min: a.length ? Math.min.apply(null, a) : null, median: median(a), max: a.length ? Math.max.apply(null, a) : null, jitter: jit, lost: r.sent - a.length, sent: r.sent };
  }
  function wsRows(title, s, r) {
    if (!s) return row(title, esc(r.error || 'failed') + (r.code ? ' (close ' + r.code + (r.reason ? ': ' + esc(r.reason) : '') + ')' : ''), 'warn');
    return row(title + ': connect', ms(s.open)) +
      row(title + ': round trip, median', ms(s.median), s.median < 60 ? 'good' : (s.median > 120 ? 'warn' : '')) +
      row(title + ': best / worst', ms(s.min) + ' / ' + ms(s.max)) +
      row(title + ': jitter', ms(s.jitter), s.jitter > 25 ? 'warn' : '') +
      row(title + ': lost messages', s.lost + ' of ' + s.sent, s.lost > 0 ? 'warn' : '');
  }
  async function doWs() {
    var base = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
    status('WebSocket (Worker echo)...');
    var a = await wsEcho(base + '/__relay_speed/ws', 25, 100);
    bar(0.88);
    var sa = wsSummary(a);
    var html = '<table>' + wsRows('Browser <-> Worker', sa, a);
    var custom = $('wsCustom').value.trim();
    var sb = null, b = null;
    if (custom) {
      status('WebSocket (through the bridge)...');
      b = await wsEcho(base + '/' + custom, 25, 100);
      sb = wsSummary(b);
      html += wsRows('Through the bridge to ' + esc(custom), sb, b);
    }
    $('rWs').innerHTML = html + '</table><p class="sub">A game sends many small messages and waits for the answer; the round-trip time is its lag, and jitter is how much that lag changes.</p>';
    show('sWs');
    R.ws = sa;
    R.wsBridge = sb;
    note('WebSocket (Worker echo): ' + (sa ? 'median ' + ms(sa.median) + ', best ' + ms(sa.min) + ', worst ' + ms(sa.max) + ', jitter ' + ms(sa.jitter) + ', lost ' + sa.lost + '/' + sa.sent : 'failed: ' + (a.error || a.code)));
    if (custom) note('WebSocket (bridge to ' + custom + '): ' + (sb ? 'median ' + ms(sb.median) + ', best ' + ms(sb.min) + ', worst ' + ms(sb.max) + ', jitter ' + ms(sb.jitter) + ', lost ' + sb.lost + '/' + sb.sent : 'failed: ' + (b.error || b.code) + (b.reason ? ' ' + b.reason : '')));
  }

  // ---- verdict ----------------------------------------------------------------
  function verdict() {
    var out = [];
    var L = R.lat, X = R.xfer, S = R.sites || [];
    if (L) {
      var m = L.median;
      out.push(m < 40 ? 'Your connection to Cloudflare is very fast (' + ms(m) + ').' : m < 100 ? 'Your connection to Cloudflare is good (' + ms(m) + ').' : m < 200 ? 'Your connection to Cloudflare is slow-ish (' + ms(m) + '); every request pays this.' : 'Your connection to Cloudflare is slow (' + ms(m) + '): every request, and every game message, pays this. Check which Cloudflare location serves you and your own network first.');
      var netOrg = L.info && L.info.org ? String(L.info.org) : '';
      if (m >= 100 && /vpn|datacamp|m247|cdn77|hosting|digitalocean|ovh|hetzner|choopa|vultr|linode|leaseweb|tzulo|quadranet|server|cloud/i.test(netOrg)) out.push('Your network (' + netOrg + ') looks like a VPN or hosting provider: the long round trips probably come from that route, not from the relay.');
      if (L.jitter > 30) out.push('Latency varies a lot (jitter ' + ms(L.jitter) + '): games and video may stutter even if the average is fine.');
      if (L.info && L.info.http && L.info.http.indexOf('HTTP/1') === 0) out.push('The connection to the relay is ' + L.info.http + ', not HTTP/2 or HTTP/3: many requests in parallel will be slower.');
    }
    if (X) {
      var d = X.best != null ? X.best : 0;
      out.push(d > 100 ? 'Download through the relay is fast (' + mbps(d) + ').' : d > 25 ? 'Download through the relay is fine for video and large files (' + mbps(d) + ').' : d > 5 ? 'Download through the relay is modest (' + mbps(d) + '): large files and video will be slow.' : 'Download through the relay is slow (' + mbps(d) + ').');
      if (X.par.mbps != null && X.down.mbps != null && X.par.mbps < X.down.mbps * 0.8) out.push('Six connections at once were not faster than one: the limit is your connection or the relay, not the number of requests.');
      if (X.up.mbps != null && X.up.mbps < d * 0.05) out.push('Upload is much slower than download (' + mbps(X.up.mbps) + '): uploads and posting large forms will feel slow.');
    }
    if (R.proxy && R.proxy.many && R.proxy.many.sustained != null) {
      var pd = R.proxy.direct && R.proxy.direct.sustained != null ? R.proxy.direct.sustained : null;
      out.push('Through the whole proxy path (site to Worker to you) a real file came down at ' + both(R.proxy.many.sustained) + ' with six connections' + (R.proxy.one && R.proxy.one.sustained != null ? ' and ' + both(R.proxy.one.sustained) + ' with one' : '') + '.');
      var rbest = Math.max(R.proxy.many.sustained || 0, (R.proxy.one && R.proxy.one.sustained) || 0);
      if (pd != null && pd > 0) {
        var ratio = rbest / pd;
        out.push(ratio >= 0.8
          ? 'The relay delivers ' + Math.round(ratio * 100) + '% of your direct speed (' + both(pd) + '): close enough that your own connection is the limit, not the relay.'
          : ratio >= 0.5
            ? 'The relay delivers ' + Math.round(ratio * 100) + '% of your direct speed (' + both(pd) + ' direct, ' + both(rbest) + ' through the relay): somewhat lower; run it again to see whether that is steady.'
            : 'The relay delivers only ' + Math.round(ratio * 100) + '% of your direct speed (' + both(pd) + ' direct, ' + both(rbest) + ' through the relay): the path Worker to site, or the Cloudflare route to you, is limiting big downloads.');
      }
    }
    if (S.length) {
      var slowW = S.filter(function (s) { return s.worker != null && s.worker > 400; });
      var overs = S.filter(function (s) { return s.overhead != null; }).map(function (s) { return s.overhead; });
      var mo = median(overs);
      if (mo != null) out.push(mo < 0 ? 'Going through the relay was not slower than going direct (about ' + Math.round(-mo) + ' ms faster): Cloudflare has a shorter path to these sites than your connection does.' : mo < 100 ? 'The relay adds little over going direct (about ' + Math.round(mo) + ' ms per request).' : mo < 300 ? 'The relay adds about ' + Math.round(mo) + ' ms to a request compared with going direct.' : 'The relay adds about ' + Math.round(mo) + ' ms to a request: noticeable on pages with many requests.');
      if (slowW.length && L && L.median < 100) out.push('The slow part is Cloudflare to the site (' + slowW.map(function (s) { return s.url + ' ' + ms(s.worker); }).join(', ') + '), not your connection. Smart Placement (README, Speed) runs the Worker near the sites it talks to and may help; measure again after trying it.');
    }
    if (R.ws) {
      var w = R.ws.median;
      out.push(w < 50 ? 'WebSocket round trip to the Worker is ' + ms(w) + ': fine for fast multiplayer games.' : w < 100 ? 'WebSocket round trip to the Worker is ' + ms(w) + ': fine for most games, noticeable in fast ones.' : 'WebSocket round trip to the Worker is ' + ms(w) + ': fast games will feel laggy.');
      if (R.ws.lost > 0) out.push(R.ws.lost + ' of ' + R.ws.sent + ' WebSocket messages never came back: the connection drops packets.');
    }
    if (R.wsBridge && R.ws) {
      var extra = R.wsBridge.median - R.ws.median;
      out.push('Through the bridge to the echo server a message takes ' + ms(R.wsBridge.median) + ', ' + ms(Math.max(0, extra)) + ' more than to the Worker alone: that is the Worker to server leg and the server itself.');
    }
    if (!out.length) out.push('Run at least one test group to get a summary.');
    $('rVerdict').innerHTML = out.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('');
    show('sVerdict');
    for (var i = 0; i < out.length; i++) report.push('=> ' + out[i]);
  }

  // ---- control ----------------------------------------------------------------
  function buttons() {
    $('runBtn').disabled = running;
    $('stopBtn').disabled = !running;
    $('copyBtn').disabled = running || !report.length;
  }
  async function runAll() {
    if (running) return;
    running = true;
    ctl = new AbortController();
    report = [];
    R = {};
    ['sLat', 'sXfer', 'sProxy', 'sSites', 'sWs', 'sVerdict'].forEach(function (id) { $(id).hidden = true; });
    bar(0);
    buttons();
    report.push('Relay speed test, ' + new Date().toISOString() + ', ' + location.host);
    try {
      if ($('gLat').checked) await doLatency();
      if ($('gXfer').checked) await doTransfer();
      if ($('gProxy').checked) await doProxied();
      if ($('gSites').checked) await doSites();
      if ($('gWs').checked) await doWs();
      bar(1);
      verdict();
      status('Done.');
    } catch (e) {
      status(e && e.name === 'AbortError' ? 'Stopped.' : 'Stopped: ' + (e && e.message ? e.message : e));
      if (Object.keys(R).length) verdict();
    }
    running = false;
    buttons();
  }
  $('runBtn').addEventListener('click', runAll);
  $('stopBtn').addEventListener('click', function () { if (ctl) ctl.abort(); });
  $('copyBtn').addEventListener('click', function () {
    var text = report.join('\\n');
    var b = $('copyBtn');
    function done(ok) { b.textContent = ok ? 'Copied!' : 'Copy failed'; setTimeout(function () { b.textContent = 'Copy results'; }, 1500); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    else done(false);
  });
  buttons();
})();
</script>
</body>
</html>`;
}

// ---- Hardening helpers --------------------------------------------------------
async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text))));
}

// Constant-time string comparison (both sides are hashed first, so length does
// not leak either).
async function safeEqualStrings(a, b) {
  const [x, y] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Failed-login limiter: 8 wrong passwords from one address within 15 minutes
// lock that address out for 15 minutes. Per Worker instance, so it is a speed
// bump against guessing, not a global counter.
const LOGIN_FAILS = new Map();
const LOGIN_MAX_FAILS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
function loginLocked(ip) {
  const r = LOGIN_FAILS.get(ip);
  return !!(r && r.until && r.until > Date.now());
}
function loginFail(ip) {
  const now = Date.now();
  let r = LOGIN_FAILS.get(ip);
  if (!r || now - r.first > LOGIN_WINDOW_MS) r = { n: 0, first: now, until: 0 };
  r.n += 1;
  if (r.n >= LOGIN_MAX_FAILS) r.until = now + LOGIN_WINDOW_MS;
  if (LOGIN_FAILS.size >= 500) LOGIN_FAILS.delete(LOGIN_FAILS.keys().next().value);
  LOGIN_FAILS.set(ip, r);
}
function loginClear(ip) {
  LOGIN_FAILS.delete(ip);
}

// A POST to one of the relay's own routes must come from the relay's own
// origin. Browsers send Sec-Fetch-Site / Origin on form posts; a request that
// declares itself cross-site (a page on another site posting to the relay) is
// refused. (Proxied pages share the relay's origin, so this cannot stop them.)
function isCrossSitePost(request, proxyOrigin) {
  const sfs = request.headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return true;
  const origin = request.headers.get('Origin');
  if (origin && origin !== proxyOrigin) return true;
  return false;
}

function forbiddenPage() {
  return new Response('Cross-site request refused.', {
    status: 403,
    headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, OWN_PAGE_HEADERS)
  });
}

// Addresses the relay never connects to: loopback, private, link-local (cloud
// metadata lives there), carrier-grade NAT, multicast and reserved IPv4 ranges,
// the IPv6 equivalents, and local-only names. A Worker cannot reach most of
// these anyway; refusing them keeps the relay from being pointed at them.
function isBlockedTarget(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || /\.(localhost|local|internal|localdomain|lan|home\.arpa)$/.test(h)) return true;
  if (TARGET_DENY_HOSTS.test(h)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    const a = parts[0];
    const b = parts[1];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && (b === 168 || (b === 0 && parts[2] === 0))) return true;
  }
  if (h.indexOf(':') !== -1) {
    if (h === '::1' || h === '::' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h) || /^::ffff:/.test(h)) return true;
  }
  return false;
}

// Privacy and sign-in switches (Settings -> Privacy and sign-ins), kept in ONE
// cookie as flags joined by "-": rtc (WebRTC protection), keep (keep sign-ins),
// iso (isolate site storage).
const PRIV_FLAGS = ['rtc', 'keep', 'iso', 'ads'];
function getPrivFlags(request) {
  const out = { rtc: false, keep: false, iso: false, ads: false };
  try {
    const raw = relayGetCookie(request, PRIV_COOKIE) || '';
    for (const f of raw.split('-')) {
      if (PRIV_FLAGS.indexOf(f) !== -1) out[f] = true;
    }
  } catch {
    // none set
  }
  return out;
}

function privCookieHeader(flags) {
  const on = PRIV_FLAGS.filter((f) => flags && flags[f]);
  if (!on.length) return PRIV_COOKIE + '=; Path=/; Max-Age=0; Secure; SameSite=Lax; HttpOnly';
  return PRIV_COOKIE + '=' + on.join('-') + '; Path=/; Max-Age=31536000; Secure; SameSite=Lax; HttpOnly';
}

// ---- Sign-in flows (OAuth / OpenID / SAML) ------------------------------------
// A single-page app builds redirect_uri from location.origin, which under the relay
// is the RELAY's. The query of a request is already repaired (stripProxyFromQuery),
// but the same value is sent again in a POST body when the code is exchanged
// (PKCE flows from MSAL, Auth0, Okta...), and the provider compares the two: a
// body that still names the relay fails with invalid_grant / redirect_uri_mismatch.
// Bodies of sign-in-looking POSTs (form-encoded, JSON or text, 64 KB or less, with a
// known length) get the relay's origin replaced by the real page's, in the plain,
// percent-encoded and JSON-escaped forms; a relay-wrapped URL
// ("<relay>/https://real/x") is unwrapped first.
const AUTH_PATH_HINT = /(^|\/)(oauth2?|token|authorize|auth|connect|openid|saml2?|sso|signin|sign-in|login|logon|session|sessions|idp|adfs|b2c_[\w-]+)(\/|\.|\?|$)|\/\.well-known\//i;

function replaceRelayOrigin(text, relayOrigin, realOrigin) {
  const lower = (v) => v.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const esc = (v) => v.replace(/\//g, '\\/');
  const enc = (v) => encodeURIComponent(v);
  let out = String(text);
  // unwrap first: "<relay>/https://real/x" -> "https://real/x"
  for (const [a, b] of [
    [relayOrigin + '/http', 'http'],
    [esc(relayOrigin) + '\\/http', 'http'],
    [enc(relayOrigin + '/http'), 'http'],
    [lower(enc(relayOrigin + '/http')), 'http']
  ]) out = out.split(a).join(b);
  // then swap the bare origin
  for (const [a, b] of [
    [relayOrigin, realOrigin],
    [esc(relayOrigin), esc(realOrigin)],
    [enc(relayOrigin), enc(realOrigin)],
    [lower(enc(relayOrigin)), lower(enc(realOrigin))]
  ]) out = out.split(a).join(b);
  return out;
}

// Returns the new body text, or null when the request is not rewritten (the
// original body stream is then still untouched and is forwarded as it is).
async function maybeRewriteAuthBody(request, target, proxyOrigin, pageCtx) {
  try {
    const ct = (request.headers.get('Content-Type') || '').toLowerCase();
    if (!/application\/x-www-form-urlencoded|application\/json|text\/plain/.test(ct)) return null;
    if (!AUTH_PATH_HINT.test(target.pathname)) return null;
    const declared = parseInt(request.headers.get('Content-Length') || '', 10);
    if (!(declared > 0 && declared <= 65536)) return null;
  } catch {
    return null;
  }
  const text = await request.text();
  if (text.indexOf(new URL(proxyOrigin).host) === -1 && text.indexOf(encodeURIComponent(new URL(proxyOrigin).host)) === -1) return text;
  return replaceRelayOrigin(text, proxyOrigin, pageCtx.origin || target.origin);
}

// ---- Cookie import --------------------------------------------------------------
// Some sign-ins cannot be completed through the relay at all: the provider judges
// the browser and the network (Google, Microsoft, Facebook, Amazon, Cloudflare
// challenges). What works is signing in on the real site in the visitor's own
// browser and handing the resulting cookies to the relay's jar. Accepted: a JSON
// array (what cookie-export extensions write, HttpOnly cookies included), a
// Netscape cookies.txt, or a Cookie header copied from DevTools (with the host).
function importHost(h) {
  const v = String(h || '').trim().toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  if (!v || v.length > 253 || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(v) || v.indexOf('.') === -1) return null;
  if (isBlockedTarget(v)) return null;
  return v;
}

function parseCookieImport(text, hostHint) {
  const out = [];
  const t = String(text || '').trim().slice(0, 200000);
  if (!t) return out;
  const now = Date.now();
  const add = (c) => {
    if (out.length >= 300) return;
    const name = String(c.name || '');
    const value = String(c.value == null ? '' : c.value);
    if (!name || name.length > 256 || /[\s;=,"\\\x00-\x1f]/.test(name)) return;
    if (value.length > 4000 || /[;\r\n\x00]/.test(value)) return;
    const dom = String(c.domain || '').trim().toLowerCase();
    const host = importHost(dom || hostHint);
    if (!host) return;
    let line = name + '=' + value + '; Path=' + (String(c.path || '/').charAt(0) === '/' ? String(c.path || '/') : '/');
    const domainWide = dom ? (dom.charAt(0) === '.' || c.hostOnly === false) : String(hostHint || '').trim().charAt(0) === '.';
    if (domainWide) line += '; Domain=' + host;
    if (c.secure) line += '; Secure';
    if (c.httpOnly) line += '; HttpOnly';
    const ss = String(c.sameSite || '').toLowerCase();
    if (ss === 'no_restriction' || ss === 'none') line += '; SameSite=None';
    else if (ss === 'strict') line += '; SameSite=Strict';
    else if (ss === 'lax') line += '; SameSite=Lax';
    let exp = c.exp;
    if (typeof exp === 'string') exp = /^\d+(\.\d+)?$/.test(exp) ? Number(exp) : Date.parse(exp) / 1000;
    exp = Number(exp) || 0;
    if (exp > 1e12) exp = exp / 1000;            // milliseconds
    if (exp > 0) {
      if (exp * 1000 <= now) return;             // already expired
      line += '; Expires=' + new Date(exp * 1000).toUTCString();
    }
    out.push({ host, line });
  };
  if (t.charAt(0) === '[' || t.charAt(0) === '{') {
    let arr = null;
    try {
      arr = JSON.parse(t);
    } catch {
      arr = null;
    }
    if (arr && !Array.isArray(arr) && Array.isArray(arr.cookies)) arr = arr.cookies;
    if (Array.isArray(arr)) {
      for (const o of arr) {
        if (!o || typeof o.name !== 'string') continue;
        add({
          name: o.name, value: o.value, domain: o.domain || o.host || '', path: o.path, secure: !!o.secure,
          httpOnly: !!(o.httpOnly || o.httponly), exp: o.expirationDate || o.expires || o.expiry || 0,
          sameSite: o.sameSite || o.samesite, hostOnly: o.hostOnly
        });
      }
      return out;
    }
  }
  if (t.indexOf('\t') !== -1) {
    for (const rawLine of t.split(/\r?\n/)) {
      let line = rawLine;
      let httpOnly = false;
      if (line.startsWith('#HttpOnly_')) {
        httpOnly = true;
        line = line.slice('#HttpOnly_'.length);
      } else if (!line || line.charAt(0) === '#') {
        continue;
      }
      const f = line.split('\t');
      if (f.length < 7) continue;
      add({
        domain: f[0], hostOnly: String(f[1]).toUpperCase() === 'FALSE' && f[0].charAt(0) !== '.', path: f[2],
        secure: String(f[3]).toUpperCase() === 'TRUE', exp: f[4], name: f[5], value: f.slice(6).join('\t'), httpOnly
      });
    }
    return out;
  }
  const header = t.replace(/^cookie:\s*/i, '');
  for (const pair of header.split(/;\s*/)) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    add({ name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), domain: '', path: '/', secure: true });
  }
  return out;
}

function importCookies(request, text, hostHint) {
  const items = parseCookieImport(text, hostHint);
  const jar = loadJar(request);
  let n = 0;
  for (const it of items) {
    const before = jar.ops.length;
    storeSetCookies(jar, new URL('https://' + it.host + '/'), [it.line], 30 * 24 * 3600 * 1000);
    if (jar.ops.length > before) n++;
  }
  return { n, headers: jarSetCookieHeaders(jar) };
}

// ---- Per-site browsing mode ---------------------------------------------------
// Every site opens in original mode. A site the visitor switched to real-path
// mode is listed (bare host, no "www.") in the MODE_COOKIE cookie, separated by
// "|" (a character cookie values may carry).
function normalizeSiteInput(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname;
    } catch {
      return null;
    }
  } else {
    s = s.split(/[\/?#]/)[0].replace(/:\d+$/, '');
  }
  s = s.replace(/^www\./, '').replace(/\.$/, '');
  if (s.length > 253 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s)) return null;
  return s;
}

function getRealPathHosts(request) {
  let raw = null;
  try {
    raw = relayGetCookie(request, MODE_COOKIE);
  } catch {
    raw = null;
  }
  if (!raw) return [];
  const out = [];
  for (const part of raw.split('|')) {
    const h = normalizeSiteInput(part);
    if (h && out.indexOf(h) === -1) out.push(h);
    if (out.length >= MODE_MAX_SITES) break;
  }
  return out;
}

function isRealPathHost(hostname, list) {
  if (!list || !list.length) return false;
  return list.indexOf(String(hostname || '').toLowerCase().replace(/^www\./, '')) !== -1;
}

function modeCookieHeader(list) {
  if (!list.length) return MODE_COOKIE + '=; Path=/; Max-Age=0; Secure; SameSite=Lax; HttpOnly';
  return MODE_COOKIE + '=' + encodeURIComponent(list.join('|')) + '; Path=/; Max-Age=31536000; Secure; SameSite=Lax; HttpOnly';
}

// ---- Game frame origin --------------------------------------------------------
// A game that reads the TOP window's address (window.top.location.hostname) to
// check it is embedded by its portal ("this version can be played exclusively on
// CrazyGames.com") cannot be satisfied while portal and game share one origin:
// under the relay both are the relay's, so the read succeeds and shows the
// relay's host. The one thing that changes it is making the two cross-origin,
// as on the real site, where the same read throws and the game falls back to its
// referrer / "am I in an iframe" checks (which document.referrer's real-URL
// getter and the iframe itself satisfy). So when a second hostname is set, the
// document of a game frame (GAME_FRAME_HOSTS) is loaded from it: the iframe
// request is redirected there. The hostname must share the relay's registrable
// domain (same site), so the Lax login cookie and the page's own cookies are
// still sent to it, and it must be a custom domain added to this same Worker.
function normalizeFrameOrigin(input, proxyOrigin) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  let relayHost;
  try {
    relayHost = new URL(proxyOrigin).hostname.toLowerCase();
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host === relayHost || siteOf(host) !== siteOf(relayHost)) return null;
  return 'https://' + host + (u.port ? ':' + u.port : '');
}

function getFrameOrigin(request, proxyOrigin) {
  try {
    const raw = relayGetCookie(request, FRAME_COOKIE);
    return raw ? normalizeFrameOrigin(raw, proxyOrigin) : null;
  } catch {
    return null;
  }
}

function frameCookieHeader(origin) {
  if (!origin) return FRAME_COOKIE + '=; Path=/; Max-Age=0; Secure; SameSite=Lax; HttpOnly';
  return FRAME_COOKIE + '=' + encodeURIComponent(origin) + '; Path=/; Max-Age=31536000; Secure; SameSite=Lax; HttpOnly';
}

// ---- Settings page ------------------------------------------------------------
// o: { hasPassword, debugOn, realHosts, prefill, note, jar }
function settingsPage(o) {
  const e = escapeHtml;
  const NOTES = {
    real: 'Saved. That site now opens in real-path mode — reload it.',
    original: 'Saved. That site now opens in original mode — reload it.',
    games: 'Saved. Poki, PlayHop and CrazyGames now open in real-path mode — reload them.',
    invalid: 'That does not look like a site address (try poki.com).',
    'debug-on': 'Debug bar is on for 24 hours.',
    'debug-off': 'Debug bar is off.',
    cookies: 'Cookies cleared.',
    'rtc-on': 'WebRTC protection is on. Reload the pages you have open.',
    'rtc-off': 'WebRTC protection is off. Reload the pages you have open.',
    'keep-on': 'Sign-ins are kept for 30 days. Sign in again on the sites you use.',
    'keep-off': 'Sign-ins end when the browser closes again, for cookies set from now on.',
    'iso-on': 'Site storage is isolated. Reload the pages you have open.',
    'iso-off': 'Site storage is shared again. Reload the pages you have open.',
    'import-none': 'No cookies were imported. Check the format and, for a pasted Cookie header, the host.',
    'ads-on': 'Ads are allowed on game sites. Reload the game.',
    'ads-off': 'Ads are blocked on game sites again. Reload the game.',
    'frame-set': 'Saved. Game frames now load from that hostname.',
    'frame-cleared': 'Saved. Game frames load from this hostname again.',
    'frame-invalid': 'That hostname does not work: it must be https and a different hostname under the same domain as this relay (for example play.' + (o.proxyHost || '').split('.').slice(-2).join('.') + ').'
  };
  const impMatch = /^imported-(\d{1,3})$/.exec(String(o.note || ''));
  const noteText = impMatch ? 'Imported ' + impMatch[1] + ' cookie' + (impMatch[1] === '1' ? '' : 's') + '. Open the site through the relay.' : (Object.prototype.hasOwnProperty.call(NOTES, o.note) ? NOTES[o.note] : '');
  const real = o.realHosts || [];

  const form = (action, fields, label, cls) =>
    '<form method="POST" action="' + SETTINGS_PATH + '"><input type="hidden" name="action" value="' + action + '">' +
    Object.keys(fields).map((k) => '<input type="hidden" name="' + k + '" value="' + e(fields[k]) + '">').join('') +
    '<button type="submit"' + (cls ? ' class="' + cls + '"' : '') + '>' + e(label) + '</button></form>';

  // Mode section
  let focus = '';
  if (o.prefill) {
    const isReal = real.indexOf(o.prefill) !== -1;
    focus = '<div class="focus"><div class="row"><div><b>' + e(o.prefill) + '</b><div class="sub">Currently: ' +
      (isReal ? 'real path' : 'original') + '</div></div>' +
      (isReal ? form('mode_original', { site: o.prefill }, 'Switch to original') : form('mode_real', { site: o.prefill }, 'Switch to real path')) +
      '</div></div>';
  }
  const modeRows = real.map((h) =>
    '<div class="row"><div><b>' + e(h) + '</b><div class="sub">Real path</div></div>' + form('mode_original', { site: h }, 'Use original') + '</div>').join('');
  const suggestions = SUGGESTED_REAL_PATH.filter((h) => real.indexOf(h) === -1)
    .map((h) => form('mode_real', { site: h }, h, 'chip')).join('');

  // Cookie jar section
  let cookieSection = '';
  if (COOKIE_JAR) {
    const sites = new Map();
    const now = Date.now();
    for (const r of (o.jar ? o.jar.records : [])) {
      if (r.exp && r.exp <= now) continue;
      sites.set(r.key, (sites.get(r.key) || 0) + 1);
    }
    const list = [...sites.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const rows = list.map(([h, n]) =>
      '<div class="row"><div><b>' + e(h) + '</b><div class="sub">' + n + ' cookie' + (n === 1 ? '' : 's') + '</div></div>' +
      form('cookies_clear', { host: h }, 'Clear') + '</div>').join('');
    cookieSection = '<section><h2>Cookie jar</h2><p>Cookies for the sites you browse are kept in this browser, on the relay\'s own address, and sent to each site as if it had set them. Clearing them signs you out of those sites.</p>' +
      (rows || '<p class="sub">No site cookies stored.</p>') +
      (rows ? '<div class="actions">' + form('cookies_clear_all', {}, 'Clear all cookies') + '<a class="btn" href="' + COOKIES_PATH + '">Cookie names</a></div>' : '') +
      '</section>';
  }

  const priv = o.priv || {};
  const privRow = (flag, title, text) =>
    '<div class="row"><div><b>' + e(title) + '</b><div class="sub">' + e(text) + '</div></div>' +
    form(flag + (priv[flag] ? '_off' : '_on'), {}, priv[flag] ? 'Turn off' : 'Turn on') + '</div>';
  const privacySection = '<section><h2>Privacy and sign-ins</h2>' +
    '<p>Four switches, each remembered in this browser and off by default. They apply to pages opened on this hostname.</p>' +
    privRow('rtc', 'WebRTC protection', 'Forces WebRTC connections through a relay server, so a page cannot learn your real address through them. Calls and peer-to-peer games that bring no relay server may stop working.') +
    privRow('keep', 'Keep sign-ins', 'A site\'s session cookies (the ones with no expiry, which normally end when the browser closes) are kept for 30 days, so you stay signed in after a restart.') +
    privRow('iso', 'Isolate site storage', 'Gives each site its own localStorage, sessionStorage, IndexedDB and cache storage, so two sites that use the same key cannot read or overwrite each other. What a site saved before this was on stays out of its reach, so it may look signed out or lose saved state once.') +
    privRow('ads', 'Allow ads on game sites', 'Game sites normally have their ad and tracking requests refused, so games start at once instead of waiting for ad auctions that time out through the relay. Turn this on if a game needs its ads to load.') +
    '</section>';

  const frameSection = '<section><h2>Game frames</h2>' +
    '<p>Some games refuse to run unless a portal embeds them (“can be played exclusively on CrazyGames.com”): they read the address of the top window, and under the relay the portal and the game share one origin, so that check fails. Give the relay a second hostname under the same domain — add it as a <b>custom domain</b> of this Worker in the Cloudflare dashboard — and game frames are loaded from it, which makes the portal and the game different origins, as on the real site.</p>' +
    '<p class="state">Status: ' + (o.frameOrigin ? 'game frames load from ' + e(o.frameOrigin) : 'off') + '</p>' +
    '<form method="POST" action="' + SETTINGS_PATH + '"><input type="hidden" name="action" value="frame_set">' +
    '<div class="field"><input name="origin" value="' + e(o.frameOrigin || '') + '" placeholder="play.' + e((o.proxyHost || '').split('.').slice(-2).join('.')) + '" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" inputmode="url"><button type="submit">Save</button></div></form>' +
    (o.frameOrigin ? '<div class="actions">' + form('frame_clear', {}, 'Turn off') + '</div>' : '') +
    '<p class="sub" style="margin-top:12px">If a password is set, the game frame asks for it once on that hostname. Sites that read the real hostname of the game itself are still out of reach.</p></section>';

  const importSection = COOKIE_JAR
    ? '<section><h2>Import cookies</h2>' +
      '<p>Some sign-ins cannot be completed through the relay: the provider judges your browser and network (Google, Microsoft, Facebook, Amazon, Cloudflare checks). Sign in on the real site in your normal browser instead, then paste the cookies here and the relay will use them. Accepted: a JSON export from a cookie-export extension (it includes HttpOnly cookies), a Netscape cookies.txt, or a <b>Cookie</b> header copied from DevTools → Network (then fill in the host).</p>' +
      '<p class="sub">These cookies are as good as your password for that site: use this on your own relay, over HTTPS, and clear them when done. They are stored in this browser with the rest of the cookie jar.</p>' +
      '<form method="POST" action="' + SETTINGS_PATH + '"><input type="hidden" name="action" value="cookies_import">' +
      '<div class="field"><input name="host" placeholder="host, only for a pasted Cookie header (example.com, or .example.com for the whole domain)" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" inputmode="url"></div>' +
      '<div class="field"><textarea name="data" rows="6" placeholder="paste cookies here" spellcheck="false" autocomplete="off" autocapitalize="none" autocorrect="off" style="flex:1;min-width:0;border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:4px;padding:10px 12px;font-size:13px;font-family:ui-monospace,monospace"></textarea></div>' +
      '<div class="actions"><button type="submit">Import</button></div></form></section>'
    : '';

  const speedSection = '<section><h2>Speed test</h2>' +
    '<p>Measures the relay hop by hop: your connection to Cloudflare, the Worker\'s download and upload speed, Cloudflare to the sites you use, and a WebSocket round trip (what multiplayer games feel). Use it to see where time goes before changing anything.</p>' +
    '<div class="actions"><a class="btn" href="' + SPEED_PATH + '">Open speed test</a></div></section>';

  const ipSection = IP_WIDGET
    ? '<section><h2>Your IP</h2><p>Your address as Cloudflare sees it, and the address sites see when the relay fetches for you. Nothing is looked up until you press the button.</p>' +
      '<div class="actions"><button type="button" id="ipBtn">Check my IP</button></div>' +
      '<div class="ipbox" id="ipbox" hidden><div class="row2"><span class="lbl">you</span><span id="ipYou"></span><button type="button" id="ipHide" title="Hide this">hide</button></div>' +
      '<div class="row2"><span class="lbl">sites see</span><span id="ipRelay"></span></div><div class="sub" id="ipVia"></div></div></section>'
    : '';

  const sessionSection = o.hasPassword
    ? '<section><h2>Session</h2><div class="actions"><a class="btn" href="' + LOGOUT_PATH + '">Log out</a></div></section>'
    : '';

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FFFFFF">
<title>Relay — Settings</title>
<script>try{var t=localStorage.getItem('relay-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t);}catch(e){}</script>
<style>
  :root { --bg:#FFFFFF; --surface:#F6F6F5; --border:#E1E1DE; --text:#131316; --text-dim:#6C6C72; --accent:#2547F4; --warn:#C7431E; }
  html[data-theme="dark"] { --bg:#0A0A0C; --surface:#151517; --border:#29292D; --text:#F1F1EF; --text-dim:#8B8B91; --accent:#6C89FF; --warn:#FF8A63; }
  * { box-sizing: border-box; }
  button, a, input { touch-action: manipulation; }
  [hidden] { display: none !important; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; -webkit-tap-highlight-color:transparent; }
  .wrap { max-width:600px; margin:0 auto; padding:max(28px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right)) max(60px, calc(40px + env(safe-area-inset-bottom))) max(24px, env(safe-area-inset-left)); }
  .top { display:flex; align-items:center; justify-content:space-between; margin-bottom:28px; }
  .top a { color:var(--text-dim); text-decoration:none; font-family:ui-monospace,monospace; font-size:13px; letter-spacing:.08em; text-transform:uppercase; }
  h1 { font-size:28px; margin:0 0 20px; letter-spacing:-0.02em; }
  h2 { font-size:15px; margin:0 0 8px; text-transform:uppercase; letter-spacing:.08em; font-family:ui-monospace,monospace; color:var(--accent); font-weight:500; }
  section { border-top:1px solid var(--border); padding:22px 0; }
  p { font-size:14px; line-height:1.5; color:var(--text-dim); margin:0 0 14px; }
  .sub { font-size:12px; color:var(--text-dim); margin-top:2px; }
  .msg { border:1px solid var(--accent); border-radius:4px; padding:10px 12px; font-size:14px; margin:0 0 18px; background:var(--surface); }
  .row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 0; border-bottom:1px solid var(--border); }
  .row > div { flex:1 1 0; min-width:0; overflow-wrap:anywhere; }
  .row > form { flex:0 0 auto; }
  .row button { white-space:nowrap; }
  @media (max-width:480px) { .row { flex-wrap:wrap; } .row > div { flex:1 1 100%; } }
  .row b { font-weight:500; font-size:14px; }
  .focus { border:1px solid var(--accent); border-radius:4px; padding:2px 12px; margin:0 0 16px; background:var(--surface); }
  .focus .row { border-bottom:0; }
  .actions { display:flex; flex-wrap:wrap; gap:10px; margin-top:12px; }
  form { margin:0; }
  button, .btn { border:1px solid var(--border); background:var(--surface); color:var(--text); border-radius:4px; padding:9px 14px; cursor:pointer; font-size:13px; text-decoration:none; display:inline-block; font-family:inherit; }
  button:hover, .btn:hover { border-color:var(--text-dim); }
  button[aria-pressed="true"] { border-color:var(--accent); color:var(--accent); }
  .chip { font-family:ui-monospace,monospace; font-size:12px; padding:7px 10px; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin-top:8px; }
  .field { display:flex; gap:8px; margin-top:12px; }
  .field input { flex:1; min-width:0; border:1px solid var(--border); background:var(--surface); color:var(--text); border-radius:4px; padding:10px 12px; font-size:16px; font-family:ui-monospace,monospace; }
  .ipbox { margin-top:12px; border:1px solid var(--border); border-radius:4px; background:var(--surface); padding:8px 12px; font-family:ui-monospace,monospace; font-size:12px; }
  .row2 { display:flex; gap:12px; padding:4px 0; }
  .row2 > span:not(.lbl) { flex:1; min-width:0; overflow-wrap:anywhere; }
  .row2 > button { flex:0 0 auto; align-self:flex-start; padding:3px 9px; font-size:11px; }
  .lbl { flex:0 0 78px; color:var(--text-dim); text-transform:uppercase; font-size:11px; letter-spacing:.08em; }
  .state { font-family:ui-monospace,monospace; font-size:12px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="top"><a href="/">&larr; relay</a></div>
    <h1>Settings</h1>
    ${noteText ? '<div class="msg">' + e(noteText) + '</div>' : ''}

    <section>
      <h2>Appearance</h2>
      <p>Light or dark theme. Remembered in this browser.</p>
      <div class="actions">
        <button type="button" id="themeLight" aria-pressed="false">Light</button>
        <button type="button" id="themeDark" aria-pressed="false">Dark</button>
      </div>
    </section>

    <section>
      <h2>Browsing mode</h2>
      <p><b>Original</b> is the default for every site: the address contains the site (<span class="state">${e(o.proxyHost)}/https://site.com</span>). <b>Real path</b> keeps the site's own address in the bar and is needed by sites that render nothing in original mode (Poki, GitHub...). The choice is remembered per site in this browser.</p>
      ${focus}
      ${modeRows ? '<div>' + modeRows + '</div>' : '<p class="sub">No site is using real path.</p>'}
      <form method="POST" action="${SETTINGS_PATH}">
        <input type="hidden" name="action" value="mode_real">
        <div class="field"><input name="site" placeholder="poki.com" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" inputmode="url"><button type="submit">Use real path</button></div>
      </form>
      ${suggestions ? '<p class="sub" style="margin-top:14px">Sites known to need real path:</p><div class="chips">' + suggestions + '</div>' : ''}
      <div class="actions">${form('mode_games', {}, 'Set up Poki, PlayHop and CrazyGames')}</div>
    </section>

    <section>
      <h2>Debug bar</h2>
      <p>Shows the small “relay” button on every page, with the failed-request log, a Link button and a Mode button for the current site. Turns itself off after 24 hours.</p>
      <p class="state">Status: ${o.debugOn ? 'on' : 'off'}</p>
      <div class="actions">${o.debugOn ? form('debug_off', {}, 'Turn off') : form('debug_on', {}, 'Turn on')}</div>
    </section>

    ${privacySection}
    ${frameSection}
    ${speedSection}
    ${ipSection}
    ${cookieSection}
    ${importSection}
    ${sessionSection}
  </div>

<script>
(function() {
  var root = document.documentElement;
  var bl = document.getElementById('themeLight');
  var bd = document.getElementById('themeDark');
  function mark() {
    var t = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    bl.setAttribute('aria-pressed', t === 'light' ? 'true' : 'false');
    bd.setAttribute('aria-pressed', t === 'dark' ? 'true' : 'false');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t === 'dark' ? '#0A0A0C' : '#FFFFFF');
  }
  function setTheme(t) {
    root.setAttribute('data-theme', t);
    try { localStorage.setItem('relay-theme', t); } catch (e) {}
    mark();
  }
  bl.addEventListener('click', function() { setTheme('light'); });
  bd.addEventListener('click', function() { setTheme('dark'); });
  mark();

  var ipSeq = 0;
  var ipHide = document.getElementById('ipHide');
  if (ipHide) {
    ipHide.addEventListener('click', function() {
      ipSeq++;
      document.getElementById('ipbox').hidden = true;
    });
  }
  var ipBtn = document.getElementById('ipBtn');
  if (ipBtn) {
    ipBtn.addEventListener('click', function() {
      var my = ++ipSeq;
      var box = document.getElementById('ipbox');
      var you = document.getElementById('ipYou');
      var rel = document.getElementById('ipRelay');
      var via = document.getElementById('ipVia');
      box.hidden = false;
      you.textContent = 'checking…';
      rel.textContent = 'checking…';
      via.textContent = '';
      fetch('/__relay_ip', { cache: 'no-store', credentials: 'same-origin' }).then(function(r) {
        return r.json();
      }).then(function(d) {
        if (my !== ipSeq) return;
        var y = d.you || {};
        var bits = [y.ip || 'unknown'];
        if (y.country) bits.push(y.country);
        if (y.asn) bits.push('AS' + y.asn + (y.org ? ' ' + y.org : ''));
        you.textContent = bits.join(' · ');
        rel.textContent = d.relay ? d.relay.ip : 'unavailable';
        via.textContent = d.colo ? 'via Cloudflare ' + d.colo : '';
      }).catch(function() {
        if (my !== ipSeq) return;
        you.textContent = 'unavailable';
        rel.textContent = 'unavailable';
      });
    });
  }
})();
</script>
</body>
</html>`;
}

// ETag for the Service Worker script: the browser re-checks for an updated SW
// on navigations, and a 304 on those checks saves re-downloading the whole
// script every time. One digest per isolate (memoized), not per request.
let SW_ETAG = null;
async function swScriptEtag() {
  if (!SW_ETAG) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SW_SCRIPT));
    SW_ETAG = '"' + Array.from(new Uint8Array(digest)).slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join('') + '"';
  }
  return SW_ETAG;
}

// --- Password gate ---------------------------------------------------------
// Entirely optional: only active when the PASSWORD environment variable is
// set (via `wrangler secret put PASSWORD` or a dashboard env var). Unset —
// the default — means the relay behaves exactly as before, no auth at all.
const AUTH_COOKIE = '__relay_pwd';
const AUTH_PATH = '/login';
const LOGOUT_PATH = '/logout';
// Pre-v0.10 URLs; kept as redirects so old bookmarks keep working.
const OLD_AUTH_PATH = '/__relay_login';
const OLD_LOGOUT_PATH = '/__relay_logout';

// `redirect` is user-controlled and gets appended to our origin. Anything
// not a plain absolute path could escape it: "@evil.com" parses as userinfo
// (host becomes evil.com), ".evil.com" as a subdomain of ours. Require a
// single leading slash, else fall back to the homepage.
function safeRedirectPath(r) {
  return typeof r === 'string' && r.charAt(0) === '/' && r.charAt(1) !== '/' && r.charAt(1) !== '\\'
    ? r
    : '/';
}

// The cookie stores a hash of the password, not the password itself, so the
// raw secret isn't sitting in a cookie if it's ever exposed some other way.
// Memoized: with a password set this runs on every request, and the answer
// only changes when the secret does.
let relayPwdHashCache = { pwd: null, hash: null };
async function relayHashPassword(pwd) {
  if (relayPwdHashCache.pwd === pwd) return relayPwdHashCache.hash;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pwd));
  const hash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  relayPwdHashCache = { pwd, hash };
  return hash;
}

// Cookies are parsed once per request into a Map (a WeakMap keyed by the Request),
// instead of building a RegExp for every lookup; a value with a malformed
// percent-escape is returned as it is instead of throwing.
const COOKIE_MAP_CACHE = new WeakMap();
function relayGetCookie(request, name) {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  let map = COOKIE_MAP_CACHE.get(request);
  if (!map) {
    map = new Map();
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      const k = part.slice(0, i).trim();
      if (!map.has(k)) map.set(k, part.slice(i + 1).trim());
    }
    COOKIE_MAP_CACHE.set(request, map);
  }
  const v = map.get(name);
  if (v === undefined) return null;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

async function relayIsAuthed(request, env) {
  if (!env || !env.PASSWORD) return true;
  const cookieVal = relayGetCookie(request, AUTH_COOKIE);
  if (!cookieVal) return false;
  return safeEqualStrings(cookieVal, await relayHashPassword(env.PASSWORD));
}

// Deliberately lean, not sharing HOME_HTML/errorPage's full CSS — a login
// form doesn't need their trace diagram, theme-toggle JS, or font loading.
// prefers-color-scheme covers dark mode without needing that JS at all.
function authPage(redirectTo, wrongPassword, locked) {
  const safeRedirect = escapeHtml(redirectTo || '/');
  const msg = locked ? 'Too many attempts. Try again in a few minutes.' : (wrongPassword ? 'Incorrect password.' : 'This relay is password-protected.');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0A0A0C" media="(prefers-color-scheme: dark)">
<title>Relay — Sign in</title>
<style>
  :root { --bg:#FFFFFF; --surface:#F6F6F5; --border:#E1E1DE; --text:#131316; --text-dim:#6C6C72; --accent:#2547F4; --warn:#C7431E; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0A0A0C; --surface:#151517; --border:#29292D; --text:#F1F1EF; --text-dim:#8B8B91; --accent:#6C89FF; --warn:#FF8A63; }
  }
  * { box-sizing: border-box; }
  button, a, input { touch-action: manipulation; }
  [hidden] { display: none !important; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; -webkit-tap-highlight-color:transparent; }
  .box { width:100%; max-width:300px; padding:24px; }
  h1 { font-size:20px; margin:0 0 8px; }
  p { font-size:14px; color:var(--text-dim); margin:0 0 20px; }
  p.err { color:var(--warn); }
  .field { display:flex; border:1px solid var(--border); border-radius:4px; background:var(--surface); }
  input { flex:1; min-width:0; border:0; background:transparent; outline:none; padding:14px 12px; font-size:16px; color:var(--text); }
  button { border:0; background:var(--accent); color:#fff; padding:0 18px; border-radius:0 3px 3px 0; cursor:pointer; }
</style>
</head>
<body>
  <form class="box" method="POST" action="${AUTH_PATH}">
    <h1>relay</h1>
    <p class="${wrongPassword || locked ? 'err' : ''}">${msg}</p>
    <input type="hidden" name="redirect" value="${safeRedirect}">
    <div class="field">
      <input type="password" name="password" placeholder="Password" autofocus autocomplete="current-password" autocapitalize="none" enterkeyhint="go">
      <button type="submit">Go</button>
    </div>
  </form>
</body>
</html>`;
}

// WebSocket close codes: a Worker-side close() only accepts 1000 or 3000-4999
// (a peer reporting 1005/1006/1011... made close() throw, which left the OTHER
// half of the bridge open forever). Map anything else to a valid code, and keep
// the reason short (the protocol caps it at 123 bytes).
function wsSafeClose(sock, code, reason) {
  let c = Number(code);
  if (!(c === 1000 || (c >= 3000 && c <= 4999))) c = (!c || c === 1001 || c === 1005) ? 1000 : 4011;
  try {
    sock.close(c, String(reason || '').slice(0, 40));
  } catch {
    try { sock.close(1000, ''); } catch {}
  }
}

// WebSocket bridging: browser <-> this Worker <-> the real target.
// The client-side WebSocket constructor override (in the injected script)
// routes ws(s) connections through this same path-embedded scheme (e.g.
// /wss://real.com/socket); this is the server-side half that completes the
// handshake on both ends and relays messages/close/error between them.
//
// Cloudflare Workers negotiate an OUTBOUND WebSocket via a plain http(s)
// fetch() with an Upgrade header set — not a literal wss:// URL — and the
// far end is then exposed as `response.webSocket`.
// A handshake that cannot be completed is normally answered with an HTTP error,
// which a page's WebSocket cannot read (it only sees close code 1006). In debug
// mode the socket is instead accepted and closed at once with a code that names
// the failure (4000 + the HTTP status: 4403 = refused, 4502 = unreachable) and a
// short reason, so the page's panel and the game's own handler can see why.
function wsHandshakeFailure(request, status, text) {
  const debug = /(?:^|;\s*)__relay_debug=1/.test(request.headers.get('Cookie') || '');
  if (debug) {
    try {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.close(4000 + (Number(status) % 1000 || 500), String(text || '').slice(0, 100));
      return new Response(null, { status: 101, webSocket: client });
    } catch {
      // fall through to the plain answer
    }
  }
  return new Response(text, { status: status || 502 });
}

async function handleWebSocketUpgrade(request, url, proxyOrigin) {
  // The page's own origin travels in the query as __relay_po (the injected
  // WebSocket patch adds it; a handshake carries no Referer, so there is no other
  // way to know which page opened the socket). It is removed before forwarding.
  let pageOrigin = null;
  let search = url.search;
  const poMatch = /[?&]__relay_po=([^&]*)/.exec(search);
  if (poMatch) {
    try {
      const candidate = decodeURIComponent(poMatch[1]);
      if (/^https?:\/\/[^\/\s]+$/i.test(candidate)) pageOrigin = new URL(candidate).origin;
    } catch {
      pageOrigin = null;
    }
    search = search.replace(/([?&])__relay_po=[^&]*(&|$)/, (m, a, b) => (b === '&' ? a : ''));
  }
  const targetUrl = url.pathname.slice(1) + search;
  if (!/^wss?:\/\//i.test(targetUrl)) {
    return new Response('Invalid WebSocket target', { status: 400 });
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return new Response('Invalid WebSocket target', { status: 400 });
  }
  if (parsedTarget.origin.replace(/^wss?/, 'https') === proxyOrigin || parsedTarget.host === url.host) {
    return new Response('Refusing to proxy the relay itself', { status: 400 });
  }
  if (isBlockedTarget(parsedTarget.hostname)) {
    return new Response('Address not allowed', { status: 403 });
  }

  const httpEquivalent = parsedTarget.href.replace(/^ws/, 'http');
  const realOrigin = parsedTarget.origin.replace(/^ws/, 'http');

  const upstreamHeaders = new Headers({
    'Upgrade': 'websocket',
    'Connection': 'Upgrade',
    // The real PAGE's origin (hinted by the client), else the target's own — not
    // our proxy's: many WebSocket servers reject the handshake outright if
    // Origin doesn't match the site that is allowed to open the socket.
    'Origin': pageOrigin || realOrigin,
    // Real browser UA, not a fixed spoofed one — see buildUpstreamHeaders.
    'User-Agent': request.headers.get('User-Agent') || FALLBACK_USER_AGENT
  });
  // Forward subprotocol negotiation. The browser's WebSocket constructor
  // sends its offered protocols in this header; it must eventually see
  // back whichever one the real server actually chose (below), or
  // socket.protocol is empty and strict clients reject the connection.
  const requestedProtocol = request.headers.get('Sec-WebSocket-Protocol');
  if (requestedProtocol) upstreamHeaders.set('Sec-WebSocket-Protocol', requestedProtocol);
  // A real browser handshake also carries these; some servers and WAFs look.
  for (const h of ['Accept-Language', 'Cache-Control', 'Pragma']) {
    const v = request.headers.get(h);
    if (v) upstreamHeaders.set(h, v);
  }

  // The visitor's cookies for the target, so socket handshakes that
  // authenticate by cookie work.
  if (COOKIE_JAR) {
    try {
      const wsTarget = new URL(httpEquivalent);
      const wsCookies = jarCookieHeader(loadJar(request, wsTarget.hostname.toLowerCase()), wsTarget, false, false);
      if (wsCookies) upstreamHeaders.set('Cookie', wsCookies);
    } catch {
      // no cookies for this socket
    }
  }

  let upstream;
  try {
    // 10s is generous for a handshake specifically (not the connection's
    // lifetime — once upstream.webSocket exists below, it's independent of
    // this timeout) while still failing fast on an unreachable game server
    // rather than leaving the connecting UI hanging indefinitely.
    upstream = await fetchUpstream(httpEquivalent, { headers: upstreamHeaders }, 10000, { retry5xx: true });
  } catch (err) {
    return wsHandshakeFailure(request, 502, 'upstream unreachable: ' + err.message);
  }

  const upstreamSocket = upstream.webSocket;
  if (!upstreamSocket) {
    return wsHandshakeFailure(request, upstream.status >= 400 ? upstream.status : 502, 'target refused the socket (HTTP ' + upstream.status + ')');
  }

  let client, server;
  try {
    upstreamSocket.accept();
    [client, server] = Object.values(new WebSocketPair());
    server.accept();
  } catch (err) {
    try { upstreamSocket.close(); } catch {}
    return new Response('WebSocket bridge setup failed: ' + err.message, { status: 502 });
  }

  server.addEventListener('message', (e) => {
    try { upstreamSocket.send(e.data); } catch {}
  });
  upstreamSocket.addEventListener('message', (e) => {
    try { server.send(e.data); } catch {}
  });
  server.addEventListener('close', (e) => wsSafeClose(upstreamSocket, e.code, e.reason));
  upstreamSocket.addEventListener('close', (e) => wsSafeClose(server, e.code, e.reason));
  server.addEventListener('error', () => wsSafeClose(upstreamSocket, 1000, ''));
  upstreamSocket.addEventListener('error', () => wsSafeClose(server, 4011, 'upstream error'));

  // Echo back whichever subprotocol the REAL server actually accepted —
  // not simply the client's request verbatim.
  const acceptedProtocol = upstream.headers.get('Sec-WebSocket-Protocol');
  const responseInit = { status: 101, webSocket: client };
  if (acceptedProtocol) {
    responseInit.headers = { 'Sec-WebSocket-Protocol': acceptedProtocol };
  }
  return new Response(null, responseInit);
}
export default {
  async fetch(request, env, ctx) {
    // Last-resort net under the whole handler: an unexpected error must
    // render the relay's own error page, not Cloudflare's bare "Error 1101".
    try {
      return await handleRelayRequest(request, env, ctx);
    } catch (err) {
      let origin = '';
      try { origin = new URL(request.url).origin; } catch { /* keep empty */ }
      try {
        return errorResponse(origin, 500, 'Something went wrong', 'The relay hit an unexpected error while handling this request and stopped safely.', String((err && err.message) || err).slice(0, 300), null);
      } catch {
        return new Response('Relay error', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    }
  }
};

async function handleRelayRequest(request, env, ctx) {
    const url = new URL(request.url);
    const proxyOrigin = url.origin;

    // Liveness probe for uptime monitors: answered before the password gate and
    // reveals nothing.
    if (url.pathname === HEALTH_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : '{"ok":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
      });
    }

    // Entirely a no-op when env.PASSWORD isn't set — see relayIsAuthed.
    if (env && env.PASSWORD) {
      // Pre-v0.10 URLs.
      if (url.pathname === OLD_LOGOUT_PATH) return Response.redirect(proxyOrigin + LOGOUT_PATH, 302);
      if (url.pathname === OLD_AUTH_PATH) return Response.redirect(proxyOrigin + AUTH_PATH + url.search, 302);

      // /login and /logout are short, common names: a proxied site's own
      // root-relative link to its /login that escaped to this origin must
      // still be repaired from the Referer, not answered by the relay.
      const ownRoute = (url.pathname === LOGOUT_PATH || url.pathname === AUTH_PATH) &&
        isRelayOwnRequest(request, url, proxyOrigin);

      if (ownRoute && url.pathname === LOGOUT_PATH) {
        const headers = new Headers({ Location: proxyOrigin + AUTH_PATH });
        headers.append('Set-Cookie', `${AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
        return new Response(null, { status: 302, headers });
      }

      if (ownRoute && url.pathname === AUTH_PATH) {
        if (request.method === 'POST') {
          if (isCrossSitePost(request, proxyOrigin)) return forbiddenPage();
          let form;
          try {
            form = await request.formData();
          } catch {
            // Malformed body: back to the clean login URL instead of a 1101.
            return Response.redirect(proxyOrigin + AUTH_PATH + '?error=1', 302);
          }
          const submitted = String(form.get('password') || '');
          const redirectTo = safeRedirectPath(String(form.get('redirect') || '/'));
          const loginIp = request.headers.get('CF-Connecting-IP') || 'unknown';
          if (loginLocked(loginIp)) {
            return Response.redirect(proxyOrigin + AUTH_PATH + '?redirect=' + encodeURIComponent(redirectTo) + '&error=2', 302);
          }
          if (await safeEqualStrings(submitted, env.PASSWORD)) {
            loginClear(loginIp);
            const token = await relayHashPassword(env.PASSWORD);
            const headers = new Headers({ Location: proxyOrigin + redirectTo });
            headers.append(
              'Set-Cookie',
              `${AUTH_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`
            );
            return new Response(null, { status: 302, headers });
          }
          // Redirect back to the clean login URL rather than rendering the
          // form inline on this POST response — otherwise refreshing after
          // a wrong password re-submits it, and the browser warns about
          // resending form data.
          loginFail(loginIp);
          const back = AUTH_PATH + '?redirect=' + encodeURIComponent(redirectTo) + '&error=1';
          return Response.redirect(proxyOrigin + back, 302);
        }
        // GET (or any other method) — render the login form itself. This is
        // the clean, dedicated URL the address bar shows while signing in,
        // instead of whatever arbitrary destination was originally requested.
        const redirectTo = safeRedirectPath(url.searchParams.get('redirect') || '/');
        const wrongPassword = url.searchParams.get('error') === '1';
        const lockedOut = url.searchParams.get('error') === '2';
        return new Response(authPage(redirectTo, wrongPassword, lockedOut), {
          status: lockedOut ? 429 : (wrongPassword ? 401 : 200),
          headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, OWN_PAGE_HEADERS)
        });
      }

      if (!(await relayIsAuthed(request, env))) {
        const dest = url.pathname + url.search;
        return Response.redirect(
          proxyOrigin + AUTH_PATH + '?redirect=' + encodeURIComponent(dest),
          302
        );
      }
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      if (url.pathname === SPEED_API + 'ws') return speedWsEcho(request, proxyOrigin);
      return handleWebSocketUpgrade(request, url, proxyOrigin);
    }

    if (url.pathname === SW_PATH) {
      const etag = await swScriptEtag();
      if ((request.headers.get('If-None-Match') || '').includes(etag)) {
        return new Response(null, { status: 304, headers: { 'ETag': etag, 'Cache-Control': 'no-cache' } });
      }
      return new Response(SW_SCRIPT, {
        headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'ETag': etag }
      });
    }

    // The injected client script (see ScriptInjector). Served from memory, with
    // the content hash in the URL, so the browser keeps it for a year and every
    // later page load costs nothing. Placed before the escape-recovery logic so
    // a proxied page's request for it is never "repaired" into a target fetch.
    if (url.pathname === INJECT_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
      const inj = await getInjected(proxyOrigin, COOKIE_JAR);
      const etag = '"' + inj.ver + '"';
      const injHeaders = {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'ETag': etag,
        'X-Content-Type-Options': 'nosniff'
      };
      if ((request.headers.get('If-None-Match') || '').includes(etag)) {
        return new Response(null, { status: 304, headers: injHeaders });
      }
      return new Response(request.method === 'HEAD' ? null : inj.text, { status: 200, headers: injHeaders });
    }

    // Debug mode switch: visit /__relay_debug to turn the injected script's
    // verbose diagnostics on for 24 h (cookie), /__relay_debug?on=0 to turn
    // them off. Meant for phones, where editing the worker for a flag is a pain.
    if (url.pathname === DEBUG_PATH) {
      const on = url.searchParams.get('on') !== '0';
      return new Response(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>Relay debug</title><body style="font:16px system-ui;padding:24px;max-width:480px">' +
        '<h2>Relay debug mode: ' + (on ? 'ON' : 'OFF') + '</h2>' +
        (on
          ? '<p>Verbose diagnostics are on for 24 hours: navigation events, clicks with no link, and a log that survives page jumps.</p><p><a href="' + DEBUG_PATH + '?on=0">Turn off</a></p>'
          : '<p><a href="' + DEBUG_PATH + '">Turn on</a></p>') +
        '<p><a href="/">Back to relay</a></p>',
        {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': '__relay_debug=' + (on ? '1' : '') + '; Path=/; Max-Age=' + (on ? 86400 : 0) + '; Secure; SameSite=Lax',
            'Cache-Control': 'no-store'
          }
        }
      );
    }

    // IP widget data (see IP_WIDGET). Placed before the escape-recovery logic so
    // a proxied page's own /__relay_ip link, if it had one, is not "repaired".
    if (IP_WIDGET && url.pathname === IP_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
      return ipInfoResponse(request);
    }

    // Speed test: the endpoints it measures (before escape recovery, so a proxied
    // page's own /__relay_speed/ path is never "repaired") and its page.
    if (url.pathname.indexOf(SPEED_API) === 0) {
      return handleSpeedApi(request, url, proxyOrigin);
    }
    if (url.pathname === SPEED_PATH && isRelayOwnRequest(request, url, proxyOrigin)) {
      return new Response(speedPage(), {
        status: 200,
        headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, OWN_PAGE_HEADERS)
      });
    }

    // Settings page (theme, browsing mode, debug bar, IP, cookie jar, log out).
    // Like /login and /cookies, a proxied site's own /settings link that escaped
    // to this origin is repaired from the Referer instead (see isRelayOwnRequest).
    if (url.pathname === SETTINGS_PATH && isRelayOwnRequest(request, url, proxyOrigin)) {
      const rpHosts = getRealPathHosts(request);
      if (request.method === 'POST') {
        if (isCrossSitePost(request, proxyOrigin)) return forbiddenPage();
        let form;
        try {
          form = await request.formData();
        } catch {
          return Response.redirect(proxyOrigin + SETTINGS_PATH, 302);
        }
        const action = String(form.get('action') || '');
        const headers = new Headers();
        let note = '';
        if (action === 'mode_real' || action === 'mode_original') {
          const site = normalizeSiteInput(form.get('site'));
          const relayHostBare = new URL(proxyOrigin).hostname.replace(/^www\./, '');
          if (!site || site === relayHostBare) {
            note = 'invalid';
          } else {
            const next = rpHosts.filter((h) => h !== site);
            if (action === 'mode_real') {
              if (next.length >= MODE_MAX_SITES) next.shift();
              next.push(site);
              note = 'real';
            } else {
              note = 'original';
            }
            headers.append('Set-Cookie', modeCookieHeader(next));
            // A stale real-path context would otherwise keep re-routing bare paths.
            headers.append('Set-Cookie', CTX_COOKIE + '=; Path=/; Max-Age=0; Secure; SameSite=Lax');
          }
        } else if (action === 'mode_games') {
          const portals = ['poki.com', 'playhop.com', 'crazygames.com'];
          const next = rpHosts.filter((h) => !portals.includes(h)).concat(portals).slice(-MODE_MAX_SITES);
          headers.append('Set-Cookie', modeCookieHeader(next));
          headers.append('Set-Cookie', CTX_COOKIE + '=; Path=/; Max-Age=0; Secure; SameSite=Lax');
          note = 'games';
        } else if (/^(rtc|keep|iso|ads)_(on|off)$/.test(action)) {
          const pm = /^(rtc|keep|iso|ads)_(on|off)$/.exec(action);
          const cur = getPrivFlags(request);
          cur[pm[1]] = pm[2] === 'on';
          headers.append('Set-Cookie', privCookieHeader(cur));
          note = pm[1] + '-' + pm[2];
        } else if (action === 'frame_set' || action === 'frame_clear') {
          if (action === 'frame_clear') {
            headers.append('Set-Cookie', frameCookieHeader(null));
            note = 'frame-cleared';
          } else {
            const fo = normalizeFrameOrigin(form.get('origin'), proxyOrigin);
            if (fo) {
              headers.append('Set-Cookie', frameCookieHeader(fo));
              note = 'frame-set';
            } else {
              note = 'frame-invalid';
            }
          }
        } else if (COOKIE_JAR && action === 'cookies_import') {
          const res = importCookies(request, String(form.get('data') || ''), String(form.get('host') || ''));
          for (const h of res.headers) headers.append('Set-Cookie', h);
          note = res.n ? 'imported-' + res.n : 'import-none';
        } else if (action === 'debug_on' || action === 'debug_off') {
          const on = action === 'debug_on';
          headers.append('Set-Cookie', '__relay_debug=' + (on ? '1' : '') + '; Path=/; Max-Age=' + (on ? 86400 : 0) + '; Secure; SameSite=Lax');
          note = on ? 'debug-on' : 'debug-off';
        } else if (COOKIE_JAR && (action === 'cookies_clear_all' || action === 'cookies_clear')) {
          const which = action === 'cookies_clear_all' ? '*' : String(form.get('host') || '');
          const jarNow = loadJar(request);
          for (const [name, meta] of jarNow.raw) {
            if (which === '*' || meta.key === which) headers.append('Set-Cookie', jarExpireHeader(name));
          }
          note = 'cookies';
        }
        headers.set('Location', proxyOrigin + SETTINGS_PATH + (note ? '?note=' + note : ''));
        return new Response(null, { status: 302, headers });
      }
      const settingsHtml = settingsPage({
        proxyHost: new URL(proxyOrigin).host,
        hasPassword: !!(env && env.PASSWORD),
        debugOn: /(?:^|;\s*)__relay_debug=1/.test(request.headers.get('Cookie') || ''),
        realHosts: rpHosts,
        frameOrigin: getFrameOrigin(request, proxyOrigin),
        priv: getPrivFlags(request),
        prefill: normalizeSiteInput(url.searchParams.get('site')),
        note: url.searchParams.get('note') || '',
        jar: COOKIE_JAR ? loadJar(request) : null
      });
      return new Response(settingsHtml, {
        status: 200,
        headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, OWN_PAGE_HEADERS)
      });
    }

    // Cookie manager: lists the sites that have cookies in this browser's jar
    // and clears them. Like /login, a proxied site's own /cookies link that
    // escaped to this origin is repaired from the Referer instead.
    if (COOKIE_JAR && url.pathname === COOKIES_PATH && isRelayOwnRequest(request, url, proxyOrigin)) {
      const jarForPage = loadJar(request);
      if (request.method === 'POST') {
        if (isCrossSitePost(request, proxyOrigin)) return forbiddenPage();
        let form;
        try {
          form = await request.formData();
        } catch {
          // Malformed body: nothing to clear, just go back to the manager.
          return Response.redirect(proxyOrigin + COOKIES_PATH, 302);
        }
        const which = String(form.get('host') || '*');
        const headers = new Headers({ Location: proxyOrigin + COOKIES_PATH });
        for (const [name, meta] of jarForPage.raw) {
          if (which === '*' || meta.key === which) headers.append('Set-Cookie', jarExpireHeader(name));
        }
        return new Response(null, { status: 302, headers });
      }
      return new Response(cookiesPage(jarForPage), {
        status: 200,
        headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, OWN_PAGE_HEADERS)
      });
    }

    // Some client code (Next.js's router does this) collapses "//" in paths:
    // /https://host/x becomes /https:/host/x. Restore it before anything
    // else treats it as a root-relative reference.
    const collapsed = url.pathname.match(/^\/(https?):\/(?!\/)(.*)$/i);
    if (collapsed) {
      return Response.redirect(proxyOrigin + '/' + collapsed[1] + '://' + collapsed[2] + url.search, recoverStatus(request));
    }

    const alreadyEmbedded = /^\/https?:\/\//i.test(url.pathname);

    // Legacy ?url=... links: never served directly — always redirect to the
    // canonical path-embedded form, so ?url= never lingers in the URL bar.
    if (url.searchParams.has('url') && !alreadyEmbedded) {
      let legacy = url.searchParams.get('url');
      if (!/^https?:\/\//i.test(legacy)) legacy = 'https://' + legacy;
      try {
        const canonical = proxyOrigin + '/' + new URL(legacy).href;
        return Response.redirect(canonical, 301);
      } catch {
        return errorResponse(proxyOrigin, 400, "That address didn't parse", "The URL passed via ?url= couldn't be read as a valid address.", null, legacy);
      }
    }

    // Any other request that isn't already correctly path-embedded is a
    // root-relative reference that escaped to the bare origin (a direct
    // `location.href = '/x'` assignment, a request the Service Worker hasn't
    // taken control of yet, etc). Recover the real target from the request's
    // Referer — the browser sets this automatically to whichever proxied
    // page issued the request — and redirect to the corrected URL rather
    // than silently failing or mis-serving it.
    if (!alreadyEmbedded) {
      // Real-path-mode context (see MODE_COOKIE): the address bar holds a
      // bare real path, so Referer can't say which site it belongs to. The
      // injected script left the real origin in a cookie.
      let ctxOrigin = null;
      try {
        const rawCtx = relayGetCookie(request, CTX_COOKIE);
        if (rawCtx && /^https?:\/\/[^/\s]+$/i.test(rawCtx)) ctxOrigin = rawCtx;
      } catch {
        // ignore malformed cookie
      }
      const canUseCtx = !!ctxOrigin && (url.pathname !== '/' || !!url.search) && !looksLikeBareDomain(url.pathname);
      // A reload / typed address is browser-initiated: its Referer is stale
      // (whatever page originally linked here), so trust the cookie first.
      const browserInitiated =
        request.headers.get('Sec-Fetch-Site') === 'none' && request.headers.get('Sec-Fetch-Mode') === 'navigate';
      if (canUseCtx && browserInitiated) {
        return Response.redirect(proxyOrigin + '/' + ctxOrigin + url.pathname + url.search, recoverStatus(request));
      }

      const ref = request.headers.get('Referer');
      if (ref) {
        try {
          const refUrl = new URL(ref);
          if (refUrl.origin === proxyOrigin) {
            const embedded = refUrl.pathname.slice(1);
            const m = embedded.match(/^(https?:\/\/[^/]+)/);
            if (m) {
              const corrected = proxyOrigin + '/' + m[1] + url.pathname + url.search;
              return Response.redirect(corrected, recoverStatus(request));
            }
          }
        } catch {
          // fall through
        }
      }
      // Referer couldn't place it (e.g. the page is in real-path mode, so its
      // Referer is itself a bare path): fall back to the cookie.
      if (canUseCtx) {
        return Response.redirect(proxyOrigin + '/' + ctxOrigin + url.pathname + url.search, recoverStatus(request));
      }
    }

    // Placed after the Referer-recovery block above on purpose: a favicon
    // request issued from a proxied page carries a Referer and gets
    // redirected to the TARGET's own favicon — keep that. These only need
    // handling when recovery can't fire (homepage visits, stripped
    // referrers, crawlers), where they'd otherwise fall through to the
    // bare-hostname path and trigger a doomed upstream fetch of
    // https://favicon.ico plus a rendered 502 on every homepage visit.
    if (url.pathname === '/favicon.ico') {
      return new Response(null, {
        status: 204,
        headers: { 'Cache-Control': 'public, max-age=86400' }
      });
    }
    if (url.pathname === '/robots.txt') {
      return new Response('User-agent: *\nDisallow: /\n', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    // Path-embedded target, e.g. "/https://example.com/page" + "?x=1"
    let targetUrl = url.pathname.slice(1) + url.search;

    if (!targetUrl) {
      return new Response(buildHomeHtml(!!(env && env.PASSWORD)), {
        status: 200,
        headers: Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' }, OWN_PAGE_HEADERS)
      });
    }

    // No scheme and no Referer to recover from — treat as a bare domain
    // typed directly (e.g. someone navigated straight to
    // proxy.dev/example.com with no prior proxied page).
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = 'https://' + targetUrl;
    }

    // Defensive cap against pathological input, before even trying to parse it.
    if (targetUrl.length > 8000) {
      return errorResponse(proxyOrigin, 414, 'That address is too long', "The target URL exceeds what this relay will attempt to proxy.", null, targetUrl.slice(0, 200) + '…');
    }

    let parsedTarget;
    try {
      parsedTarget = new URL(targetUrl);
    } catch {
      return errorResponse(proxyOrigin, 400, "That address didn't parse", "The target couldn't be read as a valid URL — check it for typos.", null, targetUrl);
    }
    if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
      return errorResponse(proxyOrigin, 400, 'Unsupported protocol', 'This relay only forwards http:// and https:// addresses.', null, parsedTarget.href);
    }
    // Refuse a self-referential target — otherwise the Worker would fetch
    // its own origin, recursively, on a crafted or accidental link. Compared by
    // host as well as origin, so http://<relay> cannot slip past the check.
    if (parsedTarget.origin === proxyOrigin || parsedTarget.host === url.host) {
      return errorResponse(proxyOrigin, 400, 'Refusing to proxy itself', "This address points back at the relay's own origin, which would cause it to fetch itself.", null, parsedTarget.href);
    }

    // Who is asking: the real site of the page that made this request.
    const pageCtx = resolvePageContext(request, proxyOrigin);

    // Names a page derived from the relay's hostname (see DERIVED_HOST_ALIASES).
    let aliased = false;
    if (DERIVED_HOST_ALIASES && pageCtx.origin) {
      try {
        const mapped = mapDerivedHost(
          parsedTarget.hostname.toLowerCase(),
          new URL(proxyOrigin).hostname.toLowerCase(),
          new URL(pageCtx.origin).hostname.toLowerCase()
        );
        if (mapped) {
          const translated = new URL(parsedTarget.href);
          translated.hostname = mapped;
          parsedTarget = translated;
          aliased = true;
        }
      } catch {
        // leave the target as it was
      }
    }

    // Cloudflare analytics/speculation endpoints on the TARGET's domain (RUM
    // beacons, Speculation Rules) have no meaning through the relay and only
    // produce 404/405 noise. Acknowledge and drop them.
    if (parsedTarget.pathname === '/cdn-cgi/rum' || parsedTarget.pathname === '/cdn-cgi/speculation') {
      return new Response(null, { status: 204 });
    }

    // Private, loopback, link-local and reserved addresses and local-only names
    // (see isBlockedTarget). Checked after derived-host translation, so the name
    // that would really be fetched is the one judged.
    if (isBlockedTarget(parsedTarget.hostname)) {
      return errorResponse(proxyOrigin, 403, 'Address not allowed', 'This relay does not connect to private, local or reserved addresses.', null, parsedTarget.href);
    }

    if (BLOCKED_HOSTS.test(parsedTarget.hostname)) return new Response(null, { status: 204 });

    // Game context (see GAME_MODE): the target itself, or the page that made
    // the request, is a game portal / game host.
    let gameCtx = false;
    if (GAME_MODE) {
      gameCtx = GAME_HOSTS.test(parsedTarget.hostname);
      if (!gameCtx && pageCtx.origin) {
        try {
          gameCtx = GAME_HOSTS.test(new URL(pageCtx.origin).hostname);
        } catch {
          // unknown page: not a game context
        }
      }
    }
    // Ad / analytics requests from a game: refuse like an ad-blocker would, so
    // the SDK's own "no ads" path runs instead of the game waiting on them.
    const privFlags = getPrivFlags(request);
    if (gameCtx && GAME_BLOCK_ADS && !privFlags.ads && GAME_AD_HOSTS.test(parsedTarget.hostname)) {
      // 204 for a request that sends something (an auction, a beacon), 403 for a
      // fetch (a script, a pixel, a frame): see GAME_BLOCK_ADS.
      const sends = request.method !== 'GET' && request.method !== 'HEAD';
      return new Response(null, { status: sends ? 204 : 403, headers: { 'Cache-Control': 'no-store', 'X-Relay-Blocked': '1' } });
    }
    const gameAsset = gameCtx && GAME_ASSET_PATH.test(parsedTarget.pathname);

    // Game frames load from the second hostname when one is set (see
    // normalizeFrameOrigin). Only a frame navigation to a game-frame host is
    // moved; the cookie that names the hostname exists only on the relay's main
    // origin, so a request already on the second hostname is never redirected
    // again. unsafe-url keeps the full portal URL as the Referer across the
    // cross-origin hop, which the game reads as document.referrer.
    if (GAME_MODE && request.method === 'GET' &&
        /^(iframe|frame)$/.test(request.headers.get('Sec-Fetch-Dest') || '') &&
        GAME_FRAME_HOSTS.test(parsedTarget.hostname)) {
      const frameOrigin = getFrameOrigin(request, proxyOrigin);
      if (frameOrigin) {
        return new Response(null, {
          status: 302,
          headers: { 'Location': frameOrigin + '/' + parsedTarget.href, 'Referrer-Policy': 'unsafe-url', 'Cache-Control': 'no-store' }
        });
      }
    }

    // Edge cache: identical proxied requests skip origin + rewriting entirely.
    // GET-only — the Cache API throws on non-GET requests.
    // Cookie jar (see COOKIE_JAR): this visitor's cookies for the target, as an
    // ordinary Cookie header. A request carrying cookies is personalized, so
    // it bypasses every cache below.
    const jarOn = COOKIE_JAR;
    const jar = jarOn ? loadJar(request, parsedTarget.hostname.toLowerCase()) : null;
    let jarCtx = null;
    let cookieHeader = '';
    if (jarOn) {
      let pageSite = '';
      try {
        const po = pageCtx.origin;
        if (po) pageSite = siteOf(new URL(po).hostname);
      } catch {
        // unknown page: treated as same-site
      }
      jarCtx = {
        pageSite,
        topNav: request.method === 'GET' &&
          request.headers.get('Sec-Fetch-Mode') === 'navigate' &&
          request.headers.get('Sec-Fetch-Dest') === 'document'
      };
      const crossSite = !!pageSite && siteOf(parsedTarget.hostname) !== pageSite;
      cookieHeader = jarCookieHeader(jar, parsedTarget, crossSite, jarCtx.topNav);
    }

    // Fingerprinted build files are public: fetched without cookies, so they can be cached
    // even on a site that has some (heavy sites load hundreds of them).
    if (cookieHeader && request.method === 'GET' && /^(script|style|font)$/.test(request.headers.get('Sec-Fetch-Dest') || '') &&
        HASHED_ASSET.test(parsedTarget.pathname)) {
      cookieHeader = '';
    }

    // Range requests and HLS/DASH manifests must not go through the blanket
    // edge cache: a cached live playlist is stale within seconds (live video
    // stalls), and a cached FULL body must never answer a Range request (the
    // cache key ignores Range, so seeking and resumed downloads broke).
    const noEdgeCache = request.headers.has('Range') || /\.(m3u8|mpd)$/i.test(parsedTarget.pathname);

    const cacheable = request.method === 'GET' && !cookieHeader && !noEdgeCache;
    const cache = caches.default;
    // The cache key embeds a token derived from the request's Accept header:
    // the real browser's Accept is forwarded upstream, so the same URL can
    // legitimately have different bytes per browser (AVIF vs WebP vs PNG).
    // Keying on URL alone served the first visitor's format to everyone for
    // the full TTL. The token exists only in the cache key — the upstream
    // fetch still uses the untouched target URL.
    const acceptToken = request.headers.get('Accept') || 'no-accept';
    // Built only when it can be used, and from the URL alone: the old
    // `new Request(url, request)` copied every header of every request.
    const cacheKey = cacheable
      ? new Request((aliased ? proxyOrigin + '/' + parsedTarget.href : request.url) + (url.search ? '&' : '?') + '__relay_acc=' + encodeURIComponent(acceptToken))
      : null;
    // With the jar on, HTML is never stored, so a document or an API call can
    // never hit the cache - skip the lookup (a network round trip) for them.
    // Game assets are the exception: they are fetched with fetch()/XHR
    // (destination "empty") yet are static, and worth a lookup.
    const fetchDest = request.headers.get('Sec-Fetch-Dest') || '';
    const cacheLookup = cacheable &&
      (gameAsset || !(jarOn && /^(document|iframe|frame|empty|embed|object|worker|sharedworker|serviceworker|manifest|report|xslt|fencedframe)$/.test(fetchDest)));
    if (cacheLookup) {
      let cached = null;
      try {
        cached = await cache.match(cacheKey);
      } catch {
        cached = null;   // a throwing cache is a miss, never a failed request
      }
      if (cached) return cached;
    }

    const upstreamInit = {
      method: request.method,
      headers: buildUpstreamHeaders(request, proxyOrigin, parsedTarget.origin, pageCtx),
      redirect: 'follow',
      // cacheEverything is only safe for anonymous responses, so it is off
      // for any request that carries jar cookies and — once the cookie jar is
      // on, since a first visit can set a cookie that a cached copy would
      // never replay to the next visitor — for everything except static
      // assets (script/style/image/font, and game assets fetched via
      // fetch()/XHR). With the jar off it applies as before. It caches at
      // Cloudflare's fetch layer (not just our own edge cache below), which
      // cuts a real origin round-trip on repeat hits.
      // cacheTtlByStatus, not cacheTtl: with cacheEverything, cacheTtl
      // applies to error statuses too, so a single transient 500/404 was
      // replayed from Cloudflare's cache to every visitor for the full
      // TTL. 1s on the error ranges is effectively "don't cache" without
      // relying on 0-TTL handling.
      cf: (noEdgeCache || cookieHeader || (jarOn && !gameAsset && !/^(script|style|image|font)$/.test(fetchDest)))
        ? undefined
        : { cacheEverything: true, cacheTtlByStatus: { '200-299': gameAsset ? 86400 : (gameCtx ? 3600 : 300), '400-499': 1, '500-599': 1 } }
    };
    if (cookieHeader) upstreamInit.headers.set('Cookie', cookieHeader);

    // Forward the real request body for non-GET/HEAD methods — previously
    // every upstream fetch was an implicit GET regardless of the incoming
    // request, silently dropping POST bodies (breaks GraphQL calls, search
    // suggestions, and anything else proxied fetch/XHR calls send as POST).
    if (!['GET', 'HEAD'].includes(request.method) && request.body) {
      const authBody = await maybeRewriteAuthBody(request, parsedTarget, proxyOrigin, pageCtx);
      if (authBody !== null) {
        upstreamInit.body = authBody;
      } else {
        upstreamInit.body = request.body;
        upstreamInit.duplex = 'half';
      }
    }

    const upstreamHref = stripProxyFromQuery(parsedTarget, proxyOrigin, pageCtx.origin);
    // Long-polling (socket.io's polling transport, Engine.IO, SSE-like endpoints)
    // holds a response for 25-30 s before sending headers, which the 20 s header
    // timeout read as a dead target and turned into a 502: "connection error".
    // Game traffic and anything that looks like long-polling gets 90 s.
    const upstreamTimeout = (gameCtx || /\/socket\.io\/|\/engine\.io\/|[?&]transport=polling|[?&]EIO=/i.test(parsedTarget.pathname + parsedTarget.search))
      ? 90000 : undefined;

    let upstream;
    try {
      if (jarOn) {
        // One hop only. A redirect is handed back to the browser (below), which
        // follows it by itself - exactly as it would against the real site:
        // method and body semantics, the address bar and one-shot content all
        // behave naturally - and each hop passes through the Worker again, so
        // cookies set on a redirect are stored before the next hop is made.
        upstream = await fetchUpstream(upstreamHref, Object.assign({}, upstreamInit, { redirect: 'manual' }), upstreamTimeout, { retry5xx: gameCtx && GAME_RETRY && !GAME_AD_HOSTS.test(parsedTarget.hostname) });
        storeSetCookies(jar, new URL(upstreamHref), getSetCookies(upstream.headers), privFlags.keep ? 30 * 24 * 3600 * 1000 : 0);
      } else {
        upstream = await fetchUpstream(upstreamHref, upstreamInit, upstreamTimeout, { retry5xx: gameCtx && GAME_RETRY && !GAME_AD_HOSTS.test(parsedTarget.hostname) });
      }
    } catch (error) {
      return errorResponse(proxyOrigin, 502, "Couldn't reach that address", 'The request to the target failed before any response came back.', (derivedHostHint(parsedTarget.hostname, proxyOrigin) + ' ' + error.message).trim(), parsedTarget.href);
    }

    // Clear-Site-Data: a logout that asks the browser to clear the site's cookies.
    // The header itself is stripped below (it must never act on the relay's own
    // storage), so the cookie part is honoured against the JAR instead.
    if (jarOn && /"(cookies|\*)"/i.test(upstream.headers.get('Clear-Site-Data') || '')) {
      const csdHost = parsedTarget.hostname.toLowerCase();
      for (const [name, meta] of Array.from(jar.raw)) {
        if (csdHost === meta.key || csdHost.endsWith('.' + meta.key)) {
          jar.ops.push(jarExpireHeader(name));
          jar.raw.delete(name);
        }
      }
    }

    // The FINAL url after any redirects fetch() followed. Captured BEFORE any
    // header re-wrap below: a re-wrapped Response (new Response(body, init))
    // has an empty .url, which silently lost the final-URL handling for every
    // site that sends one of the headers we strip.
    const upstreamFinalUrl = upstream.url || '';

    // Cloudflare's own edge — not the target site — returns these statuses
    // for connectivity failures (DNS didn't resolve, origin unreachable,
    // etc). fetch() doesn't throw for these; it resolves as a normal-looking
    // HTML response, which would otherwise get rewritten and served as if
    // it were the real page. Show our own explanation instead.
    const CF_EDGE_ERROR_STATUSES = new Set([520, 521, 522, 523, 524, 525, 526, 527, 530]);
    if (CF_EDGE_ERROR_STATUSES.has(upstream.status)) {
      return errorResponse(proxyOrigin, 502, "Couldn't reach that address", "The target domain didn't respond — it may not exist, or is temporarily unreachable.", derivedHostHint(parsedTarget.hostname, proxyOrigin) || 'Double-check the address for typos.', parsedTarget.href);
    }

    // Headers that would act on the RELAY'S origin (HSTS, Clear-Site-Data, CSP,
    // X-Frame-Options, Link preloads, ...) or strip the Referer from this
    // file's own subrequests (Referrer-Policy) are dropped from every
    // passthrough. The HTML path rebuilds its headers from scratch anyway; this
    // covers every path below. Re-wraps only when one is present, so the
    // zero-copy passthrough is untouched otherwise.
    upstream = stripResponseHeaders(upstream, UNSAFE_RESPONSE_HEADERS);
    // WebAssembly.instantiateStreaming needs application/wasm exactly.
    upstream = fixWasmType(upstream, parsedTarget.pathname);

    // Cookie changes from this response, ready to hand to the browser.
    const jarSetCookies = jarOn ? jarSetCookieHeaders(jar) : [];

    // A redirect: rewrite Location to stay inside the relay and let the browser
    // follow it, with this hop's cookies attached.
    if (jarOn && [301, 302, 303, 307, 308].includes(upstream.status)) {
      const loc = upstream.headers.get('Location');
      let dest = '';
      if (loc) {
        try {
          const u = new URL(loc, upstreamHref);
          if (/^https?:$/.test(u.protocol)) dest = proxyOrigin + '/' + u.href;
        } catch {
          dest = '';
        }
      }
      if (dest) {
        const rh = new Headers({ Location: dest });
        const cc = upstream.headers.get('Cache-Control');
        if (cc) rh.set('Cache-Control', cc);
        withJarCookies(rh, jarSetCookies);
        return new Response(null, { status: upstream.status, headers: rh });
      }
      if (loc && !dest) {
        // A Location the relay can't safely wrap — a custom scheme (store
        // links, protocol handlers) or an unparseable value. Handing the raw
        // header through would navigate the browser OUT of the relay; drop
        // the header and serve the body, which the browser then renders.
        const rh = new Headers();
        const ct = upstream.headers.get('Content-Type');
        if (ct) rh.set('Content-Type', ct);
        withJarCookies(rh, jarSetCookies);
        return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: rh });
      }
    }

    const contentType = upstream.headers.get('content-type') || '';
    // Statuses that must not carry a body. A 304 can still advertise
    // text/html; feeding it to HTMLRewriter and wrapping the result in a new
    // Response throws a TypeError (null-body status with a body), which used
    // to surface as the relay's 500 page instead of the real 304.
    const nullBodyStatus = upstream.status === 101 || upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
    // XHTML is rewritable too — previously application/xhtml+xml streamed
    // through untouched (raw links, no injected script). Served as
    // text/html below, which real-world XHTML renders under fine; the one
    // known hazard is XHTML's legal self-closing external <script/>,
    // which HTML parsing treats as an unclosed <script> tag.
    // A response the server marks as a download (Content-Disposition: attachment)
    // is a file, even when its type is text/html: it must reach the browser byte
    // for byte, not with the relay's scripts injected into it.
    const isAttachment = /^\s*attachment/i.test(upstream.headers.get('content-disposition') || '');
    const isHtml = !nullBodyStatus && !isAttachment &&
      (contentType.includes('text/html') || contentType.includes('application/xhtml+xml'));

    // Non-HTML: stream through untouched, but for static asset types (JS,
    // CSS, fonts, images, wasm, game bundles) that browsers otherwise
    // under-cache, extend Cache-Control client-side AND store at the edge — a
    // chunk fetched by one visitor is then served instantly to the next,
    // skipping the origin and the Worker's rewriting path entirely.
    if (!isHtml) {
      // Search engines increasingly deliver actual result data via a
      // separate payload fetched by client-side JS (confirmed for
      // DuckDuckGo's links.duckduckgo.com/d.js) rather than embedding
      // results in the initial HTML at all — HTMLRewriter can never reach
      // this, since it only ever sees that initial response. Rewriting the
      // URLs in the response TEXT itself, here, means the data is already
      // correct by the time the page's own JS parses and uses it — no
      // fighting a framework's own re-rendering after the fact. Narrow and
      // explicit: a small, known list of search-engine data hosts, not a
      // general "rewrite URLs in any response" rule, which would risk
      // corrupting arbitrary application code that uses URL-like strings
      // for its own internal logic.
      // HLS / DASH manifests (see rewriteHlsPlaylist). Live playlists are never
      // cached (noEdgeCache above); a body too large to be a manifest is handed
      // back untouched.
      if (request.method === 'GET' && upstream.status === 200 && !nullBodyStatus &&
          (isHlsPlaylist(contentType, parsedTarget.pathname) || isDashManifest(contentType, parsedTarget.pathname)) &&
          parseInt(upstream.headers.get('content-length') || '0', 10) < MANIFEST_MAX_BYTES) {
        const manifestText = await upstream.text();
        let manifestOut = manifestText;
        if (manifestText.length < MANIFEST_MAX_BYTES) {
          const manifestBase = upstreamFinalUrl || parsedTarget.href;
          manifestOut = isHlsPlaylist(contentType, parsedTarget.pathname)
            ? rewriteHlsPlaylist(manifestText, manifestBase, proxyOrigin)
            : rewriteDashManifest(manifestText, manifestBase, proxyOrigin);
        }
        const manifestHeaders = new Headers(upstream.headers);
        withJarCookies(manifestHeaders, jarSetCookies);
        // .text() already decoded the body: stale length / encoding claims would
        // truncate or fail it in the browser.
        manifestHeaders.delete('Content-Encoding');
        manifestHeaders.delete('Content-Length');
        manifestHeaders.delete('Transfer-Encoding');
        return new Response(manifestOut, { status: 200, headers: manifestHeaders });
      }

      if (SEARCH_DATA_HOSTS.has(parsedTarget.hostname) && !nullBodyStatus) {
        const text = await upstream.text();
        const rewritten = rewriteEmbeddedUrls(text, upstreamFinalUrl || parsedTarget.href, proxyOrigin);
        const dataHeaders = new Headers(upstream.headers);
        withJarCookies(dataHeaders, jarSetCookies);
        // .text() already returned the DECODED body — stale length and
        // encoding claims would truncate or fail the response in the
        // browser. Egress compression is applied again automatically.
        dataHeaders.delete('Content-Encoding');
        dataHeaders.delete('Content-Length');
        dataHeaders.delete('Transfer-Encoding');
        return new Response(rewritten, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: dataHeaders
        });
      }

      if (upstream.status === 200 && (isLongCacheable(contentType) || gameAsset)) {
        const headers = new Headers(upstream.headers);
        // Extend client-side caching ONLY when upstream didn't express its
        // own freshness policy: an explicit no-store / no-cache / private /
        // max-age is the site author telling the browser how stale this file
        // may get — overriding it could pin a redeployed, un-hashed script
        // for a day. Silence (common for CDN-hosted hashed assets) is where
        // the 24 h extension actually helps.
        const upstreamCC = (headers.get('Cache-Control') || '').toLowerCase();
        const maxAgeMatch = upstreamCC.match(/max-age\s*=\s*(\d+)/);
        const hardForbids = /(?:^|,)\s*(?:no-store|private)\b/.test(upstreamCC);
        let upstreamForbids = hardForbids || /(?:^|,)\s*no-cache\b/.test(upstreamCC) ||
          (maxAgeMatch ? parseInt(maxAgeMatch[1], 10) === 0 : false);
        if (gameAsset && upstreamForbids && !hardForbids) {
          // Versioned game bundles are often sent no-cache / max-age=0, which
          // makes every replay re-download them (and burns Worker requests).
          // Keep them for an hour; no-store and private are still honoured.
          headers.set('Cache-Control', 'public, max-age=3600');
          upstreamForbids = false;
        } else if (!upstreamForbids && !maxAgeMatch) {
          // stale-while-revalidate: a visit after the day still paints from cache while
          // the browser refreshes the file in the background.
          headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        }
        withJarCookies(headers, jarSetCookies);
        const asset = new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers
        });
        // .clone() tees the stream, roughly doubling in-flight buffering —
        // fine for a typical script/image, wasteful and riskier for a large
        // game/WASM bundle (these commonly run 50-200MB+). Skip our OWN
        // edge-cache write above the threshold; the browser still benefits
        // from the Cache-Control header above either way.
        const lengthHeader = upstream.headers.get('content-length');
        const tooLargeToCache = lengthHeader && parseInt(lengthHeader, 10) > ASSET_CACHE_SIZE_LIMIT;
        if (cacheable && !tooLargeToCache && !jarSetCookies.length && !upstreamForbids) {
          // .catch: a rejected put (Vary: *, oversized entry) must surface
          // only as a log line, never take the request down with it.
          ctx.waitUntil(cache.put(cacheKey, asset.clone()).catch(() => {}));
        }
        return asset;
      }
      return jarSetCookies.length ? rebuildWithJarCookies(upstream, jarSetCookies) : stripSetCookie(upstream);
    }

    // If the target redirected (bbc.com -> www.bbc.com), send the browser to
    // the FINAL url so location.pathname matches the <base> we inject below.
    // Otherwise page JS that reads location.pathname and feeds it back into
    // history/URL APIs produces mismatched paths. Top-level/iframe
    // navigations only; subresource fetches follow redirects natively.
    if (request.method === 'GET' && request.headers.get('Sec-Fetch-Mode') === 'navigate' && upstreamFinalUrl) {
      try {
        const finalUrl = new URL(upstreamFinalUrl);
        const requestedUrl = new URL(upstreamHref);
        finalUrl.hash = '';
        requestedUrl.hash = '';
        if (finalUrl.href !== requestedUrl.href && finalUrl.origin !== proxyOrigin) {
          const rh = new Headers({ Location: proxyOrigin + '/' + finalUrl.href });
          withJarCookies(rh, jarSetCookies);
          return new Response(null, { status: 302, headers: rh });
        }
      } catch {
        // fall through and serve normally
      }
    }

    // The final URL after any redirects fetch() followed server-side — using
    // the pre-redirect parsedTarget.href here would resolve every relative
    // link/script/etc against the wrong page whenever the target redirects
    // (auth flows, trailing-slash/canonical redirects, moved domains).
    const baseUrl = upstreamFinalUrl || parsedTarget.href;
    const proxiedBase = proxyOrigin + '/' + baseUrl;

    // Real-path mode: hand the injected script the real path to show.
    let spoofPath = '';
    try {
      const finalForPath = new URL(baseUrl);
      if (isRealPathHost(finalForPath.hostname, getRealPathHosts(request))) spoofPath = finalForPath.pathname + finalForPath.search;
    } catch {
      // leave empty
    }

    // The injected client script lives at INJECT_PATH (cached for a year); the
    // page only gets a tiny config script plus a <script src> carrying the hash.
    const injected = await getInjected(proxyOrigin, COOKIE_JAR);
    // A document served by a host that hosts the game itself runs the client
    // script in lean mode (see GAME_FRAME_HOSTS).
    let leanFrame = false;
    if (GAME_MODE) {
      try {
        leanFrame = GAME_FRAME_HOSTS.test(new URL(baseUrl).hostname);
      } catch {
        leanFrame = false;
      }
    }

    const rewriter = new HTMLRewriter()
      .on('meta[name]', new MetaReferrerRewriter())
      .on('meta[http-equiv]', new MetaReferrerRewriter())
      .on('a[href]', new AttrRewriter('href', baseUrl, proxyOrigin))
      .on('img[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('img', new ImgDecodingRewriter())
      .on('script[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('link[href]', new AttrRewriter('href', baseUrl, proxyOrigin))
      .on('iframe[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('iframe[allow]', new AllowRewriter())
      .on('script[integrity]', new IntegrityRemover())
      .on('link[integrity]', new IntegrityRemover())
      .on('video[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('video[poster]', new AttrRewriter('poster', baseUrl, proxyOrigin))
      .on('audio[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('source[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('embed[src]', new AttrRewriter('src', baseUrl, proxyOrigin))
      .on('object[data]', new AttrRewriter('data', baseUrl, proxyOrigin))
      .on('form', new FormRewriter(baseUrl, proxyOrigin))
      .on('button[formaction]', new AttrRewriter('formaction', baseUrl, proxyOrigin))
      .on('input[formaction]', new AttrRewriter('formaction', baseUrl, proxyOrigin))
      .on('img[srcset]', new SrcsetRewriter(baseUrl, proxyOrigin))
      .on('source[srcset]', new SrcsetRewriter(baseUrl, proxyOrigin))
      .on('meta[http-equiv]', new MetaRefreshRewriter(baseUrl, proxyOrigin))
      .on('meta[http-equiv]', new MetaCspRemover())
      .on('head', new BaseTagInjector(proxiedBase))
      .on('head', new ScriptInjector(proxyOrigin, spoofPath, gameCtx, injected.ver, leanFrame, privFlags));

    const transformed = rewriter.transform(upstream);

    // HTMLRewriter passes the bytes it does not touch through unchanged, so the
    // document stays in its own encoding. Labelling every page utf-8 turned
    // Shift_JIS, GBK, windows-1251... pages into mojibake. Keep the charset the
    // server declared; without one, say nothing and let the browser read the
    // page's own <meta charset>.
    const charsetMatch = /charset\s*=\s*"?([^;"\s]+)/i.exec(contentType);
    const htmlHeaders = new Headers({
      'Content-Type': charsetMatch ? 'text/html; charset=' + charsetMatch[1] : 'text/html',
      // A page built with the visitor's cookies must not be stored by shared caches.
      'Cache-Control': (cookieHeader || jarSetCookies.length) ? 'private, no-cache' : 'public, max-age=60'
    });
    withJarCookies(htmlHeaders, jarSetCookies);
    const response = new Response(transformed.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: htmlHeaders
    });

    // With the jar on, HTML is never edge-cached: a login page carries a CSRF
    // token, and a cached copy would hand one visitor's token to the next.
    // .catch: a rejected put (e.g. the upstream sent Vary: *) must surface
    // only as a log line, never take the request down with it.
    if (cacheable && !jarOn) ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
    return response;
}
function proxify(absoluteUrl, proxyOrigin) {
  return proxyOrigin + '/' + absoluteUrl;
}

// Page JS sometimes puts its own location.href into a query parameter
// (consent managers do: href=<relay>/https://www.bbc.com/news). The upstream
// server validates that against its registered domains and rejects the
// relay-wrapped form (400), so unwrap it back to the real URL before
// forwarding. Query string only; everything else is untouched.
function stripProxyFromQuery(parsed, proxyOrigin, pageOrigin) {
  if (!parsed.search) return parsed.href;
  // Nearly every request: the query never mentions the relay, so skip the
  // regex work below. (The relay host appears verbatim in both the plain and
  // the percent-encoded forms of its origin.)
  if (!parsed.search.includes(proxyOrigin.replace(/^https?:\/\//, ''))) return parsed.href;
  const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lowerHex = (v) => v.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const encWrapped = encodeURIComponent(proxyOrigin + '/');
  const encOrigin = encodeURIComponent(proxyOrigin);
  let search = parsed.search;
  // 1. A relay wrapper in front of an embedded real URL: drop the wrapper.
  for (const w of [encWrapped, lowerHex(encWrapped), proxyOrigin + '/']) {
    search = search.replace(new RegExp(esc(w) + '(?=https?(?::|%3[Aa]))', 'g'), '');
  }
  // 2. Any relay origin left over means the page's URL was a bare real path
  //    (real-path mode): swap it for the page's real origin.
  if (pageOrigin) {
    search = search.split(encOrigin).join(encodeURIComponent(pageOrigin));
    search = search.split(lowerHex(encOrigin)).join(encodeURIComponent(pageOrigin));
    search = search.split(proxyOrigin).join(pageOrigin);
  }
  // The bare relay hostname as a "which site is this" parameter (maps, widgets, captchas).
  if (pageOrigin) {
    const named = new RegExp('([?&](?:host|hostname|domain|origin|referrer|referer|site)=)' + esc(new URL(proxyOrigin).host) + '(?=&|$)', 'gi');
    search = search.replace(named, (m, p) => p + new URL(pageOrigin).host);
  }
  if (search === parsed.search) return parsed.href;
  const u = new URL(parsed.href);
  u.search = search;
  return u.href;
}

// Headers we set ourselves, that leak the proxy's own domain if forwarded
// verbatim, or that are hop-by-hop/infra-only and meaningless upstream.
// Everything else the page/browser actually sent is forwarded as-is — an
// allowlist here would always be one custom header behind real-world sites
// (anti-abuse tokens, API versioning headers, CSRF tokens, etc); a denylist
// is far more robust. Cookies specifically are never forwarded raw (the
// cookie jar builds the Cookie header itself).
// The extra entries are client-identifying or loop-control headers that a
// proxy in front of the Worker may add: none of them mean anything upstream
// and several (True-Client-IP, X-Real-IP, the cf-geo set) would tell the target
// who the visitor is.
const DROP_HEADERS = new Set([
  'host', 'cookie', 'content-length', 'connection',
  'user-agent',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker',
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host',
  'true-client-ip', 'x-real-ip', 'forwarded', 'via', 'cdn-loop',
  'cf-connecting-ipv6', 'cf-pseudo-ipv4', 'cf-ipcity', 'cf-ipcontinent', 'cf-iplatitude', 'cf-iplongitude',
  'cf-region', 'cf-region-code', 'cf-postal-code', 'cf-timezone', 'cf-metro-code', 'cf-ew-via',
  'referer', 'origin' // handled specially below, not silently forwarded raw
]);

// Recovers the real target URL embedded in a proxy-origin header value
// (e.g. a Referer/Origin the browser set to our own domain), or null if the
// value isn't one of ours.
function recoverRealUrl(headerValue, proxyOrigin) {
  if (!headerValue) return null;
  try {
    const u = new URL(headerValue);
    if (u.origin !== proxyOrigin) return null;
    const embedded = u.pathname.slice(1) + u.search;   // the query is part of the page's address
    return /^https?:\/\//i.test(embedded) ? embedded : null;
  } catch {
    return null;
  }
}

function buildUpstreamHeaders(request, proxyOrigin, targetOrigin, pageCtxArg) {
  const headers = new Headers();
  // Forward the REAL browser's own User-Agent rather than a fixed spoofed
  // string. This request's Sec-Ch-Ua/Sec-Fetch-* headers (forwarded below,
  // since they're not in DROP_HEADERS) already reflect the real browser —
  // a substituted User-Agent that doesn't match them is an internal
  // inconsistency that bot-detection systems specifically look for. Only
  // fall back to a generic default if the client somehow sent none at all.
  const realUA = request.headers.get('User-Agent');
  headers.set('User-Agent', realUA || FALLBACK_USER_AGENT);
  // Accept-Encoding is NOT set here — the real browser's own value is
  // forwarded via the denylist loop below, for the same reason as
  // User-Agent above: a substituted value that doesn't match what a real
  // browser of that claimed identity would actually send is a detectable
  // inconsistency.

  for (const [name, value] of request.headers) {
    if (DROP_HEADERS.has(name.toLowerCase())) continue;
    headers.set(name, value);
  }

  // Referer carries a full path, so the real target can be recovered from
  // its content. Origin never carries a path (just scheme+host) — there's
  // nothing to recover from it, so when the browser sent one at all, set it
  // to the request's own known real target origin instead.
  // The page's real URL/origin (embedded Referer, or cookie for real-path
  // pages). A browser sends the PAGE's origin on cross-origin requests, which
  // media CDNs and CORS allow-lists check; fall back to the target's own
  // origin only when the page can't be determined.
  const pageCtx = pageCtxArg || resolvePageContext(request, proxyOrigin);
  // What a browser sends by default (strict-origin-when-cross-origin): the whole URL to
  // the same origin, only the origin elsewhere, nothing from https to http.
  if (pageCtx.referer && !(pageCtx.referer.startsWith('https:') && targetOrigin.startsWith('http:'))) {
    headers.set('Referer', pageCtx.origin && pageCtx.origin !== targetOrigin ? pageCtx.origin + '/' : pageCtx.referer);
  }

  if (request.headers.get('Origin')) {
    headers.set('Origin', pageCtx.origin || targetOrigin);
  } else if (pageCtx.origin && pageCtx.origin !== targetOrigin && request.headers.get('Sec-Fetch-Mode') === 'cors') {
    // To the browser this GET is same-origin (the relay), so it sent no Origin; on the real
    // site it would have been cross-origin and carried one, which APIs check.
    headers.set('Origin', pageCtx.origin);
  }

  // A page that copies its own address into a custom header would name the relay.
  const relayName = new URL(proxyOrigin).host;
  for (const [name, value] of [...headers]) {
    if (name !== 'referer' && name !== 'origin' && value.includes(relayName)) {
      headers.set(name, replaceRelayOrigin(value, proxyOrigin, pageCtx.origin || targetOrigin));
    }
  }

  // Sec-Fetch-Site describes how the request relates to the PAGE that made it.
  // The browser sees page and target both on the relay and sends same-origin
  // for everything; the real site would have said same-site or cross-site, and a
  // server (or a game's sitelock) that answers differently by it - "only when
  // embedded by our own portal" - would answer the relay's request wrongly.
  // 'none' (a navigation the person started) is left as it is.
  const sfs = headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'none' && pageCtx.origin) {
    try {
      const pu = new URL(pageCtx.origin);
      const tu = new URL(targetOrigin);
      headers.set('Sec-Fetch-Site', pu.origin === tu.origin ? 'same-origin' : (siteOf(pu.hostname) === siteOf(tu.hostname) ? 'same-site' : 'cross-site'));
    } catch {
      // keep what the browser sent
    }
  }

  return headers;
}

// Above this, skip our own edge-cache write for a static asset (still gets
// browser-side Cache-Control either way) — see the asset-caching branch.
const ASSET_CACHE_SIZE_LIMIT = 20 * 1024 * 1024; // 20MB

// Only used on the rare request that arrives with no User-Agent at all (the
// normal path forwards the real browser's own UA — see buildUpstreamHeaders
// and handleWebSocketUpgrade). Must be a complete, correctly-formed string:
// the previous fallback was truncated to just "AppleWebKit/537.36" with no
// "(KHTML, like Gecko) Chrome/... Safari/..." suffix — no real browser has
// ever sent that fragment alone, and it's exactly the kind of malformed
// signature basic bot-detection checks for.
const FALLBACK_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Parses Retry-After as either delta-seconds or an HTTP-date, per spec.
// Returns null when absent or unparseable.
function parseRetryAfterMs(header) {
  if (!header) return null;
  const asInt = parseInt(header, 10);
  if (!Number.isNaN(asInt) && String(asInt) === header.trim()) return asInt * 1000;
  const asDate = Date.parse(header);
  if (!Number.isNaN(asDate)) return Math.max(0, asDate - Date.now());
  return null;
}

// Fails fast on a hung/stalled upstream rather than letting the request run
// indefinitely — bounded so a single slow connection can't quietly eat the
// Worker's whole execution budget. Only wraps the request itself; once a
// WebSocket handshake completes, the resulting socket lives independently
// of this signal and is unaffected by it. A timeout is reported as a readable
// error flagged relayTimeout, so callers can tell it from a connection blip.
async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const ms = timeoutMs || 20000;
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, Object.assign({}, init, { signal: controller.signal }));
  } catch (err) {
    if (controller.signal.aborted) {
      const e = new Error('The target did not answer within ' + Math.round(ms / 1000) + ' seconds.');
      e.relayTimeout = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// One retry on transient network failure (DNS blip, connection reset) —
// not on HTTP error statuses, which are legitimate responses returned as-is
// either way. Only for GET/HEAD without a body: a ReadableStream can only be
// read once, and re-sending a POST (even a bodyless one) could act twice. A
// timed-out target is not retried either — a second 20 s wait rarely helps.
//
// Also adds a short, capped retry specifically for throttling responses
// (429/503) that include a short Retry-After — relevant for game traffic
// especially, since many concurrent relay users hitting the same game
// server can all appear to originate from Cloudflare's own IP ranges,
// making a real rate limit more likely to be hit than for ordinary
// browsing. Capped at 2s and one attempt so a single request can never
// stall for long chasing a throttle that isn't going to clear soon.
async function fetchUpstream(url, init, timeoutMs, opts) {
  const method = String(init.method || 'GET').toUpperCase();
  const retryable = !init.body && (method === 'GET' || method === 'HEAD');
  let response;
  try {
    response = await fetchWithTimeout(url, init, timeoutMs);
  } catch (err) {
    if (!retryable || err.relayTimeout) throw err;
    response = await fetchWithTimeout(url, init, timeoutMs);
  }

  if ((response.status === 429 || response.status === 503) && retryable) {
    const waitMs = parseRetryAfterMs(response.headers.get('Retry-After'));
    if (waitMs !== null && waitMs <= 2000) {
      await sleep(waitMs);
      try {
        response = await fetchWithTimeout(url, init, timeoutMs);
      } catch {
        // keep the original throttled response if the retry itself fails
      }
    }
  }

  // Game traffic (opts.retry5xx): one more try, shortly after, for a transient
  // server error or a Cloudflare edge status. Only for GET/HEAD without a body.
  if (opts && opts.retry5xx && retryable && TRANSIENT_STATUSES.has(response.status)) {
    await sleep(250);
    try {
      response = await fetchWithTimeout(url, init, timeoutMs);
    } catch {
      // keep the failed response; the caller shows its own error
    }
  }

  return response;
}
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524]);

// Content-types safe to cache aggressively client-side: static, commonly
// content-hashed, and re-requested often by proxied SPAs. Deliberately
// excludes video/audio (range-request/seeking behavior) and anything
// JSON/API-shaped (freshness matters). wasm is static by nature.
const STATIC_CACHE_TYPES = ['text/css', 'javascript', 'image/', 'font/', 'application/wasm'];
function isLongCacheable(contentType) {
  return STATIC_CACHE_TYPES.some((t) => contentType.includes(t));
}

// Response headers that must never reach the browser through the relay,
// because every proxied site shares the relay's ORIGIN:
//  - Strict-Transport-Security: a target's includeSubDomains/preload would pin
//    the relay's whole parent domain.
//  - Clear-Site-Data: would wipe the relay's own cookie jar and storage.
//  - Content-Security-Policy(-Report-Only), X-Frame-Options: written for the
//    target's origin; on a script/worker/document served from the relay they
//    only break it.
//  - Link: carries raw preload/preconnect URLs that bypass the relay.
//  - Report-To, Reporting-Endpoints, NEL, Alt-Svc, Expect-CT, Public-Key-Pins:
//    reporting/transport hints about the target's host, meaningless here.
//  - Referrer-Policy: strips the Referer from this file's own subrequests,
//    which the server-side escape recovery depends on.
const UNSAFE_RESPONSE_HEADERS = [
  'referrer-policy', 'strict-transport-security', 'clear-site-data',
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
  'link', 'report-to', 'reporting-endpoints', 'nel', 'alt-svc',
  'expect-ct', 'public-key-pins', 'public-key-pins-report-only',
  'cross-origin-opener-policy', 'cross-origin-opener-policy-report-only',
  'cross-origin-embedder-policy', 'cross-origin-embedder-policy-report-only'
];

// Removes headers from a passthrough response. Only re-wraps — a cheap
// header copy; the body stream passes through untouched — when one of them is
// actually present, so the zero-copy passthrough stays zero-copy. NOTE: a
// re-wrapped Response has an empty .url; callers capture upstream.url first.
function stripResponseHeaders(response, names) {
  let present = false;
  for (const n of names) {
    if (response.headers.has(n)) { present = true; break; }
  }
  if (!present) return response;
  try {
    const headers = new Headers(response.headers);
    for (const n of names) headers.delete(n);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  } catch {
    return response;
  }
}

// WebAssembly.instantiateStreaming requires the exact type application/wasm;
// plenty of game CDNs serve .wasm as octet-stream or text/plain.
function fixWasmType(response, pathname) {
  if (response.status !== 200 || !/\.wasm$/i.test(pathname)) return response;
  if (/application\/wasm/i.test(response.headers.get('Content-Type') || '')) return response;
  try {
    const headers = new Headers(response.headers);
    headers.set('Content-Type', 'application/wasm');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  } catch {
    return response;
  }
}

// Target-issued Set-Cookie headers land on the proxy's OWN origin when
// passed through to the browser — where any other proxied page can read
// them via document.cookie, since everything shares this origin. And since
// cookies are never forwarded upstream, they're never used for anything
// either. Strip on every non-HTML path (the HTML path already rebuilds its
// headers from scratch). Only re-wraps when a Set-Cookie is actually
// present, so the streaming passthrough is untouched otherwise.
function stripSetCookie(response) {
  if (!response.headers.has('Set-Cookie')) return response;
  try {
    const headers = new Headers(response.headers);
    headers.delete('Set-Cookie');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  } catch {
    return response; // fall back to today's behavior rather than fail the request
  }
}

// Known search-engine data endpoints — the actual result payload, not the
// page shell. Confirmed for DuckDuckGo by inspecting its response directly;
// add others here once their equivalent endpoint is identified the same way
// (this list is deliberately small and explicit, not a guess).
const SEARCH_DATA_HOSTS = new Set(['links.duckduckgo.com']);

// Image hosts that appear inside search-data payloads. These must NOT be
// pre-wrapped by rewriteEmbeddedUrls: the client-side attribute hooks proxy
// them when the page sets them on an element, and DDG's own page JS wraps
// the raw thumbnail URL into its external-content.duckduckgo.com/iuv/?u=
// image proxy — which can't fetch a relay-wrapped inner URL.
const REWRITE_SKIP_HOSTS = /(^|\.)mm\.bing\.net$|^external-content\.duckduckgo\.com$/i;

// Rewrites embedded absolute URLs in a search-data response's raw text,
// before the page's own JS ever parses it. Handles both plain
// (https://example.com) and JSON-escaped (https:\/\/example.com) forms,
// since these payloads are commonly JSONP-wrapped JSON — re-escaping the
// result the same way the match was found, so the surrounding JSON's own
// escaping convention stays consistent for whatever later parses it.
function rewriteEmbeddedUrls(text, baseUrl, proxyOrigin) {
  return text.replace(/https?:(?:\\\/|[^\s"'\\])+/g, (match) => {
    try {
      const wasEscaped = match.indexOf('\\/') !== -1;
      const unescaped = match.replace(/\\\//g, '/');
      const abs = new URL(unescaped, baseUrl).href;
      if (REWRITE_SKIP_HOSTS.test(new URL(abs).hostname)) return match;
      const proxied = proxyOrigin + '/' + abs;
      return wasEscaped ? proxied.replace(/\//g, '\\/') : proxied;
    } catch {
      return match;
    }
  });
}

// ---- Streaming manifests ------------------------------------------------------
// An HLS playlist (.m3u8) or DASH manifest (.mpd) lists the media files a player
// then fetches itself. Relative entries resolve against the (proxied) manifest URL
// and need nothing, but an ABSOLUTE entry would be fetched directly from the CDN,
// around the relay (showing the visitor's address, and failing hotlink checks that
// expect the page's Referer), and a ROOT-relative one would escape to the relay's
// root. Those are rewritten to the relay; plain relative ones are left alone.
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;

function isHlsPlaylist(contentType, pathname) {
  return /mpegurl/i.test(contentType) || /\.m3u8$/i.test(pathname);
}

function isDashManifest(contentType, pathname) {
  return /dash\+xml/i.test(contentType) || /\.mpd$/i.test(pathname);
}

function proxifyMediaUri(u, baseUrl, proxyOrigin) {
  const t = String(u).trim();
  if (!t || /^(data|blob):/i.test(t) || t.charAt(0) === '#') return u;
  if (!/^(https?:)?\/\//i.test(t) && t.charAt(0) !== '/') return u;
  if (t.indexOf(proxyOrigin + '/') === 0) return u;
  try {
    return proxyOrigin + '/' + new URL(t, baseUrl).href;
  } catch {
    return u;
  }
}

function rewriteHlsPlaylist(text, baseUrl, proxyOrigin) {
  return text.split(/\r?\n/).map((line) => {
    if (!line) return line;
    if (line.charAt(0) === '#') {
      return line.replace(/URI="([^"]*)"/g, (m, u) => 'URI="' + proxifyMediaUri(u, baseUrl, proxyOrigin) + '"');
    }
    return proxifyMediaUri(line, baseUrl, proxyOrigin);
  }).join('\n');
}

function rewriteDashManifest(text, baseUrl, proxyOrigin) {
  return text
    .replace(/(<BaseURL\b[^>]*>)([^<]*)(<\/BaseURL>)/g, (m, open, u, close) => open + proxifyMediaUri(u, baseUrl, proxyOrigin) + close)
    .replace(/\b(media|initialization|sourceURL|index)="([^"]*)"/g, (m, attr, u) => attr + '="' + proxifyMediaUri(u, baseUrl, proxyOrigin) + '"');
}

// Major search engines wrap result links in a server-side click-tracking
// redirect that serves an interstitial page whose own JS then navigates
// onward — commonly via a direct, unpatchable location assignment straight
// to the real external destination, which escapes the proxy entirely
// (window.location can't be intercepted from page JS, and the resulting
// request never reaches this Worker to be recovered server-side).
// Decoding the real destination here and linking straight to it skips the
// interstitial, and its escape, altogether. Falls through to the tracking
// URL unchanged if no known pattern matches — never breaks a link.
// Cheap pre-check: a tracking redirect has /ck/a, /url or /l as a whole path
// segment, so anything else (nearly every link) skips the URL parse below.
const TRACKING_HINT = /(^|\/)ck\/a(\?|#|$)|(^|\/)url(\?|#|$)|(^|\/)l(\/|\?|#|$)|\/RU=/i;

function decodeTrackingRedirect(rawValue, baseUrl) {
  if (!TRACKING_HINT.test(rawValue)) return null;
  let u;
  try {
    u = new URL(rawValue, baseUrl);
  } catch {
    return null;
  }

  // Bing: /ck/a?...&u=a1<base64url, unpadded>...
  if (/\/ck\/a$/i.test(u.pathname)) {
    const encoded = u.searchParams.get('u');
    if (encoded && encoded.slice(0, 2) === 'a1') {
      try {
        let b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4 !== 0) b64 += '=';
        const decoded = atob(b64);
        if (/^https?:\/\//i.test(decoded)) return decoded;
      } catch {
        // fall through
      }
    }
    return null;
  }

  // Google: /url?q=<url-encoded destination>
  if (/^\/url$/i.test(u.pathname) && /(^|\.)google\.[a-z.]+$/i.test(u.hostname)) {
    const q = u.searchParams.get('q') || u.searchParams.get('url');
    if (q && /^https?:\/\//i.test(q)) return q;
    return null;
  }

  // Yahoo: r.search.yahoo.com/.../RU=<url-encoded destination>/RK=...
  if (/(^|\.)search\.yahoo\.com$/i.test(u.hostname)) {
    const ym = /\/RU=([^\/]+)/.exec(u.pathname);
    if (ym) {
      try {
        const yd = decodeURIComponent(ym[1]);
        if (/^https?:\/\//i.test(yd)) return yd;
      } catch {
        // fall through
      }
    }
    return null;
  }

  // DuckDuckGo: /l/?uddg=<url-encoded destination>
  if (/^\/l\/?$/i.test(u.pathname) && /(^|\.)duckduckgo\.com$/i.test(u.hostname)) {
    const uddg = u.searchParams.get('uddg');
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    return null;
  }

  return null;
}
// The page's base URL is the same for every link on it: parse it once.
const BASE_URL_CACHE = new Map();
function baseUrlObject(baseUrl) {
  let u = BASE_URL_CACHE.get(baseUrl);
  if (!u) {
    u = new URL(baseUrl);
    if (BASE_URL_CACHE.size >= 16) BASE_URL_CACHE.clear();
    BASE_URL_CACHE.set(baseUrl, u);
  }
  return u;
}

function resolveAndProxy(value, baseUrl, proxyOrigin) {
  if (value === null || value === undefined) return null;
  // An empty src/href must not resolve to the page itself (<img src=""> would
  // otherwise request the page's own HTML as an image).
  if (!value.trim()) return null;
  if (/^(javascript|data|mailto|tel|#)/i.test(value)) return null;
  // Already a fully-proxied URL echoed back into the markup (and the
  // injected <base>): re-wrapping would corrupt it beyond recovery.
  if (proxyOrigin && value.indexOf(proxyOrigin + '/http') === 0) return value;
  try {
    const base = baseUrlObject(baseUrl);
    const target = decodeTrackingRedirect(value, base) || value;
    const abs = new URL(target, base).href;
    return proxify(abs, proxyOrigin);
  } catch {
    return null;
  }
}

// A script or stylesheet that now comes through the relay must not be refused by its own
// integrity hash (a captcha whose script is refused "could not connect to the service").
class IntegrityRemover {
  element(el) {
    el.removeAttribute('integrity');
  }
}

// Server-side twin of relayCleanAllow (see the injected script).
function cleanAllow(v) {
  return String(v).split(';').map((part) => {
    const t = part.trim();
    return t.includes("'none'") ? t : t.split(/\s+/)[0];
  }).filter(Boolean).join('; ');
}
class AllowRewriter {
  element(el) {
    el.setAttribute('allow', cleanAllow(el.getAttribute('allow') || ''));
  }
}

// Mobile/data win: decode images off the main thread by default. Only set
// when absent, so a site managing decoding (or prioritizing an LCP hero
// image via fetchpriority) is left exactly as it authored it.
class ImgDecodingRewriter {
  element(el) {
    if (!el.hasAttribute('decoding') && !el.hasAttribute('fetchpriority')) el.setAttribute('decoding', 'async');
  }
}

class AttrRewriter {
  constructor(attr, baseUrl, proxyOrigin) {
    this.attr = attr;
    this.baseUrl = baseUrl;
    this.proxyOrigin = proxyOrigin;
  }
  element(el) {
    const val = el.getAttribute(this.attr);
    const newVal = resolveAndProxy(val, this.baseUrl, this.proxyOrigin);
    if (newVal) el.setAttribute(this.attr, newVal);
  }
}

// GET forms strip any existing query string from `action` on submit, so a
// proxied action gets clobbered by the form's own fields. Instead, stash the
// resolved real target URL and let injected JS build the request.
class FormRewriter {
  constructor(baseUrl, proxyOrigin) {
    this.baseUrl = baseUrl;
    this.proxyOrigin = proxyOrigin;
  }
  element(el) {
    const actionVal = el.getAttribute('action') || '';
    let abs;
    try {
      abs = new URL(actionVal, this.baseUrl).href;
    } catch {
      abs = this.baseUrl;
    }
    el.setAttribute('data-proxy-target', abs);
    // A POST form (a login, above all) must submit THROUGH the relay: left
    // alone, a relative action lands on the bare relay origin and an absolute
    // one goes straight to the real site, skipping the relay and its cookies.
    // (An empty action posts to the page's own URL, which is already ours.)
    const method = (el.getAttribute('method') || 'get').toLowerCase();
    const trimmed = actionVal.trim();
    if (method !== 'get' && method !== 'dialog' && trimmed && !/^(javascript|data|mailto|tel|#)/i.test(trimmed)) {
      try {
        el.setAttribute('action', proxify(abs, this.proxyOrigin));
      } catch {
        // leave the action alone
      }
    }
  }
}

class SrcsetRewriter {
  constructor(baseUrl, proxyOrigin) {
    this.baseUrl = baseUrl;
    this.proxyOrigin = proxyOrigin;
  }
  element(el) {
    const val = el.getAttribute('srcset');
    if (!val) return;
    const rewritten = val
      .split(',')
      .map((part) => {
        const trimmed = part.trim();
        const spaceIdx = trimmed.search(/\s/);
        const u = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
        const descriptor = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx).trim();
        const proxied = resolveAndProxy(u, this.baseUrl, this.proxyOrigin);
        if (!proxied) return trimmed;
        return descriptor ? `${proxied} ${descriptor}` : proxied;
      })
      .join(', ');
    el.setAttribute('srcset', rewritten);
  }
}

// <meta http-equiv="refresh" content="N;url=..."> is a real HTML redirect
// mechanism, distinct from an HTTP 3xx response and untouched by any other
// rewriter — a page using it to redirect would otherwise send the browser
// straight to the real, un-proxied destination.
class MetaRefreshRewriter {
  constructor(baseUrl, proxyOrigin) {
    this.baseUrl = baseUrl;
    this.proxyOrigin = proxyOrigin;
  }
  element(el) {
    const httpEquiv = el.getAttribute('http-equiv');
    if (!httpEquiv || httpEquiv.toLowerCase() !== 'refresh') return;
    const content = el.getAttribute('content');
    if (!content) return;
    const match = content.match(/^(\s*[\d.]*\s*;\s*url\s*=\s*)(.+)$/i);
    if (!match) return;
    const [, prefix, rawUrl] = match;
    const cleanUrl = rawUrl.trim().replace(/^['"]|['"]$/g, '');
    const proxied = resolveAndProxy(cleanUrl, this.baseUrl, this.proxyOrigin);
    if (proxied) el.setAttribute('content', prefix + proxied);
  }
}

// A restrictive referrer policy (DuckDuckGo ships <meta name="referrer"
// content="origin">, sending only the bare origin on subsequent requests,
// not the path) silently breaks the server-side recovery in fetch() that
// depends on the FULL Referer path to reconstruct a lost embedded target —
// exactly what caused DDG's own tab navigation (All -> Images/Videos/News)
// to drop the embedded duckduckgo.com. Forcing "unsafe-url" here isn't a
// new privacy exposure specific to this proxy: every request already goes
// through this Worker regardless, and it's same-origin (browser-to-proxy)
// either way, which the DEFAULT policy already sends in full — this just
// stops the target site's own override from breaking that.
class MetaReferrerRewriter {
  element(el) {
    const name = (el.getAttribute('name') || '').toLowerCase();
    const httpEquiv = (el.getAttribute('http-equiv') || '').toLowerCase();
    if (name === 'referrer' || httpEquiv === 'referrer-policy') {
      el.setAttribute('content', 'unsafe-url');
    }
  }
}

// A <meta http-equiv="Content-Security-Policy"> is the in-markup twin of the
// CSP header the relay already drops from every response. Left in, it is
// evaluated against the RELAY'S origin: its script-src/connect-src/img-src
// host lists (written for the real site) block the proxied copies of the same
// scripts, images and XHRs. Registered last among the meta[http-equiv]
// handlers so the other two have already looked at the element.
class MetaCspRemover {
  element(el) {
    const httpEquiv = (el.getAttribute('http-equiv') || '').toLowerCase();
    if (httpEquiv === 'content-security-policy' || httpEquiv === 'content-security-policy-report-only') {
      el.remove();
    }
  }
}

// Makes directory-relative references from JS-created/dynamic content (never
// seen by HTMLRewriter, since it only runs on the initial HTML response)
// resolve against the *proxied* current page instead of escaping to the
// proxy's own root.
class BaseTagInjector {
  constructor(proxiedBase) {
    this.proxiedBase = proxiedBase;
  }
  element(el) {
    // proxiedBase is target-controlled (it's upstream.url — the final
    // redirect destination). URL normalization percent-encodes quotes, so
    // breakout *shouldn't* be reachable — but don't rely on that implicitly:
    // escape before interpolating into markup.
    el.prepend(`<base href="${escapeHtml(this.proxiedBase)}">`, { html: true });
  }
}

// The injected client script is the same for every page of a deployment, so it
// is built and minified once per isolate and served as a static, immutable file
// (INJECT_PATH, versioned by content hash) instead of being inlined into every
// HTML page. Minifying strips full-line comments and indentation - about 45% of
// the source. It never touches a line that does not start with `//`, and the
// script contains no multi-line string or block comment, so it cannot change
// what the code does.
const INJECT_CACHE = new Map();

function minifyInjected(code) {
  return code.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).join('\n');
}

async function getInjected(proxyOrigin, cookieJar) {
  const key = proxyOrigin + '|' + (cookieJar ? 1 : 0);
  let hit = INJECT_CACHE.get(key);
  if (hit) return hit;
  const text = minifyInjected(buildInjectedScript(proxyOrigin, cookieJar));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const ver = Array.from(new Uint8Array(digest)).slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  hit = { text, ver };
  if (INJECT_CACHE.size >= 8) INJECT_CACHE.clear();
  INJECT_CACHE.set(key, hit);
  return hit;
}

// Per-page settings travel in a tiny inline config script (real path for
// real-path mode, and the game-context flag); everything else is the shared,
// cacheable file. If an inline script is ever blocked the file falls back to
// normal mode, so a failure here costs a feature, never the page.
class ScriptInjector {
  constructor(proxyOrigin, realPath, gameMode, ver, lean, flags) {
    this.proxyOrigin = proxyOrigin;
    this.realPath = realPath || '';
    this.gameMode = !!gameMode;
    this.ver = ver;
    this.lean = !!lean;
    this.rtc = !!(flags && flags.rtc);
    this.iso = !!(flags && flags.iso);
  }
  element(el) {
    const cfg = 'window.__relayCfg={p:' + JSON.stringify(this.realPath).replace(/</g, '\\u003c') +
      ',g:' + (this.gameMode ? 1 : 0) + ',l:' + (this.lean ? 1 : 0) + ',r:' + (this.rtc ? 1 : 0) + ',i:' + (this.iso ? 1 : 0) + '};';
    const src = this.proxyOrigin + INJECT_PATH + '?v=' + this.ver;
    el.prepend('<script>' + cfg + '</script><script src="' + escapeHtml(src) + '"></script>', { html: true });
  }
}
// The client script itself. Returns plain JavaScript (no <script> tags): it is
// served as a file from INJECT_PATH. It is a template literal, so every
// backslash in a regex or string below is written twice (\\/ etc.).
function buildInjectedScript(proxyOrigin, cookieJar) {
  return `
    (function() {
      var proxyOrigin = '${proxyOrigin}';
      // Per-page settings from the small inline config script the server puts in
      // front of this file (see ScriptInjector). Missing = normal mode.
      // Real-path mode (see MODE_COOKIE on the server). Empty = normal mode.
      var relaySpoofPath = String((self.__relayCfg && self.__relayCfg.p) || "");
      var relaySpoofReal = '';
      // Game context (see GAME_MODE on the server): keeps the relay's debug
      // button from covering a game unless debug mode is on.
      var relayGame = !!(self.__relayCfg && self.__relayCfg.g);
      // Lean mode: this document hosts a game itself (see GAME_FRAME_HOSTS), so
      // the DOM mutation watcher is not started.
      var relayLean = !!(self.__relayCfg && self.__relayCfg.l);
      // WebRTC protection (Settings -> Privacy): see the RTCPeerConnection patch.
      var relayRtc = !!(self.__relayCfg && self.__relayCfg.r);
      // Storage isolation (Settings -> Privacy and sign-ins).
      var relayIso = !!(self.__relayCfg && self.__relayCfg.i);
      // Cookie jar (see COOKIE_JAR on the server): document.cookie is replaced
      // by a shim over the jar cookies. Everything in this script that needs
      // the page's REAL cookie string (the relay's own debug and context
      // cookies) goes through these two native accessors.
      var relayJarOn = ${cookieJar ? 'true' : 'false'};
      var relayCookieDesc = null;
      try { relayCookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie'); } catch (e) {}
      function relayRawCookie() {
        try { return relayCookieDesc && relayCookieDesc.get ? relayCookieDesc.get.call(document) : document.cookie; } catch (e) { return ''; }
      }
      function relayRawCookieSet(v) {
        try { if (relayCookieDesc && relayCookieDesc.set) relayCookieDesc.set.call(document, v); else document.cookie = v; } catch (e) {}
      }

      if ('serviceWorker' in navigator) {
        // updateViaCache:'none' — SW update checks must never be served from
        // the HTTP cache, or a redeploy could go unseen for its whole TTL.
        navigator.serviceWorker.register('${SW_PATH}', { updateViaCache: 'none' }).catch(function() {});

        // Block the TARGET site's own Service Worker registration attempts.
        // A foreign site's SW can't function correctly under our proxied
        // URL scheme (its internal relative references assume the real
        // site's own paths), and if it takes over fetch handling on this
        // origin, its requests start failing — which is exactly the
        // trigger many sites use to show a "you're offline" fallback UI.
        navigator.serviceWorker.register = function() {
          return Promise.reject(new Error('Service Worker registration disabled by relay'));
        };
      }

      // Some sites gate an offline UI directly off navigator.onLine rather
      // than (or in addition to) a failed request — force it true so a
      // real network failure elsewhere doesn't get misread as "offline"
      // when the actual browser connection is fine.
      try {
        Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
      } catch (e) {}
      // The page is told it is online (above); an 'offline' EVENT - one flaky moment
      // on the visitor's own connection - would still make an app such as YouTube
      // lay "You're offline" over a page that is working. It is stopped before the
      // page's own listeners see it.
      try {
        window.addEventListener('offline', function(e) { e.stopImmediatePropagation(); }, true);
      } catch (e) {}

      // document.baseURI is "<proxyOrigin>/<realAbsoluteUrl>" (see
      // BaseTagInjector). Strip the proxy prefix to recover the real
      // target's current URL, so we can resolve references (including
      // root-relative ones the browser can't handle via <base> alone)
      // against the REAL site, then wrap the result ourselves.
      function realBase() {
        var prefix = proxyOrigin + '/';
        if (document.baseURI.indexOf(prefix) === 0) {
          var baseRest = document.baseURI.slice(prefix.length);
          // Real-path mode, before our <base> is parsed: the document URL is a
          // bare real path, so fall back to the real URL captured at startup.
          if (relaySpoofReal && !/^https?:\\/\\//i.test(baseRest)) return relaySpoofReal;
          return baseRest;
        }
        return document.baseURI;
      }

      if (relaySpoofPath) {
        try {
          // Capture the real URL BEFORE changing the address bar.
          relaySpoofReal = realBase();
          history.replaceState(history.state, '', relaySpoofPath + location.hash);
          relayRawCookieSet('__relay_ctx=' + encodeURIComponent(new URL(relaySpoofReal).origin) +
            '; path=/; max-age=86400; samesite=lax; secure');
        } catch (e) {
          relaySpoofPath = '';
        }
      }

      // --- Storage isolation (opt-in) --------------------------------------
      // Every proxied site lives on the relay's origin, so they all share one
      // localStorage, sessionStorage, IndexedDB and cache storage: two sites that use
      // the same key overwrite each other, and one can read another's tokens. With
      // isolation on, each real origin gets its own namespace, applied by prefixing
      // keys and database / cache names. Storage the relay itself needs (its debug
      // log, the navigation guard counter) is read through relayNativeSession,
      // captured BEFORE the replacement.
      var relayNativeSession = null;
      try { relayNativeSession = window.sessionStorage; } catch (e) {}
      try {
        if (relayIso) {
          var relayNsOrigin = '';
          try { relayNsOrigin = new URL(realBase()).origin; } catch (e) {}
          if (relayNsOrigin) {
            var relayNs = '__rs:' + relayNsOrigin + '|';
            var relayWrapStorage = function(nat) {
              var keysOf = function() {
                var out = [];
                for (var i = 0; i < nat.length; i++) {
                  var k = nat.key(i);
                  if (k !== null && k.indexOf(relayNs) === 0) out.push(k.slice(relayNs.length));
                }
                return out;
              };
              var api = {
                getItem: function(k) { return nat.getItem(relayNs + k); },
                setItem: function(k, v) { nat.setItem(relayNs + k, v); },
                removeItem: function(k) { nat.removeItem(relayNs + k); },
                clear: function() { var ks = keysOf(); for (var i = 0; i < ks.length; i++) nat.removeItem(relayNs + ks[i]); },
                key: function(i) { var ks = keysOf(); return i >= 0 && i < ks.length ? ks[i] : null; }
              };
              return new Proxy(api, {
                get: function(t, p) {
                  if (p === 'length') return keysOf().length;
                  if (typeof p === 'symbol') return p === Symbol.toStringTag ? 'Storage' : undefined;
                  if (Object.prototype.hasOwnProperty.call(api, p)) return api[p];
                  var v = nat.getItem(relayNs + p);
                  return v === null ? undefined : v;
                },
                set: function(t, p, v) { if (typeof p === 'string') nat.setItem(relayNs + p, v); return true; },
                deleteProperty: function(t, p) { if (typeof p === 'string') nat.removeItem(relayNs + p); return true; },
                has: function(t, p) {
                  return typeof p === 'string' && (p === 'length' || Object.prototype.hasOwnProperty.call(api, p) || nat.getItem(relayNs + p) !== null);
                },
                ownKeys: function() { return keysOf(); },
                getOwnPropertyDescriptor: function(t, p) {
                  if (typeof p !== 'string') return undefined;
                  var v = nat.getItem(relayNs + p);
                  return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
                }
              });
            };
            ['localStorage', 'sessionStorage'].forEach(function(name) {
              try {
                var nat = window[name];
                var wrapped = relayWrapStorage(nat);
                Object.defineProperty(window, name, { get: function() { return wrapped; }, configurable: true, enumerable: true });
              } catch (e) {}
            });
            var relayDbName = function(n) { return relayNs + String(n); };
            var relayDbStrip = function(n) { return typeof n === 'string' && n.indexOf(relayNs) === 0 ? n.slice(relayNs.length) : n; };
            try {
              if (window.IDBFactory && IDBFactory.prototype) {
                var idbOpen = IDBFactory.prototype.open;
                var idbDelete = IDBFactory.prototype.deleteDatabase;
                var idbList = IDBFactory.prototype.databases;
                IDBFactory.prototype.open = function(name) {
                  var a = Array.prototype.slice.call(arguments);
                  a[0] = relayDbName(name);
                  return idbOpen.apply(this, a);
                };
                IDBFactory.prototype.deleteDatabase = function(name) {
                  var a = Array.prototype.slice.call(arguments);
                  a[0] = relayDbName(name);
                  return idbDelete.apply(this, a);
                };
                if (idbList) {
                  IDBFactory.prototype.databases = function() {
                    return idbList.call(this).then(function(list) {
                      return list.filter(function(d) { return d && typeof d.name === 'string' && d.name.indexOf(relayNs) === 0; })
                        .map(function(d) { return { name: relayDbStrip(d.name), version: d.version }; });
                    });
                  };
                }
              }
              if (window.IDBDatabase && IDBDatabase.prototype) {
                var dbNameDesc = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, 'name');
                if (dbNameDesc && dbNameDesc.get) {
                  Object.defineProperty(IDBDatabase.prototype, 'name', {
                    get: function() { return relayDbStrip(dbNameDesc.get.call(this)); },
                    configurable: true,
                    enumerable: dbNameDesc.enumerable
                  });
                }
              }
            } catch (e) {}
            try {
              if (window.CacheStorage && CacheStorage.prototype) {
                ['open', 'has', 'delete'].forEach(function(m) {
                  var orig = CacheStorage.prototype[m];
                  if (typeof orig !== 'function') return;
                  CacheStorage.prototype[m] = function(name) {
                    var a = Array.prototype.slice.call(arguments);
                    a[0] = relayDbName(name);
                    return orig.apply(this, a);
                  };
                });
                var cacheKeys = CacheStorage.prototype.keys;
                if (cacheKeys) {
                  CacheStorage.prototype.keys = function() {
                    return cacheKeys.call(this).then(function(ks) {
                      return ks.filter(function(k) { return k.indexOf(relayNs) === 0; }).map(relayDbStrip);
                    });
                  };
                }
                var cacheMatch = CacheStorage.prototype.match;
                if (cacheMatch) {
                  CacheStorage.prototype.match = function(req, opts) {
                    if (opts && opts.cacheName) opts = Object.assign({}, opts, { cacheName: relayDbName(opts.cacheName) });
                    return cacheMatch.call(this, req, opts);
                  };
                }
              }
            } catch (e) {}
          }
        }
      } catch (e) {}

      // --- Cookie jar: document.cookie shim --------------------------------
      // The Worker keeps each site's cookies as one relay cookie per upstream
      // cookie (see COOKIE_JAR). A page's own JavaScript still expects
      // document.cookie to hold ITS cookies, so reads return the script-visible
      // ones for this page's real host and writes update that cookie. HttpOnly
      // cookies live under a different name prefix this script never reads. The
      // name scheme, record format and base64url codec must match the Worker's
      // exactly.
      function relayB64Enc(str) {
        return btoa(unescape(encodeURIComponent(str))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      }
      function relayB64Dec(b) {
        var t = String(b).replace(/-/g, '+').replace(/_/g, '/');
        while (t.length % 4) t += '=';
        return decodeURIComponent(escape(atob(t)));
      }
      function relayPathMatch(reqPath, cp) {
        if (reqPath === cp) return true;
        if (reqPath.indexOf(cp) !== 0) return false;
        return cp.charAt(cp.length - 1) === '/' || reqPath.charAt(cp.length) === '/';
      }
      function relayJarName(key, path, name) {
        return '__rj_s.' + relayB64Enc(key) + '.' + relayB64Enc(path) + '.' + relayB64Enc(name);
      }
      function relayJarRecords() {
        var out = [];
        var parts = relayRawCookie().split(';');
        for (var i = 0; i < parts.length; i++) {
          var c = parts[i].trim();
          var eq = c.indexOf('=');
          if (eq <= 0 || c.indexOf('__rj_s.') !== 0) continue;
          var seg = c.slice(0, eq).split('.');
          if (seg.length !== 4) continue;
          try {
            var v = JSON.parse(relayB64Dec(c.slice(eq + 1)));
            out.push({ key: relayB64Dec(seg[1]), path: relayB64Dec(seg[2]), name: relayB64Dec(seg[3]),
              value: String(v[0]), exp: v[1] || 0, secure: v[2], hostOnly: v[3] });
          } catch (e) {}
        }
        return out;
      }
      function relayJarWrite(key, path, name, rec) {
        var cname = relayJarName(key, path, name);
        var secure = location.protocol === 'https:' ? '; Secure' : '';
        if (!rec) {
          relayRawCookieSet(cname + '=; Path=/; Max-Age=0' + secure);
          return;
        }
        var value = relayB64Enc(JSON.stringify([rec.value, rec.exp, rec.secure, rec.hostOnly, rec.sameSite]));
        if (cname.length + value.length + 3 > 3800) return;
        relayRawCookieSet(cname + '=' + value + '; Path=/; SameSite=Lax' + secure +
          (rec.exp ? '; Max-Age=' + Math.max(1, Math.floor((rec.exp - Date.now()) / 1000)) : ''));
      }
      function relayCookieGet() {
        var u = new URL(realBase());
        var host = u.hostname.toLowerCase();
        var path = u.pathname || '/';
        var https = u.protocol === 'https:';
        var now = Date.now();
        var recs = relayJarRecords();
        var picked = [];
        for (var i = 0; i < recs.length; i++) {
          var r = recs[i];
          if (!(host === r.key || host.slice(-(r.key.length + 1)) === '.' + r.key)) continue;
          if (r.key !== host && r.key.indexOf('.') < 0) continue;
          if (r.exp && r.exp <= now) continue;
          if (r.hostOnly && host !== r.key) continue;
          if (r.secure && !https) continue;
          if (!relayPathMatch(path, r.path)) continue;
          picked.push(r);
        }
        picked.sort(function(a, b) { return b.path.length - a.path.length; });
        return picked.map(function(r) { return r.name + '=' + r.value; }).join('; ');
      }
      function relayCookieSet(str) {
        var parts = String(str).split(';');
        var first = parts.shift() || '';
        var eq = first.indexOf('=');
        if (eq <= 0) return;
        var name = first.slice(0, eq).trim();
        var value = first.slice(eq + 1).trim();
        if (!name) return;
        var u = new URL(realBase());
        var host = u.hostname.toLowerCase();
        var domain = '', path = '', maxAge = null, expires = null, secure = false, sameSite = 1;
        for (var i = 0; i < parts.length; i++) {
          var p = parts[i];
          var j = p.indexOf('=');
          var k = (j < 0 ? p : p.slice(0, j)).trim().toLowerCase();
          var v = j < 0 ? '' : p.slice(j + 1).trim();
          if (k === 'domain') domain = v;
          else if (k === 'path') path = v;
          else if (k === 'max-age') { var n = parseInt(v, 10); if (!isNaN(n)) maxAge = n; }
          else if (k === 'expires') expires = v;
          else if (k === 'secure') secure = true;
          else if (k === 'samesite') { var sv = v.toLowerCase(); sameSite = sv === 'none' ? 0 : sv === 'strict' ? 2 : 1; }
        }
        var key = host, hostOnly = 1;
        if (domain) {
          var d = domain.replace(/^\\./, '').toLowerCase();
          if (!(host === d || host.slice(-(d.length + 1)) === '.' + d)) return;
          if (d !== host && d.indexOf('.') < 0) return;
          key = d;
          hostOnly = 0;
        }
        if (!path || path.charAt(0) !== '/') {
          var pp = u.pathname || '/';
          var idx = pp.lastIndexOf('/');
          path = idx <= 0 ? '/' : pp.slice(0, idx);
        }
        if (secure && u.protocol !== 'https:') return;
        var now = Date.now();
        var del = false, exp = 0;
        if (maxAge !== null) {
          if (maxAge <= 0) del = true; else exp = now + Math.min(maxAge * 1000, 400 * 24 * 3600 * 1000);
        } else if (expires) {
          var t = Date.parse(expires);
          if (!isNaN(t)) { if (t <= now) del = true; else exp = Math.min(t, now + 400 * 24 * 3600 * 1000); }
        }
        relayJarWrite(key, path, name, del ? null : { value: value, exp: exp, secure: secure ? 1 : 0, hostOnly: hostOnly, sameSite: sameSite });
      }
      if (relayJarOn && relayCookieDesc && relayCookieDesc.get && relayCookieDesc.set) {
        try {
          Object.defineProperty(Document.prototype, 'cookie', {
            get: function() { try { return relayCookieGet(); } catch (e) { return ''; } },
            set: function(v) { try { relayCookieSet(v); } catch (e) {} },
            configurable: true,
            enumerable: relayCookieDesc.enumerable
          });
        } catch (e) {}
      }

      // Mirrors decodeTrackingRedirect on the server side (same three
      // schemes). Needed here too because HTMLRewriter only ever sees the
      // initial server-rendered HTML — a search result link inserted into
      // the page by the site's OWN JavaScript (very likely, given how
      // JS-heavy modern search results rendering is) never passes through
      // server-side rewriting at all, only through this client-side path.
      // NOTE: every regex here is double-escaped (\\\\/ etc.) because this
      // whole script lives inside a template literal — one level of
      // backslashes is consumed when the template evaluates.
      function decodeTrackingRedirectClient(rawValue, baseUrl) {
        var u;
        try {
          u = new URL(rawValue, baseUrl);
        } catch (e) {
          return null;
        }
        if (/\\/ck\\/a$/i.test(u.pathname)) {
          var encoded = u.searchParams.get('u');
          if (encoded && encoded.slice(0, 2) === 'a1') {
            try {
              var b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
              while (b64.length % 4 !== 0) b64 += '=';
              var decoded = atob(b64);
              if (/^https?:\\/\\//i.test(decoded)) return decoded;
            } catch (e) {}
          }
          return null;
        }
        if (/^\\/url$/i.test(u.pathname) && /(^|\\.)google\\.[a-z.]+$/i.test(u.hostname)) {
          var q = u.searchParams.get('q') || u.searchParams.get('url');
          if (q && /^https?:\\/\\//i.test(q)) return q;
          return null;
        }
        if (/(^|\\.)search\\.yahoo\\.com$/i.test(u.hostname)) {
          var ym = /\\/RU=([^\\/]+)/.exec(u.pathname);
          if (ym) {
            try {
              var yd = decodeURIComponent(ym[1]);
              if (/^https?:\\/\\//i.test(yd)) return yd;
            } catch (e) {}
          }
          return null;
        }
        if (/^\\/l\\/?$/i.test(u.pathname) && /(^|\\.)duckduckgo\\.com$/i.test(u.hostname)) {
          var uddg = u.searchParams.get('uddg');
          if (uddg && /^https?:\\/\\//i.test(uddg)) return uddg;
          return null;
        }
        return null;
      }

      // Repairs a "scheme:/host" prefix that some client code (Next.js's
      // router) produces by collapsing the double slash: https:/host -> https://host
      function fixSlashes(s) {
        return s.replace(/^(https?:)\\/(?!\\/)/i, '$1//');
      }

      // --- Captcha widgets ---------------------------------------------------
      // A captcha checks WHICH SITE is hosting it. Its widget URL carries that
      // site's name (hCaptcha: host= in the fragment or query; reCAPTCHA: co=,
      // the base64 of the origin), and the page's script fills it in from
      // location - which under the relay is the RELAY'S address. The provider
      // then rejects the sitekey ("invalid domain"). For URLs of the well-known
      // captcha providers, swap the relay's name for the embedding page's REAL
      // one. Whether a provider then accepts a solve is up to it (many also
      // judge the network the request comes from), but this removes the
      // mechanical reason they cannot.
      var RELAY_HOST = '';
      try { RELAY_HOST = new URL(proxyOrigin).host; } catch (e) {}
      function relayIsCaptchaUrl(u) {
        return /^https?:\\/\\/([^\\/?#]*\\.)?(hcaptcha\\.com|challenges\\.cloudflare\\.com|arkoselabs\\.com|funcaptcha\\.com|geetest\\.com|geevisit\\.com|friendlycaptcha\\.com|captcha-delivery\\.com|datadome\\.co|recaptcha\\.net|mtcaptcha\\.com|smartcaptcha\\.yandexcloud\\.net|captcha-api\\.yandex\\.ru|captcha\\.qq\\.com|qcloud\\.com|procaptcha\\.io|lemincaptcha\\.com|px-cloud\\.net|perimeterx\\.net|px-cdn\\.net)(\\/|\\?|#|$)/i.test(u) ||
          /^https?:\\/\\/(www\\.)?(google\\.com|gstatic\\.com)\\/recaptcha\\//i.test(u);
      }
      // Sign-in providers (OAuth / OpenID / social login) check the page's origin the
      // same way a captcha does: the widget or authorize URL carries it as origin=,
      // parent=, redirect_uri=... (often in the fragment, which never reaches the
      // Worker), and the page's script fills it in from location. Same repair.
      function relayIsAuthUrl(u) {
        return /^https?:\\/\\/([^\\/?#]*\\.)?(accounts\\.google\\.com|facebook\\.com|facebook\\.net|appleid\\.apple\\.com|login\\.microsoftonline\\.com|login\\.live\\.com|b2clogin\\.com|auth0\\.com|okta\\.com|oktapreview\\.com|onelogin\\.com|github\\.com|discord\\.com|slack\\.com|linkedin\\.com|twitter\\.com|x\\.com|id\\.twitch\\.tv|id\\.atlassian\\.com|auth\\.openai\\.com|accounts\\.spotify\\.com)(\\/|\\?|#|$)/i.test(u);
      }
      // Inside a captcha frame "the site" is the page that EMBEDS the widget, not the
      // provider the frame was loaded from. Frames are same-origin under the relay.
      function relayEmbedderBase() {
        var own = realBase();
        try {
          if (!relayIsCaptchaUrl(own)) return own;
          var w = window;
          var p = proxyOrigin + '/';
          for (var i = 0; i < 4 && w.parent && w.parent !== w; i++) {
            w = w.parent;
            var b = w.document.baseURI;
            if (b.indexOf(p) === 0) {
              var real = b.slice(p.length);
              if (real.indexOf('http') === 0 && !relayIsCaptchaUrl(real)) return real;
            }
          }
        } catch (e) {}
        return own;
      }
      // A captcha frame also puts that name in POST bodies (host=...).
      function relayCaptchaBody(body) {
        try {
          if (typeof body !== 'string' || !RELAY_HOST || body.indexOf(RELAY_HOST) === -1) return body;
          if (!relayIsCaptchaUrl(realBase())) return body;
          var out = body.split(proxyOrigin + '/http').join('http');
          out = out.split(encodeURIComponent(proxyOrigin + '/') + 'http').join('http');
          return out.split(RELAY_HOST).join(new URL(relayEmbedderBase()).host);
        } catch (e) {
          return body;
        }
      }
      function relayFixCaptchaUrl(abs) {
        try {
          if (!RELAY_HOST || (abs.indexOf(RELAY_HOST) === -1 && abs.indexOf('co=') === -1) || !(relayIsCaptchaUrl(abs) || relayIsAuthUrl(abs))) return abs;
          var q = abs.search(/[?#]/);
          if (q < 0) return abs;
          var base = new URL(relayEmbedderBase());
          var tail = abs.slice(q).replace(/([?&#](?:host|hostname|domain|parent|origin|redirect_uri|redirect_url|app_origin|ancestor_origins)=)([^&#]*)/gi, function(m, pre, val) {
            var dv;
            try { dv = decodeURIComponent(val); } catch (e) { return m; }
            if (dv === proxyOrigin || dv.indexOf(proxyOrigin + '/') === 0) {
              // keep a path (redirect_uri=<relay>/callback); drop a relay wrapper
              var restPath = dv.slice(proxyOrigin.length);
              if (/^\\/https?:\\/\\//i.test(restPath)) return pre + encodeURIComponent(restPath.slice(1));
              return pre + encodeURIComponent(base.origin + restPath);
            }
            if (dv === RELAY_HOST) return pre + encodeURIComponent(base.host);
            return m;
          });
          tail = tail.replace(/([?&#]co=)([A-Za-z0-9_.%-]+)/, function(m, pre, val) {
            try {
              var b = decodeURIComponent(val).replace(/\\./g, '=').replace(/-/g, '+').replace(/_/g, '/');
              while (b.length % 4) b += '=';
              var plain = atob(b);
              var rel = new URL(proxyOrigin);
              var relPort = rel.port || (rel.protocol === 'https:' ? '443' : '80');
              if (plain !== rel.protocol + '//' + rel.hostname + ':' + relPort) return m;
              var rp = base.port || (base.protocol === 'https:' ? '443' : '80');
              var real = base.protocol + '//' + base.hostname + ':' + rp;
              return pre + btoa(real).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=/g, '.');
            } catch (e) { return m; }
          });
          if (relayIsCaptchaUrl(abs)) {
            tail = tail.split(encodeURIComponent(proxyOrigin + '/') + 'http').join('http');
            tail = tail.split(proxyOrigin + '/http').join('http');
            tail = tail.split(RELAY_HOST).join(base.host);
          }
          return abs.slice(0, q) + tail;
        } catch (e) {
          return abs;
        }
      }

      // toProxied is called for every URL an app writes (images, scripts, XHRs): a
      // small memo keyed on the raw string, dropped whenever the document's base
      // changes, saves re-parsing the same strings.
      var relayProxMemo = new Map();
      var relayProxBase = '';
      function toProxied(raw) {
        if (typeof raw !== 'string' || !raw) return raw;
        var b = document.baseURI;
        if (b !== relayProxBase) { relayProxMemo.clear(); relayProxBase = b; }
        var hit = relayProxMemo.get(raw);
        if (hit !== undefined) return hit;
        var out = toProxiedUncached(raw);
        if (raw.length < 600) {
          if (relayProxMemo.size >= 2000) relayProxMemo.clear();
          relayProxMemo.set(raw, out);
        }
        return out;
      }
      function toProxiedUncached(raw) {
        try {
          if (typeof raw !== 'string' || !raw) return raw;
          if (/^(data|blob|javascript):/i.test(raw)) return raw;
          // A root-relative path that is ALREADY a proxy path: page JS read
          // location.pathname (which is "/https://real.site/page" under this
          // scheme) and fed it back into history/URL APIs. Never re-resolve
          // it against the real site, or the target gets embedded twice.
          // The second form is the same path after a framework collapsed "//".
          if (/^\\/https?:\\/\\//i.test(raw)) return proxyOrigin + raw;
          if (/^\\/https?:\\/(?!\\/)/i.test(raw)) return proxyOrigin + '/' + fixSlashes(raw.slice(1));
          // Already a fully-proxied absolute URL (server-rewritten) — but
          // that doesn't mean there's nothing left to fix. The wrapped
          // target itself could still be an undecoded tracking-redirect
          // URL, so check it the same way an unwrapped one would be.
          var proxiedPrefix = proxyOrigin + '/http';
          if (raw.indexOf(proxiedPrefix) === 0) {
            var wrapped = fixSlashes(raw.slice(proxyOrigin.length + 1));
            var decodedWrapped = decodeTrackingRedirectClient(wrapped, realBase());
            return proxyOrigin + '/' + (decodedWrapped || wrapped);
          }
          // Some components pre-resolve a root-relative src/url against
          // document.baseURI (our proxied <base>) before calling fetch —
          // that drops the real target, landing on the bare proxy origin
          // (e.g. GitHub's lazy-loaded sort/filter/"..." menus). Recover
          // the leftover path+query and re-resolve it against the real site
          // instead of wrapping the already-broken URL a second time.
          if (raw.indexOf(proxyOrigin) === 0) {
            var rest = raw.slice(proxyOrigin.length);
            var recovered = new URL(rest, realBase()).href;
            return proxyOrigin + '/' + recovered;
          }
          var decodedTarget = decodeTrackingRedirectClient(raw, realBase());
          var abs = new URL(decodedTarget || raw, realBase()).href;
          abs = relayFixCaptchaUrl(abs);
          return proxyOrigin + '/' + abs;
        } catch (e) {
          return raw;
        }
      }

      // --- Attribute / property interception ----------------------------
      // This is the piece that makes rewriting actually stick on JS-rendered
      // content, and it works on a different principle from the
      // MutationObserver further below.
      //
      // The observer is REACTIVE: React writes a raw href, the observer sees
      // it afterward and rewrites it. Two problems follow. There's a window
      // where the raw URL is genuinely live in the DOM (exactly what the
      // hover preview reads). And React keeps its own record of what it
      // wrote — on its next render it compares that against the DOM, sees
      // our value as a mismatch, and reverts it. We rewrite again. That loop
      // is not winnable by racing it faster.
      //
      // Hooking the setter/setAttribute instead is PREEMPTIVE: the value is
      // converted at the moment of assignment, so the raw URL never lands in
      // the DOM at all — no window to observe, nothing to revert.
      //
      // The getter is the other half, and it's what actually breaks the
      // revert loop: reads return the ORIGINAL unproxied URL. React reads
      // back exactly what it believes it wrote, sees no mismatch, and leaves
      // it alone. Site logic that compares or parses its own URLs also keeps
      // working, which a one-way rewrite would quietly break.
      var relayNativeGetAttr = Element.prototype.getAttribute;
      var relayNativeSetAttr = Element.prototype.setAttribute;

      // Inverse of toProxied: unwrap "<proxyOrigin>/<realUrl>" back to the
      // real URL. Used only by the getters below.
      function fromProxied(url) {
        if (typeof url !== 'string' || !url) return url;
        var prefix = proxyOrigin + '/';
        if (url.indexOf(prefix) === 0) {
          var rest = url.slice(prefix.length);
          if (/^https?:\\/\\//i.test(rest)) return rest;
        }
        return url;
      }

      // An iframe's allow list that names origins ("autoplay https://games.example") denies the
      // feature here, because the frame's origin is the relay. Keep the feature names only:
      // that means "the frame's own src", which is what the list meant. 'none' stays.
      function relayCleanAllow(v) {
        return String(v).split(';').map(function(part) {
          var t = part.trim();
          return t.indexOf("'none'") !== -1 ? t : t.split(' ')[0];
        }).filter(function(t) { return t; }).join('; ');
      }
      try {
        var relayAllowDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'allow');
        if (relayAllowDesc && relayAllowDesc.set) {
          Object.defineProperty(HTMLIFrameElement.prototype, 'allow', {
            get: relayAllowDesc.get,
            set: function(v) { relayAllowDesc.set.call(this, relayCleanAllow(v)); },
            configurable: true,
            enumerable: relayAllowDesc.enumerable
          });
        }
      } catch (e) {}

      try {
        [window.HTMLScriptElement, window.HTMLLinkElement].forEach(function(C) {
          var d = C && Object.getOwnPropertyDescriptor(C.prototype, 'integrity');
          if (!d || !d.set) return;
          Object.defineProperty(C.prototype, 'integrity', { get: d.get, set: function() {}, configurable: true, enumerable: d.enumerable });
        });
      } catch (e) {}

      var RELAY_URL_ATTR_NAMES = { href: 1, src: 1, action: 1, formaction: 1, data: 1, poster: 1 };
      // The getters below hand the page the REAL url (so frameworks find no mismatch). That
      // is wrong at one moment: inside a click / key / submit handler, page code very often
      // navigates with what it reads (location.href = link.href, which is how Google's
      // result and paging links work), and the real url leaves the relay. In such a handler
      // a link's href and a form's action are returned in their proxied form instead. Not
      // in real-path mode, where routers read the real path from the address bar.
      var RELAY_NAV_ATTR_NAMES = { href: 1, action: 1, formaction: 1 };
      var RELAY_NAV_EVENTS = { click: 1, auxclick: 1, dblclick: 1, mousedown: 1, mouseup: 1, pointerdown: 1, pointerup: 1, touchstart: 1, touchend: 1, keydown: 1, keyup: 1, keypress: 1, submit: 1, contextmenu: 1 };
      function relayInNavEvent() {
        try {
          if (relaySpoofPath) return false;
          var ev = window.event;
          return !!(ev && RELAY_NAV_EVENTS[ev.type]);
        } catch (e) {
          return false;
        }
      }

      try {
        Element.prototype.setAttribute = function(name, value) {
          try {
            if (name === 'integrity' && (this.tagName === 'SCRIPT' || this.tagName === 'LINK')) return;
            if (name === 'allow' && this.tagName === 'IFRAME') value = relayCleanAllow(value);
            // URL objects and Trusted Types values (Google's apps) are not strings.
            if (RELAY_URL_ATTR_NAMES[name] && value !== null && (typeof value === 'string' || typeof value === 'object')) {
              value = toProxied(String(value));
            }
          } catch (e) {}
          return relayNativeSetAttr.call(this, name, value);
        };
        Element.prototype.getAttribute = function(name) {
          var v = relayNativeGetAttr.call(this, name);
          try {
            if (RELAY_URL_ATTR_NAMES[name]) return (RELAY_NAV_ATTR_NAMES[name] && relayInNavEvent()) ? v : fromProxied(v);
          } catch (e) {}
          return v;
        };
      } catch (e) {}

      // In real-path mode the address bar has lost the host, so keep the
      // relay button visible from the start (it normally appears only after
      // the first failure) so the real URL / a working link is one tap away.
      // (RELAY_DEBUG is assigned further down, so the check happens when the
      // event fires, not when this listener is registered.)
      document.addEventListener('DOMContentLoaded', function() {
        if (!(relaySpoofPath || RELAY_DEBUG)) return;
        try {
          relayEnsurePanel();
          var relayTg = document.getElementById('__relay_debug_toggle');
          if (relayTg && RELAY_DEBUG && __relayHist.length) relayTg.textContent = 'relay \u00b7 ' + __relayHist.length;
        } catch (e) {}
      });

      // Same treatment for the DOM *properties* (el.href = ...), which are a
      // separate code path from setAttribute — frameworks use one or the
      // other, so both need covering.
      try {
        var relayPropList = [
          [window.HTMLAnchorElement, 'href', 1], [window.HTMLAreaElement, 'href', 1],
          [window.HTMLScriptElement, 'src'], [window.HTMLImageElement, 'src'],
          [window.HTMLLinkElement, 'href'], [window.HTMLIFrameElement, 'src'],
          [window.HTMLVideoElement, 'src'], [window.HTMLAudioElement, 'src'],
          [window.HTMLSourceElement, 'src'], [window.HTMLObjectElement, 'data'],
          [window.HTMLFormElement, 'action', 1]
        ];
        for (var relayPi = 0; relayPi < relayPropList.length; relayPi++) {
          (function(ctor, prop, nav) {
            try {
              if (!ctor || !ctor.prototype) return;
              var d = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
              if (!d || !d.get || !d.set) return;
              Object.defineProperty(ctor.prototype, prop, {
                get: function() { var pv = d.get.call(this); return (nav && relayInNavEvent()) ? pv : fromProxied(pv); },
                set: function(v) { d.set.call(this, toProxied(String(v))); },
                configurable: true
              });
            } catch (e) {}
          })(relayPropList[relayPi][0], relayPropList[relayPi][1], relayPropList[relayPi][2]);
        }
      } catch (e) {}

      // The real URL of the current page. In real-path mode the address bar
      // shows only a bare path, so the panel surfaces the full real URL and
      // can copy a working relay link for it.
      function relayCurrentRealUrl() {
        try {
          if (relaySpoofPath) return new URL(relaySpoofReal).origin + location.pathname + location.search + location.hash;
          return fromProxied(location.href);
        } catch (e) {
          return location.href;
        }
      }

      // --- Diagnostic overlay -------------------------------------------
      // Failed requests (non-2xx, network errors, failed resource loads,
      // unrewritten links) are collected in the background and surfaced
      // ONLY on demand: a small fixed "relay · N" button at the top-right.
      // The panel NEVER auto-opens — the previous auto-open-on-failure
      // behavior covered a large viewport area at max z-index on mobile and
      // intercepted every touch, blocking the page. Purely observational
      // otherwise: never alters a request or its result.
      var __relayFailures = [];
      var MAX_LOGGED = 15;
      var __relayNoLinkSeen = {};
      // NO_LINK entries just record clicks on non-anchor elements (buttons,
      // divs, spans). They are not failures. Flip to true only when hunting
      // for link-less navigation that escapes the proxy.
      // Debug mode is switched on by visiting /__relay_debug on the relay (a
      // 24 h cookie), so it can be enabled from a phone without editing this
      // file. It turns on NO_LINK and NAV logging, adds Navigation-API events,
      // and keeps a log in sessionStorage that survives page jumps.
      var RELAY_DEBUG = /(?:^|;\\s*)__relay_debug=1/.test(relayRawCookie());
      var RELAY_LOG_NO_LINK = RELAY_DEBUG;
      var __relayHist = [];
      if (RELAY_DEBUG) {
        try { __relayHist = JSON.parse(relayNativeSession.getItem('__relay_hist') || '[]'); } catch (e) { __relayHist = []; }
      }
      function relayHistPush(entry) {
        try {
          __relayHist.unshift(entry);
          if (__relayHist.length > 60) __relayHist.length = 60;
          relayNativeSession.setItem('__relay_hist', JSON.stringify(__relayHist));
        } catch (e) {}
      }
      function relayRows() { return RELAY_DEBUG ? __relayHist : __relayFailures; }
      // Logs every history.pushState/replaceState call (original -> proxied).
      // Turn on to see exactly which URL page JS handed the router.
      var RELAY_LOG_NAV = RELAY_DEBUG;

      // Ad and analytics URLs. In a game context their failures are expected (an
      // ad blocker in the browser, a network that refuses them, an SDK probing
      // for blockers) and would bury the failures that matter, so they are left
      // out of the panel unless debug mode is on, and they are never retried.
      var RELAY_AD_HOST = /^https?:\\/\\/([^\\/?#]*\\.)?(googlesyndication\\.com|doubleclick\\.net|googleadservices\\.com|googletagservices\\.com|googletagmanager\\.com|google-analytics\\.com|imasdk\\.googleapis\\.com|2mdn\\.net|adnxs\\.com|appnexus\\.com|amazon-adsystem\\.com|rubiconproject\\.com|pubmatic\\.com|openx\\.net|casalemedia\\.com|indexww\\.com|smartadserver\\.com|adsafeprotected\\.com|moatads\\.com|doubleverify\\.com|iasds01\\.com|scorecardresearch\\.com|hotjar\\.com|connect\\.facebook\\.net|media\\.net|a-mo\\.net|richaudience\\.com|unrulymedia\\.com|3lift\\.com|triplelift\\.com|ay\\.delivery|sonobi\\.com|33across\\.com|yellowblue\\.io|connectad\\.io|nexx360\\.io|ingage\\.tech|4dex\\.io|marphezis\\.com|presage\\.io|intentiq\\.com|fuseplatform\\.net|adform\\.net|improvedigital\\.com|onetag-sys\\.com|teads\\.tv|sharethrough\\.com|gumgum\\.com|yieldmo\\.com|taboola\\.com|outbrain\\.com|bidswitch\\.net|adsrvr\\.org|liveintent\\.com|id5-sync\\.com|bluekai\\.com|krxd\\.net|permutive\\.com|lijit\\.com|sovrn\\.com|adkernel\\.com|mgid\\.com|adsco\\.re|bat\\.bing\\.com|t\\.poki\\.io|an\\.yandex\\.ru|adfox\\.yandex\\.ru|adfox\\.ru|yandexadexchange\\.net|yabs\\.yandex\\.ru|adfstat\\.yandex\\.ru|criteo\\.(com|net)|mc\\.yandex\\.(ru|com))(\\/|\\?|#|:|$)/i;
      var RELAY_AD_PATH = /\\/(ads|prebid)[\\/._-]/i;
      function relayIsAdUrl(u) {
        try { return RELAY_AD_HOST.test(u) || RELAY_AD_PATH.test(u); } catch (e) { return false; }
      }

      // Single escape point for the debug panel: rows interpolate strings
      // that are page-controlled (fetch/XHR input URLs) or target-server-
      // controlled (WebSocket close reasons), straight into innerHTML.
      function relayEsc(s) {
        return String(s).replace(/[&<>"']/g, function(c) {
          return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
      }

      function relayEnsurePanel() {
        if (document.getElementById('__relay_debug_toggle')) return;
        // Never draw over a captcha or another small frame: the button would cover the
        // checkbox or the puzzle the person has to use.
        try {
          if (window.top !== window && (window.innerWidth < 500 || window.innerHeight < 300 || relayIsCaptchaUrl(realBase()))) return;
        } catch (e) {}

        var toggle = document.createElement('button');
        toggle.id = '__relay_debug_toggle';
        toggle.type = 'button';
        toggle.style.cssText = 'position:fixed;top:max(10px, env(safe-area-inset-top));right:max(10px, env(safe-area-inset-right));z-index:2147483647;' +
          'background:#111;border:1px solid #333;border-radius:4px;padding:8px 11px;' +
          'color:#ccc;font-family:ui-monospace,monospace;font-size:10px;letter-spacing:.04em;' +
          'cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.35);line-height:1;' +
          'touch-action:manipulation;-webkit-tap-highlight-color:transparent;' +
          '-webkit-user-select:none;user-select:none;';
        toggle.textContent = 'relay';

        var panel = document.createElement('div');
        panel.id = '__relay_debug_panel';
        panel.style.cssText = 'position:fixed;top:calc(max(10px, env(safe-area-inset-top)) + 36px);right:max(10px, env(safe-area-inset-right));z-index:2147483647;' +
          'background:#111;border:1px solid #333;border-radius:6px;width:340px;' +
          'max-width:calc(100vw - 20px);max-height:60vh;overflow:auto;display:none;' +
          'max-height:60dvh;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;' +
          'box-shadow:0 4px 16px rgba(0,0,0,.4);' +
          'font-family:ui-monospace,monospace;font-size:11px;';
        panel.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' +
          'padding:6px 8px;background:#1a1a1a;border-bottom:1px solid #333;position:sticky;top:0;">' +
          '<span style="color:#ccc;">relay v0.14.0 \u2014 failed requests</span>' +
          '<span style="display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap;">' +
          '<button id="__relay_debug_ip" title="Show your IP and the IP sites see" style="background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;">IP</button>' +
          '<button id="__relay_debug_speed" title="Measure the speed of the relay" style="background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;">Speed</button>' +
          '<button id="__relay_debug_mode" title="Switch this site between original and real-path mode" style="background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;">Mode</button>' +
          '<button id="__relay_debug_frames" title="Show how this frame sees its parent" style="background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;">Frames</button>' +
          '<button id="__relay_debug_link" title="Copy a relay link to this page" style="background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;">Link</button>' +
          '<button id="__relay_debug_copy" style="background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;">Copy</button>' +
          '<button id="__relay_debug_close" style="background:none;border:0;color:#888;' +
          'cursor:pointer;font-size:14px;line-height:1;">\u00d7</button></span></div>' +
          '<div id="__relay_debug_list"></div>';

        var mount = document.body || document.documentElement;
        mount.appendChild(panel);
        mount.appendChild(toggle);

        // Press to show, press again to hide — the ONLY way the panel opens.
        toggle.addEventListener('click', function(e) {
          e.stopPropagation();
          var willOpen = panel.style.display === 'none';
          panel.style.display = willOpen ? 'block' : 'none';
          if (willOpen) relayRenderList();
        });
        // Keep clicks on our UI away from the page's own delegated
        // handlers — the site's JS has no business reacting to debug-panel
        // presses (this was half of the "pressing anything does something
        // weird" effect on the old panel).
        panel.addEventListener('click', function(e) { e.stopPropagation(); });
        document.getElementById('__relay_debug_close').addEventListener('click', function() {
          panel.style.display = 'none';
        });
        document.getElementById('__relay_debug_ip').addEventListener('click', function(e) {
          // Only a real click by the person: a page script calling .click() is ignored.
          if (e.isTrusted === false) return;
          relayLoadIps();
        });
        document.getElementById('__relay_debug_mode').addEventListener('click', function(e) {
          if (e.isTrusted === false) return;
          try {
            window.location.href = proxyOrigin + '/settings?site=' + encodeURIComponent(new URL(relayCurrentRealUrl()).hostname);
          } catch (x) {}
        });
        document.getElementById('__relay_debug_frames').addEventListener('click', function(e) {
          if (e.isTrusted === false) return;
          try { relayFramesInfo = relayCollectFrames(); } catch (x) { relayFramesInfo = ['frames info unavailable']; }
          relayRenderList();
        });
        document.getElementById('__relay_debug_speed').addEventListener('click', function(e) {
          if (e.isTrusted === false) return;
          relayOpenSpeed();
        });
        document.getElementById('__relay_debug_list').addEventListener('click', function(e) {
          var t = e.target;
          if (e.isTrusted === false || !t || typeof t.getAttribute !== 'function') return;
          if (t.getAttribute('data-relay-hide') === 'ip') {
            relayIpSeq++;
            relayIpInfo = null;
            relayRenderList();
          }
        });
        document.getElementById('__relay_debug_link').addEventListener('click', function() {
          var lbtn = document.getElementById('__relay_debug_link');
          function ldone(ok) { lbtn.textContent = ok ? 'Copied!' : 'Copy failed'; setTimeout(function() { lbtn.textContent = 'Link'; }, 1500); }
          var link = proxyOrigin + '/' + relayCurrentRealUrl();
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(link).then(function() { ldone(true); }, function() { ldone(false); });
          } else {
            ldone(false);
          }
        });
        document.getElementById('__relay_debug_copy').addEventListener('click', function() {
          var btn = document.getElementById('__relay_debug_copy');
          var text = relayRows().map(function(r) {
            return r.status + ' ' + r.method + ' ' + r.url + (r.note ? ' - ' + r.note : '');
          }).join('\\n');
          function done(ok) { btn.textContent = ok ? 'Copied!' : 'Copy failed'; setTimeout(function() { btn.textContent = 'Copy'; }, 1500); }
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function() { done(true); }, function() { done(false); });
          } else {
            done(false);
          }
        });
      }

      // The IP check runs only when the person presses IP, and is never stored
      // (not in the log history, not in Copy).
      var relayIpInfo = null;
      // "Frames": how this document sees its surroundings. Written for site locks
      // ("can be played exclusively on ..."), which read exactly these values.
      var relayFramesInfo = null;
      function relayCollectFrames() {
        var out = [];
        out.push('this frame: ' + relayCurrentRealUrl());
        out.push('is top window: ' + (window.top === window));
        out.push('location.hostname: ' + location.hostname);
        out.push('document.referrer: ' + (document.referrer || '(empty)'));
        try { out.push('top hostname: ' + window.top.location.hostname); } catch (e) { out.push('top hostname: blocked (cross-origin)'); }
        try { out.push('ancestorOrigins: ' + (Array.prototype.join.call(location.ancestorOrigins || [], ', ') || '(none)')); } catch (e) { out.push('ancestorOrigins: unavailable'); }
        try {
          var frs = document.querySelectorAll('iframe');
          for (var i = 0; i < frs.length && i < 8; i++) {
            var raw = relayNativeGetAttr.call(frs[i], 'src') || '(no src)';
            out.push('iframe ' + (i + 1) + ': ' + raw);
          }
        } catch (e) {}
        return out;
      }
      function relayFramesRows() {
        if (!relayFramesInfo) return '';
        var st = 'padding:6px 8px;border-bottom:1px solid #262626;color:#fc9;word-break:break-all;';
        return relayFramesInfo.map(function(l) { return '<div style="' + st + '">' + relayEsc(l) + '</div>'; }).join('');
      }
      var relayIpSeq = 0;
      function relayLoadIps() {
        var my = ++relayIpSeq;
        relayIpInfo = { loading: true };
        relayRenderList();
        var f = typeof origFetch === 'function' ? origFetch : window.fetch;
        f.call(window, proxyOrigin + '/__relay_ip', { cache: 'no-store', credentials: 'same-origin' }).then(function(r) {
          return r.json();
        }).then(function(d) {
          if (my !== relayIpSeq) return;
          relayIpInfo = d || { error: true };
          relayRenderList();
        }, function() {
          if (my !== relayIpSeq) return;
          relayIpInfo = { error: true };
          relayRenderList();
        });
      }
      function relayIpRows() {
        var d = relayIpInfo;
        if (!d) return '';
        var st = 'padding:6px 8px;border-bottom:1px solid #262626;color:#9ee;word-break:break-all;';
        var hideBtn = '<button type="button" data-relay-hide="ip" title="Hide this" style="flex:0 0 auto;background:none;border:1px solid #444;' +
          'color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:2px 8px;">hide</button>';
        var first = '';
        var rest = '';
        if (d.loading) {
          first = 'checking IPs...';
        } else if (d.error || !d.you) {
          first = 'IP check unavailable';
        } else {
          var bits = [d.you.ip || 'unknown'];
          if (d.you.country) bits.push(d.you.country);
          if (d.you.asn) bits.push('AS' + d.you.asn);
          first = 'you: ' + relayEsc(bits.join(' \u00b7 '));
          rest = '<div style="' + st + '">sites see: ' + relayEsc(d.relay ? d.relay.ip : 'unavailable') +
            (d.colo ? ' \u00b7 via ' + relayEsc(d.colo) : '') + '</div>';
        }
        return '<div style="' + st + 'display:flex;gap:8px;justify-content:space-between;align-items:flex-start;">' +
          '<span style="min-width:0;">' + first + '</span>' + hideBtn + '</div>' + rest;
      }
      function relayRenderList() {
        try {
          var list = document.getElementById('__relay_debug_list');
          if (!list) return;
          list.innerHTML = relayIpRows() + relayFramesRows() + '<div style="padding:6px 8px;border-bottom:1px solid #262626;color:#8fb4ff;' +
            'word-break:break-all;">page: ' + relayEsc(relayCurrentRealUrl()) + '</div>' + relayRows().map(function(r) {
            return '<div style="padding:6px 8px;border-bottom:1px solid #262626;color:#eee;' +
              'word-break:break-all;">' + (r.t ? '<span style="color:#789;">' + relayEsc(r.t) + '</span> ' : '') +
              '<b style="color:#ff8a63;">' + relayEsc(r.status) + '</b> ' +
              relayEsc(r.method) + ' ' + relayEsc(r.url) + (r.note ? ' \u2014 ' + relayEsc(r.note) : '') +
              (r.page ? '<div style="color:#789;">@ ' + relayEsc(r.page) + '</div>' : '') + '</div>';
          }).join('');
        } catch (e) {}
      }

      // --- Speed popup (the Speed button of the relay panel) ---------------
      // A quick test using the same endpoints as the /speedtest page: ping, then Netflix
      // (Fast.com) servers read directly from the browser (your own line) and through the
      // relay (the proxy path), then an upload to the Worker. Rates are shown as Mbit/s or
      // Gbit/s. It uses the page's ORIGINAL fetch, so the patched fetch never rewrites
      // these requests. Promise chains, no async syntax: a browser that cannot parse one
      // syntax error here must never lose the rest of the script. Every stage has a stall
      // guard and shows why it failed. The popup is draggable by its title bar.
      var relaySpeedBusy = false;
      var relaySpeedStop = false;
      var relaySpeedCur = null;
      function relayRate(m) {
        if (m == null || !isFinite(m)) return 'n/a';
        if (m >= 1000) return (m / 1000).toFixed(2) + ' Gbit/s';
        return (m < 10 ? m.toFixed(2) : m.toFixed(1)) + ' Mbit/s';
      }
      function relayRateBoth(m) {
        if (m == null || !isFinite(m)) return 'n/a';
        var mb = m / 8;
        return relayRate(m) + ' (' + (mb >= 100 ? Math.round(mb) : mb.toFixed(1)) + ' MB/s)';
      }
      function relaySpeedFetch() { return typeof origFetch === 'function' ? origFetch : window.fetch; }
      function relaySpeedSet(lines) {
        var b = document.getElementById('__relay_speed_body');
        if (!b) return;
        b.innerHTML = lines.map(function(l) {
          return '<div style="padding:5px 0;border-bottom:1px solid #262626;word-break:break-word;">' + l + '</div>';
        }).join('');
      }
      function relayStageCtl(ms) {
        var ac = typeof AbortController === 'function' ? new AbortController() : null;
        relaySpeedCur = ac;
        var timer = setTimeout(function() { if (ac) ac.abort(); }, ms + 2500);
        return {
          signal: ac ? ac.signal : undefined,
          abort: function() { if (ac) ac.abort(); },
          done: function() { clearTimeout(timer); }
        };
      }
      function relaySleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
      // The rate is the best sustained window of the run (at least 2 s, 40% of it), after the
      // connections have filled, not an average that includes the ramp-up: a long round trip
      // (a VPN) needs seconds to fill a connection and an average reads far too low.
      function relayBestWindow(samples, minMs) {
        var best = null;
        for (var a = 0; a < samples.length; a++) {
          for (var b = a + 1; b < samples.length; b++) {
            var w = samples[b][0] - samples[a][0];
            if (w >= minMs) {
              var m = (samples[b][1] - samples[a][1]) * 8 / (w / 1000) / 1e6;
              if (best == null || m > best) best = m;
              break;
            }
          }
        }
        return best;
      }
      function relayRateOf(samples, total, elapsed) {
        if (!total) return null;
        var win = Math.min(Math.max(2000, elapsed * 0.4), elapsed * 0.98);
        var r = relayBestWindow(samples, win);
        if (r == null && elapsed > 50) r = total * 8 / (elapsed / 1000) / 1e6;
        return r;
      }
      function relayPing(n) {
        var f = relaySpeedFetch();
        var times = [];
        var i = 0;
        function next() {
          if (i >= n || relaySpeedStop) return Promise.resolve(times);
          var t = performance.now();
          i++;
          return f.call(window, proxyOrigin + '/__relay_speed/ping?r=' + Math.random(), { cache: 'no-store', credentials: 'same-origin' }).then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
          }).then(function() {
            if (i > 1) times.push(performance.now() - t);
            return next();
          });
        }
        return next();
      }
      function relayMedian(a) {
        if (!a.length) return null;
        var b = a.slice().sort(function(x, y) { return x - y; });
        var m = Math.floor(b.length / 2);
        return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
      }
      function relayHostIs(h, d) { return h === d || h.slice(-(d.length + 1)) === '.' + d; }
      function relayRangeUrls(j) {
        var out = [];
        var list = (j && j.targets) || [];
        for (var i = 0; i < list.length; i++) {
          try {
            var u = new URL(String(list[i].url || ''));
            if (u.protocol !== 'https:' || !(relayHostIs(u.hostname, 'nflxvideo.net') || relayHostIs(u.hostname, 'netflix.com'))) continue;
            var p = u.pathname;
            while (p.length && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
            u.pathname = p + '/range/0-26214400';
            var loc = list[i].location || {};
            out.push({ url: u.href, city: String(loc.city || ''), country: String(loc.country || '') });
          } catch (e) {}
        }
        if (!out.length) throw new Error('no usable servers');
        return out;
      }
      function relayPlace(list) {
        var t = list && list[0];
        return t && t.city ? t.city + (t.country ? ', ' + t.country : '') : 'unknown place';
      }
      // The Worker's list: servers near the WORKER (what the relay path uses), plus the public
      // token, so that the browser can ask Fast.com itself for the servers near YOU.
      function relayFastTargets() {
        var f = relaySpeedFetch();
        return f.call(window, proxyOrigin + '/__relay_speed/fast', { cache: 'no-store', credentials: 'same-origin' }).then(function(r) {
          return r.json().then(function(j) { return { r: r, j: j }; }, function() { return { r: r, j: null }; });
        }).then(function(x) {
          if (!x.j || !x.j.ok || !x.j.targets || !x.j.targets.length) throw new Error((x.j && x.j.error) || ('HTTP ' + x.r.status));
          return { token: x.j.token || '', list: x.j.targets.map(function(t) { return { url: t.url, city: t.city || '', country: t.country || '' }; }) };
        });
      }
      function relayNearTargets(token) {
        var f = relaySpeedFetch();
        return f.call(window, 'https://api.fast.com/netflix/speedtest/v2?https=true&token=' + encodeURIComponent(token) + '&urlCount=5', { cache: 'no-store', credentials: 'omit', mode: 'cors' }).then(function(r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        }).then(relayRangeUrls);
      }
      function relayTimedDown(streams, ms, maxBytes, mk, direct) {
        var f = relaySpeedFetch();
        var ctl = relayStageCtl(ms);
        var t0 = performance.now();
        var end = t0 + ms;
        var total = 0;
        var fails = 0;
        var lastErr = '';
        var ttfbs = [];
        var samples = [[t0, 0]];
        var timer = setInterval(function() { samples.push([performance.now(), total]); }, 200);
        var init = direct ? { cache: 'no-store', credentials: 'omit', mode: 'cors', signal: ctl.signal } : { cache: 'no-store', credentials: 'same-origin', signal: ctl.signal };
        function retry(mine) { return relaySleep(300).then(function() { return one(mine + 1); }); }
        function one(mine) {
          if (performance.now() >= end || total >= maxBytes || mine >= 4 || relaySpeedStop) return Promise.resolve();
          var q0 = performance.now();
          return f.call(window, mk(), init).then(function(r) {
            ttfbs.push(performance.now() - q0);
            if (!r.ok || !r.body) {
              fails++;
              lastErr = 'HTTP ' + r.status;
              try { if (r.body) r.body.cancel(); } catch (e0) {}
              return retry(mine);
            }
            var reader = r.body.getReader();
            function pump() {
              return reader.read().then(function(c) {
                if (c.done) return one(mine);
                total += c.value.length;
                if (performance.now() >= end || total >= maxBytes || relaySpeedStop) {
                  try { reader.cancel(); } catch (e) {}
                  return;
                }
                return pump();
              });
            }
            return pump().catch(function(e2) {
              if ((ctl.signal && ctl.signal.aborted) || relaySpeedStop) return;
              fails++;
              lastErr = (e2 && e2.message) || 'network error';
              return retry(mine);
            });
          }, function(e) {
            if (ctl.signal && ctl.signal.aborted) return;
            fails++;
            lastErr = (e && e.message) || 'network error';
            return retry(mine);
          });
        }
        var list = [];
        for (var i = 0; i < streams; i++) list.push(one(0));
        return Promise.all(list).then(function() {
          clearInterval(timer);
          ctl.done();
          var tEnd = performance.now();
          samples.push([tEnd, total]);
          return { rate: relayRateOf(samples, total, tEnd - t0), bytes: total, fails: fails, err: lastErr, ttfb: relayMedian(ttfbs) };
        });
      }
      // Upload progress is what XMLHttpRequest reports leaving the browser, so a slow uplink
      // that finishes no whole request in time still gives a rate. The ORIGINAL open/send are
      // used: the patched ones would rewrite the relay's own address into the site's.
      function relayXhrPost(url, body, onBytes, signal) {
        return new Promise(function(resolve, reject) {
          var x = new XMLHttpRequest();
          var last = 0;
          try {
            if (typeof origOpen === 'function') origOpen.call(x, 'POST', url); else x.open('POST', url);
            x.setRequestHeader('Content-Type', 'application/octet-stream');
          } catch (e) { reject(e); return; }
          x.upload.onprogress = function(e) {
            var d = e.loaded - last;
            if (d > 0) { onBytes(d); last = e.loaded; }
          };
          x.onload = function() {
            if (body.length > last) { onBytes(body.length - last); last = body.length; }
            resolve(x.status);
          };
          x.onerror = function() { reject(new Error('network error')); };
          x.onabort = function() { reject(new Error('aborted')); };
          if (signal) signal.addEventListener('abort', function() { try { x.abort(); } catch (e2) {} });
          try { if (typeof origSend === 'function') origSend.call(x, body); else x.send(body); } catch (e3) { reject(e3); }
        });
      }
      function relayTimedUp(streams, ms, maxBytes) {
        var ctl = relayStageCtl(ms);
        var buf = new Uint8Array(4194304);
        for (var k = 0; k < buf.length; k += 65536) crypto.getRandomValues(buf.subarray(k, k + 65536));
        var t0 = performance.now();
        var end = t0 + ms;
        var total = 0;
        var fails = 0;
        var lastErr = '';
        var samples = [[t0, 0]];
        var timer = setInterval(function() { samples.push([performance.now(), total]); }, 200);
        var stopTimer = setTimeout(function() { ctl.abort(); }, ms);
        var size = 262144;
        function one(mine) {
          if (performance.now() >= end || total >= maxBytes || mine >= 4 || relaySpeedStop) return Promise.resolve();
          var s0 = performance.now();
          return relayXhrPost(proxyOrigin + '/__relay_speed/up', buf.subarray(0, size), function(n) { total += n; }, ctl.signal).then(function(st) {
            if (st === 200 && performance.now() - s0 < 2000) size = Math.min(size * 2, 4194304);
            if (st !== 200) {
              fails++;
              lastErr = 'HTTP ' + st;
              return relaySleep(300).then(function() { return one(mine + 1); });
            }
            return one(mine);
          }, function(e) {
            if (ctl.signal && ctl.signal.aborted) return;
            fails++;
            lastErr = (e && e.message) || 'network error';
            return relaySleep(300).then(function() { return one(mine + 1); });
          });
        }
        var list = [];
        for (var i = 0; i < streams; i++) list.push(one(0));
        return Promise.all(list).then(function() {
          clearInterval(timer);
          clearTimeout(stopTimer);
          ctl.done();
          var tEnd = performance.now();
          samples.push([tEnd, total]);
          return { rate: relayRateOf(samples, total, tEnd - t0), bytes: total, fails: fails, err: lastErr };
        });
      }
      function relaySpeedRun() {
        if (relaySpeedBusy) return;
        relaySpeedBusy = true;
        relaySpeedStop = false;
        var out = [];
        var warn = function(t) { return '<span style="color:#ff8a63;">' + t + '</span>'; };
        var wait = function(t) { return '<span style="color:#9ee;">' + t + '</span>'; };
        function show(extra) { relaySpeedSet(extra ? out.concat([extra]) : out); }
        function fmt(label, d) {
          var bad = d.fails ? ' ' + warn('(' + d.fails + ' failed' + (d.err ? ': ' + relayEsc(d.err) : '') + ')') : '';
          var fb = d.ttfb != null ? ' <span style="color:#789;">first byte ' + Math.round(d.ttfb) + ' ms</span>' : '';
          if (d.rate != null) return label + ': <b>' + relayRateBoth(d.rate) + '</b>' + fb + bad;
          return label + ': ' + warn('failed' + (d.err ? ' (' + relayEsc(d.err) + ')' : ' (no data came back)'));
        }
        var worker = null;
        var near = null;
        var nearErr = '';
        show(wait('measuring ping...'));
        relayPing(7).then(function(times) {
          if (relaySpeedStop) return null;
          times.sort(function(a, b) { return a - b; });
          var med = times.length ? times[Math.floor(times.length / 2)] : null;
          out.push('ping: <b>' + (med == null ? 'n/a' : Math.round(med) + ' ms') + '</b>' + (times.length ? ' (best ' + Math.round(times[0]) + ' ms)' : ''));
          show(wait('finding Fast.com servers...'));
          return relayFastTargets().then(function(w) { worker = w; }, function(e) {
            out.push('Fast.com servers: ' + warn('unavailable (' + relayEsc((e && e.message) || 'unknown') + ')'));
          });
        }).then(function() {
          if (relaySpeedStop || !worker || !worker.token) return null;
          return relayNearTargets(worker.token).then(function(n) { near = n; }, function(e) { nearErr = (e && e.message) || 'blocked'; });
        }).then(function() {
          if (relaySpeedStop) return null;
          if (!worker) {
            show(wait('measuring download (5 s)...'));
            return relayTimedDown(6, 5000, 157286400, function() { return proxyOrigin + '/__relay_speed/down?bytes=8388608&r=' + Math.random(); }, false).then(function(d) {
              out.push(fmt('download (relay to you)', d));
            });
          }
          var dList = near || worker.list;
          var dn = 0;
          var rn = 0;
          var nextD = function() { return dList[dn++ % dList.length].url; };
          var nextR = function() { return worker.list[rn++ % worker.list.length].url; };
          out.push('servers: direct ' + relayEsc(relayPlace(dList)) + (near ? ' (near you)' : ' (near the Worker' + (nearErr ? '; Fast.com API blocked: ' + relayEsc(nearErr) : '') + ')') + ', relay ' + relayEsc(relayPlace(worker.list)));
          show(wait('your line, direct (6 s)...'));
          return relayTimedDown(6, 6000, 157286400, nextD, true).then(function(d) {
            out.push(fmt('your line (direct)', d));
            if (relaySpeedStop) return null;
            show(wait('through the relay (6 s)...'));
            return relayTimedDown(6, 6000, 157286400, function() { return proxyOrigin + '/' + nextR(); }, false).then(function(r) {
              out.push(fmt('through the relay', r));
              if (d.rate && r.rate) out.push('the relay delivers <b>' + Math.round(r.rate / d.rate * 100) + '%</b> of your line speed');
              out.push('<span style="color:#789;">one quick round: use Full test for the careful one. Do not run Fast.com in another tab at the same time.</span>');
            });
          });
        }).then(function() {
          if (relaySpeedStop) return null;
          show(wait('measuring upload (4 s)...'));
          return relayTimedUp(3, 4000, 52428800);
        }).then(function(u) {
          if (u) out.push(fmt('upload (to the relay)', u));
          show('');
        }).catch(function(err) {
          out.push(warn('test failed: ' + relayEsc(err && err.message ? err.message : 'blocked')));
          show('');
        }).then(function() { relaySpeedBusy = false; });
      }
      function relayMakeDraggable(pop, handle) {
        var sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
        handle.style.cursor = 'move';
        handle.style.touchAction = 'none';
        handle.style.userSelect = 'none';
        handle.style.webkitUserSelect = 'none';
        handle.addEventListener('pointerdown', function(e) {
          if (e.target && e.target.tagName === 'BUTTON') return;
          var r = pop.getBoundingClientRect();
          pop.style.transform = 'none';
          pop.style.left = r.left + 'px';
          pop.style.top = r.top + 'px';
          dragging = true;
          sx = e.clientX;
          sy = e.clientY;
          ox = r.left;
          oy = r.top;
          try { handle.setPointerCapture(e.pointerId); } catch (x) {}
          e.preventDefault();
        });
        handle.addEventListener('pointermove', function(e) {
          if (!dragging) return;
          var nx = Math.max(0, Math.min(window.innerWidth - pop.offsetWidth, ox + e.clientX - sx));
          var ny = Math.max(0, Math.min(window.innerHeight - 40, oy + e.clientY - sy));
          pop.style.left = nx + 'px';
          pop.style.top = ny + 'px';
        });
        function end() { dragging = false; }
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
      }
      function relayOpenSpeed() {
        var pop = document.getElementById('__relay_speed_pop');
        if (!pop) {
          var bcss = 'background:none;border:1px solid #444;color:#ccc;border-radius:3px;cursor:pointer;font-size:10px;padding:4px 9px;';
          pop = document.createElement('div');
          pop.id = '__relay_speed_pop';
          pop.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;' +
            'background:#111;border:1px solid #333;border-radius:8px;width:300px;max-width:calc(100vw - 24px);' +
            'max-height:80vh;overflow:auto;box-shadow:0 8px 28px rgba(0,0,0,.55);color:#eee;' +
            'font-family:ui-monospace,monospace;font-size:12px;';
          pop.innerHTML = '<div id="__relay_speed_head" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' +
            'padding:8px 10px;background:#1a1a1a;border-bottom:1px solid #333;">' +
            '<span style="color:#ccc;">relay speed (drag me)</span><span style="display:flex;gap:6px;">' +
            '<button type="button" id="__relay_speed_run" style="' + bcss + '">Run again</button>' +
            '<button type="button" id="__relay_speed_full" style="' + bcss + '">Full test</button>' +
            '<button type="button" id="__relay_speed_close" style="background:none;border:0;color:#888;cursor:pointer;font-size:14px;line-height:1;">\u00d7</button>' +
            '</span></div><div id="__relay_speed_body" style="padding:6px 10px 10px;line-height:1.5;"></div>';
          (document.body || document.documentElement).appendChild(pop);
          pop.addEventListener('click', function(e) { e.stopPropagation(); });
          relayMakeDraggable(pop, document.getElementById('__relay_speed_head'));
          document.getElementById('__relay_speed_run').addEventListener('click', function(e) {
            if (e.isTrusted !== false) relaySpeedRun();
          });
          document.getElementById('__relay_speed_full').addEventListener('click', function(e) {
            if (e.isTrusted === false) return;
            // A new tab, with ?from=panel: the server then knows this is the relay's own
            // page and not the proxied site's own /speedtest (a bare /speedtest asked for
            // from a proxied page, in either browsing mode, is repaired into the site).
            var u = proxyOrigin + '/speedtest?from=panel';
            var w = null;
            try { if (typeof origWindowOpen === 'function') w = origWindowOpen.call(window, u, '_blank'); } catch (x) {}
            if (!w) window.location.href = u;
          });
          document.getElementById('__relay_speed_close').addEventListener('click', function() {
            relaySpeedStop = true;
            try { if (relaySpeedCur) relaySpeedCur.abort(); } catch (x) {}
            pop.style.display = 'none';
          });
        }
        pop.style.display = 'block';
        relaySpeedRun();
      }

      function relayLogFailure(method, realUrl, status, note) {
        try {
          // Cloudflare edge instrumentation on the target (RUM beacons like
          // POST /cdn-cgi/rum) 404s through the relay by design — it is
          // never a site defect, only log noise.
          if (typeof realUrl === 'string' && realUrl.indexOf('/cdn-cgi/') !== -1) return;
          if (relayGame && !RELAY_DEBUG && typeof realUrl === 'string' && relayIsAdUrl(realUrl)) return;
          if (!note && typeof realUrl === 'string' && relayIsCaptchaUrl(realUrl)) note = 'captcha provider: may not complete through the relay';
          // In a game context the button would sit on top of the game's own UI
          // (and refused ad requests would raise it on every load), so it is not
          // created unless debug mode is on. Failures are still recorded.
          if (!(relayGame && !RELAY_DEBUG)) relayEnsurePanel();
          __relayFailures.unshift({ method: method, url: realUrl, status: status, note: note || '' });
          if (__relayFailures.length > MAX_LOGGED) __relayFailures.pop();
          if (RELAY_DEBUG) {
            relayHistPush({ t: new Date().toTimeString().slice(0, 8), page: relayCurrentRealUrl(),
              method: method, url: realUrl, status: status, note: note || '' });
          }
          // Update the collapsed button's count badge; the panel itself
          // only re-renders if the user has it open.
          var toggle = document.getElementById('__relay_debug_toggle');
          if (toggle) {
            var relayRowCount = relayRows().length;
            toggle.textContent = relayRowCount ? 'relay \u00b7 ' + relayRowCount : 'relay';
          }
          var panel = document.getElementById('__relay_debug_panel');
          if (panel && panel.style.display !== 'none') relayRenderList();
        } catch (e) {}
      }

      // Resource load failures (a broken image, a CSS/JS file 404ing, a
      // script 404ing) don't fire on fetch/XHR/WebSocket at all, and these
      // error events don't bubble — a capture-phase listener on window is
      // the only way to observe them globally. Preload/prefetch/modulepreload
      // hint failures are EXCLUDED: they're non-breaking by design, and
      // they fire transient errors in the race between insertion and href
      // rewriting (DDG's wpm.* webpack preloads did exactly this — the page
      // itself kept working). Real <script>/<img> failures still log.
      window.addEventListener('error', function(e) {
        var el = e.target;
        if (!el || !el.tagName) return;
        var tag = el.tagName.toUpperCase();
        if (['IMG', 'SCRIPT', 'LINK', 'AUDIO', 'VIDEO', 'SOURCE', 'IFRAME'].indexOf(tag) === -1) return;
        if (tag === 'LINK') {
          var rel = (el.rel || '').toLowerCase();
          if (/preload|prefetch|prerender|preconnect|dns-prefetch|modulepreload/.test(rel)) return;
        }
        var src = el.src || el.href || '?';
        relayLogFailure(tag, src, 'LOAD_ERR', 'failed to load');
      }, true);
      // ---------------------------------------------------------------

      // Debug mode: record EVERY navigation, including location.href = ...
      // assignments that no script can intercept, via the Navigation API
      // (Chromium; absent in some Safari versions), and note page unloads in
      // the persisted log so a jump back to a home page can be traced.
      if (RELAY_LOG_NAV) {
        try {
          if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigate', function(e) {
              try {
                relayLogFailure('NAVIGATE', e.destination.url, e.navigationType,
                  (e.formData ? 'form submit, ' : '') + (e.sameDocument ? 'same-document' : 'new document'));
              } catch (x) {}
            });
          }
          window.addEventListener('pagehide', function() {
            try {
              relayHistPush({ t: new Date().toTimeString().slice(0, 8), page: relayCurrentRealUrl(),
                method: 'PAGEHIDE', url: '-', status: 'UNLOAD', note: 'document unloading' });
            } catch (x) {}
          });
        } catch (e) {}
      }

      // Rebuilds a Request object against the proxied URL. The body is
      // BUFFERED rather than re-streamed: a streamed upload needs HTTP/2
      // plus duplex:'half' and fails outright on any redirect, which showed
      // up as "Failed to fetch" on POSTs built with new Request(url, {body}).
      // Falls back to the original Request if anything here throws.
      function relayRebuildRequest(req, init) {
        var newUrl = toProxied(req.url);
        // init (when the page passed fetch(request, init)) merges over the
        // Request's own entries, like the spec — merging here keeps a later
        // fetch(rebuiltRequest, init) call from throwing on the duplicate
        // body/method (a body can only be claimed by one of them).
        var hasInit = !!init && typeof init === 'object';
        var opts = {
          method: (hasInit && init.method) || req.method,
          headers: (hasInit && init.headers) || req.headers,
          credentials: (hasInit && init.credentials) || req.credentials,
          redirect: (hasInit && init.redirect) || req.redirect,
          signal: (hasInit && init.signal) || req.signal
        };
        var initBody = hasInit && init.body !== undefined && init.body !== null ? init.body : null;
        if (initBody && ['GET', 'HEAD'].indexOf(opts.method) === -1) {
          if (typeof initBody.getReader === 'function') opts.duplex = 'half';
          opts.body = initBody;
          try { return Promise.resolve(new Request(newUrl, opts)); }
          catch (e) { return Promise.resolve(req); }
        }
        var hasBody = req.body !== null && ['GET', 'HEAD'].indexOf(opts.method) === -1;
        if (!hasBody) {
          try { return Promise.resolve(new Request(newUrl, opts)); }
          catch (e) { return Promise.resolve(req); }
        }
        var cloned;
        try { cloned = req.clone(); } catch (e) { return Promise.resolve(req); }
        return cloned.arrayBuffer().then(function(buf) {
          opts.body = buf;
          return new Request(newUrl, opts);
        }).catch(function() { return req; });
      }

      // Patched fetch: pages commonly call fetch()/XHR with relative or
      // root-relative URLs. Route them through the proxy — same-origin from
      // the browser's perspective, so no CORS issue (the Worker does the
      // real cross-origin fetch server-side). Handles string URLs, URL
      // objects, and Request objects.
      try {
        var origFetch = window.fetch;
        // Game context only: a GET that fails with a network error or a transient
        // 5xx / Cloudflare edge status is tried again (up to two more times, after
        // 0.4 s and 1.2 s). A game that cannot load one asset usually stops.
        var RELAY_RETRY_STATUS = { 502: 1, 503: 1, 504: 1, 520: 1, 521: 1, 522: 1, 523: 1, 524: 1 };
        var relayFetchRetry = function(self, p, init, method) {
          var attempt = 0;
          var m = String(method || 'GET').toUpperCase();
          var sig = (init && init.signal) || (p && typeof p === 'object' && p.signal) || null;
          var ustr = '';
          try { ustr = fromProxied(typeof p === 'string' ? p : ((p && p.url) || '')); } catch (e) {}
          var can = function() {
            if (!relayGame || attempt >= 2) return false;
            if (relayIsAdUrl(ustr)) return false;
            if (m !== 'GET' && m !== 'HEAD') return false;
            if (sig && sig.aborted) return false;
            return true;
          };
          var wait = function() {
            attempt++;
            return new Promise(function(r) { setTimeout(r, attempt === 1 ? 400 : 1200); });
          };
          var go = function() {
            return origFetch.call(self, p, init).then(function(res) {
              if (RELAY_RETRY_STATUS[res.status] && can()) return wait().then(go);
              return res;
            }, function(err) {
              if (can() && !(err && err.name === 'AbortError')) return wait().then(go);
              throw err;
            });
          };
          return go();
        };
        window.fetch = function(input, init) {
          var self = this;
          var method = (init && init.method) || (input && input.method) || 'GET';
          var originalForLog = typeof input === 'string' ? input :
            (input && (input.url || input.href)) || '';
          if (init && typeof init.body === 'string') {
            var cb = relayCaptchaBody(init.body);
            if (cb !== init.body) init = Object.assign({}, init, { body: cb });
          }
          var prepared;
          try {
            if (typeof input === 'string') {
              prepared = Promise.resolve(toProxied(input));
            } else if (input && typeof input.url === 'string') {
              prepared = relayRebuildRequest(input, init);
            } else if (input && typeof input.href === 'string') {
              prepared = Promise.resolve(toProxied(input.href));
            } else {
              prepared = Promise.resolve(input);
            }
          } catch (e) {
            prepared = Promise.resolve(input);
          }
          return prepared.then(function(p) {
            // When a Request was rebuilt, its merged method/headers/body live
            // on p itself — re-passing init's copies would throw. Any other
            // init keys (mode, cache, integrity, referrer, ...) still apply.
            if (init && typeof init === 'object' && input && typeof input.url === 'string' &&
                p && typeof p === 'object' && p !== input) {
              var relayRestInit = init;
              try {
                relayRestInit = Object.assign({}, init);
                delete relayRestInit.method;
                delete relayRestInit.headers;
                delete relayRestInit.body;
                delete relayRestInit.signal;
                delete relayRestInit.credentials;
                delete relayRestInit.redirect;
              } catch (e) { relayRestInit = null; }
              if (relayRestInit) return relayFetchRetry(self, p, relayRestInit, method);
            }
            return relayFetchRetry(self, p, init, method);
          }).then(function(res) {
            if (!res.ok) {
              if (RELAY_DEBUG) {
                // Debug mode: include the start of the response body. Anti-bot
                // endpoints explain themselves there (a 418 with a challenge
                // type, a rate-limit code, ...).
                try {
                  res.clone().text().then(function(t) {
                    relayLogFailure(method, originalForLog, res.status, t.slice(0, 200));
                  }, function() { relayLogFailure(method, originalForLog, res.status); });
                } catch (e) { relayLogFailure(method, originalForLog, res.status); }
              } else {
                relayLogFailure(method, originalForLog, res.status);
              }
            }
            return res;
          }, function(err) {
            relayLogFailure(method, originalForLog, 'ERR', err && err.message);
            throw err;
          });
        };
      } catch (e) {}

      try {
        var origOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function(method, url) {
          this.__relayMethod = method;
          this.__relayUrl = url;
          try {
            if (url !== undefined && url !== null) arguments[1] = toProxied(String(url));
          } catch (e) {}
          return origOpen.apply(this, arguments);
        };

        var origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.send = function() {
          var xhr = this;
          xhr.addEventListener('loadend', function() {
            if (xhr.status === 0 || xhr.status >= 400) {
              var xhrNote = '';
              if (RELAY_DEBUG) {
                try {
                  if (!xhr.responseType || xhr.responseType === 'text') xhrNote = String(xhr.responseText || '').slice(0, 200);
                } catch (e) {}
              }
              relayLogFailure(xhr.__relayMethod || '?', xhr.__relayUrl || '?', xhr.status || 'ERR', xhrNote);
            }
          });
          if (arguments.length) arguments[0] = relayCaptchaBody(arguments[0]);
          return origSend.apply(this, arguments);
        };
      } catch (e) {}

      // Apps compare and resolve against response.url / xhr.responseURL: report the real one.
      try {
        [[window.Response, 'url'], [window.XMLHttpRequest, 'responseURL']].forEach(function(p) {
          if (!p[0]) return;
          var d = Object.getOwnPropertyDescriptor(p[0].prototype, p[1]);
          if (!d || !d.get) return;
          Object.defineProperty(p[0].prototype, p[1], {
            get: function() { return fromProxied(d.get.call(this)); },
            configurable: true,
            enumerable: d.enumerable
          });
        });
      } catch (e) {}

      // Search results (Bing, Google, etc.) very commonly open a result via
      // a JS window.open(url, '_blank') call rather than a plain link — a
      // separate API from fetch/XHR/click, previously unpatched entirely.
      // Rewrite the URL before it reaches the real window.open, same as
      // every other patched API above.
      try {
        if (typeof window.open === 'function') {
          var origWindowOpen = window.open;
          window.open = function(url, target, features) {
            var proxied;
            try {
              proxied = (url && !/^about:/i.test(url)) ? toProxied(String(url)) : url;
            } catch (e) {
              proxied = url;
            }
            return origWindowOpen.call(window, proxied, target, features);
          };
        }
      } catch (e) {}

      // EventSource (Server-Sent Events) is a distinct API from fetch/XHR —
      // many streaming chat/AI apps use it to deliver responses token by
      // token. Unpatched, a relative or cross-origin EventSource URL either
      // resolves against the wrong origin or hits a real CORS wall, and the
      // stream never opens — which can look like "nothing happens" on the
      // page (a message that never sends or never gets a reply).
      try {
        if (typeof window.EventSource === 'function') {
          var OrigEventSource = window.EventSource;
          var PatchedEventSource = function(url, opts) {
            return new OrigEventSource(toProxied(String(url)), opts);
          };
          PatchedEventSource.prototype = OrigEventSource.prototype;
          PatchedEventSource.CONNECTING = OrigEventSource.CONNECTING;
          PatchedEventSource.OPEN = OrigEventSource.OPEN;
          PatchedEventSource.CLOSED = OrigEventSource.CLOSED;
          window.EventSource = PatchedEventSource;
        }
      } catch (e) {}

      // WebSocket is a separate global, untouched by the fetch/XHR patches
      // above. Unpatched, a page connecting to wss://real-site.com/socket
      // would either bypass the proxy entirely, or get rejected by the
      // target's own Origin check (the handshake's Origin header reflects
      // THIS page's origin — our proxy's — not the real site's). Route it
      // through the same path-embedded scheme instead.
      try {
        if (typeof window.WebSocket === 'function') {
          var OrigWebSocket = window.WebSocket;
          var proxyWsOrigin = proxyOrigin.replace(/^http/, 'ws');

          // Reuses toProxied()'s relative-URL resolution AND its
          // self-referential-origin recovery, by converting ws(s) <-> http(s)
          // around it, rather than duplicating that logic separately. Without
          // the recovery step, a page building its WS url from its own
          // location.origin — which, under this proxy, IS our own origin, a
          // common "connect to same-host websocket" pattern — produces a
          // self-referential URL the server has to refuse outright, which is
          // exactly what caused an endless connect/retry loop.
          var toProxiedWs = function(raw) {
            var httpForm = String(raw).replace(/^ws/, 'http');
            var proxiedHttp = toProxied(httpForm);
            var prefix = proxyOrigin + '/';
            if (proxiedHttp.indexOf(prefix) === 0) {
              return proxyWsOrigin + '/' + proxiedHttp.slice(prefix.length).replace(/^http/, 'ws');
            }
            return proxiedHttp.replace(/^http/, 'ws');
          };

          var PatchedWebSocket = function(url, protocols) {
            var proxied, realTarget;
            try {
              proxied = toProxiedWs(url);
              var wsPrefix = proxyWsOrigin + '/';
              realTarget = proxied.indexOf(wsPrefix) === 0 ? proxied.slice(wsPrefix.length) : proxied;
            } catch (e) {
              proxied = url;
              realTarget = url;
            }
            // Tell the Worker which real page opens the socket (a handshake has no
            // Referer); it becomes the Origin of the upstream handshake.
            try {
              var wsPageOrigin = new URL(realBase()).origin;
              proxied = proxied + (proxied.indexOf('?') === -1 ? '?' : '&') + '__relay_po=' + encodeURIComponent(wsPageOrigin);
            } catch (e) {}
            var sock = protocols !== undefined
              ? new OrigWebSocket(proxied, protocols)
              : new OrigWebSocket(proxied);
            sock.addEventListener('error', function() {
              relayLogFailure('WS', realTarget, 'ERR', 'connection failed');
            });
            sock.addEventListener('close', function(e) {
              // 1000/1005 are normal closure codes — anything else is worth
              // surfacing (e.g. the Worker rejected the upgrade, or the real
              // target refused the handshake).
              if (e.code !== 1000 && e.code !== 1005) {
                relayLogFailure('WS', realTarget, e.code, e.reason || 'closed unexpectedly');
              }
            });
            // Debug mode: how long the socket lived and how much it carried, which is
            // what separates "never connected" from "dropped after a minute".
            if (RELAY_DEBUG) {
              var wsT0 = Date.now();
              var wsCount = 0;
              sock.addEventListener('open', function() { relayLogFailure('WS', realTarget, 'OPEN', 'connected'); });
              sock.addEventListener('message', function() { wsCount++; });
              sock.addEventListener('close', function(e) {
                relayLogFailure('WS', realTarget, 'CLOSE ' + e.code, Math.round((Date.now() - wsT0) / 1000) + ' s, ' + wsCount + ' messages' + (e.reason ? ', ' + e.reason : ''));
              });
            }
            return sock;
          };
          PatchedWebSocket.prototype = OrigWebSocket.prototype;
          PatchedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
          PatchedWebSocket.OPEN = OrigWebSocket.OPEN;
          PatchedWebSocket.CLOSING = OrigWebSocket.CLOSING;
          PatchedWebSocket.CLOSED = OrigWebSocket.CLOSED;
          window.WebSocket = PatchedWebSocket;
        }
      } catch (e) {}

      // WebRTC leaks the visitor's real address (host and server-reflexive ICE
      // candidates), which no header handling can hide. With protection on, every
      // RTCPeerConnection is created with iceTransportPolicy 'relay': only
      // candidates through a TURN server are used, so a connection either goes via
      // a relay server or does not form.
      try {
        if (relayRtc) {
          ['RTCPeerConnection', 'webkitRTCPeerConnection'].forEach(function(name) {
            var OrigRtc = window[name];
            if (typeof OrigRtc !== 'function') return;
            var PatchedRtc = function(cfg, constraints) {
              var c = {};
              try { c = Object.assign({}, cfg || {}); } catch (e) {}
              c.iceTransportPolicy = 'relay';
              return constraints !== undefined ? new OrigRtc(c, constraints) : new OrigRtc(c);
            };
            PatchedRtc.prototype = OrigRtc.prototype;
            if (OrigRtc.generateCertificate) PatchedRtc.generateCertificate = OrigRtc.generateCertificate;
            window[name] = PatchedRtc;
          });
        }
      } catch (e) {}

      // Web Workers: games and big apps (Emscripten/Unity/Godot threads, audio
      // and physics engines) start workers with a URL the page wrote for the
      // REAL site. An absolute URL would bypass the relay and be refused as
      // cross-origin; a root-relative one escapes to the relay's origin. Route
      // the URL through the same resolution as everything else. blob:/data:
      // URLs pass through toProxied untouched.
      try {
        if (typeof window.Worker === 'function') {
          var OrigWorker = window.Worker;
          var PatchedWorker = function(url, opts) {
            var wu = url;
            try {
              if (typeof url === 'string' || (url && typeof url.href === 'string')) wu = toProxied(String(url));
            } catch (e) {}
            return opts !== undefined ? new OrigWorker(wu, opts) : new OrigWorker(wu);
          };
          PatchedWorker.prototype = OrigWorker.prototype;
          window.Worker = PatchedWorker;
        }
      } catch (e) {}
      try {
        if (typeof window.SharedWorker === 'function') {
          var OrigSharedWorker = window.SharedWorker;
          var PatchedSharedWorker = function(url, opts) {
            var su = url;
            try {
              if (typeof url === 'string' || (url && typeof url.href === 'string')) su = toProxied(String(url));
            } catch (e) {}
            return opts !== undefined ? new OrigSharedWorker(su, opts) : new OrigSharedWorker(su);
          };
          PatchedSharedWorker.prototype = OrigSharedWorker.prototype;
          window.SharedWorker = PatchedSharedWorker;
        }
      } catch (e) {}

      // navigator.sendBeacon is another network API the fetch/XHR patches never
      // see: left alone, every analytics/ad beacon goes straight from the
      // visitor's browser to a third party, around the relay (showing the real
      // IP and, for game SDKs, never reaching the relay's ad-host filter).
      try {
        if (navigator && typeof navigator.sendBeacon === 'function') {
          var origBeacon = navigator.sendBeacon;
          navigator.sendBeacon = function(url, data) {
            var bu = url;
            try { bu = toProxied(String(url)); } catch (e) {}
            return origBeacon.call(navigator, bu, data);
          };
        }
      } catch (e) {}

      // document.referrer inside a proxied page is "<relay>/https://real.site/..."
      // (or the relay's own address), which breaks the site/portal checks that
      // game SDKs and embeds run on it. Show the real referring URL instead.
      try {
        var relayRefDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'referrer');
        if (relayRefDesc && relayRefDesc.get) {
          Object.defineProperty(Document.prototype, 'referrer', {
            get: function() {
              var rr = relayRefDesc.get.call(this);
              try {
                var ur = fromProxied(rr);
                if (ur !== rr) return ur;
                // A frame on the relay's second hostname is referred by a page on
                // the main one: "<other relay host>/https://real.site/...".
                var mm = /^https?:\\/\\/([^\\/]+)\\/(https?:\\/\\/.+)$/i.exec(rr);
                if (mm && mm[1].split('.').slice(-2).join('.') === location.hostname.split('.').slice(-2).join('.')) return mm[2];
                return rr;
              } catch (e) { return rr; }
            },
            configurable: true,
            enumerable: relayRefDesc.enumerable
          });
        }
      } catch (e) {}

      // Under this proxy, two frames that the page author believes are on
      // different real origins (a game's outer chrome and its embedded
      // iframe, for instance) are BOTH actually served from this proxy's
      // own origin. postMessage's targetOrigin argument exists specifically
      // to restrict delivery to a matching origin — used correctly (an
      // explicit real origin, not '*'), it would silently fail here, since
      // the actual origin never matches what the page author wrote. This
      // was flagged previously as a likely contributor to cross-frame
      // game/widget communication breaking under the proxy.
      //
      // Rewriting to '*' trades away that origin check for correctness of
      // delivery — reasonable for a personal browsing proxy, but worth
      // being explicit about: this is not preserving the security boundary
      // the original page author intended.
      // Wrapped in try/catch deliberately: reassigning a native prototype
      // method can throw in some browser contexts, and an unguarded throw
      // here would silently halt the REST of this script's top-level
      // execution — including everything registered after it (pushState
      // patching, the click/submit interceptors). A postMessage patch
      // failing should cost only postMessage rewriting, not every
      // safety-critical patch that comes after it in the file.
      // postMessage's targetOrigin check can never pass under this proxy: the
      // page author writes the REAL origin, but every frame is served from OUR
      // origin. For the Window interface, postMessage is an OWN property of
      // each window object, not of Window.prototype, so the earlier prototype
      // patch never took effect. Patch the instance instead, and patch
      // same-origin iframe windows (including about:blank ones the page
      // creates itself, which never run this script) the first time the page
      // touches them via iframe.contentWindow.
      // Rewriting targetOrigin to '*' trades away the origin check the page
      // author intended, for correctness of delivery.
      // WHO SENT IT. The browser takes a message's source (and origin) from the script that
      // calls the native postMessage. A wrapper therefore made every cross-frame message look
      // as if the RECEIVING window had sent it: reCAPTCHA ("Could not connect to the
      // reCAPTCHA service"), game portals and sign-in frames check event.source and gave up.
      // So each window has its own tiny sender, and the wrapper calls the native method
      // through the sender of whichever window is really calling.
      try {
        Object.defineProperty(window, '__relaySend', {
          value: function(native, target, args) { return native.apply(target, args); },
          configurable: true
        });
      } catch (e) {}
      function relayWindows() {
        var out = [];
        function add(w, depth) {
          out.push(w);
          if (depth > 3) return;
          try {
            for (var i = 0; i < w.frames.length && out.length < 40; i++) add(w.frames[i], depth + 1);
          } catch (e) {}
        }
        try { add(window.top, 0); } catch (e) { add(window, 0); }
        return out;
      }
      function relayFindSender(caller, target, targetOrigin) {
        var list = relayWindows();
        var i;
        // 1. the realm of the calling function (not available for strict or top-level code)
        if (typeof caller === 'function') {
          for (i = 0; i < list.length; i++) {
            try { if (caller instanceof list[i].Function) return list[i]; } catch (e) {}
          }
        }
        // 2. the script or page at the top of the call stack
        var lines = String(new Error().stack || '').split(String.fromCharCode(10));
        for (var k = 0; k < lines.length; k++) {
          var at = lines[k].indexOf(proxyOrigin);
          if (at < 0 || lines[k].indexOf('__relay_inject') >= 0) continue;
          var url = lines[k].slice(at);
          if (url.charAt(url.length - 1) === ')') url = url.slice(0, -1);
          url = url.slice(0, url.lastIndexOf(':'));
          url = url.slice(0, url.lastIndexOf(':'));
          var found = null;
          for (i = 0; i < list.length; i++) {
            try {
              var w = list[i];
              var mine = w.location.href.split('#')[0] === url;
              var sc = w.document.scripts;
              for (var j = 0; !mine && j < sc.length; j++) mine = sc[j].getAttribute('src') !== null && relayNativeGetAttr.call(sc[j], 'src') === url;
              if (mine) { found = w; if (w !== target) return w; }
            } catch (e) {}
          }
          if (found) return found;
          break;
        }
        // 3. a message naming a REAL origin goes across frames, never to itself
        try {
          if (targetOrigin !== '*' && targetOrigin !== '/' && targetOrigin !== proxyOrigin) {
            if (target.parent !== target) return target.parent;
            if (target.frames.length === 1) return target.frames[0];
          }
        } catch (e) {}
        return null;
      }
      function relayPatchPostMessage(w) {
        try {
          if (!w || w.__relayPM) return;
          var orig = w.postMessage;
          if (typeof orig !== 'function') return;
          var wrapped = function relayPost(message, targetOrigin) {
            var args = Array.prototype.slice.call(arguments);
            var sender = null;
            try {
              var named = args[1] && typeof args[1] === 'object' ? args[1].targetOrigin : args[1];
              var caller = null;
              try { caller = wrapped.caller; } catch (x) {}
              sender = relayFindSender(caller, w, typeof named === 'string' ? named : '/');
            } catch (x) {}
            try {
              var t = args[1];
              if (typeof t === 'string' && t !== '*') {
                args[1] = '*';
              } else if (t && typeof t === 'object' && typeof t.targetOrigin === 'string' && t.targetOrigin !== '*') {
                args[1] = Object.assign({}, t, { targetOrigin: '*' });
              }
            } catch (e) {}
            if (sender && sender !== w) {
              try { if (sender.__relaySend) return sender.__relaySend(orig, w, args); } catch (x) {}
            }
            return orig.apply(w, args);
          };
          Object.defineProperty(w, '__relayPM', { value: true });
          w.postMessage = wrapped;
        } catch (e) {}
      }
      relayPatchPostMessage(window);

      try {
        var relayCwDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
        if (relayCwDesc && relayCwDesc.get) {
          Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
            get: function() {
              var w = relayCwDesc.get.call(this);
              relayPatchPostMessage(w);
              return w;
            },
            configurable: true
          });
        }
      } catch (e) {}

      // Every page and frame the relay serves lives on the relay's origin, so
      // event.origin on a message between them is always the relay's - and the
      // origin checks that widgets, captchas, payment and sign-in frames run on
      // incoming messages ("is this really https://hcaptcha.com?") all fail. A
      // message from a frame of a different REAL site now reports that site's
      // real origin; from a frame of the page's own real site it keeps the relay
      // origin (what the page's own location.origin says). Names the page
      // derived from the relay's host (see DERIVED_HOST_ALIASES) are mapped back
      // to the derived form the page expects.
      function relayVirtualOrigin(realOrigin) {
        try {
          var u = new URL(realOrigin);
          var host = u.hostname.toLowerCase();
          var page = new URL(realBase()).hostname.toLowerCase();
          var rh = location.hostname.toLowerCase();
          var pd = page.indexOf('.'), rd = rh.indexOf('.');
          if (pd < 1 || rd < 1 || host === page) return realOrigin;
          var pLabel = page.slice(0, pd), pRest = page.slice(pd + 1), rLabel = rh.slice(0, rd), rRest = rh.slice(rd + 1);
          var port = u.port ? ':' + u.port : '';
          if (host.slice(-(page.length + 1)) === '.' + page) return u.protocol + '//' + host.slice(0, host.length - page.length) + rh + port;
          var hd = host.indexOf('.');
          if (hd > pLabel.length && host.slice(hd + 1) === pRest && host.slice(0, hd).indexOf(pLabel + '-') === 0) {
            return u.protocol + '//' + rLabel + host.slice(0, hd).slice(pLabel.length) + '.' + rRest + port;
          }
        } catch (e) {}
        return realOrigin;
      }
      try {
        var relayMeDesc = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'origin');
        if (relayMeDesc && relayMeDesc.get) {
          Object.defineProperty(MessageEvent.prototype, 'origin', {
            get: function() {
              var o = relayMeDesc.get.call(this);
              try {
                if (o !== proxyOrigin) {
                  // A message from a page or frame on the relay's OTHER hostname (see
                  // Game frames in Settings): the sender's real origin comes from the
                  // iframe that holds it, or from our own referrer when the sender is
                  // the page that embeds us.
                  try {
                    var s0 = this.source;
                    if (s0 && s0 !== window) {
                      var frs0 = document.querySelectorAll('iframe');
                      for (var f0 = 0; f0 < frs0.length; f0++) {
                        if (frs0[f0].contentWindow === s0) {
                          var m0 = /^https?:\\/\\/[^\\/]+\\/(https?:\\/\\/[^\\/]+)/i.exec(relayNativeGetAttr.call(frs0[f0], 'src') || '');
                          if (m0) return new URL(m0[1]).origin;
                        }
                      }
                    }
                    if (relayRefDesc && relayRefDesc.get) {
                      var r0 = relayRefDesc.get.call(document) || '';
                      var m1 = /^https?:\\/\\/[^\\/]+\\/(https?:\\/\\/[^\\/]+)/i.exec(r0);
                      if (m1 && r0.indexOf(o + '/') === 0) return new URL(m1[1]).origin;
                    }
                  } catch (e0) {}
                  return o;
                }
                var src = this.source;
                if (!src || src === window) return o;
                var b = src.document && src.document.baseURI;
                var pfx = proxyOrigin + '/';
                if (!b || b.indexOf(pfx) !== 0) return o;
                var rest = b.slice(pfx.length);
                if (!/^https?:\\/\\//i.test(rest)) return o;
                var realOrigin = new URL(rest).origin;
                // Same real site: keep the relay origin (what location.origin says) - except when a
                // captcha is one of the two ends. It checks the REAL origin it was given (co=),
                // also when the page is on the provider's own site (Google's "unusual traffic"
                // page with reCAPTCHA): with the relay origin the puzzle never opened.
                if (realOrigin === new URL(realBase()).origin && !relayIsCaptchaUrl(rest) && !relayIsCaptchaUrl(realBase())) return o;
                return relayVirtualOrigin(realOrigin);
              } catch (e) {
                return o;
              }
            },
            configurable: true,
            enumerable: relayMeDesc.enumerable
          });
        }
      } catch (e) {}

      // SPA client-side routing (history.pushState/replaceState) changes the
      // address bar directly, with no network request at all — none of the
      // fetch/XHR/WebSocket interceptors above can see this. A page's own
      // pushState('/results?q=hi') resolves against the CURRENT address
      // (our proxy), landing on the bare proxy origin with no embedded
      // target at all — this is what produced a URL like
      // "proxy.../results?search_query=hi" with youtube.com missing.
      function relayUpdateBaseTag(proxiedUrl) {
        try {
          var prefix = proxyOrigin + '/';
          if (proxiedUrl.indexOf(prefix + 'http') !== 0) return;
          var baseEl = document.querySelector('base');
          if (baseEl) baseEl.setAttribute('href', proxiedUrl);
        } catch (e) {}
      }

      // Wrapped for the same reason as the postMessage patch above: a throw
      // here must not be able to silently disable everything registered
      // after it, especially the click/submit interceptors.
      // In real-path mode the address bar must keep showing real paths, so the
      // proxied URL is used only for <base>; the history entry gets the real
      // path. Cross-origin or unparseable URLs fall back to the proxied form.
      function relayAddressUrl(proxiedUrl) {
        if (!relaySpoofPath) return proxiedUrl;
        try {
          var ru = new URL(fromProxied(proxiedUrl));
          if (ru.origin === new URL(relaySpoofReal).origin) return ru.pathname + ru.search + ru.hash;
        } catch (e) {}
        return proxiedUrl;
      }

      try {
        var origPushState = history.pushState;
        var origReplaceState = history.replaceState;

        history.pushState = function(state, title, url) {
          if (url !== undefined && url !== null) {
            var relayOrigPush = String(url);
            url = toProxied(relayOrigPush);
            if (RELAY_LOG_NAV) relayLogFailure('PUSH', relayOrigPush, 'NAV', '-> ' + url);
            var relayAddrPush = relayAddressUrl(url);
            relayUpdateBaseTag(url);
            url = relayAddrPush;
          }
          return origPushState.call(this, state, title, url);
        };

        history.replaceState = function(state, title, url) {
          if (url !== undefined && url !== null) {
            var relayOrigReplace = String(url);
            url = toProxied(relayOrigReplace);
            if (RELAY_LOG_NAV) relayLogFailure('REPLACE', relayOrigReplace, 'NAV', '-> ' + url);
            var relayAddrReplace = relayAddressUrl(url);
            relayUpdateBaseTag(url);
            url = relayAddrReplace;
          }
          return origReplaceState.call(this, state, title, url);
        };
      } catch (e) {}

      // Navigation guard. Page code that sets location.href / location.assign /
      // location.replace to an ADDRESS ON THE REAL SITE ("go to the canonical
      // domain", "this game must run on crazygames.com", an SDK sending the top
      // window home) leaves the relay, and a page script cannot intercept an
      // assignment to location. The Navigation API (Chromium) can: it fires a
      // cancelable "navigate" event for every navigation of this window, also
      // when another frame (a game's iframe) starts it. A navigation to a
      // different http(s) origin is cancelled and redone through the relay. Two
      // things stop it from fighting a page: a redirect to the very page already
      // open is only cancelled (a redirect loop of a site that dislikes the relay's
      // hostname would otherwise reload forever), and more than four guarded
      // navigations in ten seconds (counted per tab) are cancelled without being
      // redone. Browsers without the API keep the old behaviour. Form posts are
      // left alone (the server rewrites their action).
      try {
        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
          var relayGuardCount = function() {
            var now = Date.now();
            var list = [];
            try { list = JSON.parse(relayNativeSession.getItem('__relay_ng') || '[]'); } catch (x) { list = []; }
            list = list.filter(function(t) { return now - t < 10000; });
            list.push(now);
            try { relayNativeSession.setItem('__relay_ng', JSON.stringify(list)); } catch (x) {}
            return list.length;
          };
          window.navigation.addEventListener('navigate', function(e) {
            try {
              if (!e.cancelable || e.hashChange || e.formData) return;
              if (typeof e.downloadRequest === 'string') return;
              var dest = new URL(e.destination.url);
              if (!/^https?:$/.test(dest.protocol) || dest.origin === location.origin) return;
              // The relay's own other hostname (game frames live on their own
              // origin, see Game frames in Settings) is not an escape.
              if (dest.hostname.split('.').slice(-2).join('.') === location.hostname.split('.').slice(-2).join('.')) return;
              e.preventDefault();
              var samePage = false;
              try { samePage = new URL(relayCurrentRealUrl()).href.split('#')[0] === dest.href.split('#')[0]; } catch (x) {}
              if (samePage || relayGuardCount() > 4) {
                if (RELAY_DEBUG) relayLogFailure('NAVGUARD', dest.href, 'CANCELLED', samePage ? 'redirect to this same page' : 'navigation loop');
                return;
              }
              var target = toProxied(dest.href);
              if (!target || target === dest.href) return;
              if (RELAY_DEBUG) relayLogFailure('NAVGUARD', dest.href, 'REDIRECT', '-> ' + target);
              setTimeout(function() { window.location.href = target; }, 0);
            } catch (x) {}
          });
        }
      } catch (e) {}

      // Back/forward navigation between pushState entries restores the URL
      // without a network request either — keep <base> in sync there too.
      window.addEventListener('popstate', function() {
        if (relaySpoofPath) {
          try {
            relayUpdateBaseTag(proxyOrigin + '/' + new URL(relaySpoofReal).origin +
              location.pathname + location.search);
          } catch (e) {}
          return;
        }
        relayUpdateBaseTag(location.href);
      });

      // Dynamically-created content (React, Vue, or any JS setting
      // href/src directly from already-fetched data) never passes through
      // server-side HTMLRewriter (which only sees the initial HTML) NOR
      // any of the fetch/XHR/WebSocket patches above (no new request
      // happens at render time — the data was already fetched earlier).
      // This is what left DuckDuckGo's actual result links — rendered by
      // React from a separately-fetched payload — completely unrewritten,
      // and it's a general pattern on any JS-heavy site, not DDG-specific.
      // Watching the DOM directly, rather than any particular request or
      // event, is the only way to catch this regardless of framework.
      var RELAY_URL_ATTRS = {
        A: 'href', IMG: 'src', SCRIPT: 'src', LINK: 'href', IFRAME: 'src',
        VIDEO: 'src', AUDIO: 'src', SOURCE: 'src', EMBED: 'src', OBJECT: 'data',
        FORM: 'action'
      };
      var RELAY_URL_SELECTOR =
        'a[href],img[src],script[src],link[href],iframe[src],' +
        'video[src],audio[src],source[src],embed[src],object[data],form[action]';

      function relayRewriteElement(el) {
        try {
          var attr = RELAY_URL_ATTRS[el.tagName];
          if (!attr) return;
          // Native accessors deliberately: the hooked getAttribute returns
          // the UNWRAPPED original, so the already-proxied check below would
          // never match and this would re-rewrite the same element forever,
          // each write retriggering the observer that called us.
          // GET forms are handled by the submit interceptor; only forms that
          // POST (a login, above all) need their action pointed through the relay.
          if (el.tagName === 'FORM' && (relayNativeGetAttr.call(el, 'method') || 'get').toLowerCase() === 'get') return;
          var raw = relayNativeGetAttr.call(el, attr);
          if (!raw || raw.charAt(0) === '#' || /^(javascript|data|blob|mailto|tel):/i.test(raw)) return;
          // Already correctly proxied — no-op. Also what stops this from
          // re-triggering itself forever: writing the rewritten value
          // below is itself an attribute mutation the observer sees, and
          // on that second pass this check is what makes it a no-op.
          if (raw.indexOf(proxyOrigin + '/http') === 0) return;
          var proxied = toProxied(raw);
          if (proxied && proxied !== raw) relayNativeSetAttr.call(el, attr, proxied);
        } catch (e) {}
      }

      function relayScanForUrlElements(node) {
        if (!node || node.nodeType !== 1) return;
        if (RELAY_URL_ATTRS[node.tagName]) relayRewriteElement(node);
        if (node.querySelectorAll) {
          var els = node.querySelectorAll(RELAY_URL_SELECTOR);
          for (var i = 0; i < els.length; i++) relayRewriteElement(els[i]);
        }
      }

      relayScanForUrlElements(document.documentElement);

      // Diagnostic sweep: find any <a href> that's still a raw absolute
      // external URL, not proxied at all — this is the concrete check for
      // whether relayScanForUrlElements/the MutationObserver above are
      // actually catching everything, rather than relying on manual
      // inspection. Runs a few times at increasing delays to also catch
      // content that renders later (lazy-loaded results, infinite scroll).
      function relayScanForStaleLinks() {
        try {
          var anchors = document.querySelectorAll('a[href]');
          var found = [];
          for (var i = 0; i < anchors.length && found.length < 5; i++) {
            // Native accessor, same reason as relayRewriteElement: the hooked
            // getAttribute unwraps proxified URLs back to the real target,
            // which made every correctly-rewritten link read as "stale".
            var href = relayNativeGetAttr.call(anchors[i], 'href');
            if (!/^https?:\\/\\//i.test(href)) continue; // only absolute http(s) hrefs are unambiguous
            if (href.indexOf(proxyOrigin) === 0) continue; // already correctly proxied
            found.push(href);
          }
          for (var j = 0; j < found.length; j++) {
            relayLogFailure('LINK', found[j], 'UNREWRITTEN', 'raw absolute href still in DOM');
          }
        } catch (e) {}
      }
      // Diagnostic only: run it when the browser is idle, never in the middle
      // of the page's own work.
      function relaySweepWhenIdle() {
        if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(relayScanForStaleLinks, { timeout: 3000 });
        else relayScanForStaleLinks();
      }
      // Diagnostics only — the sweep logs UNREWRITTEN links to the panel and
      // can create the panel button on findings, so it must not run (nor
      // cost main-thread time on every page load) for ordinary browsing.
      if (RELAY_DEBUG) {
        setTimeout(relaySweepWhenIdle, 1500);
        setTimeout(relaySweepWhenIdle, 4000);
        setTimeout(relaySweepWhenIdle, 8000);
      }

      var relayObserver = null;
      if (typeof MutationObserver === 'function' && !relayLean) {
        relayObserver = new MutationObserver(function(mutations) {
          var added = [];
          for (var i = 0; i < mutations.length; i++) {
            var addedNodes = mutations[i].addedNodes;
            for (var j = 0; j < addedNodes.length; j++) {
              if (addedNodes[j].nodeType === 1) added.push(addedNodes[j]);
            }
          }
          if (!added.length) return;
          // A node whose ancestor was added in the same batch is covered by
          // scanning that ancestor's subtree; scanning it again would make a
          // large page's parse quadratic.
          var batch = new Set(added);
          for (var k = 0; k < added.length; k++) {
            var covered = false;
            for (var anc = added[k].parentNode; anc; anc = anc.parentNode) {
              if (batch.has(anc)) { covered = true; break; }
            }
            if (!covered) relayScanForUrlElements(added[k]);
          }
        });
        relayObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
      // A game page the list did not know: a canvas and almost no links means the
      // DOM watcher has nothing to repair and only costs frame time.
      if (relayGame && !relayLean) {
        window.addEventListener('load', function() {
          try {
            if (relayObserver && document.querySelector('canvas') && document.querySelectorAll('a[href]').length < 5) {
              relayObserver.disconnect();
            }
          } catch (e) {}
        });
      }

      // Link click interception. Capture phase: must run BEFORE the page's
      // own click-tracking-then-navigate handlers, not after. Search
      // engines commonly intercept result clicks (preventDefault, log a
      // beacon) then navigate via their own location.href assignment
      // shortly after — bubble phase + checking e.defaultPrevented (an
      // earlier approach) saw defaultPrevented=true from that same
      // preventDefault call and backed off, letting their un-proxied
      // navigation through untouched. That's what let every search
      // engine's result clicks escape the proxy.
      //
      // Skip elements that are semantically UI controls (menu/dropdown
      // triggers, tabs) rather than real navigation, using ARIA attributes
      // rather than timing — this preserves GitHub-style menus wrapped in
      // <a> that the page handles itself. role="button" and aria-expanded
      // are deliberately NOT used as skip signals: both are commonly
      // applied to genuine navigating links too, and treating either as a
      // skip let those escape uncontrolled.
      //
      // 'click' and 'auxclick' share this handler — auxclick is what fires
      // for middle-click/open-in-new-tab, a DIFFERENT event from 'click',
      // so that path otherwise used the raw, un-rewritten href with no
      // interception at all.
      function relayHandleLinkClick(e) {
        if (e.defaultPrevented) return;
        // Our own debug UI (toggle button + panel): never intercepted and
        // never logged. The interceptor previously fell through to the
        // NO_LINK diagnostic for the panel's own Copy button, so every
        // panel press logged itself.
        try {
          if (e.target && e.target.closest &&
              (e.target.closest('#__relay_debug_toggle') || e.target.closest('#__relay_debug_panel') || e.target.closest('#__relay_speed_pop'))) {
            return;
          }
        } catch (err) {}
        // e.target is retargeted to the shadow host for clicks originating
        // inside a Shadow DOM boundary (Web Components), so .closest('a')
        // on it can miss the actual link entirely, letting the click fall
        // through to native, unintercepted navigation. composedPath()
        // includes the true originating chain regardless of shadow
        // boundaries; falls back to [e.target] where unsupported.
        var path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
        var link = null;
        for (var i = 0; i < path.length; i++) {
          if (path[i] && path[i].tagName === 'A') { link = path[i]; break; }
        }
        if (!link) {
          // Diagnostic: no <a> anywhere in the click's path at all. If a
          // site's "links" are actually non-anchor clickable elements (a
          // <div> or <span> with its own onClick, common in React UIs),
          // this interceptor can never see them regardless of any
          // href-handling logic — logging what WAS clicked is the only way
          // to confirm that rather than keep guessing blindly.
          // Ordinary form controls (buttons, inputs, textareas, selects)
          // are EXPECTED clickables, not fake links — logging every tap
          // flooded the panel. Skipped. Remaining entries dedupe per
          // element so repeated taps (menus, carousels, scroll regions)
          // log once, not every press.
          if (!RELAY_LOG_NO_LINK) return;
          try {
            var clickedEl = path[0];
            if (clickedEl && clickedEl.nodeType === 1) {
              if (['BUTTON', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'LABEL', 'SUMMARY'].indexOf(clickedEl.tagName) !== -1) return;
              var cls = clickedEl.className;
              var desc = clickedEl.tagName +
                (clickedEl.id ? '#' + clickedEl.id : '') +
                (typeof cls === 'string' && cls ? '.' + cls.trim().split(/\\s+/).join('.') : '');
              if (__relayNoLinkSeen[desc]) return;
              __relayNoLinkSeen[desc] = 1;
              relayLogFailure(e.type.toUpperCase(), desc, 'NO_LINK', 'no <a> found in click path');
            }
          } catch (err) {}
          return;
        }
        // aria-haspopup is a strong, unambiguous signal that this isn't
        // real navigation — it specifically means "opens a menu/dialog".
        var haspopup = link.getAttribute('aria-haspopup');
        var isUiControl = haspopup && haspopup.toLowerCase() !== 'false';
        if (isUiControl) return;
        // Native accessor: the hooked getAttribute returns the unwrapped
        // original, which would defeat the already-proxied check below and
        // make this hijack every click instead of letting correct links
        // navigate natively.
        var raw = relayNativeGetAttr.call(link, 'href');
        if (!raw || raw.charAt(0) === '#' || /^(javascript|mailto|tel):/i.test(raw)) return;
        // Already correctly proxied (the common case — any link server-side
        // rewriting already handled) — do nothing and let native browser
        // behavior take it from here. Intercepting anyway needlessly blocks
        // any other legitimate click handler the site had on this link (via
        // stopImmediatePropagation below), and forcing target="_blank"
        // through window.open() instead of native anchor behavior is
        // exactly the kind of pattern some browsers' popup blockers flag.
        if (raw.indexOf(proxyOrigin + '/http') === 0) return;
        e.preventDefault();
        // Without this, the page's own handler still runs afterward
        // (preventDefault doesn't stop propagation) and its un-proxied
        // location.href assignment would overwrite ours a moment later —
        // same tick, last assignment wins.
        e.stopImmediatePropagation();
        var proxied = toProxied(raw);
        // auxclick (middle-click) always means a new tab, regardless of the
        // link's own target attribute — that's the whole point of the
        // gesture. Plain click respects target="_blank" the same as before.
        if (e.type === 'auxclick' || (link.target && link.target !== '_self')) {
          window.open(proxied, e.type === 'auxclick' ? '_blank' : link.target);
        } else {
          window.location.href = proxied;
        }
      }
      document.addEventListener('click', relayHandleLinkClick, true);
      document.addEventListener('auxclick', relayHandleLinkClick, true);

      // Shared by both the 'submit' event listener below (catches
      // requestSubmit() and genuine user-triggered submissions) and the
      // HTMLFormElement.prototype.submit() patch further down (catches
      // direct .submit() calls, which — per spec — never fire a 'submit'
      // event at all, so the listener alone can't see them).
      function relaySubmitGetForm(form) {
        var target = form.getAttribute('data-proxy-target') || form.action;
        if (!target) return false;
        var method = (form.getAttribute('method') || 'get').toLowerCase();
        if (method !== 'get') return false; // POST left to default handling
        // toProxied/fromProxied round-trip: a JS-created form whose action
        // resolved against our proxied <base> (e.g. "<proxy>/search") is
        // recovered against the REAL site instead of the relay's own origin.
        var urlObj = new URL(fromProxied(toProxied(target)), realBase());
        var params = new URLSearchParams();
        new FormData(form).forEach(function(value, key) {
          if (typeof value === 'string') params.append(key, value);
        });
        urlObj.search = params.toString();
        var relayFormDest = proxyOrigin + '/' + urlObj.href;
        // Respect the form's own target: _blank (and named windows) open a
        // new tab, everything else navigates this one, as the site intended.
        var relayFormTgt = (form.getAttribute('target') || '').toLowerCase();
        if (relayFormTgt && relayFormTgt !== '_self' && relayFormTgt !== '_parent' && relayFormTgt !== '_top') {
          window.open(relayFormDest, relayFormTgt);
        } else {
          window.location.href = relayFormDest;
        }
        return true;
      }

      document.addEventListener('submit', function(e) {
        var form = e.target;
        if (!form || form.tagName !== 'FORM') return;
        if (relaySubmitGetForm(form)) e.preventDefault();
      }, true);

      // form.submit() bypasses the 'submit' event entirely (a documented
      // DOM quirk) — a <textarea>-based search box (which doesn't submit
      // on Enter natively, unlike a single-line <input>) commonly has its
      // own JS call this directly to make Enter work, which is invisible
      // to the listener above no matter what it does.
      try {
        var origFormSubmit = HTMLFormElement.prototype.submit;
        HTMLFormElement.prototype.submit = function() {
          try {
            if (relaySubmitGetForm(this)) return;
          } catch (e) {}
          return origFormSubmit.call(this);
        };
      } catch (e) {}
    })();
  `;
}
