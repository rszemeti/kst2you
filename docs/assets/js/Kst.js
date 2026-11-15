var settings = [];
var debug;
var ws = null;
var connectState;
var connCount = 0;

// Our own proxy (band activity, precise locators). Tried first; the plain
// public proxies are the fallback if it is down.
// localStorage 'kst2you_proxy_url' overrides it, e.g. to test the deployed
// proxy from a local page.
const kst2youProxyUrl = (function () {
  try {
    const override = localStorage.getItem('kst2you_proxy_url');
    if (override) return override;
  } catch (e) {}
  return (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? "ws://localhost:8766"
    : "wss://adsb.kst2you.redpoint.org.uk/kstplus/";
})();

const websocketServerUrls = (function () {
  const publicProxies = [
      "wss://bff.live-bidder.com/kst/",
      "wss://live2.live-bidder.com/kst/"
  ];
  return kst2youProxyUrl ? [kst2youProxyUrl].concat(publicProxies) : publicProxies;
})();

function usingKst2YouProxy() {
  return !!(kst2youProxyUrl && ws && ws.url && ws.url.indexOf(kst2youProxyUrl) === 0);
}

const microwaveBandActivityBands = [
  { id: '1296', label: '23cm' },
  { id: '2320', label: '13cm' },
  { id: '3400', label: '9cm' },
  { id: '5760', label: '6cm' },
  { id: '10368', label: '3cm' },
  { id: '24048', label: '24GHz' },
  { id: '47000', label: '47GHz+' }
];

var lastMsg;
var latestMessageTime = 0;
var lastError;
var rawMsg;

var reader;
var newLocation; // grid square stored for set lat/long
var myLoc;
var preciseMyLoc;
var kstServerLoc;
var myLatLong;
var sessionKey;
var map;
var stationList = {};
var messageLog = {}
var chatPopupCallsign;
var ngList;

var clusterList=[];
var activeCluster;

var chatId;
var userName;
var password;
var remoteSettingsNamespace = null;
var adminAccessEnabled = false;

var userList = [];
var dataTableUsers;
var locAutoReplyKeys = new Set();
var microwavePeerBandActivity = {};

function getClientSoftwareVersion() {
  const releaseTagMeta = document.querySelector('meta[name="kst-release-tag"]');
  const releaseTag = releaseTagMeta?.content?.trim();

  if (releaseTag && releaseTag !== '__KST_RELEASE_TAG__') {
    return 'KST2You ' + releaseTag;
  }

  return 'KST2You dev';
}

const clientSoftwareVersion = getClientSoftwareVersion();
const preciseLocatorStorageKey = 'kst2you_precise_locator';
const preciseLocatorPattern = /^[A-R]{2}\d{2}[A-X]{2}\d{2}$/i;
const locAutoReplyStorageKey = 'kst2you_loc_autoreply';
const remoteSettingsSyncStorageKey = 'kst2you_remote_settings_sync';
const preciseLocatorPromptOffStorageKey = 'kst2you_precise_locator_prompt_off';
const spamCallsStorageKey = 'kst2you_spam_calls';
const hideSpamStorageKey = 'kst2you_hide_spam';

function renderReleaseTag() {
  $('#releaseTagLabel').text(clientSoftwareVersion.replace(/^KST2You\s+/, ''));
}

function normalizePreciseLocator(locator) {
  const normalized = (locator || '').trim().toUpperCase();
  if (!normalized) {
    return '';
  }

  return preciseLocatorPattern.test(normalized) ? normalized : '';
}

function getStoredPreciseLocator() {
  const stored = normalizePreciseLocator(localStorage.getItem(preciseLocatorStorageKey));
  return stored || null;
}

function locatorPrefixesMatch(preciseLocator, kstLocator) {
  if (!preciseLocator || !kstLocator) {
    return false;
  }

  return preciseLocator.substring(0, 6).toUpperCase() === kstLocator.substring(0, 6).toUpperCase();
}

function renderLocationSettings() {
  const storedPreciseLocator = preciseMyLoc || getStoredPreciseLocator() || '';
  const remoteSyncEnabled = isRemoteSettingsSyncEnabled();
  $('#settings-kst-locator').text(kstServerLoc || (myLoc ? myLoc.substring(0, 6) : '—'));
  $('#settings-precise-locator').val(storedPreciseLocator || myLoc || '').removeClass('is-invalid');
  $('#settings-autoresponder-loc').prop('checked', isLocAutoReplyEnabled());
  $('#settings-cq-throttle-mins').val(getCqThrottleMins());
  $('#settings-sync-remote-storage').prop('checked', remoteSyncEnabled);
  $('#settings-remote-data-actions').toggleClass('d-none', !remoteSyncEnabled);
}

function isRemoteSettingsSyncEnabled() {
  return localStorage.getItem(remoteSettingsSyncStorageKey) === 'true';
}

function buildRemoteUserSettingsPayload() {
  return {
    rotatorType: localStorage.getItem('kst2you_rotator_type') || 'auto',
    rotatorPort: localStorage.getItem('kst2you_rotator_port') || '',
    preciseLocator: getStoredPreciseLocator() || '',
    locAutoReply: isLocAutoReplyEnabled()
  };
}

function syncRemoteUserSettings() {
  if (!isRemoteSettingsSyncEnabled() || typeof ContestLog === 'undefined' || !ContestLog.saveUserSetting) {
    return;
  }

  ContestLog.saveUserSetting(buildRemoteUserSettingsPayload());
}

function deriveRemoteSettingsNamespace(callsign, passwordText) {
  const normalizedCallsign = ((callsign || '').trim().toUpperCase()).replace(/[\/\-].*$/, '');
  if (!normalizedCallsign || !passwordText) {
    return Promise.resolve(null);
  }

  const seed = normalizedCallsign + ':' + passwordText;
  if (!window.crypto || !window.crypto.subtle || typeof TextEncoder === 'undefined') {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return Promise.resolve('fnv1a_' + (hash >>> 0).toString(16).padStart(8, '0').toUpperCase());
  }

  return window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)).then(function(buffer) {
    return Array.from(new Uint8Array(buffer)).map(function(byte) {
      return byte.toString(16).padStart(2, '0');
    }).join('');
  });
}

function refreshRemoteSyncNamespace() {
  if (!isRemoteSettingsSyncEnabled() || !userName || !password) {
    remoteSettingsNamespace = null;
    if (typeof ContestLog !== 'undefined' && ContestLog.setRemoteNamespace) {
      ContestLog.setRemoteNamespace(null);
    }
    return Promise.resolve(null);
  }

  return deriveRemoteSettingsNamespace(userName, password).then(function(namespace) {
    remoteSettingsNamespace = namespace;
    if (typeof ContestLog !== 'undefined' && ContestLog.setRemoteNamespace) {
      ContestLog.setRemoteNamespace(namespace);
    }
    return namespace;
  });
}

function setRemoteSettingsSyncEnabled(enabled) {
  localStorage.setItem(remoteSettingsSyncStorageKey, enabled ? 'true' : 'false');
  renderLocationSettings();

  refreshRemoteSyncNamespace().then(function(namespace) {
    if (enabled && namespace) {
      syncRemoteUserSettings();
    }
  });
}

function getLocatorForChatShare() {
  if (chatId == '3' && preciseMyLoc) {
    return preciseMyLoc;
  }

  if (myLoc) {
    return myLoc.substring(0, 6);
  }

  return '';
}

function isLocAutoReplyEnabled() {
  const stored = localStorage.getItem(locAutoReplyStorageKey);
  if (stored === null) {
    return true;
  }

  return stored === 'true';
}

function setLocAutoReplyEnabled(enabled, saveToCloud) {
  localStorage.setItem(locAutoReplyStorageKey, enabled ? 'true' : 'false');
  renderLocationSettings();

  if (saveToCloud && isRemoteSettingsSyncEnabled() && typeof ContestLog !== 'undefined' && ContestLog.saveUserSetting) {
    ContestLog.saveUserSetting({ locAutoReply: !!enabled });
  }
}

// ── Spam ──
// Callsigns marked as spam. Their unaddressed (CQ) messages in the main chat are
// hidden while "Hide spam" is ticked. Anything addressed to us always gets through.
var spamCalls = (function () {
  try {
    var list = JSON.parse(localStorage.getItem(spamCallsStorageKey) || '[]');
    return new Set(Array.isArray(list) ? list : []);
  } catch (e) {
    return new Set();
  }
})();

// Ignore the -2 style session suffix so a reconnecting spammer stays marked
function spamKey(callsign) {
  return String(callsign || '').trim().toUpperCase().replace(/-\d+$/, '');
}

function isSpamCall(callsign) {
  return spamCalls.has(spamKey(callsign));
}

function saveSpamCalls() {
  try { localStorage.setItem(spamCallsStorageKey, JSON.stringify(Array.from(spamCalls))); } catch (e) {}
  renderSpamCount();
}

function setSpamCall(callsign, isSpam) {
  var key = spamKey(callsign);
  if (!key) return;
  if (isSpam) spamCalls.add(key); else spamCalls.delete(key);
  saveSpamCalls();
  markSpamUserRows();
  if (chatPopupCallsign && spamKey(chatPopupCallsign) === key) renderChatPopupSpamButton(chatPopupCallsign);
  $('#chatLog > tr').each(function(i, tr) {
    var $tr = $(tr);
    if (spamKey($tr.data('fromCall')) === key) {
      updateChatRowSpamButton($tr);
      applyChatRowVisibility($tr);
    }
  });
}

// Faint red background in the user list for stations marked as spam
function markSpamUserRows() {
  if (!dataTableUsers) return;
  dataTableUsers.rows().every(function() {
    var data = this.data();
    if (data) $(this.node()).toggleClass('user-spam', isSpamCall(data.callsign));
  });
}

function renderChatPopupSpamButton(callsign) {
  var spam = isSpamCall(callsign);
  $('#chatPopupSpamButton')
    .text(spam ? I18n.t('chatPopup.unmarkSpam') : I18n.t('chatPopup.markSpam'))
    .toggleClass('btn-danger', spam)
    .toggleClass('btn-outline-danger', !spam)
    .off('click').on('click', function(e) {
      e.stopPropagation();
      setSpamCall(callsign, !isSpamCall(callsign));
    });
}

function isHideSpamEnabled() {
  try { return localStorage.getItem(hideSpamStorageKey) !== 'false'; } catch (e) { return true; }
}

function renderSpamCount() {
  var n = spamCalls.size;
  $('#spamCount').text(n ? I18n.t('chat.spamCount', { count: n }) : '');
}

function isChatRowUnaddressed($tr) {
  return String($tr.data('toCall')) === '0';
}

function isChatRowSpam($tr) {
  return isChatRowUnaddressed($tr) && $tr.data('fromCall') !== userName && isSpamCall($tr.data('fromCall'));
}

