/*
 * Metadata Fixer for Audion
 * Matches library tracks against iTunes, Deezer and Melon, shows a before/after
 * review, and applies only what you tick. Melon parsing is ported from the
 * Mornye Melon Music extension (v2.0.7).
 */
(function () {
"use strict";

var BASE_URL = "https://www.melon.com";
var MOBILE_API_URL = "https://m2.melon.com/m6/v1";
var MOBILE_WEB_URL = "https://m.app.melon.com";
var MOBILE_USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
var PROVIDER_ID = "melon-music";
var FEED_CACHE = {};
var TRACK_CACHE = {};
var ALBUM_CACHE = {};
var CACHE_TTL_MS = 5 * 60 * 1000;
var api = null;
var log = { warn: function (m) { try { console.warn("[Metadata Fixer] " + m); } catch (_) {} } };

// ---------------------------------------------------------------- Melon parsing core (from the Mornye extension)
function cleanText(value) {
  if (!value) {
    return "";
  }

  return String(value)
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, function (_, value) {
      var code = value.charAt(0).toLowerCase() === "x" ? parseInt(value.slice(1), 16) : parseInt(value, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function absoluteUrl(url) {
  if (!url) {
    return "";
  }

  url = String(url)
    .replace(/&amp;/gi, "&")
    .trim();

  if (url.indexOf("//") === 0) {
    return "https:" + url;
  }

  if (
    url.indexOf("http://") === 0 ||
    url.indexOf("https://") === 0
  ) {
    return url;
  }

  if (url.indexOf("/") === 0) {
    return BASE_URL + url;
  }

  return BASE_URL + "/" + url;
}

function firstMatch(text, patterns) {
  for (var i = 0; i < patterns.length; i++) {
    var match = text.match(patterns[i]);

    if (match && match[1]) {
      return cleanText(match[1]);
    }
  }

  return "";
}

function getTrackId(row) {
  return firstMatch(row, [/data-song-no\s*=\s*["'](\d+)["']/i, /goSongDetail\(\s*["']?(\d+)/i, /playSong\(\s*["']?\d+["']?\s*,\s*["']?(\d+)/i]);
}

function getTrackName(row) {
  return firstMatch(row, [
    /<a\b[^>]*href=["'][^>]*playSong\([^>]*>([\s\S]*?)<\/a>/i,
    // Songs Melon cannot stream, such as CD-only demos, show an unlinked title.
    /<div\b[^>]*class=["'][^"']*\bwrap_song_info\b[^"']*["'][^>]*>[\s\S]*?<span\b[^>]*class=["']disabled["'][^>]*>([\s\S]*?)<\/span>/i
  ]);
}

function getArtistName(row) {
  return artistInfo(row).name;
}

function artistInfo(html) {
  var names = [], ids = [], seen = {};
  var re = /<a\b[^>]*href=["'][^>]*(?:goArtistDetail\(\s*["']?|\/artist\/(?:detail|timeline)\.htm\?artistId=)(\d+)[^>]*>([\s\S]*?)<\/a>/gi, match;
  while ((match = re.exec(html)) !== null) {
    var name = cleanText(match[2]);
    if (name && !seen[match[1]]) {
      seen[match[1]] = true;
      names.push(name);
      ids.push(match[1]);
    }
  }
  return { name: names.join(", "), id: ids[0] || "" };
}

function elementContent(html, tag, className) {
  var open = new RegExp("<" + tag + "\\b[^>]*class=[\\\"'][^\\\"']*\\b" + className + "\\b[^\\\"']*[\\\"'][^>]*>", "i").exec(html);
  if (!open) return "";
  var start = open.index + open[0].length, depth = 1;
  var tags = new RegExp("</?" + tag + "\\b[^>]*>", "gi"), match;
  tags.lastIndex = start;
  while ((match = tags.exec(html)) !== null) {
    depth += match[0].slice(0, 2) === "</" ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  return "";
}

function visibleText(html) {
  return cleanText(html.replace(/<(?:strong|span)\b[^>]*class=["'][^"']*\bnone\b[^"']*["'][^>]*>[\s\S]*?<\/(?:strong|span)>/gi, ""));
}

function structuredData(html, type) {
  var scripts = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi, match;
  while ((match = scripts.exec(html)) !== null) {
    try {
      var parsed = JSON.parse(match[1]);
      var values = Array.isArray(parsed) ? parsed : (parsed["@graph"] || [parsed]);
      for (var i = 0; i < values.length; i++) {
        if (values[i]["@type"] === type) return values[i];
      }
    } catch (_) {}
  }
  return {};
}

function pageMeta(html, name) {
  return firstMatch(html, [new RegExp("<meta\\b[^>]*property=[\\\"']" + name + "[\\\"'][^>]*content=[\\\"']([^\\\"']+)[\\\"']", "i")]);
}

function detailValue(html, label) {
  return firstMatch(html, [new RegExp("<dt\\b[^>]*>\\s*" + label + "\\s*</dt>\\s*<dd\\b[^>]*>([\\s\\S]*?)</dd>", "i")]);
}

function releaseDate(html) {
  return detailValue(html, "발매일").replace(/\./g, "-");
}

function resourceId(value, type) {
  var id = String(value || "").replace(new RegExp("^" + PROVIDER_ID + ":" + type + ":"), "").trim();
  if (!/^\d+$/.test(id)) throw new Error("Melon " + type + " ID must be numeric");
  return id;
}

function getAlbumId(row) {
  return firstMatch(row, [
    /data-album-id\s*=\s*["'](\d+)["']/i,
    /href\s*=\s*["'][^"']*album\/detail\.htm\?[^"']*albumId=(\d+)/i,
    /href\s*=\s*["'][^"']*[?&]albumId=(\d+)[^"']*["']/i,
    /albumId(?:=|\s*[=:])\s*["']?(\d+)/i,
    /albumNo(?:=|\s*[=:])\s*["']?(\d+)/i,
    /goAlbumDetail\((?:\s*["']?)(\d+)/i,
    /albumId["']?\s*[:=]\s*["']?(\d+)/i,
    /albnm\s*[=:]\s*["']?(\d+)/i
  ]);
}

function getAlbumName(row) {
  var anchors = /<a\b[^>]*href=["'][^>]*(?:goAlbumDetail\(|\/album\/detail\.htm\?albumId=)[^>]*>([\s\S]*?)<\/a>/gi, match;
  while ((match = anchors.exec(row)) !== null) {
    var name = cleanText(match[1]);
    if (name) return name;
  }
  return "";
}

function normalizeCoverUrl(url) {
  if (!url) return "";
  url = absoluteUrl(url).replace(/^http:/i, "https:");
  // Strip Melon's transformation query to preserve the original 500px asset.
  return url.replace(/\?[^#]*$/, "").replace(/\/melon\/resize\/[^#]*$/, "");
}

function getCoverUrl(row) {
  var patterns = [
    /<a[^>]*class=["'][^"']*thumbnail[^"']*["'][^>]*>[\s\S]*?<img[^>]*src=["']([^"']+)["']/i,
    /<a[^>]*class=["'][^"']*thumbnail[^"']*["'][^>]*>[\s\S]*?<img[^>]*data-original=["']([^"']+)["']/i,
    /<img[^>]*data-original=["']([^"']+)["']/i,
    /<img[^>]*data-src=["']([^"']+)["']/i,
    /<img[^>]*data-lazy-src=["']([^"']+)["']/i,
    /<img[^>]*srcset=["']([^"']+)["']/i,
    /<img[^>]*src=["']([^"']+)["']/i,
    /background-image\s*:\s*url\(["']?([^"')]+)["']?\)/i
  ];

  for (var i = 0; i < patterns.length; i++) {
    var match = row.match(patterns[i]);

    if (!match || !match[1]) {
      continue;
    }

    var url = match[1]
      .replace(/&amp;/gi, "&")
      .split(",")[0]
      .trim()
      .split(" ")[0];

    if (!url) {
      continue;
    }

    if (
      url.indexOf("data:image") === 0 ||
      url.indexOf("blank.gif") >= 0 ||
      url.indexOf("transparent") >= 0
    ) {
      continue;
    }

    return normalizeCoverUrl(url);
  }

  return "";
}

function getDurationMs(row) {
  var millis = firstMatch(row, [/data-duration-ms\s*=\s*["'](\d+)["']/i, /duration_ms\s*[=:]\s*["']?(\d+)/i]);
  if (millis) return Number(millis);
  var seconds = firstMatch(row, [/data-duration\s*=\s*["'](\d+)["']/i]);
  if (seconds) return Number(seconds) * 1000;
  var clock = row.match(/(?:재생시간|재생 시간)[^0-9]{0,80}(\d{1,3}):(\d{2})/i);
  if (clock) return (Number(clock[1]) * 60 + Number(clock[2])) * 1000;
  return 0;
}

function isoDurationMs(value) {
  var match = String(value || "").match(/^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  return match ? Math.round((Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000) : 0;
}

function getIsrc(row) {
  return firstMatch(row, [
    /\bISRC\b[^A-Z0-9]{0,30}([A-Z]{2}[A-Z0-9]{3}\d{7})/i,
    /isrc\s*[=:]\s*["']([^"']+)["']/i
  ]).toUpperCase();
}

function parseTrackRow(row) {
  var id = getTrackId(row);

  if (!id) {
    return null;
  }

  var name = getTrackName(row);
  var artists = getArtistName(row);
  var albumName = getAlbumName(row);
  var albumId = getAlbumId(row);
  var coverUrl = getCoverUrl(row);

  if (!name || !artists) return null;

  return {
    id: String(id),
    name: name,
    artists: artists,
    artist_id: artistInfo(row).id,
    album_name: albumName,
    album_id: albumId,
    cover_url: coverUrl,
    duration_ms: getDurationMs(row),
    isrc: getIsrc(row)
  };
}

function parseTracks(html) {
  var tracks = [];
  var seen = {};

  if (!html) {
    return tracks;
  }

  var rows = html.match(
    /<tr[^>]*>[\s\S]*?<\/tr>/gi
  ) || [];

  for (var i = 0; i < rows.length; i++) {
    var track = parseTrackRow(rows[i]);

    if (!track || !track.id) {
      continue;
    }

    if (seen[track.id]) {
      continue;
    }

    seen[track.id] = true;
    tracks.push(track);
  }

  if (tracks.length === 0) {
    var listItems = html.match(
      /<li[^>]*>[\s\S]*?<\/li>/gi
    ) || [];

    for (var j = 0; j < listItems.length; j++) {
      var listTrack = parseTrackRow(listItems[j]);

      if (!listTrack || !listTrack.id) {
        continue;
      }

      if (seen[listTrack.id]) {
        continue;
      }

      seen[listTrack.id] = true;
      tracks.push(listTrack);
    }
  }

  if (tracks.length === 0) {
    var divBlocks = html.match(
      /<div[^>]*>[\s\S]*?<\/div>/gi
    ) || [];

    for (var k = 0; k < divBlocks.length; k++) {
      var divTrack = parseTrackRow(divBlocks[k]);

      if (!divTrack || !divTrack.id) {
        continue;
      }

      if (seen[divTrack.id]) {
        continue;
      }

      seen[divTrack.id] = true;
      tracks.push(divTrack);
    }
  }

  return tracks;
}

function makeTrackResult(track) {
  return {
    id: String(track.id),
    uri: PROVIDER_ID + ":track:" + String(track.id),
    type: "track",
    name: track.name || "",
    artists: track.artists || "",
    artist_id: track.artist_id || "",
    artist_url: track.artist_id ? BASE_URL + "/artist/timeline.htm?artistId=" + track.artist_id : "",
    album_artist: track.album_artist || track.artists || "",
    album_name: track.album_name || "",
    album_id: track.album_id || "",
    album_url: track.album_id ? BASE_URL + "/album/detail.htm?albumId=" + track.album_id : "",
    album_uri: track.album_id ? "melon-music:album:" + String(track.album_id) : "",
    album: {
      id: String(track.album_id || ""),
      uri: track.album_id ? "melon-music:album:" + String(track.album_id) : "",
      type: "album",
      name: track.album_name || "",
      cover_url: track.cover_url || "",
      images: track.cover_url || "",
      item_type: "album",
      provider_id: PROVIDER_ID
    },
    cover_url: track.cover_url || "",
    images: track.cover_url || "",
    item_type: "track",
    duration_ms: Number(track.duration_ms || 0),
    isrc: track.isrc || "",
    release_date: track.release_date || "",
    track_number: Number(track.track_number || 0),
    disc_number: Number(track.disc_number || 0),
    total_tracks: Number(track.total_tracks || 0),
    genre: track.genre || "",
    composer: track.composer || "",
    label: track.label || "",
    external_urls: BASE_URL + "/song/detail.htm?songId=" + String(track.id),
    external_links: { melon: "https://www.melon.com/song/detail.htm?songId=" + String(track.id), source: "https://www.melon.com/song/detail.htm?songId=" + String(track.id) },
    provider_id: PROVIDER_ID
  };
}

function makeSection(uri, title, tracks) {
  return {
    uri: uri,
    title: title,
    items: (tracks || []).map(makeTrackResult)
  };
}

function makeVirtualAlbum(id, name, tracks, cover) {
  var list = tracks || [];
  return {
    id: String(id),
    uri: PROVIDER_ID + ":album:" + String(id),
    type: "album",
    item_type: "album",
    name: name,
    artists: "Melon Music",
    album_type: "compilation",
    total_tracks: list.length,
    cover_url: cover || (list.length ? list[0].cover_url : ""),
    images: cover || (list.length ? list[0].cover_url : ""),
    provider_id: PROVIDER_ID,
    tracks: list.map(makeTrackResult)
  };
}


function playTimeMs(value) {
  var seconds = Number(value);
  return seconds > 0 ? Math.round(seconds * 1000) : 0;
}

function listNames(list, key) {
  return (Array.isArray(list) ? list : []).map(function (item) {
    return cleanText(item && item[key]);
  }).filter(Boolean).join(", ");
}

// Desktop search rows have no artwork; the mobile web results carry each

function cacheStore(cache, id, value) {
  var now = Date.now();
  Object.keys(cache).forEach(function(key) {
    if (now - cache[key].time >= CACHE_TTL_MS) delete cache[key];
  });
  var keys = Object.keys(cache);
  if (!cache[id] && keys.length >= 64) {
    keys.sort(function(a, b) { return cache[a].time - cache[b].time; });
    delete cache[keys[0]];
  }
  cache[id] = value;
}


var MELON_CHARTS = [
  { key: "top", id: "melon-top100", title: "멜론 TOP 100 실시간", path: "/chart/index.htm" },
  { key: "day", id: "melon-top100-day", title: "멜론 TOP 100 일간", path: "/chart/day/index.htm" },
  { key: "week", id: "melon-top100-week", title: "멜론 TOP 100 주간", path: "/chart/week/index.htm" },
  { key: "month", id: "melon-top100-month", title: "멜론 TOP 100 월간", path: "/chart/month/index.htm" },
  { key: "rise", id: "melon-top100-rise", title: "멜론 TOP 100 급상승", path: "/chart/rise/index.htm" },
  { key: "hot", id: "melon-hot100", title: "멜론 HOT 100", path: "/chart/hot100/index.htm" }
];
var MELON_GENRES = [
  ["GN0200", "댄스"], ["GN0300", "랩/힙합"], ["GN0400", "R&B/Soul"],
  ["GN0500", "인디음악"], ["GN0600", "록/메탈"], ["GN0700", "트로트"],
  ["GN0800", "포크/블루스"], ["GN0900", "해외 POP"], ["GN1000", "해외 록/메탈"],
  ["GN1100", "해외 일렉트로니카"], ["GN1200", "해외 랩/힙합"]
];
MELON_GENRES.forEach(function(genre) {
  MELON_CHARTS.push({ key: "genre-" + genre[0], id: "melon-genre-" + genre[0],
    title: "멜론 " + genre[1] + " 최신곡", path: "/genre/song_list.htm?gnrCode=" + genre[0] });
});

function melonChartById(id) {
  if (id === "top100") id = "melon-top100";
  for (var i = 0; i < MELON_CHARTS.length; i++) {
    if (MELON_CHARTS[i].id === id) return MELON_CHARTS[i];
  }
  return null;
}


// ---- Melon network (async port)
async function httpGet(url, headers) {
  var response = await api.fetch(url, { method: "GET", headers: headers || {} });
  var status = response && response.status;
  var ok = response && (typeof response.ok === "boolean" ? response.ok : (status >= 200 && status < 300));
  var body = "";
  if (response && ok) {
    if (typeof response.text === "function") body = await response.text();
    else if (typeof response.json === "function") body = JSON.stringify(await response.json());
    else body = String(response.body || "");
  }
  var retryAfter = 0;
  try {
    var ra = response && response.headers && typeof response.headers.get === "function" ? response.headers.get("retry-after") : "";
    retryAfter = ra ? (Number(ra) > 0 ? Number(ra) * 1000 : 0) : 0;
  } catch (_) {}
  return { ok: !!ok, status: status, body: body, retryAfter: retryAfter };
}

async function fetchHtml(url) {
  var response = await httpGet(url, {
    "User-Agent": "Mozilla/5.0",
    "Accept": "text/html,application/xhtml+xml"
  });
  if (!response.ok) {
    throw new Error("Melon HTTP " + (response.status || "no response") + ": " + url);
  }
  return response.body || "";
}

async function safeTracks(url) {
  var html = await fetchHtml(url);
  var tracks = parseTracks(html);
  if (!tracks.length) throw new Error("Melon song list was empty or unrecognized: " + url);
  return tracks;
}

async function mobileJson(path) {
  try {
    var response = await httpGet(MOBILE_API_URL + path, {
      "User-Agent": "Mozilla/5.0",
      "Accept": "application/json"
    });
    var data = response.ok ? JSON.parse(response.body || "{}") : null;
    return data && data.response && String(data.response.RESULTCODE) === "0" ? data.response : null;
  } catch (error) {
    log.warn("Melon mobile metadata unavailable: " + String(error.message || error));
    return null;
  }
}

async function fillSearchCovers(tracks, query) {
  if (!tracks.some(function (track) { return !track.cover_url; })) return;
  try {
    var response = await httpGet(MOBILE_WEB_URL + "/search/mobile4web/searchsong_list.htm?keyword=" +
      encodeURIComponent(query) + "&startIndex=1&pageSize=" + tracks.length, {
      "User-Agent": MOBILE_USER_AGENT,
      "Accept": "text/html,application/xhtml+xml"
    });
    if (!response.ok) return;
    var bySong = {}, byAlbum = {};
    (String(response.body || "").match(/<li\b[^>]*\bd-songId=["']\d+["'][^>]*>/gi) || []).forEach(function (tag) {
      var cover = normalizeCoverUrl(firstMatch(tag, [/\bd-albumImage=["']([^"']+)["']/i]));
      if (!cover) return;
      bySong[firstMatch(tag, [/\bd-songId=["'](\d+)["']/i])] = cover;
      byAlbum[firstMatch(tag, [/\bd-albumId=["'](\d+)["']/i])] = cover;
    });
    tracks.forEach(function (track) {
      track.cover_url = track.cover_url || bySong[track.id] || byAlbum[track.album_id] || "";
    });
  } catch (error) {
    log.warn("Melon search artwork unavailable: " + String(error.message || error));
  }
}

async function searchTracks(query, limit) {
  if (!query || !String(query).trim()) return [];
  var url = BASE_URL + "/search/song/index.htm?q=" + encodeURIComponent(String(query).trim());
  var html = await fetchHtml(url), tracks = parseTracks(html);
  if (!tracks.length && !/검색결과가 없습니다|검색 결과가 없습니다|검색된 결과가 없습니다|검색된 곡이 없습니다|결과가 없습니다/.test(cleanText(html))) {
    throw new Error("Melon search response was unrecognized: " + url);
  }
  var count = Number(limit);
  if (!(count > 0)) count = 50;
  tracks = tracks.slice(0, Math.min(100, count));
  if (tracks.length) await fillSearchCovers(tracks, String(query).trim());
  return tracks.map(makeTrackResult);
}

async function getTrack(trackId) {
  var id = resourceId(trackId, "track");
  var cached = TRACK_CACHE[id];
  if (cached && Date.now() - cached.time < CACHE_TTL_MS) return cached.track;
  var html = await fetchHtml(BASE_URL + "/song/detail.htm?songId=" + id);
  var page = structuredData(html, "MusicRecording");
  var detail = elementContent(html, "div", "section_info");
  var artist = artistInfo(elementContent(detail, "div", "artist"));
  var actualId = firstMatch(page.sameAs || pageMeta(html, "og:url"), [/songId=(\d+)/i]);
  var metaId = firstMatch(pageMeta(html, "og:url"), [/songId=(\d+)/i]);
  if (actualId && actualId !== id) throw new Error("Melon returned another track: " + actualId);
  if (metaId && metaId !== id) throw new Error("Melon returned another track: " + metaId);
  var album = page.inAlbum || {};
  var track = {
    id: id,
    name: cleanText(page.name || visibleText(elementContent(detail, "div", "song_name"))),
    artists: artist.name,
    artist_id: artist.id,
    album_name: cleanText(album.name || detailValue(detail, "앨범")),
    album_id: firstMatch(album["@id"] || "", [/albumId=(\d+)/i]) || getAlbumId(detail),
    cover_url: normalizeCoverUrl(page.image || pageMeta(html, "og:image")),
    duration_ms: isoDurationMs(page.duration) || getDurationMs(detail),
    isrc: page.isrcCode || getIsrc(detail),
    release_date: releaseDate(detail),
    genre: detailValue(detail, "장르")
  };
  if (!track.name || !track.artists || !track.album_id || !track.album_name) {
    throw new Error("Melon track metadata was incomplete or unrecognized: " + id);
  }
  if (!track.duration_ms) {
    var info = await mobileJson("/song/info.json?songId=" + id);
    var song = info && info.SONGINFO;
    if (song && String(song.SONGID) === id) {
      track.duration_ms = playTimeMs(song.PLAYTIME);
      track.genre = track.genre || listNames(info.GENRELIST, "GENRENAME");
      track.composer = listNames(info.CMPSRLIST, "ARTISTNAME");
    }
  }
  var result = makeTrackResult(track);
  cacheStore(TRACK_CACHE, id, { time: Date.now(), track: result });
  return result;
}

async function albumSongs(id) {
  var listing = await mobileJson("/album/song/list.json?albumId=" + id), songs = {};
  ((listing && listing.CDLIST) || []).forEach(function (cd) {
    (cd.SONGLIST || []).forEach(function (song) {
      if (song.ALBUMID && String(song.ALBUMID) !== id) return;
      songs[String(song.SONGID)] = { disc: Number(cd.CDNO) || 0, number: Number(song.TRACKNO) || 0,
        duration: playTimeMs(song.PLAYTIME) };
    });
  });
  return songs;
}

async function getAlbum(albumId) {
  var id = String(albumId || "").replace(PROVIDER_ID + ":album:", "").trim();
  var chart = melonChartById(id);
  if (chart) {
    var cached = await chartTracks(chart.key);
    return makeVirtualAlbum(id, chart.title, cached, cached[0].cover_url);
  }
  id = resourceId(id, "album");
  var cachedAlbum = ALBUM_CACHE[id];
  if (cachedAlbum && Date.now() - cachedAlbum.time < CACHE_TTL_MS) return cachedAlbum.value;
  var html = await fetchHtml(BASE_URL + "/album/detail.htm?albumId=" + id);
  var page = structuredData(html, "MusicAlbum");
  var detail = elementContent(html, "div", "section_info");
  var name = cleanText(page.name || visibleText(elementContent(detail, "div", "song_name")));
  var actualId = firstMatch(page.sameAs || pageMeta(html, "og:url"), [/albumId=(\d+)/i]);
  var metaId = firstMatch(pageMeta(html, "og:url"), [/albumId=(\d+)/i]);
  if (actualId && actualId !== id) throw new Error("Melon returned another album: " + actualId);
  if (metaId && metaId !== id) throw new Error("Melon returned another album: " + metaId);
  var artist = artistInfo(elementContent(detail, "div", "artist"));
  var cover = normalizeCoverUrl(page.image || pageMeta(html, "og:image"));
  var date = releaseDate(detail), genre = detailValue(detail, "장르"), label = detailValue(detail, "발매사");
  var tracks = parseTracks(elementContent(html, "div", "service_list_song"));
  if (!name || !artist.name || !tracks.length) throw new Error("Melon album metadata was incomplete or unrecognized: " + id);
  var songs = tracks.every(function (track) { return track.duration_ms; }) ? {} : await albumSongs(id);
  tracks = tracks.map(function (track, index) {
    var song = songs[track.id] || {};
    track.album_id = id;
    track.album_name = name;
    track.album_artist = artist.name;
    track.cover_url = cover;
    track.release_date = date;
    track.track_number = song.number || index + 1;
    track.total_tracks = tracks.length;
    track.disc_number = song.disc || 1;
    track.duration_ms = track.duration_ms || song.duration || 0;
    track.genre = genre;
    track.label = label;
    return makeTrackResult(track);
  });
  var album = {
    id: id, uri: PROVIDER_ID + ":album:" + id, type: "album", item_type: "album",
    name: name, artists: artist.name, artist_id: artist.id,
    total_tracks: tracks.length, album_type: "album",
    cover_url: cover, images: cover, release_date: date,
    provider_id: PROVIDER_ID, tracks: tracks
  };
  cacheStore(ALBUM_CACHE, id, { time: Date.now(), value: album });
  return album;
}

async function chartTracks(key) {
  var definition = null;
  for (var i = 0; i < MELON_CHARTS.length; i++) {
    if (MELON_CHARTS[i].key === key) definition = MELON_CHARTS[i];
  }
  if (!definition) throw new Error("Unknown Melon chart: " + key);
  var cached = FEED_CACHE[key];
  if (cached && Date.now() - cached.time < CACHE_TTL_MS) return cached.tracks;
  var tracks = (await safeTracks(BASE_URL + definition.path)).slice(0, 100);
  if (!tracks.length) throw new Error("Melon chart is unavailable: " + key);
  cacheStore(FEED_CACHE, key, { time: Date.now(), tracks: tracks });
  return tracks;
}


// ---------------------------------------------------------------- settings and storage
var DEFAULTS = { itunes: true, deezer: true, melon: "auto", country: "US", writeTags: false, limit: 40, scope: "missing", strategy: "fast" };
var CFG = Object.assign({ gaps: { itunes: 2500, deezer: 150, melon: 400 }, backoffMs: 4000, concurrency: 4 }, DEFAULTS);
var MIN_USE = 0.72;     // a candidate below this is never used for any field
var MIN_AUTO = 0.8;     // fills are pre-ticked only at or above this confidence

async function loadSettings() {
  try {
    var raw = await api.storage.get("mf_settings");
    if (raw) {
      var saved = JSON.parse(raw);
      Object.keys(DEFAULTS).forEach(function (k) { if (saved[k] !== undefined) CFG[k] = saved[k]; });
    }
  } catch (_) {}
}

async function saveSettings() {
  try {
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) { out[k] = CFG[k]; });
    await api.storage.set("mf_settings", JSON.stringify(out));
  } catch (_) {}
}

async function loadHistory() {
  try { return JSON.parse((await api.storage.get("mf_history")) || "[]") || []; } catch (_) { return []; }
}

async function saveHistory(list) {
  try { await api.storage.set("mf_history", JSON.stringify(list.slice(0, 20))); } catch (_) {}
}

// ---------------------------------------------------------------- text matching
function hasHangul(s) { return /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(String(s || "")); }
function isBlank(v) { return v == null || v === "" || v === 0 || /^(?:<?unknown(?: artist| album| genre)?>?|n\/a)$/i.test(String(v).trim()); }

function normTitle(value) {
  var s = String(value || "").toLowerCase()
    .replace(/\((?:feat|ft)\.?[^)]*\)|\[(?:feat|ft)\.?[^\]]*\]/g, " ")
    .replace(/\s[-–]\s(?:remaster(?:ed)?|\d{4} remaster).*$/i, " ")
    .replace(/\((?:remaster(?:ed)?|\d{4} remaster(?:ed)?)[^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return s;
}

function fullNorm(value) { return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }

function bigrams(s) {
  var out = {}, t = " " + s + " ";
  for (var i = 0; i < t.length - 1; i++) { var g = t.slice(i, i + 2); out[g] = (out[g] || 0) + 1; }
  return out;
}

function dice(a, b) {
  if (!a || !b) return 0;
  var x = bigrams(a), y = bigrams(b), hit = 0, nx = 0, ny = 0, k;
  for (k in x) { nx += x[k]; if (y[k]) hit += Math.min(x[k], y[k]); }
  for (k in y) ny += y[k];
  return nx + ny ? (2 * hit) / (nx + ny) : 0;
}

function titleSim(a, b) {
  var x = normTitle(a), y = normTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  var contains = (x.indexOf(y) >= 0 || y.indexOf(x) >= 0) ? 0.8 : 0;
  return Math.max(dice(x, y), contains);
}

function artistList(value) {
  return String(value || "").split(/\s*(?:,|&|\/|;|·|\bfeat\.?\s|\bft\.?\s|\bwith\b|\bx\b|\band\b)\s*/i).map(fullNorm).filter(Boolean);
}

function nameSim(x, y) {
  if (x === y) return 1;
  if (x.indexOf(y) >= 0 || y.indexOf(x) >= 0) return 0.9;
  return dice(x, y);
}

function artistSim(a, b) {
  var A = artistList(a), B = artistList(b);
  if (!A.length || !B.length) return 0.5;
  function side(P, Q) {
    var total = 0;
    P.forEach(function (p) { total += Math.max.apply(null, Q.map(function (q) { return nameSim(p, q); })); });
    return total / P.length;
  }
  return Math.max(side(A, B), side(B, A));
}

function versionTag(s) {
  var m = String(s || "").toLowerCase().match(/remix|\blive\b|instrumental|acoustic|karaoke|sped up|slowed|\bmr\b|\binst\b/g);
  return m ? m.sort().join("|") : "";
}

function secs(v) {
  var n = Number(v) || 0;
  return n > 10000 ? n / 1000 : n;
}

function scoreCand(local, cand) {
  var ts = titleSim(local.title, cand.title);
  var as = isBlank(local.artist) ? 0.5 : artistSim(local.artist, cand.artist);
  var score;
  if (local.duration && cand.duration) {
    var d = Math.abs(local.duration - cand.duration);
    var ds = d <= 2 ? 1 : d <= 5 ? 0.7 : d <= 10 ? 0.3 : 0;
    score = 0.5 * ts + 0.3 * as + 0.2 * ds;
  } else {
    score = 0.6 * ts + 0.4 * as;
  }
  if (ts < 0.5) score *= 0.5;
  if (versionTag(local.title) !== versionTag(cand.title)) score -= 0.15;
  return Math.max(0, Math.min(1, score));
}

// ---------------------------------------------------------------- local track reading
function pick(t, keys) {
  for (var i = 0; i < keys.length; i++) {
    var v = t[keys[i]];
    if (v != null && v !== "") return v;
  }
  return "";
}

function yearOf(v) {
  var n = parseInt(String(v || "").slice(0, 4), 10);
  return n > 1000 && n < 3000 ? n : 0;
}

function readLocal(t) {
  return {
    id: t.id, raw: t,
    title: String(pick(t, ["title", "name"])),
    artist: String(pick(t, ["artist", "artists"])),
    album: String(pick(t, ["album", "album_name"])),
    genre: String(pick(t, ["genre"])),
    year: yearOf(pick(t, ["year"])) || yearOf(pick(t, ["release_date", "date"])),
    track_number: Number(pick(t, ["track_number", "trackNumber", "track_no"])) || 0,
    disc_number: Number(pick(t, ["disc_number", "discNumber", "disc_no"])) || 0,
    duration: secs(pick(t, ["duration", "duration_secs", "duration_ms"])),
    cover: String(pick(t, ["cover_url", "cover", "cover_path", "artwork_url", "artwork", "album_art"]))
  };
}

function isExternal(t) { return !!(t && t.source_type && t.external_id); }

// ---------------------------------------------------------------- request pacing, cooldown, circuit breaker
var LIM = {};
var NOTES = {};
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function limiter(key) {
  if (!LIM[key]) LIM[key] = { gap: CFG.gaps[key] || 0, base: CFG.gaps[key] || 0, ok: 0, fails: 0, until: 0, last: 0, tail: Promise.resolve(), disabled: false };
  return LIM[key];
}

function resetLimiters() { LIM = {}; NOTES = {}; }
function isPaused(key) { return !!(LIM[key] && LIM[key].disabled); }

// Serialises requests per host and honours cooldowns set by rate-limit responses.
function gate(key) {
  var L = limiter(key);
  var mine = L.tail.then(async function () {
    var wait = Math.max(L.until - Date.now(), L.last + L.gap - Date.now(), 0);
    if (wait) await sleep(wait);
    L.last = Date.now();
  });
  L.tail = mine.catch(function () {});
  return mine;
}

function rateLimited(key, retryAfterMs) {
  var L = limiter(key);
  L.fails++;
  L.ok = 0;
  L.gap = Math.min(Math.max(L.gap, 500) * 1.5, 15000);
  var wait = retryAfterMs || Math.min(60000, CFG.backoffMs * Math.pow(2, L.fails - 1));
  L.until = Date.now() + wait;
  if (L.fails >= 3) { L.disabled = true; NOTES[key] = "paused after repeated rate limits"; }
  else NOTES[key] = "rate limited, cooling down";
}

function requestOk(key) {
  var L = limiter(key);
  L.fails = 0;
  if (++L.ok >= 10 && L.gap > L.base) { L.gap = Math.max(L.base, L.gap * 0.85); L.ok = 0; }
  if (!L.disabled) delete NOTES[key];
}

// Short text for the progress line: which sources are cooling down or paused.
function limiterStatus() {
  var out = [];
  Object.keys(LIM).forEach(function (key) {
    var L = LIM[key], label = SOURCES[key] ? SOURCES[key].label : key;
    if (L.disabled) out.push(label + " paused (rate limited)");
    else if (L.until > Date.now()) out.push(label + " cooling down " + Math.ceil((L.until - Date.now()) / 1000) + "s");
  });
  return out.join(" · ");
}

function pausedSources() {
  return Object.keys(LIM).filter(function (k) { return LIM[k].disabled; }).map(function (k) { return SOURCES[k] ? SOURCES[k].label : k; });
}

async function getJson(url, key) {
  for (var attempt = 0; attempt < 4; attempt++) {
    if (isPaused(key)) throw new Error(key + " paused after repeated rate limits");
    await gate(key);
    var r = await httpGet(url, { "Accept": "application/json" });
    if (r.status === 429 || r.status === 503 || (r.status === 403 && key === "itunes")) {
      rateLimited(key, r.retryAfter);
      continue;
    }
    if (!r.ok) throw new Error(key + " HTTP " + (r.status || "no response"));
    var data = JSON.parse(r.body || "{}");
    if (data && data.error) {
      var quota = data.error.code === 4 || /quota|limit/i.test(String(data.error.message || ""));
      if (quota) { rateLimited(key, 0); continue; }
      throw new Error(key + ": " + (data.error.message || data.error.type || "error"));
    }
    requestOk(key);
    return data;
  }
  throw new Error(key + " rate limited");
}

// ---------------------------------------------------------------- sources
function mapItunes(r) {
  return {
    source: "itunes", id: String(r.trackId), title: r.trackName, artist: r.artistName, album: r.collectionName || "",
    album_artist: r.collectionArtistName || r.artistName, duration: (r.trackTimeMillis || 0) / 1000,
    cover: r.artworkUrl100 ? r.artworkUrl100.replace(/\/\d+x\d+(?:bb)?\.(jpg|png)$/i, "/1200x1200bb.$1") : "",
    genre: r.primaryGenreName || "", release_date: String(r.releaseDate || "").slice(0, 10),
    track_number: r.trackNumber || 0, disc_number: r.discNumber || 0
  };
}

async function searchItunes(local) {
  var url = "https://itunes.apple.com/search?media=music&entity=song&limit=10&country=" + encodeURIComponent(CFG.country) +
    "&term=" + encodeURIComponent((local.title + " " + (isBlank(local.artist) ? "" : local.artist)).trim());
  var data = await getJson(url, "itunes");
  return (data.results || []).filter(function (r) { return r.trackName; }).map(mapItunes);
}

async function searchDeezer(local) {
  function url(q) { return "https://api.deezer.com/search?limit=10&q=" + encodeURIComponent(q); }
  var list = [];
  if (!isBlank(local.artist)) {
    list = (await getJson(url('artist:"' + local.artist + '" track:"' + local.title + '"'), "deezer")).data || [];
  }
  if (!list.length) list = (await getJson(url((local.title + " " + (isBlank(local.artist) ? "" : local.artist)).trim()), "deezer")).data || [];
  return list.filter(function (r) { return r.title; }).map(function (r) {
    return {
      source: "deezer", id: String(r.id), title: r.title, artist: r.artist && r.artist.name || "",
      album: r.album && r.album.title || "", album_id: r.album && r.album.id,
      duration: r.duration || 0, cover: r.album && (r.album.cover_xl || r.album.cover_big) || ""
    };
  });
}

async function detailDeezer(c) {
  var tr = await getJson("https://api.deezer.com/track/" + c.id, "deezer");
  c.isrc = tr.isrc || "";
  c.track_number = tr.track_position || 0;
  c.disc_number = tr.disk_number || 0;
  c.release_date = tr.release_date || "";
  var albumId = tr.album && tr.album.id || c.album_id;
  if (albumId) {
    var al = await getJson("https://api.deezer.com/album/" + albumId, "deezer");
    c.genre = al.genres && al.genres.data && al.genres.data[0] && al.genres.data[0].name || "";
    c.label = al.label || "";
    c.release_date = al.release_date || c.release_date;
    c.album_artist = al.artist && al.artist.name || "";
  }
}

async function searchMelonSource(local) {
  await gate("melon");
  var found = await searchTracks((local.title + " " + (isBlank(local.artist) ? "" : local.artist)).trim(), 8);
  return found.map(function (r) {
    return { source: "melon", id: r.id, title: r.name, artist: r.artists, album: r.album_name, album_id: r.album_id,
      duration: 0, cover: r.cover_url };
  });
}

async function detailMelon(c) {
  await gate("melon");
  var d = await getTrack(c.id);
  c.duration = (d.duration_ms || 0) / 1000;
  c.genre = d.genre || "";
  c.release_date = d.release_date || "";
  c.album = d.album_name || c.album;
  c.cover = d.cover_url || c.cover;
  if (d.album_id) {
    try {
      await gate("melon");
      var al = await getAlbum(d.album_id);
      var mine = (al.tracks || []).filter(function (t) { return String(t.id) === String(c.id); })[0];
      if (mine) { c.track_number = mine.track_number || 0; c.disc_number = mine.disc_number || 0; }
      c.album_artist = al.artists || "";
      c.cover = al.cover_url || c.cover;
    } catch (error) { log.warn("Melon album lookup failed: " + (error && error.message || error)); }
  }
}

// One lookup per album returns the whole tracklist, so every track of that album is matched locally
// with no further requests.
function pickAlbum(results, titleOf, artistOf, album, artist) {
  var best = null;
  results.forEach(function (r) {
    var score = 0.6 * titleSim(album, titleOf(r)) + 0.4 * (artist ? artistSim(artist, artistOf(r)) : 0.5);
    if (!best || score > best.score) best = { r: r, score: score };
  });
  return best && best.score >= 0.7 ? best.r : null;
}

async function albumDeezer(album, artist) {
  function url(q) { return "https://api.deezer.com/search/album?limit=5&q=" + encodeURIComponent(q); }
  var res = (await getJson(url((artist ? 'artist:"' + artist + '" ' : "") + 'album:"' + album + '"'), "deezer")).data || [];
  if (!res.length) res = (await getJson(url((album + " " + artist).trim()), "deezer")).data || [];
  var hit = pickAlbum(res, function (r) { return r.title; }, function (r) { return r.artist && r.artist.name; }, album, artist);
  if (!hit) return [];
  var al = await getJson("https://api.deezer.com/album/" + hit.id, "deezer");
  var tracks = al.tracks && al.tracks.data || [];
  if (!tracks.length || (al.nb_tracks && tracks.length < al.nb_tracks)) {
    tracks = (await getJson("https://api.deezer.com/album/" + hit.id + "/tracks?limit=200", "deezer")).data || [];
  }
  var genre = al.genres && al.genres.data && al.genres.data[0] && al.genres.data[0].name || "";
  return tracks.map(function (t) {
    return { source: "deezer", id: String(t.id), title: t.title, artist: t.artist && t.artist.name || al.artist && al.artist.name || "",
      album: al.title, album_id: hit.id, duration: t.duration || 0, cover: al.cover_xl || al.cover_big || "", genre: genre,
      label: al.label || "", release_date: al.release_date || "", track_number: t.track_position || 0, disc_number: t.disk_number || 0,
      album_artist: al.artist && al.artist.name || "", fromAlbum: true };
  });
}

async function albumItunes(album, artist) {
  var url = "https://itunes.apple.com/search?media=music&entity=album&limit=5&country=" + encodeURIComponent(CFG.country) +
    "&term=" + encodeURIComponent((artist + " " + album).trim());
  var res = (await getJson(url, "itunes")).results || [];
  var hit = pickAlbum(res, function (r) { return r.collectionName; }, function (r) { return r.artistName; }, album, artist);
  if (!hit) return [];
  var look = await getJson("https://itunes.apple.com/lookup?entity=song&country=" + encodeURIComponent(CFG.country) + "&id=" + hit.collectionId, "itunes");
  return (look.results || []).filter(function (r) { return r.trackName && r.wrapperType !== "collection"; }).map(function (r) {
    var c = mapItunes(r);
    c.fromAlbum = true;
    return c;
  });
}

var SOURCES = {
  itunes: { label: "iTunes", search: searchItunes, detail: null, album: albumItunes },
  deezer: { label: "Deezer", search: searchDeezer, detail: detailDeezer, album: albumDeezer },
  melon: { label: "Melon", search: searchMelonSource, detail: detailMelon, album: null }
};

function activeSources(local) {
  var keys = [];
  if (CFG.deezer) keys.push("deezer");
  var korean = hasHangul(local.title + local.artist + local.album);
  if (CFG.melon === "always" || (CFG.melon === "auto" && korean)) keys.push("melon");
  if (CFG.itunes) keys.push("itunes");
  return keys;
}

var SEARCH_CACHE = {};
var ALBUM_LISTS = {};

// ---------------------------------------------------------------- matching and proposals
var FIELDS = ["cover", "title", "artist", "album", "genre", "year", "track_number", "disc_number"];
var LABELS = { cover: "Cover", title: "Title", artist: "Artist", album: "Album", genre: "Genre", year: "Year", track_number: "Track #", disc_number: "Disc #" };

function candValue(c, f) {
  if (f === "year") return yearOf(c.release_date);
  var v = c[f];
  return v == null || v === "" || v === 0 ? "" : v;
}

function fieldOrder(f, korean) {
  if (f === "cover") return ["itunes", "deezer", "melon"];
  if (f === "title" || f === "artist" || f === "album") return korean ? ["melon", "itunes", "deezer"] : ["itunes", "deezer", "melon"];
  if (f === "genre") return ["itunes", "melon", "deezer"];
  if (f === "year") return ["itunes", "deezer", "melon"];
  return ["deezer", "itunes", "melon"];
}

function currentOf(local, f) {
  if (f === "year" || f === "track_number" || f === "disc_number") return local[f] || 0;
  return local[f] || "";
}

function buildProposal(local, cands) {
  var usable = cands.filter(function (c) { return c.score >= MIN_USE; });
  var top = cands.slice().sort(function (a, b) { return b.score - a.score; })[0];
  var conf = top ? top.score : 0;
  if (usable.length > 1 && normTitle(usable[0].title) === normTitle(usable[1].title)) conf = Math.min(1, conf + 0.05);
  var korean = hasHangul(local.title + local.artist + local.album);
  var fields = {}, actionable = 0;
  FIELDS.forEach(function (f) {
    var current = currentOf(local, f);
    var options = [];
    fieldOrder(f, korean).forEach(function (src) {
      usable.filter(function (c) { return c.source === src; }).forEach(function (c) {
        var v = candValue(c, f);
        if (v && !options.some(function (o) { return String(o.value) === String(v); })) options.push({ src: src, value: v });
      });
    });
    if (!options.length) return;
    var chosen = options[0], state;
    if (isBlank(current)) state = "fill";
    else if (f === "cover") state = String(current) === String(chosen.value) ? "same" : "change";
    else if (fullNorm(current) === fullNorm(chosen.value)) state = "same";
    else state = "change";
    if (state === "same") return;
    fields[f] = { key: f, current: current, options: options, value: chosen.value, src: chosen.src, state: state,
      checked: state === "fill" && conf >= MIN_AUTO };
    actionable++;
  });
  return { local: local, cands: cands, conf: conf, fields: fields, open: false,
    status: !usable.length ? "nomatch" : actionable ? "found" : "ok" };
}

// Detail requests (track and album pages) are only worth it when something we can fill is missing.
function needsDetail(local) { return !local.genre || !local.year || !local.track_number; }

var FAST_STOP = 0.88;

async function bestFrom(key, local) {
  var fromAlbum = ALBUM_LISTS[fullNorm(local.album)];
  var list = fromAlbum && fromAlbum[key];
  if (list && list.length) {
    var scored = list.map(function (c) { var x = Object.assign({}, c); x.score = scoreCand(local, x); return x; })
      .sort(function (a, b) { return b.score - a.score; });
    if (scored[0].score >= MIN_USE) return scored[0];
  }
  if (isPaused(key)) return null;
  var ck = key + "|" + fullNorm(local.title) + "|" + fullNorm(local.artist);
  if (!SEARCH_CACHE[ck]) {
    SEARCH_CACHE[ck] = SOURCES[key].search(local);
    SEARCH_CACHE[ck].catch(function () { delete SEARCH_CACHE[ck]; });   // never cache a failure
  }
  var found = (await SEARCH_CACHE[ck]).map(function (c) { return Object.assign({}, c); });
  found.forEach(function (c) { c.score = scoreCand(local, c); });
  found.sort(function (a, b) { return b.score - a.score; });
  var best = found[0];
  if (!best || best.score < 0.6) return null;
  if (SOURCES[key].detail && needsDetail(local)) {
    try { await SOURCES[key].detail(best); } catch (error) { log.warn(key + " detail failed: " + (error && error.message || error)); }
    best.score = scoreCand(local, best);
  }
  return best;
}

async function analyze(track) {
  var local = readLocal(track);
  if (!local.title) return { local: local, cands: [], conf: 0, fields: {}, status: "nomatch" };
  var keys = activeSources(local), cands = [];
  async function one(key) {
    try { return await bestFrom(key, local); }
    catch (error) { log.warn(key + " search failed: " + (error && error.message || error)); return null; }
  }
  if (CFG.strategy === "fast") {
    // Ask sources in order and stop at the first confident match.
    for (var i = 0; i < keys.length; i++) {
      var best = await one(keys[i]);
      if (best) { cands.push(best); if (best.score >= FAST_STOP) break; }
    }
  } else {
    (await Promise.all(keys.map(one))).forEach(function (b) { if (b) cands.push(b); });
  }
  return buildProposal(local, cands);
}

// Group tracks by album and fetch each album's tracklist once.
async function prefetchAlbums(tracks, onProgress) {
  ALBUM_LISTS = {};
  var groups = {};
  tracks.forEach(function (t) {
    var l = readLocal(t);
    if (isBlank(l.album)) return;
    var k = fullNorm(l.album);
    (groups[k] = groups[k] || { album: l.album, locals: [] }).locals.push(l);
  });
  var keys = Object.keys(groups).filter(function (k) { return groups[k].locals.length >= 2; });
  for (var i = 0; i < keys.length; i++) {
    var g = groups[keys[i]], counts = {}, top = "", topN = 0;
    g.locals.forEach(function (l) {
      var a = fullNorm(l.artist);
      if (!a) return;
      counts[a] = (counts[a] || 0) + 1;
      if (counts[a] > topN) { topN = counts[a]; top = l.artist; }
    });
    var artist = topN / g.locals.length >= 0.6 ? top : "";   // compilations: search by album name only
    var lists = {};
    if (onProgress) onProgress(i + 1, keys.length, g.album);
    if (CFG.deezer && !isPaused("deezer")) {
      try { lists.deezer = await SOURCES.deezer.album(g.album, artist); } catch (error) { log.warn("Deezer album lookup failed: " + (error && error.message || error)); }
    }
    var needItunes = CFG.itunes && !isPaused("itunes") && (CFG.strategy !== "fast" || !(lists.deezer && lists.deezer.length));
    if (needItunes) {
      try { lists.itunes = await SOURCES.itunes.album(g.album, artist); } catch (error) { log.warn("iTunes album lookup failed: " + (error && error.message || error)); }
    }
    ALBUM_LISTS[keys[i]] = lists;
  }
  return keys.length;
}

// Analyse tracks with a small worker pool. Requests to each host are still serialised by gate().
async function analyzeAll(tracks, onDone, shouldStop) {
  var out = new Array(tracks.length), next = 0, done = 0;
  async function worker() {
    while (next < tracks.length) {
      if (shouldStop && shouldStop()) return;
      var i = next++, p;
      try { p = await analyze(tracks[i]); }
      catch (error) { p = { local: readLocal(tracks[i]), cands: [], conf: 0, fields: {}, status: "error", error: String(error && error.message || error) }; }
      out[i] = p;
      done++;
      if (onDone) onDone(done, tracks[i], out);
    }
  }
  var n = Math.max(1, Math.min(CFG.concurrency || 4, tracks.length));
  var workers = [];
  for (var w = 0; w < n; w++) workers.push(worker());
  await Promise.all(workers);
  return out.filter(Boolean);
}

// ---------------------------------------------------------------- applying and undo
var HOST_UPDATE_NAMES = ["updateTrack", "updateTrackMetadata", "updateTrackInfo", "editTrack", "setTrackMetadata"];

function hostUpdate() {
  var lib = api && api.library;
  if (!lib) return null;
  for (var i = 0; i < HOST_UPDATE_NAMES.length; i++) {
    var name = HOST_UPDATE_NAMES[i];
    if (typeof lib[name] === "function") return function (id, patch, opts) { return lib[name](id, patch, opts); };
  }
  return null;
}

var TEXT_FIELDS = ["title", "artist", "album", "genre", "year", "track_number", "disc_number"];
function isUrl(v) { return /^https?:\/\//i.test(String(v || "")); }

function collectChecked(results) {
  var out = [];
  results.forEach(function (p) {
    var chosen = Object.keys(p.fields).filter(function (k) { return p.fields[k].checked; });
    if (chosen.length) out.push({ proposal: p, fields: chosen });
  });
  return out;
}

// One commit path for auto-fix, manual edits and bulk overrides.
// item: { id, title, cover: {value, current} | null, text: { field: {value, current} } }
async function commit(items, source) {
  var update = hostUpdate();
  var batch = { id: Date.now(), when: new Date().toISOString(), source: source || "auto", items: [] };
  var summary = { tracks: 0, covers: 0, texts: 0, failed: 0, textSkipped: 0 };
  for (var i = 0; i < items.length; i++) {
    var it = items[i], rec = { id: it.id, title: it.title, old: {}, applied: [] };
    try {
      if (it.cover) {
        await api.library.updateTrackCoverUrl(it.id, it.cover.value);
        rec.applied.push("cover");
        if (isUrl(it.cover.current)) rec.old.cover = it.cover.current;
        summary.covers++;
      }
      var keys = Object.keys(it.text || {});
      if (keys.length) {
        if (update) {
          var patch = {};
          keys.forEach(function (k) { patch[k] = it.text[k].value; });
          await update(it.id, patch, { writeTags: !!CFG.writeTags });
          keys.forEach(function (k) { rec.applied.push(k); rec.old[k] = it.text[k].current; });
          summary.texts += keys.length;
        } else {
          summary.textSkipped += keys.length;
        }
      }
    } catch (error) {
      summary.failed++;
      log.warn("Apply failed for " + it.title + ": " + (error && error.message || error));
    }
    if (rec.applied.length) { summary.tracks++; batch.items.push(rec); }
  }
  if (batch.items.length) {
    var history = await loadHistory();
    history.unshift(batch);
    await saveHistory(history);
  }
  return summary;
}

async function applyChecked(results) {
  var items = collectChecked(results).map(function (w) {
    var p = w.proposal, item = { id: p.local.id, title: p.local.title, cover: null, text: {} };
    w.fields.forEach(function (k) {
      var f = p.fields[k];
      if (k === "cover") item.cover = { value: f.value, current: f.current };
      else item.text[k] = { value: f.value, current: f.current };
    });
    return item;
  });
  return commit(items, "auto");
}

async function loadLibraryTracks() {
  return (await api.library.getTracks()) || [];
}

async function undoBatch(batchId) {
  var history = await loadHistory();
  var batch = history.filter(function (b) { return b.id === batchId; })[0];
  var res = { restored: 0, skipped: 0, failed: 0 };
  if (!batch) return res;
  var update = hostUpdate();
  for (var i = 0; i < batch.items.length; i++) {
    var item = batch.items[i], textOld = {};
    try {
      item.applied.forEach(function (k) {
        if (k === "cover") return;
        if (item.old[k] !== undefined) textOld[k] = item.old[k];
      });
      if (item.applied.indexOf("cover") >= 0) {
        if (item.old.cover) { await api.library.updateTrackCoverUrl(item.id, item.old.cover); res.restored++; }
        else res.skipped++;
      }
      if (Object.keys(textOld).length) {
        if (update) { await update(item.id, textOld, { writeTags: false }); res.restored += Object.keys(textOld).length; }
        else res.skipped += Object.keys(textOld).length;
      }
    } catch (error) { res.failed++; }
  }
  await saveHistory(history.filter(function (b) { return b.id !== batchId; }));
  return res;
}

// ---------------------------------------------------------------- scope
function missingAny(l) {
  return isBlank(l.cover) || isBlank(l.album) || isBlank(l.genre) || !l.year;
}

async function pickTracks(scope, limit) {
  var all = (await api.library.getTracks()) || [];
  if (scope === "current") {
    var cur = null;
    try { cur = await api.player.getCurrentTrack(); } catch (_) {}
    if (!cur) return [];
    var inLib = all.filter(function (t) { return t.id === cur.id; })[0];
    return [inLib || cur];
  }
  var list = all.filter(function (t) { return !isExternal(t); });
  if (scope === "nocover") list = list.filter(function (t) { return isBlank(readLocal(t).cover); });
  else if (scope === "missing") list = list.filter(function (t) { return missingAny(readLocal(t)); });
  return list.slice(0, Math.max(1, Number(limit) || 40));
}

// ---------------------------------------------------------------- UI
var STYLE_ID = "metadata-fixer-style";
var SLOT = "playerbar:menu";
var S = { tab: "library", view: "setup", results: [], scan: null, msg: "", history: [] };
var L = { tracks: null, loading: false, q: "", filter: "all", sort: "title", shown: 60, sel: {}, edit: null, bulk: false };
var E = null;
var ui = { root: null, overlay: null, button: null, body: null, tabs: null, timer: null };

var CSS = [
  ".mf-pb{display:flex;align-items:center;gap:8px;min-height:44px;width:100%;padding:0 12px;background:transparent;border:0;color:inherit;cursor:pointer;font:inherit}",
  ".mf-overlay{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:99998;display:none}",
  ".mf-overlay.open{display:block}",
  ".mf-root{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:min(780px,96vw);height:min(760px,92vh);display:none;flex-direction:column;padding:14px;background:var(--bg-surface,#1b1b1f);border:1px solid var(--border-color,#333);border-radius:var(--radius-md,14px);color:var(--text-primary,#eee);font-size:13px;z-index:99999;box-shadow:0 24px 70px rgba(0,0,0,.55)}",
  ".mf-root.open{display:flex}",
  ".mf-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px 10px}",
  ".mf-head b{font-size:15px}",
  ".mf-tabs{display:flex;gap:4px;margin-bottom:10px;padding:3px;background:var(--bg-base,#111);border-radius:var(--radius-sm,8px)}",
  ".mf-tab{flex:1;min-height:38px;border:0;background:transparent;color:var(--text-secondary,#aaa);border-radius:var(--radius-sm,6px);cursor:pointer;font:inherit}",
  ".mf-tab[aria-selected=true]{background:var(--bg-surface,#26262b);color:var(--text-primary,#eee);font-weight:600;box-shadow:0 1px 0 rgba(255,255,255,.06) inset}",
  ".mf-body{flex:1;overflow-y:auto;min-height:0;padding-right:2px}",
  ".mf-btn{min-width:44px;min-height:40px;border:1px solid var(--border-color,#333);background:var(--bg-base,#111);color:var(--text-primary,#eee);border-radius:var(--radius-sm,8px);cursor:pointer;padding:0 14px;font:inherit}",
  ".mf-btn:hover:not([disabled]){border-color:var(--text-secondary,#777)}",
  ".mf-btn[disabled]{opacity:.4;cursor:default}",
  ".mf-btn.mf-primary{background:var(--accent-primary,#2dd4bf);color:#000;border-color:transparent;font-weight:600}",
  ".mf-btn.mf-ghost{background:transparent}",
  ".mf-sec{margin:14px 2px 6px;color:var(--text-secondary,#aaa);font-size:11px;text-transform:uppercase;letter-spacing:.07em}",
  ".mf-line{display:flex;align-items:center;gap:8px;min-height:40px;padding:2px;flex-wrap:wrap}",
  ".mf-line label{display:flex;align-items:center;gap:6px;cursor:pointer}",
  ".mf-in,.mf-line select,.mf-sel{min-height:40px;background:var(--bg-base,#111);color:inherit;border:1px solid var(--border-color,#333);border-radius:var(--radius-sm,8px);padding:0 10px;font:inherit;box-sizing:border-box}",
  ".mf-in{width:100%}",
  ".mf-in:focus,.mf-sel:focus{outline:2px solid var(--accent-primary,#2dd4bf);outline-offset:-1px}",
  ".mf-in.chg{border-color:var(--accent-primary,#2dd4bf);background:rgba(45,212,191,.08)}",
  ".mf-note{padding:8px 2px;color:var(--text-secondary,#aaa);line-height:1.45}",
  ".mf-banner{margin:6px 0;padding:8px 10px;border-radius:var(--radius-sm,8px);background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.35);color:#f5b942;line-height:1.4}",
  ".mf-err{color:#f87171}.mf-ok{color:var(--accent-primary,#2dd4bf)}",
  ".mf-bar{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;align-items:center}",
  ".mf-grow{flex:1;min-width:140px}",
  ".mf-sticky{position:sticky;top:0;z-index:2;background:var(--bg-surface,#1b1b1f);padding:4px 0 6px}",
  ".mf-prog{height:8px;border-radius:4px;background:var(--bg-base,#111);overflow:hidden}",
  ".mf-prog>i{display:block;height:100%;background:var(--accent-primary,#2dd4bf);width:0;transition:width .2s}",
  ".mf-row{border:1px solid var(--border-color,#2a2a2f);border-radius:var(--radius-sm,10px);margin:5px 0;background:var(--bg-base,#111)}",
  ".mf-row.sel{border-color:var(--accent-primary,#2dd4bf)}",
  ".mf-rowhead{display:flex;align-items:center;gap:10px;padding:7px 8px;cursor:pointer;min-height:56px}",
  ".mf-rowhead:hover{background:rgba(255,255,255,.03)}",
  ".mf-check{width:20px;height:20px;flex:none;cursor:pointer}",
  ".mf-thumb{width:44px;height:44px;border-radius:6px;object-fit:cover;background:var(--bg-surface,#222);flex:none}",
  ".mf-ph{display:inline-block}",
  ".mf-meta{flex:1;min-width:0}",
  ".mf-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".mf-sub{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-secondary,#aaa);font-size:12px}",
  ".mf-chip{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid var(--border-color,#444);color:var(--text-secondary,#aaa);margin-right:4px;white-space:nowrap}",
  ".mf-chip.hi{border-color:var(--accent-primary,#2dd4bf);color:var(--accent-primary,#2dd4bf)}",
  ".mf-chip.lo{border-color:#f59e0b;color:#f59e0b}",
  ".mf-chip.miss{border-color:#f59e0b66;color:#f5b942}",
  ".mf-detail{padding:6px 10px 12px;border-top:1px solid var(--border-color,#2a2a2f)}",
  ".mf-f{display:grid;grid-template-columns:auto 70px 1fr;gap:6px 8px;align-items:center;padding:4px 0}",
  ".mf-f .mf-val{min-width:0;overflow-wrap:anywhere}",
  ".mf-old{color:var(--text-secondary,#aaa);text-decoration:line-through;margin-right:6px}",
  ".mf-opts{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 4px;grid-column:1/-1}",
  ".mf-opt{border:2px solid transparent;border-radius:8px;padding:0;background:none;cursor:pointer;position:relative}",
  ".mf-opt.sel{border-color:var(--accent-primary,#2dd4bf)}",
  ".mf-opt span{position:absolute;left:3px;bottom:3px;font-size:10px;background:rgba(0,0,0,.75);color:#fff;padding:0 5px;border-radius:3px}",
  ".mf-opt .mf-thumb{width:68px;height:68px}",
  ".mf-edit-top{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap;margin-bottom:6px}",
  ".mf-edit-art{display:flex;gap:8px;align-items:center}",
  ".mf-edit-art .mf-thumb{width:96px;height:96px;border-radius:8px}",
  ".mf-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px 14px;margin-top:6px}",
  ".mf-fld label{display:block;margin:0 0 3px;color:var(--text-secondary,#aaa);font-size:12px}",
  ".mf-was{margin-top:2px;font-size:11px;color:var(--text-secondary,#999)}",
  ".mf-sugg{margin:4px 4px 0 0;min-height:30px;padding:0 10px;border-radius:999px;border:1px dashed var(--border-color,#555);background:transparent;color:var(--text-secondary,#bbb);cursor:pointer;font:inherit;font-size:12px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".mf-sugg:hover{border-color:var(--accent-primary,#2dd4bf);color:var(--accent-primary,#2dd4bf)}",
  "@media (max-width:520px){.mf-root{width:100vw;height:100vh;max-height:100vh;border-radius:0;top:0;left:0;transform:none}.mf-edit-art .mf-thumb{width:72px;height:72px}}"
].join("\n");

var EDIT_FIELDS = ["title", "artist", "album", "genre", "year", "track_number", "disc_number"];
var NUMERIC = { year: 1, track_number: 1, disc_number: 1 };

function h(tag, props, children) {
  var el = document.createElement(tag);
  Object.keys(props || {}).forEach(function (k) {
    var v = props[k];
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k === "checked" || k === "value" || k === "selected" || k === "disabled") el[k] = v;
    else if (k.indexOf("on") === 0) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  });
  [].concat(children || []).forEach(function (c) {
    if (c == null || c === false) return;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  });
  return el;
}

function displayable(url) { return /^(?:https?:|data:|blob:|asset:)/i.test(String(url || "")); }

function thumb(url, cls) {
  if (displayable(url)) {
    var img = h("img", { class: "mf-thumb " + (cls || ""), src: url, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
    img.addEventListener("error", function () { img.style.visibility = "hidden"; });
    return img;
  }
  return h("div", { class: "mf-thumb mf-ph " + (cls || "") });
}

function confChip(conf) {
  return h("span", { class: "mf-chip " + (conf >= 0.85 ? "hi" : conf < 0.78 ? "lo" : ""), text: Math.round(conf * 100) + "%" });
}

function check(label, checked, onchange, disabled) {
  var input = h("input", { type: "checkbox", checked: !!checked, disabled: !!disabled });
  input.addEventListener("change", function () { onchange(input.checked); });
  return h("label", {}, [input, label]);
}

function select(options, value, onchange, cls) {
  var el = h("select", { class: cls || "mf-sel" }, options.map(function (o) { return h("option", { value: o[0], text: o[1], selected: String(o[0]) === String(value) }); }));
  el.addEventListener("change", function () { onchange(el.value); });
  return el;
}

function render() {
  if (!ui.body) return;
  var keep = ui.body.scrollTop;
  ui.body.textContent = "";
  var nodes;
  if (S.tab === "history") nodes = viewHistory();
  else if (S.tab === "fix") nodes = S.view === "scan" ? viewScan() : S.view === "results" ? viewResults() : viewSetup();
  else if (L.edit != null && E) nodes = viewEditor();
  else if (L.bulk) nodes = viewBulk();
  else nodes = viewLibrary();
  [].concat(nodes).forEach(function (n) { if (n) ui.body.appendChild(n); });
  ui.body.scrollTop = keep;
  Array.prototype.forEach.call(ui.tabs.children, function (b) { b.setAttribute("aria-selected", String(b.dataset.tab === S.tab)); });
  var fixTab = ui.tabs.querySelector('[data-tab="fix"]');
  if (fixTab) {
    var n = S.results.filter(function (r) { return r.status === "found"; }).length;
    fixTab.textContent = n && S.view === "results" ? "Auto-fix (" + n + ")" : "Auto-fix";
  }
}

function goTab(tab) {
  S.tab = tab; S.msg = "";
  if (tab === "fix") S.view = S.view === "scan" ? "scan" : S.results.length ? "results" : "setup";
  if (tab === "history") loadHistory().then(function (list) { S.history = list; render(); });
  render();
}

// ---------------------------------------------------------------- library
async function refreshLibrary() {
  L.loading = true;
  render();
  try { L.tracks = await loadLibraryTracks(); }
  catch (error) { L.tracks = []; S.msg = "Could not read your library: " + (error && error.message || error); }
  L.loading = false;
  render();
}

function trackFlags(l) {
  var f = [];
  if (isBlank(l.cover)) f.push("no cover");
  if (isBlank(l.album)) f.push("no album");
  if (isBlank(l.genre)) f.push("no genre");
  if (!l.year) f.push("no year");
  return f;
}

function filteredTracks() {
  var terms = fullNorm(L.q).split(" ").filter(Boolean);
  var list = (L.tracks || []).filter(function (t) {
    var l = readLocal(t);
    if (terms.length) {
      var hay = fullNorm(l.title + " " + l.artist + " " + l.album);
      for (var i = 0; i < terms.length; i++) if (hay.indexOf(terms[i]) < 0) return false;
    }
    if (L.filter === "nocover") return isBlank(l.cover);
    if (L.filter === "missing") return missingAny(l);
    if (L.filter === "local") return !isExternal(t);
    if (L.filter === "external") return isExternal(t);
    return true;
  });
  var key = L.sort;
  var cmp = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  list.sort(function (a, b) {
    var x = readLocal(a), y = readLocal(b);
    var r = cmp.compare(String(x[key] || ""), String(y[key] || ""));
    return r || cmp.compare(x.title, y.title);
  });
  return list;
}

function selectedTracks() {
  return (L.tracks || []).filter(function (t) { return L.sel[t.id]; });
}

var libRefs = { list: null, count: null, bulk: null, filtered: [] };

function libRow(t) {
  var l = readLocal(t), flags = trackFlags(l);
  var row;
  var box = h("input", { type: "checkbox", class: "mf-check", checked: !!L.sel[t.id], "aria-label": "Select " + l.title });
  box.addEventListener("click", function (e) { e.stopPropagation(); });
  box.addEventListener("change", function () {
    if (box.checked) L.sel[t.id] = true; else delete L.sel[t.id];
    row.classList.toggle("sel", box.checked);
    updateBulkBar();
  });
  var chips = flags.slice(0, 3).map(function (f) { return h("span", { class: "mf-chip miss", text: f }); });
  if (isExternal(t)) chips.unshift(h("span", { class: "mf-chip", text: String(t.source_type) }));
  row = h("div", { class: "mf-row" + (L.sel[t.id] ? " sel" : "") }, [
    h("div", { class: "mf-rowhead", onclick: function () { openEditor(t); } }, [
      box, thumb(l.cover),
      h("div", { class: "mf-meta" }, [
        h("div", { class: "mf-title", text: l.title || "(untitled)" }),
        h("div", { class: "mf-sub", text: [l.artist, l.album].filter(Boolean).join(" · ") })
      ]),
      h("div", {}, chips)
    ])
  ]);
  return row;
}

function fillList() {
  if (!libRefs.list) return;
  var all = filteredTracks();
  libRefs.list.textContent = "";
  all.slice(0, L.shown).forEach(function (t) { libRefs.list.appendChild(libRow(t)); });
  if (!all.length) libRefs.list.appendChild(h("div", { class: "mf-note", text: L.tracks && L.tracks.length ? "No tracks match." : "Your library is empty." }));
  if (all.length > L.shown) {
    libRefs.list.appendChild(h("div", { class: "mf-bar" }, [h("button", { class: "mf-btn", text: "Show " + Math.min(60, all.length - L.shown) + " more", onclick: function () { L.shown += 60; fillList(); } })]));
  }
  if (libRefs.count) libRefs.count.textContent = all.length + " of " + (L.tracks ? L.tracks.length : 0) + " tracks";
  libRefs.filtered = all;
  updateBulkBar();
}

function updateBulkBar() {
  if (!libRefs.bulk) return;
  var n = selectedTracks().length;
  libRefs.bulk.textContent = "";
  if (!n) { libRefs.bulk.style.display = "none"; return; }
  libRefs.bulk.style.display = "flex";
  libRefs.bulk.appendChild(h("span", { class: "mf-grow", text: n + " selected" }));
  libRefs.bulk.appendChild(h("button", { class: "mf-btn mf-primary", text: "Auto-fix " + n, onclick: function () { startScan(selectedTracks()); } }));
  libRefs.bulk.appendChild(h("button", { class: "mf-btn", text: "Edit " + n + "…", onclick: function () { L.bulk = true; render(); } }));
  libRefs.bulk.appendChild(h("button", { class: "mf-btn mf-ghost", text: "Clear", onclick: function () { L.sel = {}; fillList(); } }));
}

function viewLibrary() {
  if (L.tracks == null || L.loading) {
    if (L.tracks == null && !L.loading) refreshLibrary();
    return h("div", { class: "mf-note", text: "Loading your library…" });
  }
  var search = h("input", { class: "mf-in mf-grow", type: "search", placeholder: "Search title, artist or album", value: L.q, "aria-label": "Search library" });
  search.addEventListener("input", function () { L.q = search.value; L.shown = 60; fillList(); });
  libRefs.count = h("span", { class: "mf-sub" });
  libRefs.list = h("div");
  libRefs.bulk = h("div", { class: "mf-bar", style: "display:none" });
  var toolbar = h("div", { class: "mf-sticky" }, [
    h("div", { class: "mf-bar", style: "margin:0 0 6px" }, [
      search,
      select([["all", "All tracks"], ["nocover", "No cover"], ["missing", "Missing cover, album, genre or year"], ["local", "Local files"], ["external", "External (streamed)"]], L.filter,
        function (v) { L.filter = v; L.shown = 60; fillList(); }),
      select([["title", "Sort: title"], ["artist", "Sort: artist"], ["album", "Sort: album"], ["year", "Sort: year"], ["genre", "Sort: genre"]], L.sort,
        function (v) { L.sort = v; fillList(); })
    ]),
    h("div", { class: "mf-bar", style: "margin:0" }, [
      libRefs.count,
      h("span", { class: "mf-grow" }),
      h("button", { class: "mf-btn mf-ghost", text: "Select all shown", onclick: function () { (libRefs.filtered || []).forEach(function (t) { L.sel[t.id] = true; }); fillList(); } }),
      h("button", { class: "mf-btn mf-ghost", text: "Reload", onclick: refreshLibrary })
    ]),
    libRefs.bulk
  ]);
  var nodes = [toolbar, S.msg ? h("div", { class: "mf-note " + (/failed|Could not/.test(S.msg) ? "mf-err" : "mf-ok"), text: S.msg }) : null, libRefs.list];
  fillList();
  return nodes;
}

// ---------------------------------------------------------------- editor
function openEditor(track) {
  var l = readLocal(track);
  E = { track: track, local: l, vals: {}, cover: l.cover, proposal: null, busy: false, msg: "", err: "" };
  EDIT_FIELDS.forEach(function (k) { var v = currentOf(l, k); E.vals[k] = v ? String(v) : ""; });
  L.edit = track.id;
  S.msg = "";
  render();
}

function closeEditor() { L.edit = null; E = null; S.msg = ""; render(); }

function origString(k) { var v = currentOf(E.local, k); return v ? String(v) : ""; }

// An empty input means "leave as is". Returns { cover, text, error }.
function editorDiff() {
  var text = {}, error = "";
  EDIT_FIELDS.forEach(function (k) {
    var raw = String(E.vals[k] == null ? "" : E.vals[k]).trim(), orig = origString(k);
    if (raw === "" || raw === orig) return;
    if (NUMERIC[k]) {
      var n = Number(raw);
      if (!/^\d+$/.test(raw) || (k === "year" && (n < 1000 || n > 2999))) {
        error = error || (LABELS[k] + " must be a whole number" + (k === "year" ? " between 1000 and 2999" : "") + ".");
        return;
      }
      text[k] = { value: n, current: E.local[k] || 0 };
    } else {
      text[k] = { value: raw, current: E.local[k] || "" };
    }
  });
  var coverRaw = String(E.cover || "").trim();
  var cover = coverRaw && coverRaw !== E.local.cover ? { value: coverRaw, current: E.local.cover } : null;
  if (cover && !isUrl(cover.value)) { error = error || "Cover must be an http(s) image URL."; cover = null; }
  return { cover: cover, text: text, error: error };
}

async function findForEditor() {
  E.busy = true; E.msg = "Searching iTunes, Deezer and Melon…"; render();
  try { E.proposal = await analyze(E.track); E.msg = E.proposal.status === "nomatch" ? "No confident match found." : ""; }
  catch (error) { E.msg = "Lookup failed: " + (error && error.message || error); }
  E.busy = false; render();
}

async function reloadAfterWrite() {
  try { L.tracks = await loadLibraryTracks(); } catch (_) {}
}

async function saveEditor() {
  var d = editorDiff();
  if (d.error) { E.err = d.error; render(); return; }
  var item = { id: E.local.id, title: E.local.title, cover: d.cover, text: d.text };
  if (!item.cover && !Object.keys(item.text).length) return;
  var id = E.local.id;
  E.busy = true; E.err = ""; render();
  var res = await commit([item], "manual");
  await reloadAfterWrite();
  var fresh = (L.tracks || []).filter(function (t) { return t.id === id; })[0];
  var note = res.failed ? "Save failed, see the console." :
    "Saved" + (res.covers ? " cover" : "") + (res.covers && res.texts ? " and" : "") + (res.texts ? " " + res.texts + " field" + (res.texts === 1 ? "" : "s") : "") + "." +
    (res.textSkipped ? " " + res.textSkipped + " text change(s) not saved: no track-update call." : "");
  if (fresh) { openEditor(fresh); E.msg = note; render(); }
  else { E.busy = false; E.msg = note; render(); }
}

async function copyEditorJson() {
  var d = editorDiff(), patch = {};
  Object.keys(d.text).forEach(function (k) { patch[k] = d.text[k].value; });
  if (d.cover) patch.cover_url = d.cover.value;
  if (!Object.keys(patch).length) { E.msg = "Nothing changed yet."; render(); return; }
  try { await navigator.clipboard.writeText(JSON.stringify({ id: E.local.id, title: E.local.title, patch: patch }, null, 2)); E.msg = "Copied changes as JSON."; }
  catch (_) { E.msg = "Could not copy to the clipboard."; }
  render();
}

function viewEditor() {
  var canText = !!hostUpdate(), d = editorDiff(), p = E.proposal;
  var coverInput = h("input", { class: "mf-in" + (d.cover ? " chg" : ""), type: "url", placeholder: "https://… image URL", value: E.cover || "", "aria-label": "Cover URL" });
  var saveBtn = h("button", { class: "mf-btn mf-primary", onclick: saveEditor });
  var errLine = h("div", { class: "mf-note mf-err" });
  function refreshSave() {
    var now = editorDiff(), n = Object.keys(now.text).length + (now.cover ? 1 : 0);
    saveBtn.textContent = n ? "Save " + n + " change" + (n === 1 ? "" : "s") : "Save";
    saveBtn.disabled = E.busy || !n || (!canText && !now.cover);
    errLine.textContent = E.err || now.error || "";
  }
  coverInput.addEventListener("input", function () {
    E.cover = coverInput.value;
    coverInput.classList.toggle("chg", String(E.cover).trim() !== "" && String(E.cover).trim() !== E.local.cover);
    refreshSave();
  });
  var fields = h("div", { class: "mf-grid" }, EDIT_FIELDS.map(function (k) {
    var input = h("input", { class: "mf-in", type: NUMERIC[k] ? "number" : "text", inputmode: NUMERIC[k] ? "numeric" : null, value: E.vals[k], "aria-label": LABELS[k], min: NUMERIC[k] ? 0 : null });
    var was = h("div", { class: "mf-was" });
    function mark() {
      var cur = String(E.vals[k]).trim(), changed = cur !== "" && cur !== origString(k);
      input.classList.toggle("chg", changed);
      was.textContent = changed && origString(k) ? "was: " + origString(k) : "";
    }
    input.addEventListener("input", function () { E.vals[k] = input.value; mark(); refreshSave(); });
    mark();
    var sugg = [];
    if (p && p.fields[k]) {
      p.fields[k].options.forEach(function (o) {
        if (String(o.value) === String(E.vals[k])) return;
        sugg.push(h("button", { class: "mf-sugg", title: "Use this value", text: SOURCES[o.src].label + ": " + o.value,
          onclick: function () { E.vals[k] = String(o.value); render(); } }));
      });
    }
    return h("div", { class: "mf-fld" }, [h("label", { text: LABELS[k] }), input, was, h("div", {}, sugg)]);
  }));
  var coverOpts = null;
  if (p && p.fields.cover) {
    coverOpts = h("div", { class: "mf-opts" }, p.fields.cover.options.map(function (o) {
      return h("button", { class: "mf-opt" + (o.value === E.cover ? " sel" : ""), title: "Use this cover",
        onclick: function () { E.cover = o.value; render(); } }, [thumb(o.value), h("span", { text: SOURCES[o.src].label })]);
    }));
  }
  var cands = p ? p.cands.slice().sort(function (a, b) { return b.score - a.score; }).map(function (c) {
    return SOURCES[c.source].label + " · " + c.title + " — " + c.artist + (c.album ? " · " + c.album : "") + " (" + Math.round(c.score * 100) + "%)";
  }) : [];
  var newCover = String(E.cover || "").trim() !== E.local.cover && displayable(E.cover);
  var nodes = [
    h("div", { class: "mf-bar" }, [
      h("button", { class: "mf-btn", text: "← Library", onclick: closeEditor }),
      h("div", { class: "mf-meta mf-grow" }, [h("div", { class: "mf-title", text: E.local.title || "(untitled)" }), h("div", { class: "mf-sub", text: E.local.artist })]),
      h("button", { class: "mf-btn", text: E.busy ? "Working…" : "Find matches", disabled: E.busy, onclick: findForEditor })
    ]),
    !canText ? h("div", { class: "mf-banner", text: "This Audion build has no track-update call, so only the cover can be saved. You can still edit the text fields and copy the result as JSON." }) : null,
    h("div", { class: "mf-edit-top" }, [
      h("div", { class: "mf-edit-art" }, [thumb(E.local.cover), newCover ? thumb(E.cover) : null]),
      h("div", { class: "mf-grow" }, [h("div", { class: "mf-fld" }, [h("label", { text: "Cover URL" }), coverInput]), coverOpts])
    ]),
    fields,
    E.msg ? h("div", { class: "mf-note " + (/failed|Could not/.test(E.msg) ? "mf-err" : "mf-ok"), text: E.msg }) : null,
    cands.length ? h("div", { class: "mf-sub", style: "white-space:pre-line;padding-top:8px", text: cands.join("\n") }) : null,
    errLine,
    h("div", { class: "mf-bar mf-sticky", style: "top:auto;bottom:0" }, [
      saveBtn,
      h("button", { class: "mf-btn", text: "Revert", onclick: function () { openEditor(E.track); } }),
      h("button", { class: "mf-btn mf-ghost", text: "Copy as JSON", onclick: copyEditorJson })
    ])
  ];
  refreshSave();
  return nodes;
}

// ---------------------------------------------------------------- bulk override
var BULK = { artist: { on: false, v: "" }, album: { on: false, v: "" }, genre: { on: false, v: "" }, year: { on: false, v: "" }, cover: { on: false, v: "" }, msg: "" };

function viewBulk() {
  var sel = selectedTracks(), canText = !!hostUpdate();
  if (!sel.length) { L.bulk = false; return viewLibrary(); }
  var rows = ["artist", "album", "genre", "year", "cover"].map(function (k) {
    var input = h("input", { class: "mf-in", type: k === "year" ? "number" : k === "cover" ? "url" : "text", value: BULK[k].v, placeholder: k === "cover" ? "https://… image URL" : "New " + k, disabled: !BULK[k].on });
    input.addEventListener("input", function () { BULK[k].v = input.value; });
    var cb = h("input", { type: "checkbox", class: "mf-check", checked: BULK[k].on, "aria-label": "Set " + k });
    cb.addEventListener("change", function () { BULK[k].on = cb.checked; input.disabled = !cb.checked; if (cb.checked) input.focus(); });
    return h("div", { class: "mf-f", style: "grid-template-columns:auto 80px 1fr" }, [cb, h("span", { class: "mf-sub", text: k === "cover" ? "Cover URL" : LABELS[k] }), input]);
  });
  return [
    h("div", { class: "mf-bar" }, [h("button", { class: "mf-btn", text: "← Library", onclick: function () { L.bulk = false; render(); } }),
      h("b", { class: "mf-grow", text: "Override " + sel.length + " selected track" + (sel.length === 1 ? "" : "s") })]),
    h("div", { class: "mf-note", text: "Tick the fields to set. Every selected track gets the same value, which suits an album's artist, genre, year or cover. Unticked fields are left alone." }),
    !canText ? h("div", { class: "mf-banner", text: "No track-update call in this Audion build, so only the cover can be applied." }) : null,
    h("div", {}, rows),
    BULK.msg ? h("div", { class: "mf-note " + (/failed|Enter|must|already/.test(BULK.msg) ? "mf-err" : "mf-ok"), text: BULK.msg }) : null,
    h("div", { class: "mf-bar" }, [h("button", { class: "mf-btn mf-primary", text: "Apply to " + sel.length + " track" + (sel.length === 1 ? "" : "s"), onclick: applyBulk })])
  ];
}

async function applyBulk() {
  var sel = selectedTracks(), text = {}, coverUrl = "";
  ["artist", "album", "genre", "year"].forEach(function (k) {
    if (!BULK[k].on) return;
    var raw = String(BULK[k].v).trim();
    if (raw) text[k] = raw;
  });
  if (text.year && (!/^\d{4}$/.test(text.year) || Number(text.year) < 1000)) { BULK.msg = "Year must be four digits."; render(); return; }
  if (BULK.cover.on) {
    coverUrl = String(BULK.cover.v).trim();
    if (coverUrl && !isUrl(coverUrl)) { BULK.msg = "Cover must be an http(s) image URL."; render(); return; }
  }
  var keys = Object.keys(text);
  if (!keys.length && !coverUrl) { BULK.msg = "Enter a value for at least one ticked field."; render(); return; }
  var items = sel.map(function (t) {
    var l = readLocal(t), it = { id: l.id, title: l.title, cover: null, text: {} };
    keys.forEach(function (k) {
      var value = NUMERIC[k] ? Number(text[k]) : text[k];
      if (String(l[k] || "") !== String(value)) it.text[k] = { value: value, current: l[k] || (NUMERIC[k] ? 0 : "") };
    });
    if (coverUrl && coverUrl !== l.cover) it.cover = { value: coverUrl, current: l.cover };
    return it;
  }).filter(function (it) { return it.cover || Object.keys(it.text).length; });
  if (!items.length) { BULK.msg = "Those values are already set on every selected track."; render(); return; }
  BULK.msg = "Applying…"; render();
  var res = await commit(items, "bulk");
  await reloadAfterWrite();
  BULK.msg = "Updated " + res.tracks + " track" + (res.tracks === 1 ? "" : "s") + " (" + res.covers + " cover" + (res.covers === 1 ? "" : "s") + ", " + res.texts + " text field" + (res.texts === 1 ? "" : "s") + ")." +
    (res.textSkipped ? " " + res.textSkipped + " text change(s) skipped: no track-update call." : "") + (res.failed ? " " + res.failed + " failed, see the console." : "") + " Undo is in History.";
  render();
}

// ---------------------------------------------------------------- auto-fix: setup and scan
var SCOPES = [["current", "Current track"], ["nocover", "Tracks without a cover"], ["missing", "Tracks missing cover, album, genre or year"], ["all", "Whole library"]];
var COUNTRIES = ["US", "KR", "JP", "ID", "GB", "DE", "FR", "BR", "MX", "IN", "AU", "CA"];

function viewSetup() {
  var canText = !!hostUpdate();
  return [
    h("div", { class: "mf-note", text: "Looks up matches for many tracks at once and shows a review before anything changes. To fix specific tracks, select them in Library and press Auto-fix." }),
    h("div", { class: "mf-sec", text: "Which tracks" }),
    h("div", { class: "mf-line" }, [select(SCOPES, CFG.scope, function (v) { CFG.scope = v; saveSettings(); render(); })]),
    CFG.scope === "current" ? null : h("div", { class: "mf-line" }, [
      h("span", { text: "Check at most" }),
      select([[20, "20"], [40, "40"], [100, "100"], [200, "200"]], CFG.limit, function (v) { CFG.limit = Number(v); saveSettings(); }),
      h("span", { text: "tracks per run" })
    ]),
    h("div", { class: "mf-sec", text: "Sources" }),
    h("div", { class: "mf-line" }, [
      check("iTunes", CFG.itunes, function (v) { CFG.itunes = v; saveSettings(); }),
      check("Deezer", CFG.deezer, function (v) { CFG.deezer = v; saveSettings(); }),
      h("span", { text: "Melon" }),
      select([["auto", "Korean tracks only"], ["always", "Always"], ["off", "Off"]], CFG.melon, function (v) { CFG.melon = v; saveSettings(); })
    ]),
    h("div", { class: "mf-line" }, [
      h("span", { text: "Speed" }),
      select([["fast", "Fast: stop at the first confident source"], ["thorough", "Thorough: ask every source"]], CFG.strategy, function (v) { CFG.strategy = v; saveSettings(); })
    ]),
    h("div", { class: "mf-line" }, [
      h("span", { text: "iTunes storefront" }),
      select(COUNTRIES.map(function (c) { return [c, c]; }), CFG.country, function (v) { CFG.country = v; saveSettings(); })
    ]),
    h("div", { class: "mf-sec", text: "Writing changes" }),
    h("div", { class: "mf-note", text: canText ? "Covers and text fields can be applied." : "This Audion build has no track-update call, so only covers can be applied. Text suggestions can still be reviewed and copied." }),
    h("div", { class: "mf-line" }, [check("Also write tags into the audio files", CFG.writeTags, function (v) { CFG.writeTags = v; saveSettings(); }, !canText)]),
    h("div", { class: "mf-bar" }, [h("button", { class: "mf-btn mf-primary", text: "Find matches", onclick: function () { startScan(); } })]),
    S.msg ? h("div", { class: "mf-note mf-err", text: S.msg }) : null
  ];
}

async function startScan(tracksOverride) {
  S.msg = "";
  var tracks;
  try { tracks = tracksOverride && tracksOverride.length ? tracksOverride.filter(Boolean) : await pickTracks(CFG.scope, CFG.limit); }
  catch (error) { S.tab = "fix"; S.view = "setup"; S.msg = "Could not read your library: " + (error && error.message || error); render(); return; }
  S.tab = "fix";
  if (!tracks.length) { S.view = "setup"; S.msg = CFG.scope === "current" ? "Nothing is playing." : "No tracks match that scope."; render(); return; }
  if (!CFG.itunes && !CFG.deezer && CFG.melon === "off") { S.view = "setup"; S.msg = "Turn on at least one source."; render(); return; }
  S.results = [];
  resetLimiters();
  S.scan = { done: 0, total: tracks.length, cancel: false, current: "", phase: "" };
  S.view = "scan";
  render();
  var ticker = setInterval(updateProgress, 500);
  try {
    S.scan.phase = "albums";
    await prefetchAlbums(tracks, function (i, n, name) { S.scan.current = "Album " + i + " of " + n + ": " + name; updateProgress(); });
    S.scan.phase = "tracks";
    S.results = await analyzeAll(tracks, function (done, t, out) {
      S.scan.done = done;
      S.scan.current = (t.title || t.name || "") + (t.artist ? " — " + t.artist : "");
      S.results = out.filter(Boolean);
      updateProgress();
    }, function () { return S.scan.cancel || !ui.body; });
  } finally { clearInterval(ticker); }
  if (!ui.body) return;
  S.view = "results";
  render();
}

function updateProgress() {
  var bar = ui.body && ui.body.querySelector(".mf-prog>i"), text = ui.body && ui.body.querySelector("[data-scan-text]");
  if (bar && S.scan) bar.style.width = Math.round(100 * S.scan.done / Math.max(1, S.scan.total)) + "%";
  if (text && S.scan) {
    var found = S.results.filter(function (r) { return r.status === "found"; }).length;
    var status = limiterStatus();
    text.textContent = (S.scan.phase === "albums" ? "Looking up albums first so their tracks need no extra requests\n" : S.scan.done + " of " + S.scan.total + " checked · " + found + " with suggestions\n") +
      (S.scan.current || "") + (status ? "\n" + status : "");
  }
}

function viewScan() {
  return [
    h("div", { class: "mf-sec", text: "Looking up matches" }),
    h("div", { class: "mf-prog" }, [h("i")]),
    h("div", { class: "mf-note" }, [h("span", { "data-scan-text": "1", style: "white-space:pre-line" })]),
    h("div", { class: "mf-bar" }, [h("button", { class: "mf-btn", text: "Stop and review what I have", onclick: function () { S.scan.cancel = true; } })])
  ];
}

// ---------------------------------------------------------------- auto-fix: results
function changeCount() {
  var n = 0, tracks = 0, canText = !!hostUpdate();
  collectChecked(S.results).forEach(function (w) {
    var usable = w.fields.filter(function (k) { return k === "cover" || canText; });
    if (usable.length) { n += usable.length; tracks++; }
  });
  return { fields: n, tracks: tracks };
}

function setAll(pred) {
  S.results.forEach(function (p) {
    Object.keys(p.fields).forEach(function (k) {
      var f = p.fields[k];
      if (f.done) return;
      f.checked = !!pred(p, f);
    });
  });
  render();
}

function viewResults() {
  var found = S.results.filter(function (r) { return r.status === "found"; });
  var fine = S.results.filter(function (r) { return r.status === "ok"; }).length;
  var none = S.results.filter(function (r) { return r.status === "nomatch" || r.status === "error"; }).length;
  var canText = !!hostUpdate(), count = changeCount();
  var reused = S.results.filter(function (r) { return r.cands.some(function (c) { return c.fromAlbum; }); }).length;
  var apply = h("button", {
    class: "mf-btn mf-primary", text: "Apply " + count.fields + " change" + (count.fields === 1 ? "" : "s") + " to " + count.tracks + " track" + (count.tracks === 1 ? "" : "s"),
    disabled: !count.fields, onclick: doApply
  });
  var nodes = [
    h("div", { class: "mf-sticky" }, [
      h("div", { class: "mf-note", style: "padding-top:0", text: found.length + " track" + (found.length === 1 ? "" : "s") + " with suggestions · " + fine + " already fine · " + none + " without a confident match" + (reused ? " · " + reused + " matched from album tracklists" : "") }),
      h("div", { class: "mf-bar", style: "margin:0 0 4px" }, [
        h("button", { class: "mf-btn", text: "Tick all fills", onclick: function () { setAll(function (p, f) { return f.state === "fill" && p.conf >= MIN_AUTO && (f.key === "cover" || canText); }); } }),
        h("button", { class: "mf-btn", text: "Tick all covers", onclick: function () { setAll(function (p, f) { return f.key === "cover"; }); } }),
        h("button", { class: "mf-btn mf-ghost", text: "Clear", onclick: function () { setAll(function () { return false; }); } }),
        h("button", { class: "mf-btn mf-ghost", text: "Copy text changes", onclick: copyText }),
        h("span", { class: "mf-grow" }),
        h("button", { class: "mf-btn mf-ghost", text: "New search", onclick: function () { S.view = "setup"; render(); } }),
        apply
      ])
    ]),
    pausedSources().length ? h("div", { class: "mf-banner", text: pausedSources().join(", ") + " hit its rate limit and was skipped for the rest of the run. Run Auto-fix again later for the tracks it missed." }) : null,
    S.msg ? h("div", { class: "mf-note " + (/failed|Could not/.test(S.msg) ? "mf-err" : "mf-ok"), text: S.msg }) : null
  ];
  if (!found.length) nodes.push(h("div", { class: "mf-note", text: "Nothing to fix in this batch." }));
  found.forEach(function (p) { nodes.push(rowView(p, canText)); });
  return nodes;
}

function rowView(p, canText) {
  var keys = Object.keys(p.fields), firstCover = p.fields.cover;
  var allOn = keys.every(function (k) { return p.fields[k].checked || p.fields[k].done; });
  var master = h("input", { type: "checkbox", class: "mf-check", checked: allOn });
  master.addEventListener("click", function (e) { e.stopPropagation(); });
  master.addEventListener("change", function () {
    keys.forEach(function (k) { var f = p.fields[k]; if (!f.done && (k === "cover" || canText)) f.checked = master.checked; });
    render();
  });
  var head = h("div", { class: "mf-rowhead", onclick: function () { p.open = !p.open; render(); } }, [
    master, thumb(p.local.cover), firstCover ? thumb(firstCover.value) : null,
    h("div", { class: "mf-meta" }, [
      h("div", { class: "mf-title", text: p.local.title }),
      h("div", { class: "mf-sub", text: [p.local.artist, keys.map(function (k) { return LABELS[k]; }).join(" · ")].filter(Boolean).join(" · ") })
    ]),
    confChip(p.conf), h("span", { text: p.open ? "▾" : "▸" })
  ]);
  var row = h("div", { class: "mf-row" }, [head]);
  if (p.open) row.appendChild(detailView(p, canText));
  return row;
}

function detailView(p, canText) {
  var box = h("div", { class: "mf-detail" });
  FIELDS.forEach(function (k) {
    var f = p.fields[k];
    if (!f) return;
    var locked = f.done || (k !== "cover" && !canText);
    var cb = h("input", { type: "checkbox", class: "mf-check", checked: !!f.checked, disabled: locked });
    cb.addEventListener("change", function () { f.checked = cb.checked; render(); });
    var valueNode;
    if (k === "cover") {
      valueNode = h("span", { text: f.done ? "applied" : (f.state === "fill" ? "no cover yet" : "replace current cover") });
    } else {
      var shown = [];
      if (!isBlank(f.current)) shown.push(h("span", { class: "mf-old", text: String(f.current) }));
      if (f.options.length > 1 && !f.done) {
        shown.push(select(f.options.map(function (o, i) { return [i, SOURCES[o.src].label + ": " + o.value]; }),
          f.options.findIndex(function (o) { return String(o.value) === String(f.value); }),
          function (i) { var o = f.options[Number(i)]; f.value = o.value; f.src = o.src; render(); }));
      } else {
        shown.push(h("span", { text: String(f.value) }));
        shown.push(h("span", { class: "mf-chip", text: SOURCES[f.src].label, style: "margin-left:6px" }));
      }
      valueNode = h("span", {}, shown);
    }
    box.appendChild(h("div", { class: "mf-f" }, [cb, h("span", { class: "mf-sub", text: LABELS[k] }), h("div", { class: "mf-val" }, [valueNode])]));
    if (k === "cover" && !f.done) {
      var opts = h("div", { class: "mf-opts" });
      f.options.forEach(function (o) {
        opts.appendChild(h("button", { class: "mf-opt" + (o.value === f.value ? " sel" : ""), title: SOURCES[o.src].label,
          onclick: function () { f.value = o.value; f.src = o.src; render(); } }, [thumb(o.value), h("span", { text: SOURCES[o.src].label })]));
      });
      box.appendChild(opts);
    }
  });
  if (!canText && TEXT_FIELDS.some(function (k) { return p.fields[k]; })) {
    box.appendChild(h("div", { class: "mf-note", text: "Text fields need a track-update call from Audion. Use Copy text changes to export them." }));
  }
  var lines = p.cands.slice().sort(function (a, b) { return b.score - a.score; }).map(function (c) {
    return SOURCES[c.source].label + " · " + c.title + " — " + c.artist + (c.album ? " · " + c.album : "") + " (" + Math.round(c.score * 100) + "%)";
  });
  box.appendChild(h("div", { class: "mf-sub", style: "white-space:pre-line;padding-top:6px", text: lines.join("\n") }));
  return box;
}

async function doApply() {
  S.msg = "Applying…";
  render();
  var res = await applyChecked(S.results);
  S.results.forEach(function (p) {
    Object.keys(p.fields).forEach(function (k) {
      var f = p.fields[k];
      if (!f.checked) return;
      if (!(k !== "cover" && !hostUpdate())) { f.done = true; f.checked = false; }
    });
  });
  var parts = [];
  if (res.covers) parts.push(res.covers + " cover" + (res.covers === 1 ? "" : "s"));
  if (res.texts) parts.push(res.texts + " text field" + (res.texts === 1 ? "" : "s"));
  S.msg = (parts.length ? "Applied " + parts.join(" and ") + ". " : "Nothing applied. ") +
    (res.textSkipped ? res.textSkipped + " text change(s) skipped: no track-update call. " : "") +
    (res.failed ? res.failed + " track(s) failed, see the console. " : "") + (parts.length ? "You can undo it from History." : "");
  await reloadAfterWrite();
  render();
}

async function copyText() {
  var out = [];
  S.results.forEach(function (p) {
    var patch = {};
    Object.keys(p.fields).forEach(function (k) { if (k !== "cover" && p.fields[k].checked) patch[k] = p.fields[k].value; });
    if (Object.keys(patch).length) out.push({ id: p.local.id, title: p.local.title, patch: patch });
  });
  if (!out.length) { S.msg = "Tick some text fields first."; render(); return; }
  try { await navigator.clipboard.writeText(JSON.stringify(out, null, 2)); S.msg = "Copied " + out.length + " track change(s) as JSON."; }
  catch (_) { S.msg = "Could not copy to the clipboard."; }
  render();
}

// ---------------------------------------------------------------- history
var SOURCE_LABEL = { auto: "Auto-fix", manual: "Manual edit", bulk: "Bulk override" };

function viewHistory() {
  var nodes = [h("div", { class: "mf-sec", text: "Recent changes" })];
  if (!S.history.length) nodes.push(h("div", { class: "mf-note", text: "Nothing applied yet. Cover undo only works when the old cover was a web URL." }));
  S.history.forEach(function (b) {
    var fields = b.items.reduce(function (n, i) { return n + i.applied.length; }, 0);
    nodes.push(h("div", { class: "mf-row" }, [h("div", { class: "mf-rowhead", style: "cursor:default" }, [
      h("div", { class: "mf-meta" }, [
        h("div", { class: "mf-title", text: (SOURCE_LABEL[b.source] || "Change") + " · " + new Date(b.when).toLocaleString() }),
        h("div", { class: "mf-sub", text: b.items.length + " track" + (b.items.length === 1 ? "" : "s") + " · " + fields + " field" + (fields === 1 ? "" : "s") })
      ]),
      h("button", { class: "mf-btn", text: "Undo", onclick: async function (e) {
        e.currentTarget.disabled = true;
        var r = await undoBatch(b.id);
        S.history = await loadHistory();
        await reloadAfterWrite();
        S.msg = "Restored " + r.restored + ", skipped " + r.skipped + (r.failed ? ", failed " + r.failed : "") + ".";
        render();
      } })
    ])]));
  });
  if (S.msg) nodes.push(h("div", { class: "mf-note", text: S.msg }));
  return nodes;
}

// ---------------------------------------------------------------- panel lifecycle
async function openPanel() {
  if (!ui.root) return;
  ui.overlay.classList.add("open");
  ui.root.classList.add("open");
  S.history = await loadHistory();
  if (L.tracks == null) refreshLibrary(); else render();
}

function closePanel() {
  if (!ui.root) return;
  ui.overlay.classList.remove("open");
  ui.root.classList.remove("open");
}

function onKey(e) { if (e.key === "Escape") closePanel(); }

function mount() {
  if (ui.root) return;
  if (!document.getElementById(STYLE_ID)) {
    var style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  ui.tabs = h("div", { class: "mf-tabs", role: "tablist" }, [["library", "Library"], ["fix", "Auto-fix"], ["history", "History"]].map(function (t) {
    return h("button", { class: "mf-tab", role: "tab", "data-tab": t[0], text: t[1], onclick: function () { goTab(t[0]); } });
  }));
  ui.body = h("div", { class: "mf-body" });
  ui.overlay = h("div", { class: "mf-overlay", onclick: closePanel });
  ui.root = h("div", { class: "mf-root", role: "dialog", "aria-label": "Metadata Fixer" }, [
    h("div", { class: "mf-head" }, [h("b", { text: "Metadata Fixer" }), h("button", { class: "mf-btn", text: "✕", "aria-label": "Close", onclick: closePanel })]),
    ui.tabs, ui.body
  ]);
  document.body.appendChild(ui.overlay);
  document.body.appendChild(ui.root);
  document.addEventListener("keydown", onKey);
  ui.button = h("button", { class: "mf-pb", onclick: openPanel }, [h("span", { text: "Metadata Fixer" })]);
  var attach = function () {
    if (ui.button && !ui.button.isConnected) { try { api.ui.registerSlot(SLOT, ui.button, 60); } catch (_) {} }
  };
  attach();
  ui.timer = setInterval(attach, 1000);
}

function unmount() {
  if (S.scan) S.scan.cancel = true;
  if (ui.timer) clearInterval(ui.timer);
  ui.timer = null;
  document.removeEventListener("keydown", onKey);
  try { api.ui.unregisterSlot(SLOT); } catch (_) {}
  [ui.overlay, ui.root, ui.button].forEach(function (n) { if (n && n.remove) n.remove(); });
  var style = document.getElementById(STYLE_ID);
  if (style) style.remove();
  ui.root = ui.overlay = ui.button = ui.body = ui.tabs = null;
  S.results = []; S.view = "setup"; S.tab = "library"; S.msg = "";
  L.tracks = null; L.sel = {}; L.edit = null; L.bulk = false; E = null;
  libRefs = { list: null, count: null, bulk: null, filtered: [] };
  SEARCH_CACHE = {}; FEED_CACHE = {}; TRACK_CACHE = {}; ALBUM_CACHE = {};
}

var MetadataFixer = {
  name: "Metadata Fixer",
  init: function (hostApi) { api = hostApi; },
  start: async function () { await loadSettings(); mount(); },
  stop: function () { unmount(); },
  destroy: function () { unmount(); }
};

if (typeof Audion !== "undefined" && Audion.register) {
  Audion.register(MetadataFixer);
} else {
  window.MetadataFixer = MetadataFixer;
  window.AudionPlugin = MetadataFixer;
}

MetadataFixer.__test = {
  CFG: CFG, S: S, L: L, BULK: BULK, analyze: analyze, readLocal: readLocal, scoreCand: scoreCand, pickTracks: pickTracks,
  applyChecked: applyChecked, commit: commit, undoBatch: undoBatch, loadHistory: loadHistory, startScan: startScan,
  openPanel: openPanel, openEditor: openEditor, saveEditor: saveEditor, editorDiff: editorDiff, applyBulk: applyBulk,
  getE: function () { return E; }, filteredTracks: filteredTracks, titleSim: titleSim, artistSim: artistSim,
  hasUpdate: function () { return !!hostUpdate(); },
  prefetchAlbums: prefetchAlbums, analyzeAll: analyzeAll, resetLimiters: resetLimiters, limiterStatus: limiterStatus, pausedSources: pausedSources, LIM: function () { return LIM; }, resetCaches: function () { SEARCH_CACHE = {}; ALBUM_LISTS = {}; }
};
})();