function chatSpamButtonHtml(callsign) {
  var spam = isSpamCall(callsign);
  var title = spam ? I18n.h('chat.unmarkSpam', { call: callsign }) : I18n.h('chat.markSpam', { call: callsign });
  return '<button type="button" class="btn btn-link btn-sm p-0 chat-spam-btn" data-spam="' + (spam ? '1' : '0') + '"' +
    ' title="' + title + '" aria-label="' + title + '">' +
    '<i class="bi ' + (spam ? 'bi-arrow-counterclockwise' : 'bi-slash-circle') + '"></i></button>';
}

function updateChatRowSpamButton($tr) {
  if (!isChatRowUnaddressed($tr) || $tr.data('fromCall') === userName) return;
  $tr.find('td.chat-spam-col').html(chatSpamButtonHtml($tr.data('fromCall')));
}

// ── CQ throttle ──
// Each station gets one unaddressed message per rolling hour; repeats within the
// hour of the last one shown are hidden along with spam ("Hide spam" unticked
// shows them dimmed). Rows are tracked per station so history replayed in any
// order is still judged oldest-first.
var cqThrottleStorageKey = 'kst2you_cq_throttle_mins';
var CQ_THROTTLE_DEFAULT_MINS = 60;
var cqRowsByStation = {};

// Minutes; 0 turns the throttle off
function getCqThrottleMins() {
  var stored = null;
  try { stored = localStorage.getItem(cqThrottleStorageKey); } catch (e) {}
  var mins = parseInt(stored, 10);
  return (stored === null || isNaN(mins) || mins < 0) ? CQ_THROTTLE_DEFAULT_MINS : mins;
}

function setCqThrottleMins(mins) {
  try { localStorage.setItem(cqThrottleStorageKey, String(mins)); } catch (e) {}
  Object.keys(cqRowsByStation).forEach(function (key) { recomputeCqThrottle(key, null); });
}

// skipTr: the row being added, whose visibility the caller applies itself
function recomputeCqThrottle(key, skipTr) {
  // Rows dropped when the chat log was emptied fall out here
  var rows = (cqRowsByStation[key] || []).filter(function (r) { return r.tr.isConnected; });
  cqRowsByStation[key] = rows;
  var windowSecs = getCqThrottleMins() * 60;

  var lastShown = -Infinity;
  rows.forEach(function (r) {
    var throttled = r.ts - lastShown < windowSecs;
    if (!throttled) lastShown = r.ts;
    var $r = $(r.tr);
    if ($r.data('cqThrottled') !== throttled) {
      $r.data('cqThrottled', throttled);
      if (r.tr !== skipTr) applyChatRowVisibility($r);
    }
  });
}

function trackCqThrottle($tr, timeSecs) {
  if (!isChatRowUnaddressed($tr) || $tr.data('fromCall') === userName) return;
  var key = spamKey($tr.data('fromCall'));
  var rows = cqRowsByStation[key] || (cqRowsByStation[key] = []);
  rows.push({ ts: timeSecs, tr: $tr[0] });
  rows.sort(function (a, b) { return a.ts - b.ts; });
  recomputeCqThrottle(key, $tr[0]);
}

function isChatRowThrottled($tr) {
  return !!$tr.data('cqThrottled');
}

// One place that decides whether a chat row is shown, combining every filter
function isChatRowVisible($tr) {
  if ($tr.data('toCall') === userName) return true;
  if (isHideSpamEnabled() && isChatRowSpam($tr)) return false;
  var uname = (userName || '').toLowerCase();
  var mentionsMe = !!uname && $tr.text().toLowerCase().includes(uname);
  if (isHideSpamEnabled() && !mentionsMe && isChatRowThrottled($tr)) return false;
  if ($('#aboutMe').prop('checked') && !mentionsMe) return false;
  if (mentionsMe) return true;
  var distance = $tr.data('distance');
  return !(typeof distance !== 'undefined' && distance > $('#maxDistance').val());
}

function applyChatRowVisibility($tr) {
  $tr.toggleClass('chat-spam', isChatRowSpam($tr));
  $tr.toggleClass('chat-throttled', isChatRowThrottled($tr) && !isChatRowSpam($tr));
  $tr.toggle(isChatRowVisible($tr));
}

function applyChatFilters() {
  $('#chatLog > tr').each(function(i, tr) {
    applyChatRowVisibility($(tr));
  });
}

function getChatPeerLocator(callsign) {
  const station = stationList[callsign];
  if (station && station.locator) {
    return station.locator;
  }

  if (typeof ChatInbox !== 'undefined' && ChatInbox.getMeta) {
    const meta = ChatInbox.getMeta(callsign);
    if (meta && meta.locator) {
      return meta.locator;
    }
  }

  return '';
}

function reciprocalBearing(degrees) {
  return (degrees + 180) % 360;
}

function bearingToCompass(degrees) {
  const points = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return points[Math.round((((degrees % 360) + 360) % 360) / 45) % points.length];
}

function buildLocatorReply(callsign) {
  const locator = getLocatorForChatShare();
  if (!callsign || !locator) {
    return '';
  }

  const peerLocator = getChatPeerLocator(callsign);
  if (!peerLocator || !myLatLong || typeof gridSquareToLatLon !== 'function') {
    return 'loc: ' + locator;
  }

  try {
    const peerLatLong = gridSquareToLatLon(peerLocator);
    const headingToPeer = bearing(myLatLong[0], myLatLong[1], peerLatLong[0], peerLatLong[1]);
    const beamForMe = reciprocalBearing(headingToPeer);
    const distanceKm = distVincenty(myLatLong[0], myLatLong[1], peerLatLong[0], peerLatLong[1]) / 1000;

    return 'loc: ' + locator +
      '  beam: ' + beamForMe.toFixed(1) + ' degrees (' + bearingToCompass(beamForMe) + ') for me, ' +
      Math.round(distanceKm) + ' km';
  } catch (error) {
    return 'loc: ' + locator;
  }
}

const locatorSendDebounceMs = 10000;
const lastLocatorSentAt = {};

// Messages sent without a human pressing a button must start with "*a*" so
// other clients can recognise (and filter) automated traffic.
const automatedMessagePrefix = '*a* ';

function sendLocatorToCallsign(callsign, isAutomated) {
  const locatorReply = buildLocatorReply(callsign);
  if (!callsign || !locatorReply) {
    return false;
  }

  // Double clicks / key bounce on "Send Loc" must not repeat the message.
  const now = Date.now();
  if (now - (lastLocatorSentAt[callsign] || 0) < locatorSendDebounceMs) {
    console.log('Ignoring repeated locator send to ' + callsign);
    return true;
  }
  lastLocatorSentAt[callsign] = now;

  const text = (isAutomated ? automatedMessagePrefix : '') + locatorReply;
  sendMsg('MSG|' + chatId + '|0|/CQ ' + callsign + ' ' + text + '|0|');
  return true;
}

function isLocatorRequest(text) {
  return /^\s*\??\s*(loc|locator)\s*\??\s*$/i.test(text || '');
}

function maybeAutoReplyWithLocator(message, isLive) {
  if (!isLive || !message.isDirectTo(userName) || message.from === userName) {
    return;
  }

  if (!isLocAutoReplyEnabled() || !isLocatorRequest(message.text)) {
    return;
  }

  const replyKey = [message.from, message.timestamp, (message.text || '').trim().toLowerCase()].join('|');
  if (locAutoReplyKeys.has(replyKey)) {
    return;
  }

  if (sendLocatorToCallsign(message.from, true)) {
    locAutoReplyKeys.add(replyKey);
  }
}

function setStoredPreciseLocator(locator, saveToCloud) {
  const normalized = normalizePreciseLocator(locator);

  if (normalized) {
    localStorage.setItem(preciseLocatorStorageKey, normalized);
  } else {
    localStorage.removeItem(preciseLocatorStorageKey);
  }

  preciseMyLoc = normalized || null;
  renderLocationSettings();

  if (saveToCloud && isRemoteSettingsSyncEnabled() && typeof ContestLog !== 'undefined' && ContestLog.saveUserSetting) {
    ContestLog.saveUserSetting({ preciseLocator: normalized });
  }
}

function clearStoredPreciseLocator(saveToCloud) {
  setStoredPreciseLocator('', saveToCloud);
}

function applyStoredPreciseLocator() {
  const storedPreciseLocator = getStoredPreciseLocator();

  if (!storedPreciseLocator) {
    preciseMyLoc = null;
    renderLocationSettings();
    return false;
  }

  preciseMyLoc = storedPreciseLocator;

  if (kstServerLoc && !locatorPrefixesMatch(storedPreciseLocator, kstServerLoc)) {
    clearStoredPreciseLocator(true);
    if (kstServerLoc) {
      setMyLocator(kstServerLoc);
    }
    return false;
  }

  setMyLocator(storedPreciseLocator);
  return true;
}

window._applyStoredPreciseLocator = applyStoredPreciseLocator;

function setAdminAccessEnabled(enabled) {
  adminAccessEnabled = !!enabled;
  $('#adminTab').toggle(adminAccessEnabled);

  if (!adminAccessEnabled) {
    var adminTabLink = document.querySelector('#adminTab a');
    if (adminTabLink && adminTabLink.classList.contains('active')) {
      var aboutTabLink = document.querySelector('#aboutTab a');
      if (aboutTabLink && window.bootstrap && window.bootstrap.Tab) {
        window.bootstrap.Tab.getOrCreateInstance(aboutTabLink).show();
      }
    }
  }
}

window.setAdminAccessEnabled = setAdminAccessEnabled;


const locTest = RegExp('\w{6}');

var currentInfoWindow = null;

const chatGroups = [
    {id: '10', name: 'kHz (2000 m - 630 m)', min: 0, max: "1", defaultDistance: 20000},
    {id: "4", name: 'low band (160 m - 40 m)', min: 1, max: "8", defaultDistance: 20000},
    {id: '12', name: '28 MHz chat', min: 27, max: 29, defaultDistance: 20000},
    {id: '11', name: 'WARC (30 m, 17 m, 12 m)', min: 5, max: 30, defaultDistance: 20000},
    {id: "13", name: '40MHz (8m)', min: 40, max: 41, defaultDistance: 2000},
    {id: "1", name: '50-70MHz', min: 50, max: 70, defaultDistance: 2000},
    {id: "7", name: '50 MHz IARU R2', min: 50, max: 52, defaultDistance: 2000},
    {id: "6", name: '50 MHz IARU R3', min: 50, max: 54, defaultDistance: 2000},
    {id: "2", name: '144-432 MHz', min: 144, max: 432, defaultDistance: 2000},
    {id: "8", name: '144 & 432 MHz IARU R2', min: 144, max: 438, defaultDistance: 1000},
    {id: "9", name: '144 & 432 MHz IARU R3', min: 144, max: 438, defaultDistance: 1000},
    {id: "3", name: 'Microwave', min: 1296, max: 300000, defaultDistance: 1000},
    {id: "5", name: 'EME/JT65', min: 1, max: 7, defaultDistance: 25000},
];

function getBandDataById(chatId) {
    chatIdString = chatId.toString();
    return chatGroups.find(band => band.id == chatIdString);
}

class Station {

  constructor(msg, myLatLong) {
    var userData = msg.split("|");
    if (userData.length != 7) {
      this._ok = false;
      return;
    }
    this._callsign = userData[2];
    this._name = userData[3];
    this._locator = userData[4];
    this._state = userData[5];
    this._ok = true;
    this._isAway = ((0x01 & this._state) == 0x01);

    this._ok = this.computePosition(myLatLong);
  }

  computePosition(myLatLong) {
    try {
      this.latLong = gridSquareToLatLon(this.locator);
      this._distance = distVincenty(myLatLong[0], myLatLong[1], this.latLong[0], this.latLong[1]) / 1000;
      this._bearing = bearing(myLatLong[0], myLatLong[1], this.latLong[0], this.latLong[1]);
      return true;
    } catch (e) {
      console.log("Distance error: " + this.locator + ' for ' + this.callsign);
      this.latLong = [0, 0];
      this._distance = '???';
      return false;
    }
  }

  // LOC|time|callsign|locator| - station has moved; returns false if the new locator is unusable
  setLocator(locator, myLatLong) {
    var oldLocator = this._locator;
    var oldLatLong = this.latLong;
    var oldDistance = this._distance;
    var oldBearing = this._bearing;
    this._locator = locator;
    if (!this.computePosition(myLatLong)) {
      this._locator = oldLocator;
      this.latLong = oldLatLong;
      this._distance = oldDistance;
      this._bearing = oldBearing;
      return false;
    }
    return true;
  }

  get decoratedCallsign() {
    if (this.isAway()) {
      return "(" + this._callsign + ")";
    } else {
      return this._callsign;
    }
  }

  get distance() {
    return this._distance;
  }
  get bearing() {
    return this._bearing;
  }

  isAway() {
    return this._isAway;
  }

  setAway() {
    this._isAway = true;
    if (this.marker) {
      this.marker.setIcon('https://maps.google.com/mapfiles/ms/icons/red-dot.png');
      this.marker.setTitle(this.decoratedCallsign);
    }
  }

  setBack() {
    this._isAway = false;
    if (this.marker) {
      this.marker.setIcon('https://maps.google.com/mapfiles/ms/icons/green-dot.png');
      this.marker.setTitle(this.decoratedCallsign);
    }
  }

  get callsign() {
    return this._callsign;
  }

  get decoratedCallsign() {
    if (this.isAway()) {
      return "(" + this._callsign + ")";
    } else {
      return this._callsign;
    }
  }
  get locator() {
    return this._locator;
  }
  get name() {
    return this._name;
  }
  get lat() {
    return this.latLong[0];
  }
  get long() {
    return this.latLong[1];
  }
    
  set marker(m) {
    this._marker = m;
  }
  get marker() {
    return this._marker;
  }
  get isOK() {
    return this._ok;
  }
  get distb() {
    return parseInt(this._distance).toLocaleString() + 'km / ' + parseInt(this._bearing) + '°';
  }

}

// The KST server sends chat text HTML-escaped (e.g. j&#39;ai); decode it to plain
// text here, since everything that displays it escapes it again.
// A <textarea> parses its content as text only, so nothing in it can execute.
var _entityDecoder = document.createElement('textarea');
function decodeHtmlEntities(text) {
  if (text == null || String(text).indexOf('&') === -1) return text;
  _entityDecoder.innerHTML = text;
  return _entityDecoder.value;
}

// CH|3|1696934988|SERVER|message|G1YFG|Your name is now "Robin 3cm".|0|
class Message {
  constructor(msgString) {
    var msg = msgString.split("|");
    this._timestamp = msg[2];
    this._from = msg[3];
    this._status = msg[5];
    this._text = decodeHtmlEntities(msg[6]);
    this._rawTo = msg[7];
    this._to = this._rawTo;
    if(this._to==0){
        var poss = this._text.split(' ')[0].toUpperCase();
        poss=poss.replace(/^[\[\(]|[\]\)]$/g, '');
        if(poss.includes(userName)){
            this._to=userName;
        }else if(typeof stationList[poss] != 'undefined'){
            this._to=poss;
        }
    }
  }

  get status() {
    return this._status.toUpperCase();
  }

  get from() {
    return this._from.toUpperCase();
  }

  get to() {
    return this._to.toUpperCase();
  }

  get rawTo() {
    return (this._rawTo || '').toUpperCase();
  }

  isDirectTo(callsign) {
    return this.rawTo !== '0' && this.rawTo === (callsign || '').toUpperCase();
  }

  // Unix seconds. The protocol doc gives CH frames a YYYYMMDDhhmmss date instead — convert those.
  get timestamp() {
    var t = String(this._timestamp || '').trim();
    var m = t.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (m) return Math.floor(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000);
    return parseInt(t);
  }

  get text() {
    return this._text;
  }

  get date() {
    if (typeof this._date == 'undefined') {
      var date = new Date(this.timestamp * 1000);
      var hours = date.getHours().toString().padStart(2, '0');
      var minutes = date.getMinutes().toString().padStart(2, '0');
      var seconds = date.getSeconds().toString().padStart(2, '0');
      this._date = hours + ':' + minutes + ':' + seconds;
    }
    return this._date;
  }
}


let urlId = 0;
let retryCount = 0;
let reconnectTimer = null;
const maxRetriesPerServer = 5;   // number of retries per server
const maxRetriesKst2YouProxy = 1; // fall back to the public proxies quickly
const websocketRetryDelay = 1000; // delay between retries in ms
const websocketConnectTimeout = 5000; // give up on a server that doesn't answer


function websocketInit(urls) {
    function connect() {
    if (connectState === 'logOff' || connectState === 'loginFailed') return;
        if (ws && typeof ws.close === 'function') {
            try {
                ws.onclose = null;
                ws.onerror = null;
                ws.close();
            } catch (e) {
                console.warn('Error closing old WebSocket:', e);
            }
        }

        const url = urls[urlId];
        const connectStartedAt = Date.now();
        console.log(protocolLogTimestamp() + ' Connecting to: ' + url);

        ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";

        // An unreachable host can leave the socket CONNECTING for a minute or
        // more; closing it fires onclose, which moves on to the next attempt.
        const socket = ws;
        const connectTimer = setTimeout(function () {
            if (socket === ws && socket.readyState === WebSocket.CONNECTING) {
                console.warn('Connect timeout after ' + websocketConnectTimeout + 'ms: ' + url);
                socket.close();
            }
        }, websocketConnectTimeout);

        ws.onmessage = function (msg) {
            if (msg.data instanceof ArrayBuffer) {
                const text = new TextDecoder("utf-8").decode(msg.data);
                procMsgs(text);
          } else if (typeof msg.data === 'string') {
            procMsgs(msg.data);
            } else {
                alert(msg.data);
            }
        };

        ws.onopen = function () {
            clearTimeout(connectTimer);
            console.log(protocolLogTimestamp() + ' WebSocket connected after ' + (Date.now() - connectStartedAt) + 'ms.');
            $('#connState').text(I18n.t('conn.connected'));
          sendMsg("LOGINC|" + userName + "|" + password + "|" + chatId + "|" + clientSoftwareVersion + "|20|20|1|" + latestMessageTime + "|" + latestMessageTime + "|");
            connectState = 'connected';

            // 🟢 Successful connect -> reset retry count
            retryCount = 0;

            if (typeof DXLogBridge !== 'undefined') {
              DXLogBridge.start();
            }
        };

        ws.onclose = function () {
          if (connectState === 'logOff' || connectState === 'loginFailed') {
                $('#connState').text(I18n.t('conn.closed'));
                $("#loginModal").modal();
            } else {
                console.warn('WebSocket closed. Attempting reconnect...');
                attemptNextServer();
            }
        };

        ws.onerror = function (evt) {
            lastError = evt;
            procWsError(evt);
            console.error('WebSocket error:', evt);
        };
    }

    function attemptNextServer() {
        if (connectState === 'logOff' || connectState === 'loginFailed') return;
        if (reconnectTimer) return;
        const maxRetries = urls[urlId] === kst2youProxyUrl ? maxRetriesKst2YouProxy : maxRetriesPerServer;
        if (retryCount < maxRetries) {
            retryCount++;
            console.warn(`Retry ${retryCount}/${maxRetries} on ${urls[urlId]}`);
          reconnectTimer = setTimeout(function () {
            reconnectTimer = null;
            connect();
          }, websocketRetryDelay); // Retry after a delay
        } else {
            retryCount = 0;
            urlId++;
            if (urlId < urls.length) {
                console.warn(`Switching to next URL: ${urls[urlId]}`);
            reconnectTimer = setTimeout(function () {
              reconnectTimer = null;
              connect();
            }, 500); // short delay to try next server
            } else {
                console.error("Unable to connect to any servers.");

                if (ws) {
                    try {
                        ws.onclose = null;
                        ws.onerror = null;
                        ws.close();
                    } catch (e) {
                        console.warn('Error cleaning up WebSocket:', e);
                    }
                    ws = null;
                }

                connectState = 'logOff';
                urlId = 0;

                $('#loginError').show();
                $("#loginModal").modal('show');
                $('#loginErrorMessage').text(I18n.t('conn.noProxy'));
                alert(I18n.t('conn.noProxy'));
            }
        }
    }

    connect();
}

function reconnect() {
    if (connectState !== 'reconnecting') {
        connectState = 'reconnecting';
        $('#connState').text(I18n.t('conn.reconnecting'));
        setTimeout(function () {
            connCount++;
            console.warn('Attempting to reconnect at ' + new Date());

            urlId = 0;  // Always restart at server 0
            retryCount = 0; // Also reset retry count

            if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
                console.log('Closing existing WebSocket before reconnecting.');
                try {
                    ws.close();
                } catch (e) {
                    console.warn('Error force closing WebSocket:', e);
                }
                ws = null;
            }

            websocketInit(websocketServerUrls);
        }, 5000); // Retry after 5 seconds
    }
}

function doLogin() {
    chatId = $('#chatId').val();
  if (typeof updateRainAvailability === 'function') updateRainAvailability();
    userName = $('#userInput').val().toUpperCase();
    password = $('#passInput').val();
    messageLog = {};  // per chat room — ChatInbox.init reloads this room's saved history
    if (typeof ChatInbox   !== 'undefined') ChatInbox.init(userName, chatId);

    if ($('#rememberMe').is(':checked')) {
        var cookieData = {
            user: userName,
            pass: password,
            chatId: chatId,
        };
        setCookie("kst2youUserDetails", JSON.stringify(cookieData), 90);
    } else {
        eraseCookie("kst2youUserDetails");
    }

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        console.log('Closing existing WebSocket before login.');
        try {
            ws.close();
        } catch (e) {
            console.warn('Error closing WebSocket on login attempt:', e);
        }
        ws = null;
    }

    connectState = 'login';
    connCount = 0;
    urlId = 0;       // Reset to start at server 0
    retryCount = 0;  // Reset retry count
    websocketInit(websocketServerUrls);
}
function procWsError(evt) {
    console.warn("Error connecting to " + evt.target.url);
}


let incompleteMessage = '';

function procMsgs(msgs) {
  let combinedMsgs = incompleteMessage + msgs;
  incompleteMessage = '';
  let list = combinedMsgs.split(/\r\n/);

  if (list.length > 0 && !list[list.length - 1].endsWith('\r\n')) {
    incompleteMessage = list.pop();
  }

  if (Array.isArray(list)) {
    list.forEach(function(value, index, array) {
      procMsg(value);
    });
  }
}

function protocolLogTimestamp() {
  return new Date().toLocaleTimeString('en-GB', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
}

function procMsg(msg) {
  if (handleKst2YouProxyMessage(msg)) {
    return;
  }
  var logEntry = protocolLogTimestamp() + " < " + msg;
  console.log(logEntry);
  $('#debugWindow').append(logEntry + "\n<br/>")
  if (msg === 'CK|') {
    sendMsg('');
    return;
  }
  if (msg.startsWith("Java login")) {

  } else if (msg.startsWith("LOGSTAT|100")) {
    procLogin(msg);
  } else if (msg.startsWith("LOGSTAT|1")) {
    procLoginError(msg);
  } else if (msg.startsWith("UA0") || msg.startsWith("UM3") || msg.startsWith("UA5")) {
    procUser(msg);
  } else if (msg.startsWith("US4") || msg.startsWith("US6")) {
    procUserStatus(msg);
  } else if (msg.startsWith("UE")) {
    filterChatByDistance();
  } else if (msg.startsWith("UA5")) {
    procUser(msg);
  } else if (msg.startsWith("UR6")) {
    removeUser(msg);
  } else if (msg.startsWith("LOC|")) {
    procLocation(msg);
  } else if (msg.startsWith("CR")) {
    procChatMessage(msg, false);
  } else if (msg.startsWith("CH")) {
    procChatMessage(msg, true);
  }
}

function handleKst2YouProxyMessage(msg) {
  if (!msg || msg.charAt(0) !== '{') return false;
  var payload;
  try {
    payload = JSON.parse(msg);
  } catch (e) {
    return false;
  }
  if (!payload || !payload.kst2you) return false;

  if (payload.kst2you === 'bandActivity') {
    updatePeerBandActivity(userName, payload.bands || {});
    showBandActivityModal(payload.bands || {});
    return true;
  }

  if (payload.kst2you === 'bandActivityPeer') {
    updatePeerBandActivity(payload.callsign, payload.bands || {});
    return true;
  }

  return false;
}

function normalizeBandActivityMap(bands) {
  var normalized = {};
  microwaveBandActivityBands.forEach(function(band) {
    normalized[band.id] = !!(bands && bands[band.id]);
  });
  return normalized;
}

function getBandActivitySummaryText(callsign) {
  if (chatId != '3') return '';
  var key = (callsign || '').toUpperCase();
  var bands = microwavePeerBandActivity[key];
  if (!bands) return '';

  var labels = microwaveBandActivityBands
    .filter(function(band) { return !!bands[band.id]; })
    .map(function(band) { return band.label; });

  return labels.length ? labels.join('/') : '';
}

function buildPeerBandActivityBadgeHtml(callsign) {
  var summary = getBandActivitySummaryText(callsign);
  if (!summary) return '';
  return '<span class="badge text-bg-info ms-1" title="' + I18n.h('users.bandActivityTitle') + '">' + escapeChatHtml(summary) + '</span>';
}

function renderLocatorCell(locator, callsign) {
  var safeLocator = escapeChatHtml(locator || '');
  var badge = buildPeerBandActivityBadgeHtml(callsign);
  return safeLocator + (badge ? ' ' + badge : '');
}

function refreshOpenChatPopupLocator(callsign) {
  if (!chatPopupCallsign || !callsign || chatPopupCallsign !== callsign) return;
  var baseLocator = '';
  if (stationList[callsign] && stationList[callsign].locator) {
    baseLocator = stationList[callsign].locator;
  } else if (typeof ChatInbox !== 'undefined' && ChatInbox.getMeta) {
    var meta = ChatInbox.getMeta(callsign);
    baseLocator = meta && meta.locator ? meta.locator : '';
  }
  $('#chatPopupLocator').html(renderLocatorCell(baseLocator, callsign)).css('color', '');
}

function updatePeerBandActivity(callsign, bands) {
  var key = (callsign || '').toUpperCase();
  if (!key) return;
  microwavePeerBandActivity[key] = normalizeBandActivityMap(bands || {});

  if (dataTableUsers) {
    dataTableUsers.rows().invalidate('data').draw(false);
  }
  window.contestRefreshMapMarkers();

  refreshOpenChatPopupLocator(key);
}

function myActiveBandActivity() {
  return microwavePeerBandActivity[(userName || '').toUpperCase()] || null;
}

// Users without a recorded badge always show; badged users must overlap my own active bands.
function bandActivityMatchesMine(callsign) {
  if (chatId != '3' || !$('#onlyMatchingBandActivity').is(':checked')) return true;

  var key = (callsign || '').toUpperCase();
  if (key === (userName || '').toUpperCase()) return true;

  var peerBands = microwavePeerBandActivity[key];
  if (!peerBands) return true;

  var myBands = myActiveBandActivity();
  if (!myBands) return false;

  return microwaveBandActivityBands.some(function(band) {
    return peerBands[band.id] && myBands[band.id];
  });
}

$.fn.dataTable.ext.search.push(function(settings, searchData, index, rowData) {
  if (!dataTableUsers || settings.nTable !== dataTableUsers.table().node()) return true;
  return bandActivityMatchesMine(rowData.callsign);
});

function showBandActivityModal(bands) {
  if (chatId != '3') return;
  var html = microwaveBandActivityBands.map(function(band) {
    var checked = bands[band.id] ? ' checked' : '';
    return '<div class="form-check form-switch mb-2">' +
      '<input class="form-check-input band-activity-toggle" type="checkbox" role="switch" id="bandActivity-' + band.id + '" data-band="' + band.id + '"' + checked + '>' +
      '<label class="form-check-label" for="bandActivity-' + band.id + '">' + band.label + ' · ' + band.id + ' MHz</label>' +
      '</div>';
  }).join('');
  $('#bandActivityToggles').html(html);
  $('#bandActivityModal').modal('show');
}

// Once per session, after the band dialog: nudge microwave users with only a 6 digit locator
var preciseLocatorPromptShown = false;

function maybePromptForPreciseLocator() {
  if (chatId != '3' || preciseMyLoc || preciseLocatorPromptShown) return;
  try { if (localStorage.getItem(preciseLocatorPromptOffStorageKey) === 'true') return; } catch (e) {}
  preciseLocatorPromptShown = true;
  $('#preciseLocatorPromptLoc').text(kstServerLoc || (myLoc ? myLoc.substring(0, 6) : ''));
  $('#preciseLocatorPromptDontShow').prop('checked', false);
  $('#preciseLocatorPromptModal').modal('show');
}

function saveBandActivity() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !usingKst2YouProxy()) return;
  var bands = {};
  $('.band-activity-toggle').each(function() {
    bands[$(this).data('band')] = this.checked;
  });
  updatePeerBandActivity(userName, bands);
  ws.send(JSON.stringify({ kst2you: 'bandActivityUpdate', bands: bands }) + '\r\n');
  $('#bandActivityModal').modal('hide');
}

function decorate(callsign){
    if(callsign === '0'){
        return "<span style='border: ;background: red;padding: 5px;color: aliceblue;'>CQ</span>";
    }
    var stn = stationList[callsign];
    if(typeof stn !== 'undefined'){
        return stn.decoratedCallsign;
    }
    return "["+callsign+"]";
}

function escapeChatHtml(text) {
  return $('<div>').text(text == null ? '' : String(text)).html();
}

function renderChatMessageHtml(text) {
  var source = text == null ? '' : String(text);
  var urlRegex = /(^|[\s(\[])((?:https?:\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,})(?:[^\s<]*)?)/gi;

  return escapeChatHtml(source).replace(urlRegex, function(match, prefix, urlText) {
    var cleanUrl = urlText.replace(/[),.!?:;]+$/, '');
    var trailing = urlText.slice(cleanUrl.length);
    var href = cleanUrl;

    if (!/^https?:\/\//i.test(href)) {
      href = 'https://' + href;
    }

    return prefix + '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + cleanUrl + '</a>' + trailing;
  });
}

//CR|3|1592759981|SP4MPB|Marek 23/13/3|0| jestes ?|SP6GWB|
//CH|3|1592770412|G1YFG |Robin 23cm   |0| test     |0|
// Seconds; messageLog holds both KST messages (timestamp, s) and ChatInbox entries (ts, s or ms)
function _msgTimeSecs(m) {
  var t = (typeof m.timestamp !== 'undefined') ? m.timestamp : m.ts;
  t = Number(t) || 0;
  return t > 9999999999 ? Math.floor(t / 1000) : t;
}

// Only history (CR) replayed after a login/reconnect is checked — live messages are always new.
// The replayed copy may not carry exactly the same timestamp as the live one, so allow some slack.
var DUPLICATE_MSG_WINDOW_SECS = 5;

function _isDuplicateMsg(log, message) {
  var from = message.from;
  var text = (message.text || '').trim();
  var t = _msgTimeSecs(message);
  for (var i = log.length - 1; i >= 0; i--) {
    if (log[i].from === from && (log[i].text || '').trim() === text &&
        Math.abs(_msgTimeSecs(log[i]) - t) <= DUPLICATE_MSG_WINDOW_SECS) return true;
  }
  return false;
}
function procChatMessage(msg, isLive) {
  var message = new Message(msg);
  if (message.from.includes('SERVER')) {
    if (message.status == userName) {
      console.log("TO me: " + message.text);
      if (message.text.includes("Your name is now")) {
        $('#setNameAlert').hide();
        $('#setNameModal').modal('hide');
      }else if (message.text.includes("Invalid first name")) {
        $('#setNameAlert').show();
        $('#setNameAlertText').html('<strong>' + I18n.h('setName.warning') + '</strong> ' + I18n.h('setName.invalid'));
      }else if (message.text.includes("Available DX clusters")) {
        const regex = /Available DX clusters: (.+?)\./;
        const match = message.text.match(regex);
        if (match && match[1]) {
            clusterList = match[1].split(',').map(cluster => cluster.trim());
        } else {
          console.error('No DX clusters found in the text.');
        }
      }
    }
    return;
  }

  if (message.timestamp > latestMessageTime) {
    latestMessageTime = message.timestamp;
  }

  maybeAutoReplyWithLocator(message, isLive);

  var stn = stationList[message.from];

  var mf = message.from;
  if(mf.includes(userName)){
      mf = message.to;
  }
  var mt = message.to;
  if(mt.includes(userName)){
      mt = message.from;
  }
    
  var row = $("<tr>" +
    "<td>" + message.date + "</td>" +
    '<td class="from" onclick="chatPopup(\'' + mf + '\')" >' + decorate(message.from) + "</td>" +
    '<td class="to" onclick="chatPopup(\'' + mt + '\')"  >' + decorate(message.to) + "</td>" +
    "<td>" + renderChatMessageHtml(message.text) + "</td>" +
    '<td class="chat-spam-col"></td>' +
    "</tr>");

  row.data('fromCall', message.from);
  row.data('toCall', message.to);
  updateChatRowSpamButton(row);
    
  if (isLive) {
    $('#chatLog').prepend(row);
  } else {
    $('#chatLog').append(row);
  }

  if (typeof stn !== 'undefined') {
    row.data('station', stn);
    row.data('distance', stn.distance);
  }
  trackCqThrottle(row, _msgTimeSecs(message));
  applyChatRowVisibility(row);

  // messages for me
  if (message.to == userName) {
    row.addClass('table-danger');
    if (typeof messageLog[message.from] == 'undefined') {
      messageLog[message.from] = [];
    }
    if (isLive || !_isDuplicateMsg(messageLog[message.from], message)) {
      if(isLive){
          playBeep();
          messageLog[message.from].push(message);
      }else{
          messageLog[message.from].unshift(message);
      }
      // Replays too, so messages sent while offline reach the inbox
      if (typeof ChatInbox !== 'undefined') ChatInbox.record(message, true, isLive);
      if (message.from == chatPopupCallsign) {
        appendToCurrentChat(message);
      }
    }
  } else if (message.from == userName) {
    // messages from me
    if (typeof messageLog[message.to] == 'undefined') {
      messageLog[message.to] = [];
    }
    if (isLive || !_isDuplicateMsg(messageLog[message.to], message)) {
      if(isLive){
          messageLog[message.to].push(message);
      }else{
          messageLog[message.to].unshift(message);
      }
      if (typeof ChatInbox !== 'undefined') ChatInbox.record(message, false, isLive);
      if (message.to == chatPopupCallsign) {
        appendToCurrentChat(message);
      }
    }
  }
}

function statusUpdateChatLog(callsign){
  let dec = decorate(callsign);
  $("#chatLogTable tbody tr").each(function() {
    if ( $(this).data("toCall") === callsign) {
      $(this).find("td.to").text(dec);
    }else if($(this).data("fromCall") === callsign){
       $(this).find("td.from").text(dec);
    }
  });
}

function removeUser(msg) {
  var data = msg.split("|");
  var stn = stationList[data[2]];
  if (typeof stn !== 'undefined') {
    if (stn.marker) stn.marker.setMap(null);
    stn.setAway();
    statusUpdateChatLog(stn.callsign);
    var rowToRemove = dataTableUsers.row(function(idx, rowData, node) {
      return rowData.callsign === stn.callsign;
    });
    if (rowToRemove.any()) {
      rowToRemove.remove().draw();
    } else {
      console.log("User not found in the DataTable: " + data[2]);
    }
    delete stationList[data[2]];
  }
}


function procUserStatus(msg) {
  var userData = msg.split("|");
  var callsign = userData[2];
  var state = userData[3];
  if (typeof stationList[callsign] != 'undefined') {
    if ((state & 0x01) == 0x01) {
      stationList[callsign].setAway();
      statusUpdateChatLog(callsign);
    } else {
      stationList[callsign].setBack();
      statusUpdateChatLog(callsign);
    }
    dataTableUsers.clear().rows.add(Object.values(stationList)).draw();
  }
}

// UA0|3|S51ZO|Joze 1,3-24GHZ|JN86DR|0|
function procUser(msg) {
  var stn = new Station(msg, myLatLong);
  if (!stn.callsign) {
    return;
  }

  if (stn.isOK) {
    if (typeof stationList[stn.callsign] == 'undefined') {
      // New user to us ...
      stationList[stn.callsign] = stn;
      stn.lastSeen = Date.now();
      dataTableUsers.row.add(stn);
      $('#chatLog > tr').each(function(i, tr) {
        if ($(tr).data('fromCall') == stn.callsign) {
          $(tr).data('distance', stn.distance);
          $(tr).data('station', stn);
        }
      });
      statusUpdateChatLog(stn.callsign);
    } else{
      return;
    }
  } else {
    return;
  }
  dataTableUsers.draw();
  addMapMarker(stn);
}

// LOC|1790710468|G5RAR/P-2|IO84OL|
function procLocation(msg) {
  var data = msg.split("|");
  var callsign = data[2];
  var locator = (data[3] || '').trim().toUpperCase();
  if (!callsign || !locator) return;
  // Our own location is already applied locally when we send /SETLOC
  if (callsign === userName) return;

  var stn = stationList[callsign];
  if (typeof stn == 'undefined' || stn.locator === locator) return;
  if (!stn.setLocator(locator, myLatLong)) return;

  if (currentInfoWindow === stn.infowindow) {
    currentInfoWindow.close();
    currentInfoWindow = null;
  }
  if (stn.marker) {
    stn.marker.setMap(null);
  }
  addMapMarker(stn);

  $('#chatLog > tr').each(function(i, tr) {
    if ($(tr).data('fromCall') == callsign) {
      $(tr).data('distance', stn.distance);
    }
  });
  dataTableUsers.rows().invalidate().draw(false);
  filterChatByDistance();
}

function addMapMarker(stn) {
  var stnLoc = {
    lat: stn.lat,
    lng: stn.long
  };
  var marker = new google.maps.Marker({
    position: stnLoc,
    map: map,
    title: stn.decoratedCallsign
  });
  if (stn.isAway()) {
    marker.setIcon('https://maps.google.com/mapfiles/ms/icons/red-dot.png');
  } else {  
    marker.setIcon('https://maps.google.com/mapfiles/ms/icons/green-dot.png');
  }
  var contentString = '<div id="content">' +
    '<h4 id="firstHeading" class="firstHeading">' + stn.callsign + '</h1>' +
    '<div id="bodyContent">' +
    '<ul>' +
    '<li>' + stn.name + '</li>' +
    '<li>' + stn.locator + '</li>' +
    '<li>' + parseInt(stn.distance).toLocaleString() + 'km / ' + parseInt(stn.bearing) + '&#176;</li>' +
    '</ul>' +
    '<button onclick="chatPopup(\'' + stn.callsign + '\')">' + I18n.h('map.info.chat') + '</button>' +
    (stn.distance >= 5 && stn.distance <= 900 ? '<button onclick="setScatterTarget(\'' + stn.locator + '\',\'' + stn.callsign + '\')" style="margin-left:4px">' + I18n.h('chatPopup.scatter') + '</button>' : '') +
    (window._rotatorUrl && stn.distance >= 1 ? '<button onclick="rotatorPointTo(\'' + stn.callsign + '\',\'' + stn.locator + '\')" style="margin-left:4px">' + I18n.h('chatPopup.rotate') + '</button>' : '') +
    '</div>' +
    '</div>';

  var infowindow = new google.maps.InfoWindow({
    content: contentString
  });
  marker.addListener('click', function() {
    if (currentInfoWindow) {
      currentInfoWindow.close();
    }
    currentInfoWindow = infowindow;
    infowindow.open(map, marker);
    showProfile({
      lat: myLatLong[0],
      lng: myLatLong[1]
    }, stnLoc);
  });
  stn.infowindow = infowindow;
  stn.marker = marker;
  // Apply contest state and band filter to new marker
  _applyContestMarker(stn.callsign, marker);
}

function _applyContestMarker(callsign, marker) {
  if (!marker) return;
  var opacity = (typeof ContestLog !== 'undefined') ? ContestLog.getMapOpacity(callsign) : 1;
  if (opacity === 0 || !bandActivityMatchesMine(callsign)) {
    marker.setMap(null);
  } else {
    if (!marker.getMap()) marker.setMap(map);
    marker.setOpacity(opacity);
  }
}

// Called by ContestLog when state changes — refreshes all station map markers
window.contestRefreshMapMarkers = function() {
  if (typeof stationList === 'undefined') return;
  Object.keys(stationList).forEach(function(call) {
    var stn = stationList[call];
    if (stn && stn.marker) _applyContestMarker(call, stn.marker);
  });
};

function procLoginError(msg) {
  connectState = 'loginFailed';
  retryCount = 0;
  if (ws) {
    ws.onclose = null;
    ws.onerror = null;
    try { ws.close(); } catch (e) { console.warn('Error closing rejected login socket:', e); }
    ws = null;
  }
  $('#loginError').show();
  $("#loginModal").modal('show');
  // $('#userList').empty();
  dataTableUsers.clear();
  $('#chatLog').empty();
  var data = msg.split("|");
  $('#loginErrorMessage').text(data[2]);
}

// LOGSTAT|100|3|20040703a|24D900574EDF9A2F0CFF46C77E988787|0|Robin 23cm|Szemeti|IO82UJ|robin@redpoint.org.uk|
function procLogin(msg) {
  $("#loginModal").modal('hide');
  $('#loginError').hide();
  logUsage({user: userName, chat: chatId});
  getSpots();
  checkAdminAccess();
  if (typeof ContestLog !== 'undefined') {
    ContestLog.init(userName);
    refreshRemoteSyncNamespace().then(function(namespace) {
      if (namespace) {
        syncRemoteUserSettings();
      }
    });
  }
  if (connectState == 'login') {
    dataTableUsers.clear();
    //$('#userList').empty();
    $('#chatLog').empty();
    //sendMsg("SPR|2|");
    //sendMsg("SDXQ|" + chatId + "|1296001|99999999|");
    //sendMsg("SMAQ|" + chatId + "|1296001|99999999|");
    sendMsg("SDONE|" + chatId + "|");
    listClusters();
    setCluster("ON4KST-2");
  } else {
    sendMsg("SPR|2|");
    sendMsg("SDXQ|" + chatId + "|" + latestMessageTime + "|99999999|");
    sendMsg("SMAQ|" + chatId + "|" + latestMessageTime + "|99999999|");
    sendMsg("SDONE|" + chatId + "|");
  }


  var bandInfo = getBandDataById(chatId);
  if (!$('#maxDistance').val() > 0 && bandInfo) {
    $('#maxDistance').val(bandInfo.defaultDistance);
  }
  $('#scatter-band').toggle(chatId == '3');
  $('#userListBandActivityFilterRow').toggle(chatId == '3');

  $('#connState').text(bandInfo.name);
  var userData = msg.split("|");
  setSessionKey(userData[4]);
  setUsername(userData[6], userData[7]);
  // Through the KST2You proxy the login reply carries our stored 8 character
  // locator; ON4KST itself only ever holds the first 6.
  var loginLoc = (userData[8] || '').toUpperCase();
  kstServerLoc = loginLoc.substring(0, 6);
  if (normalizePreciseLocator(loginLoc) && !getStoredPreciseLocator()) {
    setStoredPreciseLocator(loginLoc, false);
  }
  setMyLocator(kstServerLoc);
  applyStoredPreciseLocator();
  fetchBeacons(bandInfo.min, bandInfo.max);
}

function setSessionKey(key) {
  sessionKey = key;
}

function setUsername(first, surname) {
  $('#setNameText').val(first);
}

function listClusters() {
  sendMsg("MSG|" + chatId + "|0|/LSTCLX|0|");
}

function setCluster(cluster) {
  sendMsg("MSG|" + chatId + "|0|/SETCLX "+cluster+"|0|");
}

function showCluster() {
  sendMsg("MSG|" + chatId + "|0|/SHCLX|0|");
}

function spotToCluster(spot) {
  const info = spot.report +" "+spot.spotter_locator+"<"+spot.mode+">"+spot.locator+" K2U";
  const msg = "MSG|" + chatId + "|0|/DX "+spot.freq+" "+spot.callsign+" "+info+"|0|";
  //alert(msg);
  spot.msg_text=msg;
  sendMsg(msg);
}

function setAway() {
  sendMsg("MSG|" + chatId + "|0|/AWAY|0|");
  stationList[userName].setAway();
  statusUpdateChatLog(userName); 
  dataTableUsers.clear().rows.add(Object.values(stationList)).draw();
}

function setBack() {
  sendMsg("MSG|" + chatId + "|0|/BACK|0|");
  stationList[userName].setBack();
  statusUpdateChatLog(userName); 
  dataTableUsers.clear().rows.add(Object.values(stationList)).draw();
}

function setName() {
  var name = $('#setNameText').val();
  sendMsg("MSG|" + chatId + "|0|/SETNAME " + name + "|0|");
}

const typedLocatorPattern = /^[A-R]{2}\d{2}[A-X]{2}(\d{2})?$/;

// Sets our QTH from a map pick or a typed locator (6 or 8 chars). ON4KST only
// takes 6 characters; the 8-character form is kept locally and by our proxy.
var lastLocationSent = { gs: null, at: 0 };

function applyMyLocation(gs, latLong) {
  // Key repeat/bounce or double clicks must not flood ON4KST with /SETLOC.
  var now = Date.now();
  var sinceLast = now - lastLocationSent.at;
  if (sinceLast < 2000 || (gs === lastLocationSent.gs && sinceLast < 10000)) {
    console.log('Ignoring repeated location set: ' + gs);
    return;
  }
  lastLocationSent = { gs: gs, at: now };

  kstServerLoc = gs.substring(0, 6);
  setStoredPreciseLocator(gs.length >= 8 ? gs : '', true);
  // Own user-list row/marker; setMyLocator's redraw picks this up.
  if (stationList[userName]) {
    stationList[userName]._locator = gs;
  }
  setMyLocator(gs, latLong);
  var locForServer = usingKst2YouProxy() ? gs : kstServerLoc;
  sendMsg("MSG|" + chatId + "|0|/SETLOC " + locForServer + "|0|");
}

function setMyLocator(loc, latLongOverride) {
  if (loc == myLoc) {
    if (latLongOverride) {
      myLatLong = latLongOverride;
      drawMap();
    }
    renderLocationSettings();
    return;
  }
  myLoc = loc;
  myLatLong = latLongOverride || gridSquareToLatLon(myLoc);
  drawMap();
  renderLocationSettings();
}

// KST turns every non-ASCII byte we send into a space (whatever the encoding),
// so fold text to the closest ASCII first: tésting -> testing, j’ai -> j'ai.
var KST_ASCII_MAP = {
  'ß': 'ss', 'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE', 'ø': 'o', 'Ø': 'O',
  'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'þ': 'th', 'Þ': 'TH',
  '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '„': '"',
  '–': '-', '—': '-', '…': '...', '°': 'deg', ' ': ' '
};
function toKstAscii(text) {
  return text.normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x00-\x7f]/g, function(c) { return KST_ASCII_MAP[c] || '?'; });
}

function sendMsg(msg) {
  msg = toKstAscii(msg);
  var logEntry = protocolLogTimestamp() + " > " + msg;
  console.log(logEntry);
  $('#debugWindow').append(logEntry + "\n<br/>");
  var myblob = new Blob([msg + "\r\n"], {
    type: 'text/plain'
  });
  ws.send(myblob);
}

function doLogin() {
    chatId = $('#chatId').val();
    userName = $('#userInput').val().toUpperCase();
    password = $('#passInput').val();
    messageLog = {};  // per chat room — ChatInbox.init reloads this room's saved history
    if (typeof ChatInbox   !== 'undefined') ChatInbox.init(userName, chatId);
    if (typeof ContestLog  !== 'undefined') ContestLog.init(userName, password);

    if ($('#rememberMe').is(':checked')) {
        var cookieData = {
            user: userName,
            pass: password,
            chatId: chatId,
        };
        setCookie("kst2youUserDetails", JSON.stringify(cookieData), 90);
    } else {
        eraseCookie("kst2youUserDetails");
    }

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        console.log('Closing existing WebSocket before login.');
        try {
            ws.close();
        } catch (e) {
            console.warn('Error closing WebSocket on login attempt:', e);
        }
        ws = null; // ✅ Clean start
    }

    connectState = 'login';  // <--- IMPORTANT
    connCount = 0;
    urlId = 0;               // <--- IMPORTANT
    websocketInit(websocketServerUrls);
}


function doLogoff() {
  $("#loginModal").modal({
    backdrop: 'static',
    keyboard: false
  });
  $('#loginError').hide();
  password = '';
  connectState = 'logOff';
  if (typeof ws != 'undefined') {
    if (ws.readyState === WebSocket.OPEN) {
      sendMsg("MSG|" + chatId + "|0|/QUIT|0|");
    }
    ws.close();
  }
  deleteAllMapMarkers();
  deleteAllBeacons();
  stationList = {};
  microwavePeerBandActivity = {};
  messageLog = {};
  latestMessageTime = 0;
  //$('#userList').empty();
  dataTableUsers.clear().draw();
  $('#chatLog').empty();
  $('#debugWindow').empty();
  $("#awayButton").prop('checked', false);
}

function initUserList() {
  dataTableUsers = $('#userListTable').DataTable({
    "paging": false,
    "order": [
      [3, "asc"]
    ],
    "ordering": true,
    "info": true,
    "data": userList,
    "columns": [{
        data: 'decoratedCallsign'
      },
      {
        data: 'name'
      },
      {
        data: 'locator',
        render: function(data, type, row) {
          if (type === 'sort' || type === 'type') {
            return data || '';
          }
          return renderLocatorCell(data, row.callsign);
        }
      },
      {
        data: 'distance',
        type: 'num',
        render: function(data, type, row) {
          if (type == 'sort') return data;
          return parseInt(row.distance).toLocaleString() + ' / ' + parseInt(row.bearing) + '\u{00B0}';
        }
      },
      {
        data: 'lastSeen',
        type: 'num',
        render: function(data, type, row) {
          if (type == 'sort') return data;
          var d = new Date(data);
          return d.toLocaleDateString() + '  ' + d.toLocaleTimeString();
        }
      },
    ],
    createdRow: function(row, data) {
      $(row).attr('data-callsign', data.callsign);
      $(row).toggleClass('user-spam', isSpamCall(data.callsign));
      if (typeof ContestLog !== 'undefined' && ContestLog.isActive()) {
        var state = ContestLog.getState(data.callsign);
        if (state) {
          var display = state === 'worked' ? ContestLog.getSetting('workedDisplay') : ContestLog.getSetting('skipDisplay');
          if (display === 'hide') { $(row).hide(); }
          else { $(row).addClass('clog-greyed'); }
        }
      }
    },
  });

  $('#userListTable tbody').on('click', 'tr', function(e) {
    if ($(e.target).closest('button').length) return;
    chatPopup(dataTableUsers.row(this).data().callsign);
  });
}

function filterChatByDistance() {
  applyChatFilters();
}


function chatPopup(callsign) {
  if (callsign === '0') {
    return;
  }
  chatPopupCallsign = callsign;
  if (typeof ChatInbox !== 'undefined') ChatInbox.markRead(callsign);
  var _meta = (typeof ChatInbox !== 'undefined') ? ChatInbox.getMeta(callsign) : null;
  var _distb = '', _distance = 9999;
  if (_meta && _meta.locator && typeof gridSquareToLatLon === 'function') {
    try {
      var _ll = gridSquareToLatLon(_meta.locator);
      _distance = Math.round(distVincenty(myLatLong[0], myLatLong[1], _ll[0], _ll[1]) / 1000);
      _distb    = _distance + 'km / ' + Math.round(bearing(myLatLong[0], myLatLong[1], _ll[0], _ll[1])) + '°';
    } catch(e) {}
  }
  var chatUser = stationList[callsign] || {
    decoratedCallsign: callsign,
    name:      _meta ? _meta.name    : '',
    locator:   _meta ? _meta.locator : '',
    distb:     _distb,
    _distance: _distance,
  };
  $('#chatWindow').empty();
  $('#chatPopupMessageInput').empty();
  $('#chatPopupUser').text(chatUser.decoratedCallsign + (chatUser.name ? ' ' + chatUser.name : ''));
  var isOnline = !!stationList[callsign];
  $('#chatPopupLocator').html(renderLocatorCell(chatUser.locator || '', callsign)).css('color', '');
  $('#chatPopupBearing').text(chatUser.distb  || '').css('color', '');
  $('#chatLocationUL').off('click').click(function(){
     showOnMap(chatUser);
  });
  var $scatterWrap = $('#chatPopupScatterWrap');
  if (chatUser.locator && chatUser._distance >= 5 && chatUser._distance <= 900) {
    $scatterWrap.show();
    $('#chatPopupScatterButton').off('click').on('click', function(e) {
      e.stopPropagation();
      bootstrap.Modal.getInstance(document.getElementById('modalChat')).hide();
      window.setScatterTarget(chatUser.locator, callsign);
    });
  } else {
    $scatterWrap.hide();
  }
  var $rotWrap = $('#chatPopupRotateWrap');
  if (window._rotatorUrl && chatUser.locator) {
    $rotWrap.show();
    $('#chatPopupRotateButton').off('click').on('click', function(e) {
      e.stopPropagation();
      window.rotatorPointTo(callsign, chatUser.locator);
    });
  } else {
    $rotWrap.hide();
  }
  renderChatPopupSpamButton(callsign);
  // Contest mark buttons
  var $contestWrap = $('#chatContestWrap');
  if (typeof ContestLog !== 'undefined' && ContestLog.isActive()) {
    $contestWrap.show();
    var _cstate = ContestLog.getState(callsign);
    var $badge = $('#chatContestBadge');
    $badge.text(_cstate === 'worked' ? I18n.t('chatPopup.worked') : _cstate === 'skip' ? I18n.t('chatPopup.skip') : '');
    $badge.attr('class', 'chat-contest-badge ms-1' + (_cstate ? ' clog-' + _cstate : ' d-none'));
    var _brg = chatUser.locator ? Math.round(bearing(myLatLong[0], myLatLong[1],
      gridSquareToLatLon(chatUser.locator)[0], gridSquareToLatLon(chatUser.locator)[1])) : null;
    $('#chatWorkedButton').off('click').on('click', function(e) {
      e.stopPropagation();
      if (ContestLog.getSetting('exchangeMode') === 'exchange') {
        // Populate and show the exchange modal
        $('#cex-callsign').text(callsign);
        $('#cex-locator').val(chatUser.locator || '');
        $('#cex-rst-sent').val('59');
        $('#cex-serial-sent').val(ContestLog.getNextSerial());
        $('#cex-rst-rcvd').val('59');
        $('#cex-serial-rcvd').val('');
        $('#cex-comments').val('');
        var cexModal = new bootstrap.Modal(document.getElementById('contestExchangeModal'));
        cexModal.show();
        document.getElementById('contestExchangeModal').addEventListener('shown.bs.modal', function() {
          document.getElementById('cex-serial-rcvd').focus();
        }, { once: true });
        // Wire the Log button (re-bind each time)
        $('#cex-log-btn').off('click').on('click', function() {
          var locOverride = ($('#cex-locator').val() || '').trim();
          var exchange = {
            rstSent:    $('#cex-rst-sent').val(),
            serialSent: ContestLog.consumeSerial($('#cex-serial-sent').val()),
            rstRcvd:    $('#cex-rst-rcvd').val(),
            serialRcvd: $('#cex-serial-rcvd').val(),
            comments:   ($('#cex-comments').val() || '').trim()
          };
          ContestLog.mark(callsign, 'worked', locOverride || chatUser.locator, chatUser._distance, _brg, exchange);
          cexModal.hide();
        });
      } else {
        // Simple mode — mark immediately
        ContestLog.mark(callsign, 'worked', chatUser.locator, chatUser._distance, _brg);
      }
    });
    $('#chatSkipButton').off('click').on('click', function(e) {
      e.stopPropagation();
      ContestLog.mark(callsign, 'skip', chatUser.locator, chatUser._distance, _brg);
    });
  } else {
    $contestWrap.hide();
  }
  $('#chatPopupMessageInput').prop('disabled', !isOnline)
    .attr('placeholder', isOnline ? I18n.t('chatPopup.messagePlaceholder') : I18n.t('chatPopup.offlinePlaceholder'));
  $('#chatPopupSendButton').prop('disabled', !isOnline);
  $('#chatPopupSendLocButton').prop('disabled', !isOnline || !getLocatorForChatShare());
  $('#chatPopupSendLocButton').off('click').on('click', function() {
    if (sendLocatorToCallsign(callsign)) {
      $('#chatPopupMessageInput').focus();
    }
  });
  if (!isOnline) {
    $('#chatWindow').append(
      '<div style="text-align:center;padding:6px 10px;margin-bottom:6px;' +
      'background:#fff3f3;border:1px solid #f5c6cb;border-radius:4px;' +
      'color:#dc3545;font-size:11px;font-weight:600;letter-spacing:1px">' +
      I18n.h('chatPopup.offlineBanner') + '</div>'
    );
  }
  $('#modalChat').off('shown.bs.modal.chatHistory').on('shown.bs.modal.chatHistory', function() {
    var chatWindow = document.getElementById('chatWindow');
    if (chatWindow) chatWindow.scrollTop = chatWindow.scrollHeight;
  });
  $('#modalChat').modal('show');
  if (isOnline) $('#chatPopupMessageInput').focus();
  if (typeof messageLog[callsign] !== 'undefined') {
    messageLog[callsign].sort(function(a, b) {
      var ta = (typeof a.timestamp !== 'undefined') ? a.timestamp : a.ts;
      var tb = (typeof b.timestamp !== 'undefined') ? b.timestamp : b.ts;
      if (ta > 9999999999) ta = Math.floor(ta / 1000);
      if (tb > 9999999999) tb = Math.floor(tb / 1000);
      return ta - tb;
    });
    messageLog[callsign].forEach(showChatHistory);
  }
}

function showOnMap(user){
    if (currentInfoWindow) {
      currentInfoWindow.close();
    }
    currentInfoWindow = user.infowindow;
    user.infowindow.open(map, user.marker);
    $('#mapTab a').tab('show');
    showProfile(
    {
      lat: myLatLong[0],
      lng: myLatLong[1]
    }, 
    {
      lat: user.latLong[0],
      lng: user.latLong[1] 
    }
  );
}

function showChatHistory(msg, ix, array) {
  appendToCurrentChat(msg);
}

function appendToCurrentChat(msg) {
  var isSender = msg.from === userName;
  var row = $('<div>').addClass('chat-message-row ' + (isSender ? 'chat-message-sender' : 'chat-message-receiver'));
  var bubble = $('<p>').addClass('chat-bubble');
  bubble.append(renderChatMessageHtml(msg.text));
  row.append(bubble);
  $('#chatWindow').append(row);
  $("#chatWindow").scrollTop($("#chatWindow").prop("scrollHeight"));
}

jQuery.expr[':'].icontains = function(a, i, m) {
  return jQuery(a).text().toUpperCase()
    .indexOf(m[3].toUpperCase()) >= 0;
};

function initCqList() {
  try {
    const storedData = localStorage.getItem('cqMesgList');
    cqMesgList = JSON.parse(storedData);

    if (Array.isArray(cqMesgList)) {
      $('#cqMesgSelector').empty();
      // Your other initialization code here
    } else {
      cqMesgList = [];
      localStorage.setItem('cqMesgList', JSON.stringify(cqMesgList));
    }
  } catch (error) {
    // Handle JSON parsing errors here
    console.error('Error parsing cqMesgList:', error);
    cqMesgList = [];
    localStorage.setItem('cqMesgList', JSON.stringify(cqMesgList));
  }
}

function sendCqMesg() {
  var msgText = $('#cqMesgText').val().trim();
  if (!cqMesgList.includes(msgText)) {
    cqMesgList.unshift(msgText);
    while (cqMesgList.length > 10) {
      cqMesgList.pop(); // Remove the oldest message from the end
    }
    localStorage.setItem('cqMesgList', JSON.stringify(cqMesgList));
  }
  sendMsg("MSG|" + chatId + "|0|" + msgText + "|0|");
  $('#cqModal').modal('hide');
}

function cqModalShow() {
  $('#cqMesgSelector').empty();

  // Add a default placeholder option
  $('#cqMesgSelector').append($('<option>', {
    value: '',
    text: I18n.t('cq.choose'),
    disabled: true,
    selected: true // This will make it selected by default
  }));

  if (cqMesgList.length === 0) {
    $('#cqDropDownRow').hide();
  } else {
    cqMesgList.forEach(function (item, index) {
      $('#cqMesgSelector').append($('<option>', {
        value: index,
        text: item
      }));
    });
    $('#cqDropDownRow').show();
  }
  $('#cqModal').modal('show');
}


function sendChat() {
  var txt = $('#chatPopupMessageInput').val();
  if (txt.length > 0) {
    $('#chatPopupMessageInput').val('');
    //alert(txt);
    sendMsg("MSG|" + chatId + "|0|/CQ " + chatPopupCallsign + " " + txt + "|0|");
  }
}

$(document).ready(function() {
  renderReleaseTag();
  if (typeof ChatInbox !== 'undefined') ChatInbox.buildUI();
    if ((location.protocol !== 'https:') &&
      (location.hostname !== "127.0.0.1") &&
      (location.hostname !== "localhost")) {
      location.replace(`https:${location.href.substring(location.protocol.length)}`);
  }
  if (typeof initMap === "function") {
        // Dynamically load the Google Maps API.
        var script = document.createElement('script');
        script.src = "https://maps.googleapis.com/maps/api/js?key=AIzaSyA609pI75YFCN-uINIw89OXESRxv56Btpk&callback=initMap";
        document.body.appendChild(script);
  } else {
        console.error("initMap function is not defined!");
  }
  initUserList();
  initCqList();

  $('#chatId').empty();
  var optgroup = $('<optgroup>').attr('label', I18n.t('login.selectChatGroup')); 
  $.each(chatGroups, function(index, chatGroup) {
    var option = $('<option>')
        .attr('value', chatGroup.id)
        .text(chatGroup.name)
        .data('min', chatGroup.min)
        .data('max', chatGroup.max)
        .data('defaultDistance', chatGroup.defaultDistance);
    
     optgroup.append(option);
  });

  $('#chatId').append(optgroup);  
    
  var cookie = getCookie("kst2youUserDetails");
  if (typeof cookie != 'undefined') {
    try {
      var cookieData = JSON.parse(cookie);
      $('#userInput').val(cookieData.user);
      $('#passInput').val(cookieData.pass);
      $("#rememberMe").prop('checked', true);
      if (cookieData.chatId !== null && cookieData.chatId !== undefined) {
         $('#chatId option[value="' + cookieData.chatId + '"]').prop('selected', true);
      }else{
         $('#chatId option[value="3"]').prop('selected', true);
      }
    } catch (e) {
      $('#chatId option[value="3"]').prop('selected', true);
    }
  } else {
    $("#rememberMe").prop('checked', false);
    $('#chatId option[value="3"]').prop('selected', true);
  }
    

  $('#loginModal').modal({
    backdrop: 'static',
    keyboard: false
  })
  $('#loginError').hide();
  $('#registerButton').click(function() {
    doLogin();
  });
  $('#logOffButton').click(function() {
    doLogoff();
  });
  $('#cqButton').click(function() {
    cqModalShow();
  });  
    
  $('#setNameButton').click(function() {
    $('#setNameModal').modal('show');
  });

  $('#setNameAlert').hide();

  $('#sendSetNameButton').click(function() {
    setName();
  });

  $('#onlyMatchingBandActivity').on('change', function() {
    if (dataTableUsers) dataTableUsers.draw();
    window.contestRefreshMapMarkers();
  });

  $('#saveBandActivityButton').click(function() {
    saveBandActivity();
  });

  // Saved or cancelled, the band dialog is followed by the precise locator prompt
  $('#bandActivityModal').on('hidden.bs.modal', maybePromptForPreciseLocator);

  $('#preciseLocatorPromptModal').on('hide.bs.modal', function() {
    if ($('#preciseLocatorPromptDontShow').is(':checked')) {
      try { localStorage.setItem(preciseLocatorPromptOffStorageKey, 'true'); } catch (e) {}
    }
  });

  $('#preciseLocatorPromptMapButton').click(function() {
    $('#preciseLocatorPromptModal').modal('hide');
    $('#mapTab a').tab('show');
  });

  $('#beepTestButton').click(function() {
    playBeep();
  });

  $('#planeAlertTestButton').click(function() {
    if (typeof window.playPlaneAlert === 'function') window.playPlaneAlert();
  });

  // ── Contest mode settings UI ──────────────────────────
  // Sync dropdowns when Settings tab opens
  $('a[href="#tab-settings"]').on('shown.bs.tab', function() {
    renderLocationSettings();

    // Rotator settings
    var rotType = localStorage.getItem('kst2you_rotator_type') || 'auto';
    var rotPort = localStorage.getItem('kst2you_rotator_port') || '';
    $('#settings-rotator-type').val(rotType);
    $('#settings-rotator-port').val(rotPort);
    $('#settings-rotator-port-wrap').toggle(rotType === 'custom' || rotType === 'pstrotator');
    $('#settings-rotator-hint').toggle(rotType === 'auto');

    // Contest settings
    if (typeof ContestLog === 'undefined') return;
    var active = ContestLog.isActive();
    $('#contest-mode-active').prop('checked', active);
    $('#contest-worked-display').val(ContestLog.getSetting('workedDisplay'));
    $('#contest-skip-display').val(ContestLog.getSetting('skipDisplay'));
    $('#contest-map-display').val(ContestLog.getSetting('mapDisplay'));
    $('#contest-exchange-mode').val(ContestLog.getSetting('exchangeMode') || 'simple');
    $('.contest-settings-detail').toggle(active);
  });
  $('a[href="#tab-contest"]').on('shown.bs.tab', function() {
    if (typeof ContestLog !== 'undefined') ContestLog.renderLogTab();
  });
  $('#contest-mode-active').on('change', function() {
    if (typeof ContestLog !== 'undefined') ContestLog.setActive(this.checked);
    $('.contest-settings-detail').toggle(this.checked);
  });
  $('#contest-worked-display').on('change', function() {
    if (typeof ContestLog !== 'undefined') ContestLog.setSetting('workedDisplay', this.value);
  });
  $('#contest-skip-display').on('change', function() {
    if (typeof ContestLog !== 'undefined') ContestLog.setSetting('skipDisplay', this.value);
  });
  $('#contest-map-display').on('change', function() {
    if (typeof ContestLog !== 'undefined') ContestLog.setSetting('mapDisplay', this.value);
  });
  $('#contest-exchange-mode').on('change', function() {
    if (typeof ContestLog !== 'undefined') ContestLog.setSetting('exchangeMode', this.value);
  });

  // ── Rotator settings ────────────────────────────────
  $('#settings-rotator-type').on('change', function() {
    var type = this.value;
    localStorage.setItem('kst2you_rotator_type', type);
    $('#settings-rotator-port-wrap').toggle(type === 'custom' || type === 'pstrotator');
    $('#settings-rotator-hint').toggle(type === 'auto');
    if (type === 'none') {
      window._rotatorUrl = null;
      window._rotatorType = null;
      var el = document.getElementById('scatter-rotator-status');
      if (el) { el.textContent = I18n.t('rotator.disabled'); el.style.opacity = '.5'; el.style.color = ''; }
    } else {
      window._applyRotatorSetting();
    }
    _saveRotatorToCloud();
  });
  $('#settings-rotator-port').on('change', function() {
    localStorage.setItem('kst2you_rotator_port', this.value);
    window._applyRotatorSetting();
    _saveRotatorToCloud();
  });
  $('#settings-clear-precise-locator').on('click', function() {
    setStoredPreciseLocator('', true);
    if (kstServerLoc) {
      setMyLocator(kstServerLoc);
    }
  });
  $('#settings-sync-remote-storage').on('change', function() {
    setRemoteSettingsSyncEnabled(this.checked);
  });
  $('#settings-download-remote-data').on('click', async function() {
    if (typeof ContestLog === 'undefined' || !ContestLog.downloadRemoteBackup) return;
    try {
      await ContestLog.downloadRemoteBackup();
    } catch (error) {
      alert(error && error.message ? error.message : I18n.t('settings.remote.downloadFailed'));
    }
  });
  $('#settings-delete-remote-data').on('click', function() {
    if (typeof ContestLog === 'undefined' || !ContestLog.deleteRemoteBackup) return;
    if (!confirm(I18n.t('settings.remote.confirmDelete'))) {
      return;
    }
    ContestLog.deleteRemoteBackup(function(resp) {
      if (!resp || resp.status !== 'ok') {
        alert(I18n.t('settings.remote.deleteFailed', { reason: resp && resp.message ? resp.message : I18n.t('common.networkError') }));
        return;
      }
      alert(I18n.t('settings.remote.deleted'));
    });
  });
  $('#settings-autoresponder-loc').on('change', function() {
    setLocAutoReplyEnabled(this.checked, true);
  });
  $('#settings-cq-throttle-mins').on('change', function() {
    var mins = parseInt(this.value, 10);
    if (isNaN(mins) || mins < 0) mins = CQ_THROTTLE_DEFAULT_MINS;
    $(this).val(mins);
    setCqThrottleMins(mins);
  });
  function _saveRotatorToCloud() {
    if (isRemoteSettingsSyncEnabled() && typeof ContestLog !== 'undefined' && ContestLog.getSetting) {
      ContestLog.saveUserSetting({
        rotatorType: localStorage.getItem('kst2you_rotator_type') || 'auto',
        rotatorPort: localStorage.getItem('kst2you_rotator_port') || ''
      });
    }
  }

  $("#chatPopup").on('shown.bs.modal', function() {
    $(this).find('#chatPopupMessageInput').focus();
  });

  $('#sendCqButton').click(function() {
    sendCqMesg();
  });

  $('#cqMesgSelector').change(function() { 
      $('#cqMesgText').val(cqMesgList[$(this).val()]);
  });

  $('#loginModal').keyup(function(e) {
    if (e.keyCode == 13) {
      doLogin();
    }
  });

  $('#aboutMe').change(function() {
    applyChatFilters();
  });

  $('#hideSpam').prop('checked', isHideSpamEnabled()).change(function() {
    try { localStorage.setItem(hideSpamStorageKey, this.checked ? 'true' : 'false'); } catch (e) {}
    applyChatFilters();
  });
  renderSpamCount();

  $('#chatLog').on('click', '.chat-spam-btn', function(e) {
    e.preventDefault();
    e.stopPropagation();
    var $tr = $(this).closest('tr');
    setSpamCall($tr.data('fromCall'), $(this).attr('data-spam') !== '1');
  });

  $('#awayButton').change(function() {
    if (this.checked) {
      setAway();
    } else {
      setBack();
    }
  });

  $('#maxDistance').change(function() {
    filterChatByDistance();
  });

  $('#chatPopupSendButton').click(function() {
    sendChat();
    $('#chatPopupMessageInput').focus();
  });

  $('#chatPopupSpotButton').off('click').on('click', function(e) {
    e.preventDefault();
    e.stopPropagation();
    if (typeof spotPopupUser === 'function') {
      spotPopupUser(chatPopupCallsign);
    }
    return false;
  });

  $('#modalChat').on('shown.bs.modal', function() {
    $('#chatPopupMessageInput').focus();
  });

  $('#chatPopupMessageInput').on('keydown', function(e) {
      if (e.keyCode == 13) { // Check if the pressed key is Enter
        sendChat();
        if (e.preventDefault) {
          e.preventDefault();
        } else {
          e.returnValue = false;
        }
        return false;
      }
  });
    
 // $('#cqModal').on('shown.bs.modal', function() {
 //   $('#cqMesgText').focus();
 // });
    
  $('#cqMesgText').on('keydown', function(e) {
      if (e.keyCode == 13) {
        sendCqMesg();
        if (e.preventDefault) {
          e.preventDefault();
        } else {
          e.returnValue = false;
        }
        return false;
      }
  });

  $("#gridButton").click(function(){
     if(gridActive){
        setGridOff();
     }else{
        setGridOn();
     }
  });
    
  $("#circlesButton").click(function(){
     if(circlesActive){
        setCirclesOff();
     }else{
        setCirclesOn();
     }
  });

    $("#rainButton").click(function(){
      if(rainActive){
        setRainOff();
      }else{
        setRainOn();
      }
    });
    
  $('#setLocation').click(function() {
     if (!newLocation) {
      return;
     }

     applyMyLocation(newLocation.gs, [newLocation.lat, newLocation.lng]);
    $('#locationModal').modal('hide');
  });

  function sendTypedLocator() {
    var input = $('#settings-precise-locator');
    var gs = input.val().trim().toUpperCase();
    var error = null;
    if (!typedLocatorPattern.test(gs)) {
      error = I18n.t('settings.locatorInvalid');
    } else if (!ws || ws.readyState !== WebSocket.OPEN) {
      error = I18n.t('settings.locatorNeedsLogin');
    }
    if (error) {
      $('#settings-locator-feedback').text(error);
      input.addClass('is-invalid');
      return;
    }
    applyMyLocation(gs, gridSquareToLatLon(gs));
  }
  $('#settings-send-locator').on('click', sendTypedLocator);
  $('#settings-precise-locator').on('keydown', function(e) {
    if (e.key === 'Enter' && !e.repeat) {
      e.preventDefault();
      sendTypedLocator();
    }
  }).on('input', function() {
    $(this).removeClass('is-invalid');
  });

  // Typing a locator in the location box replaces the double-clicked point
  // with the centre of that square.
  $('#currentGrid').on('input', function() {
    var gs = $(this).val().trim().toUpperCase();
    var valid = typedLocatorPattern.test(gs);
    $(this).toggleClass('is-invalid', !valid);
    $('#setLocation').prop('disabled', !valid);
    if (!valid) return;
    var latLong = gridSquareToLatLon(gs);
    newLocation = { lat: latLong[0], lng: latLong[1], gs: gs };
    showLocationDetails(newLocation);
  }).on('keydown', function(e) {
    if (e.key === 'Enter' && !e.repeat && !$('#setLocation').prop('disabled')) {
      e.preventDefault();
      $('#setLocation').click();
    }
  });
    
  $('[data-toggle="tooltip"]').tooltip(); 

  $('#chatTab a').tab('show');

  var supportsWebSockets = 'WebSocket' in window || 'MozWebSocket' in window;

  if (!supportsWebSockets) {
    alert(I18n.t('conn.noWebSockets'));
  }
});

function setCookie(name, value, days) {
  var expires = "";
  if (days) {
    var date = new Date();
    date.setTime(date.getTime() + (days * 24 * 60 * 60 * 1000))
    expires = "; expires=" + date.toUTCString() + "; SameSite=None; Secure";
  }
  document.cookie = name + "=" + (value || "") + expires + "; path=/";
}

function getCookie(name) {
  var nameEQ = name + "=";
  var ca = document.cookie.split(';');
  for (var i = 0; i < ca.length; i++) {
    var c = ca[i];
    while (c.charAt(0) == ' ') c = c.substring(1, c.length);
    if (c.indexOf(nameEQ) == 0) return c.substring(nameEQ.length, c.length);
  }
  return null;
}

function eraseCookie(name) {
  document.cookie = name + '=; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; SameSite=None; Secure';
}

function degToDegMin(decimalDegrees) {
  if (isNaN(decimalDegrees)) {
    return "Invalid input";
  }

  const degrees = Math.floor(decimalDegrees);
  const decimalPortion = decimalDegrees - degrees;
  const minutes = decimalPortion * 60;

  return `${degrees}° ${minutes.toFixed(2)}'`;
}