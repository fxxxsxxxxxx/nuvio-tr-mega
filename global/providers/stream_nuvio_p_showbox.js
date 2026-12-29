/**
 * ShowBox / FebBox scraper provider for Nuvio (QuickJS).
 * Reverse-engineered from the ShowBox app (com.tdo.showbox) + existing integrations.
 *
 * Flow: TMDB id -> title (TMDB) -> ShowBox search (3DES+MD5 signed API) -> bridge
 *       (showbox.media share_link) -> FebBox share key -> FebCloud file list ->
 *       video_quality_list -> per-quality stream URLs (needs FebBox `ui` cookie).
 *
 * QuickJS constraints: no Buffer (use atob/manual base64), no setTimeout, single file
 * (crypto inlined), ~60s budget. Cookie via globalThis.SCRAPER_SETTINGS.febboxCookie.
 */

/* ============================ base64 (encode + decode) ============================ */

var B64CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Encode a byte array (values 0-255) to a base64 string. Manual — avoids btoa/Latin1 issues.
function b64EncodeBytes(bytes) {
  var out = '';
  var i = 0;
  var n = bytes.length;
  for (; i + 2 < n; i += 3) {
    var num = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64CHARS[(num >> 18) & 63] + B64CHARS[(num >> 12) & 63] + B64CHARS[(num >> 6) & 63] + B64CHARS[num & 63];
  }
  var rem = n - i;
  if (rem === 1) {
    var b0 = bytes[i];
    out += B64CHARS[(b0 >> 2) & 63] + B64CHARS[(b0 << 4) & 63] + '==';
  } else if (rem === 2) {
    var b0 = bytes[i], b1 = bytes[i + 1];
    out += B64CHARS[(b0 >> 2) & 63] + B64CHARS[((b0 << 4) | (b1 >> 4)) & 63] + B64CHARS[(b1 << 2) & 63] + '=';
  }
  return out;
}

// Decode a base64 string to a byte array. Uses atob when available, else manual.
function b64DecodeBytes(b64) {
  var bin;
  try { bin = atob(b64); } catch (e) { bin = null; }
  if (bin != null) {
    var bytes = new Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 0xff;
    return bytes;
  }
  // manual decode fallback
  var clean = String(b64).replace(/[^A-Za-z0-9+/]/g, '');
  var out = [];
  var acc = 0, accLen = 0;
  for (var j = 0; j < clean.length; j++) {
    var idx = B64CHARS.indexOf(clean[j]);
    if (idx < 0) continue;
    acc = (acc << 6) | idx;
    accLen += 6;
    if (accLen >= 8) {
      accLen -= 8;
      out.push((acc >> accLen) & 0xff);
    }
  }
  return out;
}

// UTF-8 encode a string to a byte array.
function utf8Encode(str) {
  var bytes = [];
  var s = String(str);
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      var c2 = s.charCodeAt(i + 1);
      var cp = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      i++;
    } else {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return bytes;
}

/* ================================ MD5 (hex out) ================================ */

function md5Bytes(bytes) {
  var n = bytes.length;
  // Padding: append 0x80, then zeros so length ≡ 56 mod 64, then 8-byte little-endian bit length.
  var padLen = ((56 - ((n + 1) % 64)) + 64) % 64; // number of zero bytes
  var total = n + 1 + padLen + 8;
  var msg = new Array(total);
  var i;
  for (i = 0; i < n; i++) msg[i] = bytes[i];
  msg[n] = 0x80;
  for (i = n + 1; i < n + 1 + padLen; i++) msg[i] = 0;
  var bitLenLo = (n << 3) >>> 0;
  var bitLenHi = Math.floor(n / 536870912) >>> 0;
  var lo = total - 8;
  msg[lo]     = bitLenLo & 0xff;
  msg[lo + 1] = (bitLenLo >>> 8) & 0xff;
  msg[lo + 2] = (bitLenLo >>> 16) & 0xff;
  msg[lo + 3] = (bitLenLo >>> 24) & 0xff;
  msg[lo + 4] = bitLenHi & 0xff;
  msg[lo + 5] = (bitLenHi >>> 8) & 0xff;
  msg[lo + 6] = (bitLenHi >>> 16) & 0xff;
  msg[lo + 7] = (bitLenHi >>> 24) & 0xff;

  var A0 = 0x67452301, B0 = 0xefcdab89, C0 = 0x98badcfe, D0 = 0x10325476;
  var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
           5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
           4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
           6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  var K = new Array(64);
  for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;

  var A = A0, B = B0, C = C0, D = D0;
  var M = new Array(16);
  for (var chunk = 0; chunk < total; chunk += 64) {
    for (i = 0; i < 16; i++) {
      var o = chunk + i * 4;
      M[i] = ((msg[o]) | (msg[o + 1] << 8) | (msg[o + 2] << 16) | (msg[o + 3] << 24)) >>> 0;
    }
    var AA = A, BB = B, CC = C, DD = D;
    for (i = 0; i < 64; i++) {
      var F, g;
      if (i < 16)      { F = (BB & CC) | (~BB & DD); g = i; }
      else if (i < 32) { F = (DD & BB) | (~DD & CC); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = BB ^ CC ^ DD;           g = (3 * i + 5) % 16; }
      else             { F = CC ^ (BB | ~DD);         g = (7 * i) % 16; }
      var temp = (AA + F + K[i] + M[g]) >>> 0;
      var rot = ((temp << S[i]) | (temp >>> (32 - S[i]))) >>> 0;
      // rotate registers: A=D, D=C, C=B, B=B+rot
      AA = DD;
      DD = CC;
      CC = BB;
      BB = (BB + rot) >>> 0;
    }
    A = (A + AA) >>> 0;
    B = (B + BB) >>> 0;
    C = (C + CC) >>> 0;
    D = (D + DD) >>> 0;
  }
  var outBytes = [];
  var finals = [A, B, C, D];
  for (i = 0; i < 4; i++) {
    var val = finals[i];
    outBytes.push(val & 0xff, (val >>> 8) & 0xff, (val >>> 16) & 0xff, (val >>> 24) & 0xff);
  }
  return outBytes;
}

function md5Hex(str) {
  var bytes = md5Bytes(utf8Encode(str));
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var h = bytes[i].toString(16);
    if (h.length < 2) h = '0' + h;
    hex += h;
  }
  return hex;
}

/* ================================== DES ==================================
 * Tables from Google E2E des.js (FIPS 46-2/46-3 standard, Apache-2.0).
 * Logic: clean bit-array implementation (no 64-bit ints, no Buffer) — QuickJS-safe.
 */

var DES_IP = [58,50,42,34,26,18,10,2, 60,52,44,36,28,20,12,4, 62,54,46,38,30,22,14,6,
              64,56,48,40,32,24,16,8, 57,49,41,33,25,17,9,1, 59,51,43,35,27,19,11,3,
              61,53,45,37,29,21,13,5, 63,55,47,39,31,23,15,7];
var DES_FP = [40,8,48,16,56,24,64,32, 39,7,47,15,55,23,63,31, 38,6,46,14,54,22,62,30,
              37,5,45,13,53,21,61,29, 36,4,44,12,52,20,60,28, 35,3,43,11,51,19,59,27,
              34,2,42,10,50,18,58,26, 33,1,41,9,49,17,57,25];
var DES_E = [32,1,2,3,4,5, 4,5,6,7,8,9, 8,9,10,11,12,13, 12,13,14,15,16,17,
             16,17,18,19,20,21, 20,21,22,23,24,25, 24,25,26,27,28,29,
             28,29,30,31,32,1];
var DES_P = [16,7,20,21, 29,12,28,17, 1,15,23,26, 5,18,31,10,
             2,8,24,14, 32,27,3,9, 19,13,30,6, 22,11,4,25];
var DES_S = [
  [[14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7],
   [0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8],
   [4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0],
   [15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13]],
  [[15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10],
   [3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5],
   [0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15],
   [13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9]],
  [[10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8],
   [13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1],
   [13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7],
   [1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12]],
  [[7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15],
   [13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9],
   [10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4],
   [3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14]],
  [[2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9],
   [14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6],
   [4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14],
   [11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3]],
  [[12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11],
   [10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8],
   [9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6],
   [4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13]],
  [[4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1],
   [13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6],
   [1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2],
   [6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12]],
  [[13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7],
   [1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2],
   [7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8],
   [2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11]]
];
var DES_PC1 = [57,49,41,33,25,17,9, 1,58,50,42,34,26,18, 10,2,59,51,43,35,27,
               19,11,3,60,52,44,36, 63,55,47,39,31,23,15, 7,62,54,46,38,30,22,
               14,6,61,53,45,37,29, 21,13,5,28,20,12,4];
var DES_PC2 = [14,17,11,24,1,5, 3,28,15,6,21,10, 23,19,12,4,26,8,
               16,7,27,20,13,2, 41,52,31,37,47,55, 30,40,51,45,33,48,
               44,49,39,56,34,53, 46,42,50,36,29,32];
var DES_SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];

function desPermute(bits, table) {
  var out = new Array(table.length);
  for (var i = 0; i < table.length; i++) out[i] = bits[table[i] - 1];
  return out;
}
function bytesToBits(bytes) {
  var bits = [];
  for (var i = 0; i < bytes.length; i++)
    for (var b = 7; b >= 0; b--) bits.push((bytes[i] >> b) & 1);
  return bits;
}
function bitsToBytes(bits) {
  var bytes = new Array(bits.length >> 3);
  for (var i = 0; i < bytes.length; i++) {
    var byte = 0;
    for (var b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    bytes[i] = byte;
  }
  return bytes;
}

// Key schedule: 8-byte key -> 16 subkeys (each 6 bytes / 48 bits).
function desKeySchedule(keyBytes) {
  var keyBits = bytesToBits(keyBytes);            // 64 bits
  var pc1 = desPermute(keyBits, DES_PC1);          // 56 bits
  var C = pc1.slice(0, 28), D = pc1.slice(28, 56);
  var subkeys = [];
  for (var round = 0; round < 16; round++) {
    var shift = DES_SHIFTS[round];
    C = C.slice(shift).concat(C.slice(0, shift));
    D = D.slice(shift).concat(D.slice(0, shift));
    var CD = C.concat(D);
    subkeys.push(bitsToBytes(desPermute(CD, DES_PC2))); // 48 bits -> 6 bytes
  }
  return subkeys;
}

// Feistel f(R:32 bits, subkey:6 bytes) -> 32 bits.
function desFeistel(R, subkeyBytes) {
  var subkeyBits = bytesToBits(subkeyBytes);       // 48 bits
  var expanded = desPermute(R, DES_E);             // 32 -> 48 bits
  var xored = new Array(48);
  for (var i = 0; i < 48; i++) xored[i] = expanded[i] ^ subkeyBits[i];
  var sOut = new Array(32);
  for (var sb = 0; sb < 8; sb++) {
    var six = xored.slice(sb * 6, sb * 6 + 6);
    var row = (six[0] << 1) | six[5];
    var col = (six[1] << 3) | (six[2] << 2) | (six[3] << 1) | six[4];
    var val = DES_S[sb][row][col];
    sOut[sb * 4 + 0] = (val >> 3) & 1;
    sOut[sb * 4 + 1] = (val >> 2) & 1;
    sOut[sb * 4 + 2] = (val >> 1) & 1;
    sOut[sb * 4 + 3] = val & 1;
  }
  return desPermute(sOut, DES_P);
}

// DES block encrypt/decrypt on an 8-byte array.
function desBlock(blockBytes, subkeys, decrypt) {
  var bits = desPermute(bytesToBits(blockBytes), DES_IP);
  var L = bits.slice(0, 32), R = bits.slice(32, 64);
  for (var round = 0; round < 16; round++) {
    var key = decrypt ? subkeys[15 - round] : subkeys[round];
    var f = desFeistel(R, key);
    var newR = new Array(32);
    for (var i = 0; i < 32; i++) newR[i] = L[i] ^ f[i];
    L = R;
    R = newR;
  }
  var combined = R.concat(L);                       // swap after 16 rounds
  return bitsToBytes(desPermute(combined, DES_FP));
}

/* ===================== 3DES (EDE3, CBC, PKCS7, base64) ===================== */

// 3DES EDE3 with three 8-byte keys: encrypt = E_k1(D_k2(E_k3(x))).
function tripleDesEncryptBlock(b, k1, k2, k3) {
  var s = desBlock(b, k1, false);
  s = desBlock(s, k2, true);
  s = desBlock(s, k3, false);
  return s;
}
function tripleDesDecryptBlock(b, k1, k2, k3) {
  var s = desBlock(b, k3, true);
  s = desBlock(s, k2, false);
  s = desBlock(s, k1, true);
  return s;
}

// 3DES-CBC encrypt + PKCS7 pad. keyBytes=24, ivBytes=8. Returns ciphertext byte array.
function des3CbcEncryptPkcs7(plainBytes, keyBytes, ivBytes) {
  var padLen = 8 - (plainBytes.length % 8);
  var data = plainBytes.slice();
  for (var i = 0; i < padLen; i++) data.push(padLen);
  var k1 = keyBytes.slice(0, 8), k2 = keyBytes.slice(8, 16), k3 = keyBytes.slice(16, 24);
  var sk1 = desKeySchedule(k1), sk2 = desKeySchedule(k2), sk3 = desKeySchedule(k3);
  var prev = ivBytes.slice();
  var out = [];
  for (var off = 0; off < data.length; off += 8) {
    var block = data.slice(off, off + 8);
    var xored = new Array(8);
    for (i = 0; i < 8; i++) xored[i] = block[i] ^ prev[i];
    // E_k1 then D_k2 then E_k3 == desBlock with composed schedule is not direct; do stepwise:
    var e1 = desBlock(xored, sk1, false);
    var d2 = desBlock(e1, sk2, true);
    var e3 = desBlock(d2, sk3, false);
    out = out.concat(e3);
    prev = e3;
  }
  return out;
}

// ShowBox-style: plaintext string -> base64(ciphertext). Mirrors CryptoJS.TripleDES.encrypt(...).toString()
function showboxTripleDesEncryptBase64(plaintext, keyStr, ivStr) {
  var cipherBytes = des3CbcEncryptPkcs7(utf8Encode(plaintext), utf8Encode(keyStr), utf8Encode(ivStr));
  return b64EncodeBytes(cipherBytes);
}

/* ============================== ShowBox API ============================== */

var SB_BASE = 'https://mbpapi.shegu.net/api/api_client/index/';
var SB_APP_KEY = 'moviebox';
var SB_KEY = '123d6cedf626dy54233aa1w6';
var SB_IV = 'wEiphTn!';
var SB_DEFAULTS = {
  CHILD_MODE: '0', APP_VERSION: '11.5', LANG: 'en', PLATFORM: 'android',
  CHANNEL: 'Website', APPID: '27', VERSION: '129', MEDIUM: 'Website'
};

function sbRandToken(len) {
  var chars = '0123456789abcdef';
  var s = '';
  for (var i = 0; i < len; i++) s += chars[Math.floor(Math.random() * 16)];
  return s;
}

function sbForm(obj) {
  var parts = [];
  for (var k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]));
    }
  }
  return parts.join('&');
}

async function showboxRequest(module, params) {
  params = params || {};
  var requestData = {};
  for (var d in SB_DEFAULTS) requestData[d] = SB_DEFAULTS[d];
  requestData.expired_date = Math.floor(Date.now() / 1000 + 60 * 60 * 12);
  requestData.module = module;
  for (var p in params) requestData[p] = params[p];

  var encryptedData = showboxTripleDesEncryptBase64(JSON.stringify(requestData), SB_KEY, SB_IV);
  var appKeyHash = md5Hex(SB_APP_KEY);
  var verify = md5Hex(appKeyHash + SB_KEY + encryptedData);
  var body = JSON.stringify({ app_key: appKeyHash, verify: verify, encrypt_data: encryptedData });
  var bodyB64 = b64EncodeBytes(utf8Encode(body));
  var form = sbForm({
    data: bodyB64,
    appid: SB_DEFAULTS.APPID,
    platform: SB_DEFAULTS.PLATFORM,
    version: SB_DEFAULTS.VERSION,
    medium: SB_DEFAULTS.MEDIUM
  }) + '&token' + sbRandToken(32);

  var res = await fetch(SB_BASE, {
    method: 'POST',
    headers: {
      'Platform': SB_DEFAULTS.PLATFORM,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'okhttp/3.2.0'
    },
    body: form
  });
  if (!res.ok) return null;
  try { return await res.json(); } catch (e) { return null; }
}

async function showboxSearch(keyword, type, page, pagelimit) {
  var r = await showboxRequest('Search5', { page: page || 1, type: type || 'all', keyword: keyword, pagelimit: pagelimit || 20 });
  return (r && r.data) || null;
}

async function showboxMovieDetail(mid) {
  var r = await showboxRequest('Movie_detail', { mid: mid });
  return (r && r.data) || null;
}

async function showboxShowDetail(tid) {
  var r = await showboxRequest('TV_detail_v2', { tid: tid });
  return (r && r.data) || null;
}

/* ============================ Bridge + FebCloud ============================ */

var FEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function normalizeRawCookie(raw) {
  if (raw == null) return '';
  var c = String(raw).trim();
  if (!c) return '';
  if (c.indexOf('ui=') === 0) c = c.slice(3).trim();
  return c;
}

function isCookieExpired(cookie, nowSec) {
  var raw = normalizeRawCookie(cookie);
  if (!raw) return false;
  var parts = raw.split('.');
  if (parts.length !== 3) return false;
  try {
    var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bytes = b64DecodeBytes(b64);
    var jsonStr = '';
    for (var i = 0; i < bytes.length; i++) jsonStr += String.fromCharCode(bytes[i]);
    var payload = JSON.parse(jsonStr);
    if (!payload || typeof payload.exp !== 'number') return false;
    var now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
    return payload.exp <= now;
  } catch (e) {
    return false;
  }
}

function dedupeCookies(rawList, skipExpired) {
  var list = [];
  var seen = {};
  var expiredCount = 0;
  function addRaw(val) {
    if (val == null) return;
    if (Array.isArray(val)) {
      for (var i = 0; i < val.length; i++) addRaw(val[i]);
      return;
    }
    var parts = String(val).split(/[\r\n,;]+/);
    for (var j = 0; j < parts.length; j++) {
      var trimmed = parts[j].trim();
      var key = normalizeRawCookie(trimmed);
      if (!key || seen[key]) continue;
      seen[key] = true;
      if (skipExpired && isCookieExpired(trimmed)) {
        expiredCount++;
        continue;
      }
      list.push(trimmed);
    }
  }
  addRaw(rawList);
  return { list: list, expiredCount: expiredCount };
}

function febCookies(includeExpired) {
  try {
    var st = globalThis.SCRAPER_SETTINGS || {};
    var sources = [st.febboxCookie, st.febboxCookie2, st.febboxCookie3, st.febboxCookie4, st.febboxCookies];
    return dedupeCookies(sources, !includeExpired).list;
  } catch (e) { /* ignore */ }
  return [];
}

function febCookie() {
  var list = febCookies();
  return list.length ? list[0] : '';
}

function relayToken() {
  try {
    var st = globalThis.SCRAPER_SETTINGS || {};
    return st.relayToken ? String(st.relayToken).trim() : '';
  } catch (e) { /* ignore */ }
  return '';
}

function relayOrigin() {
  var relay = configuredShareRelay();
  if (!relay) return '';
  var m = relay.match(/^(https?:\/\/[^\/]+)/i);
  return m ? m[1] : '';
}

var REMOTE_COOKIE_CACHE_MS = 5 * 60 * 1000;

function clearRemoteCookieCache() {
  try { delete globalThis.__SHOWBOX_REMOTE_COOKIES; } catch (e) { /* ignore */ }
}

async function fetchRelayCookies() {
  var origin = relayOrigin();
  var token = relayToken();
  if (!origin || !token) return [];
  var cacheKey = origin + '|' + md5Hex(token).slice(0, 12);
  var now = Date.now();
  try {
    var cached = globalThis.__SHOWBOX_REMOTE_COOKIES;
    if (cached && cached.key === cacheKey && (now - cached.ts) < REMOTE_COOKIE_CACHE_MS) {
      return cached.cookies;
    }
  } catch (e) { /* ignore */ }
  var endpoint = origin + '/cookies';
  try {
    var res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/json',
        'User-Agent': FEB_UA
      }
    });
    if (!res.ok) {
      console.warn('ShowBox: relay /cookies HTTP ' + res.status + ' (' + origin + ')');
      return [];
    }
    var data = await res.json();
    var arr = (data && Array.isArray(data.cookies)) ? data.cookies : [];
    var filtered = dedupeCookies(arr, true).list;
    try { globalThis.__SHOWBOX_REMOTE_COOKIES = { key: cacheKey, ts: now, cookies: filtered }; } catch (e) { /* ignore */ }
    return filtered;
  } catch (e) {
    console.warn('ShowBox: relay /cookies failed: ' + formatErr(e) + ' (' + origin + ')');
    return [];
  }
}

async function resolveAvailableCookies() {
  var remote = await fetchRelayCookies();
  var st = {};
  try { st = globalThis.SCRAPER_SETTINGS || {}; } catch (e) { st = {}; }
  var localSources = [st.febboxCookie, st.febboxCookie2, st.febboxCookie3, st.febboxCookie4, st.febboxCookies];
  var combined = dedupeCookies(remote.concat(localSources), true);
  return { cookies: combined.list, expiredCount: combined.expiredCount };
}

function cookieRotationMode() {
  try {
    var st = globalThis.SCRAPER_SETTINGS || {};
    var m = st.cookieRotation ? String(st.cookieRotation).trim().toLowerCase() : '';
    if (m === 'random' || m === 'failover' || m === 'round-robin') return m;
  } catch (e) { /* ignore */ }
  return 'round-robin';
}

function resetCookieRotation() {
  try { globalThis.__SHOWBOX_COOKIE_INDEX = 0; } catch (e) { /* ignore */ }
  clearRemoteCookieCache();
}

function orderedFebCookies(overrideList) {
  var list = Array.isArray(overrideList) ? overrideList : febCookies();
  if (!list.length) return [{ cookie: '', slot: 0, total: 0 }];
  var mode = cookieRotationMode();
  var start = 0;
  if (mode === 'failover') {
    start = 0;
  } else if (mode === 'random') {
    start = Math.floor(Math.random() * list.length);
  } else {
    var cur = 0;
    try { cur = Number(globalThis.__SHOWBOX_COOKIE_INDEX) || 0; } catch (e) { cur = 0; }
    start = ((cur % list.length) + list.length) % list.length;
    try { globalThis.__SHOWBOX_COOKIE_INDEX = (start + 1) % list.length; } catch (e) { /* ignore */ }
  }
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var idx = (start + i) % list.length;
    out.push({ cookie: list[idx], slot: idx + 1, total: list.length });
  }
  return out;
}

// Build the Cookie header value for FebCloud from a raw ui-cookie value.
// Accepts the cookie with or without a leading "ui=" (user may paste either form).
function febCookieHeader(cookie) {
  if (!cookie) return '';
  var c = String(cookie).trim();
  if (!c) return '';
  return c.indexOf('ui=') === 0 ? c : 'ui=' + c;
}

var DEFAULT_SHARE_BRIDGE_URL = 'https://www.showbox.media/index/share_link';

// Cloudflare bypass: showbox.media sits behind a Cloudflare managed challenge that
// blocks non-browser clients on many networks — including some residential ISPs
// (every path/method/UA on the zone is challenged; verified from a Vietnamese
// consumer line). The origin server (SafeLine WAF in front of the app) serves the same API and picks
// the virtual host by the Host header, so requesting the origin IP directly with
// Host: www.showbox.media bypasses Cloudflare entirely.
// Caveat: without a matching SNI the origin presents a self-signed fallback certificate,
// so strict-TLS clients (current Nuvio OkHttp / Node fetch) reject the handshake — that
// attempt then fails fast and the resolver falls through to the next layer.
var SHARE_BRIDGE_ORIGIN_IP = '40.160.33.57';
var SHARE_BRIDGE_ORIGIN_HOST = 'www.showbox.media';

// Normalize a user-configured relay/bridge URL (trailing slashes, origin-only form).
function configuredShareRelay() {
  try {
    var st = globalThis.SCRAPER_SETTINGS || {};
    var raw = st.shareBridgeUrl ? String(st.shareBridgeUrl).trim() : '';
    if (!raw) return '';
    var cleaned = raw.replace(/\/+$/, '');
    if (/^https?:\/\/[^\/]+$/i.test(cleaned)) {
      return cleaned + '/index/share_link';
    }
    return cleaned;
  } catch (e) { /* ignore */ }
  return '';
}

function shareBridgeUrl() {
  return configuredShareRelay() || DEFAULT_SHARE_BRIDGE_URL;
}

// Build the ordered list of bridge endpoints for one share-key lookup.
// Layers, in priority order:
//   1. relay   — user-configured SCRAPER_SETTINGS.shareBridgeUrl (tried first when set;
//                configure a host that can reach showbox.media on your behalf)
//   2. default — the Cloudflare-fronted showbox.media bridge (works on permissive networks)
//   3. origin  — direct-to-origin IP with Host header (bypasses Cloudflare; needs lenient TLS)
function shareBridgeEndpoints(id, boxType) {
  var query = 'id=' + encodeURIComponent(id) + '&type=' + encodeURIComponent(boxType);
  var endpoints = [];

  function sep(u) { return u.indexOf('?') >= 0 ? '&' : '?'; }
  function refererFor(u) {
    var m = u.match(/^(https?:\/\/[^\/]+)/i);
    return m ? (m[1] + '/') : 'https://www.showbox.media/';
  }

  var relay = configuredShareRelay();
  // A relay equal to the default bridge adds nothing — collapse it into the default layer.
  if (relay && relay !== DEFAULT_SHARE_BRIDGE_URL) {
    endpoints.push({
      label: 'relay',
      url: relay + sep(relay) + query,
      headers: { 'User-Agent': FEB_UA, 'Accept': 'application/json', 'Referer': refererFor(relay) }
    });
  }

  endpoints.push({
    label: 'default',
    url: DEFAULT_SHARE_BRIDGE_URL + '?' + query,
    headers: { 'User-Agent': FEB_UA, 'Accept': 'application/json', 'Referer': 'https://www.showbox.media/' }
  });

  endpoints.push({
    label: 'origin',
    url: 'https://' + SHARE_BRIDGE_ORIGIN_IP + '/index/share_link?' + query,
    headers: {
      'User-Agent': FEB_UA,
      'Accept': 'application/json',
      'Referer': 'https://www.showbox.media/',
      'Host': SHARE_BRIDGE_ORIGIN_HOST
    }
  });

  return endpoints;
}

function debugEnabled() {
  try {
    var st = globalThis.SCRAPER_SETTINGS || {};
    return st.debugMode === true || st.debugMode === 'true';
  } catch (e) { /* ignore */ }
  return false;
}

function tmdbApiKey() {
  try {
    if (globalThis.TMDB_API_KEY) {
      var gk = String(globalThis.TMDB_API_KEY).trim();
      if (gk) return gk;
    }
    var st = globalThis.SCRAPER_SETTINGS || {};
    if (st.tmdbApiKey) {
      var sk = String(st.tmdbApiKey).trim();
      if (sk) return sk;
    }
  } catch (e) { /* ignore */ }
  return '';
}

function debugStream(reason) {
  if (!debugEnabled()) return [];
  var text = String(reason || 'Unknown failure');
  return [{
    name: 'Debug: ' + text,
    title: text,
    description: text,
    url: 'https://debug.invalid/showbox',
    quality: 'DEBUG',
    type: 'mp4',
    language: 'en',
    provider: 'ShowBox'
  }];
}

function formatErr(e) {
  var msg = (e && e.message) ? String(e.message) : String(e);
  if (e && e.cause && e.cause.code) msg += ' (' + e.cause.code + ')';
  return msg;
}

// One bridge endpoint attempt. Returns { key, error, noShare } — never throws.
// noShare=true means the backend answered authoritatively (code=1 success, no link):
// the title simply has no FebBox share yet — not a network/CF failure.
async function fetchBridgeEndpoint(ep) {
  try {
    var res = await fetch(ep.url, { headers: ep.headers });
    if (!res.ok) {
      // Cloudflare challenge pages come back as 403 + HTML; res.json() would throw.
      return { key: null, error: 'HTTP ' + res.status + ' (' + ep.url + ')', noShare: false };
    }
    var data = await res.json();
    var link = data && data.data && data.data.link;
    if (!link) {
      var noShare = !!(data && data.code === 1);
      var detail = '';
      if (data && (data.code != null || data.msg)) {
        detail = ' code=' + data.code + (data.msg ? ' msg=' + data.msg : '');
      }
      return { key: null, error: 'no link in response' + detail + ' (' + ep.url + ')', noShare: noShare };
    }
    var parts = String(link).split('/');
    var key = parts[parts.length - 1] || null;
    return key ? { key: key, error: null, noShare: false } : { key: null, error: 'empty link (' + ep.url + ')', noShare: false };
  } catch (e) {
    return { key: null, error: formatErr(e) + ' (' + ep.url + ')', noShare: false };
  }
}

// Bridge: ShowBox id -> FebBox share key. showbox.media is Cloudflare-challenged on many
// networks, so try each endpoint layer (relay -> default -> origin) until one succeeds.
// A layer that gets an authoritative "success, no link" answer stops the search early:
// the backend has no share for this title (content not uploaded yet), and blocked layers
// could not answer differently anyway.
async function showboxShareKey(id, boxType, diag) {
  var endpoints = shareBridgeEndpoints(id, boxType);
  var failures = [];
  for (var i = 0; i < endpoints.length; i++) {
    var ep = endpoints[i];
    var result = await fetchBridgeEndpoint(ep);
    if (result.key) {
      if (diag) {
        diag.error = null;
        if (ep.label !== 'default') diag.via = ep.label;
      }
      if (ep.label !== 'default') console.log('ShowBox: share bridge resolved via ' + ep.label + ' layer');
      return result.key;
    }
    if (result.noShare) {
      var noShareErr = 'ShowBox has no FebBox share for this title yet (id=' + id + ', type=' + boxType +
        ') — the catalog entry exists but the files are not uploaded/linked; retry later';
      if (diag) { diag.error = noShareErr; diag.noShare = true; }
      console.warn('ShowBox: ' + noShareErr);
      return null;
    }
    failures.push(ep.label + ': ' + result.error);
    console.warn('ShowBox: share bridge [' + ep.label + '] failed — ' + result.error);
  }
  var err = 'share bridge failed at all ' + endpoints.length + ' layer(s): ' + failures.join(' | ');
  if (diag) diag.error = err;
  console.warn('ShowBox: ' + err);
  return null;
}

async function febFileList(shareKey, parentId, cookie, diag) {
  var url = 'https://www.febcloud.com/file/file_share_list?share_key=' + encodeURIComponent(shareKey) +
            '&pwd=&parent_id=' + encodeURIComponent(parentId || 0) + '&is_html=0';
  try {
    var res = await fetch(url, {
      headers: {
        'User-Agent': FEB_UA,
        'x-requested-with': 'XMLHttpRequest',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Referer': 'https://www.febcloud.com/share/' + encodeURIComponent(shareKey),
        'Cookie': febCookieHeader(cookie)
      }
    });
    if (!res.ok) {
      var httpErr = 'file_share_list HTTP ' + res.status;
      if (diag) diag.error = httpErr;
      console.warn('ShowBox: ' + httpErr);
      return null;
    }
    var data = await res.json();
    var list = data && data.data && data.data.file_list;
    if (!Array.isArray(list)) {
      var detail = '';
      if (data && (data.code != null || data.msg)) {
        detail = ' code=' + data.code + (data.msg ? ' msg=' + data.msg : '');
      }
      var emptyErr = 'file_share_list empty/invalid' + detail;
      if (diag) diag.error = emptyErr;
      console.warn('ShowBox: ' + emptyErr);
      return null;
    }
    return list;
  } catch (e) {
    var fetchErr = 'file_share_list failed: ' + formatErr(e);
    if (diag) diag.error = fetchErr;
    console.warn('ShowBox: ' + fetchErr);
    return null;
  }
}

// video_quality_list returns JSON { html: "..." }; parse the .file_quality blocks inside.
async function febVideoQualities(shareKey, fid, cookie, diag) {
  var url = 'https://www.febcloud.com/console/video_quality_list?fid=' + encodeURIComponent(fid);
  try {
    var res = await fetch(url, {
      headers: {
        'User-Agent': FEB_UA,
        'x-requested-with': 'XMLHttpRequest',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Referer': 'https://www.febcloud.com/share/' + encodeURIComponent(shareKey),
        'Cookie': febCookieHeader(cookie)
      }
    });
    if (!res.ok) {
      var httpErr = 'video_quality_list HTTP ' + res.status;
      if (diag) diag.error = httpErr;
      console.warn('ShowBox: ' + httpErr);
      return null;
    }
    var data = await res.json();
    var html = (data && data.html) || '';
    var parsed = parseFileQualities(html);
    if (!parsed.length) {
      var detail = '';
      if (data && (data.code != null || data.msg)) {
        detail = ' code=' + data.code + (data.msg ? ' msg=' + data.msg : '');
      }
      var noQualErr = 'video_quality_list 0 qualities' + detail;
      if (diag) diag.error = noQualErr;
      console.warn('ShowBox: ' + noQualErr);
    }
    return parsed;
  } catch (e) {
    var fetchErr = 'video_quality_list failed: ' + formatErr(e);
    if (diag) diag.error = fetchErr;
    console.warn('ShowBox: ' + fetchErr);
    return null;
  }
}

// Minimal HTML parse for .file_quality elements (no DOM in QuickJS).
// Mirrors reference _extractFileQualities: data-url, data-quality attrs + .name / .speed span / .size text.
function parseFileQualities(html) {
  var out = [];
  var str = String(html || '');
  // Split on each element carrying the file_quality class; parse attributes + child text per segment.
  var elemRe = /class="[^"]*\bfile_quality\b[^"]*"/gi;
  var positions = [];
  var m;
  while ((m = elemRe.exec(str)) !== null) positions.push(m.index);
  for (var i = 0; i < positions.length; i++) {
    var start = positions[i];
    // segment runs to the next file_quality element (or a bounded window)
    var end = (i + 1 < positions.length) ? positions[i + 1] : Math.min(str.length, start + 4000);
    var seg = str.slice(start, end);
    var urlM = seg.match(/data-url="([^"]+)"/i);
    var qualM = seg.match(/data-quality="([^"]*)"/i);
    if (!urlM || !urlM[1]) continue;
    var nameM = seg.match(/class="[^"]*\bname\b[^"]*"[^>]*>([\s\S]*?)</i);
    var speedM = seg.match(/class="[^"]*\bspeed\b[^"]*"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)</i);
    var sizeM = seg.match(/class="[^"]*\b(?:file_)?size\b[^"]*"[^>]*>([\s\S]*?)<\/(?:span|div|p|td|li|b|strong)>/i);
    var rawSize = sizeM ? sizeM[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    out.push({
      url: urlM[1],
      quality: qualM ? qualM[1] : '',
      name: nameM ? nameM[1].trim() : '',
      speed: speedM ? speedM[1].trim() : '',
      size: formatFileSize(rawSize) || rawSize
    });
  }
  return out;
}

/* ================= TMDB title resolution (mirrors vietstream.js) =================
 * The Nuvio runtime calls getStreams(tmdbId, mediaType, season, episode) with a TMDB id.
 * ShowBox search is title-based, so resolve the id -> title via TMDB first (key is injected
 * by the runtime as globalThis.TMDB_API_KEY). */

var SB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchJson(url, headers) {
  try {
    var res = await fetch(url, { method: 'GET', headers: headers || { 'User-Agent': SB_UA } });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

function normTitle(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function tmdbInfo(tmdbId, type, diag) {
  var key = tmdbApiKey();
  if (!key) {
    if (diag) diag.error = 'TMDB_API_KEY missing (set optional TMDB API Key in Settings)';
    console.warn('ShowBox: TMDB_API_KEY khong co san');
    return null;
  }
  var data = await fetchJson(
    'https://api.themoviedb.org/3/' + type + '/' + tmdbId + '?api_key=' + key + '&language=vi-VN'
  );
  if (!data) {
    if (diag) diag.error = 'TMDB lookup failed for ' + type + ' ' + tmdbId;
    return null;
  }
  var viTitle = data.title || data.name || '';
  var original = data.original_title || data.original_name || '';
  var dateStr = data.release_date || data.first_air_date || '';
  var year = parseInt(String(dateStr).slice(0, 4), 10) || null;
  // ShowBox is an international catalog keyed by ORIGINAL title — put it first, then the VI title.
  var titles = [];
  [original, viTitle].forEach(function (t) {
    var n = normTitle(t);
    if (t && n && titles.indexOf(t) < 0) titles.push(t);
  });
  return { titles: titles, year: year, mediaType: type, tmdbId: String(tmdbId) };
}

/* ============================== Entry point (runtime contract) ============================== */

// Nuvio calls getStreams(tmdbId, mediaType, season, episode). Resolve the id to a title, then search.
async function getStreams(tmdbId, mediaType, season, episode) {
  var type = (mediaType === 'tv' || mediaType === 'series' || mediaType === 'show') ? 'tv' : 'movie';
  var diag = {};
  var info = await tmdbInfo(String(tmdbId), type, diag);
  if (!info || !info.titles || !info.titles.length) {
    console.warn('ShowBox: khong tim thay title cho TMDB ' + tmdbId);
    return debugStream((diag.error || ('TMDB no title for ' + tmdbId)) + ' | cookie=' + (febCookie() ? 'yes' : 'no'));
  }
  console.log('ShowBox: ' + type + ' ' + tmdbId + ' | titles: ' + info.titles.join(' | ') + ' | year: ' + info.year);
  return showboxStreams(info, type, season, episode);
}

/* ============================== Core flow (resolved info -> streams) ============================== */

async function resolveFebStreamsForCookie(shareKey, isSeries, season, episode, cand, cookie, diag) {
  var streams = [];
  // 3) FebCloud file list -> locate video file(s)
  var fileList = await febFileList(shareKey, 0, cookie, diag);
  if (!Array.isArray(fileList) || !fileList.length) {
    if (diag && !diag.error) diag.error = 'file_share_list returned 0 files';
    return { streams: streams, noVideoFiles: false };
  }

  // For series, navigate into season folder if present; else pick video files.
  var targetFiles = [];
  if (isSeries) {
    var sNum = parseInt(season, 10) || 1;
    // find a directory matching the season, or fall back to all dirs
    var dirs = fileList.filter(function (f) { return f && f.is_dir; });
    var seasonDir = null;
    for (var di = 0; di < dirs.length; di++) {
      var dirName = fileDisplayName(dirs[di]);
      if (dirName.indexOf(String(sNum)) >= 0 || /season|mua/i.test(dirName)) { seasonDir = dirs[di]; break; }
    }
    if (seasonDir) {
      var subDiag = {};
      var sub = await febFileList(shareKey, seasonDir.fid, cookie, subDiag);
      if (Array.isArray(sub)) {
        var eNum = parseInt(episode, 10) || 1;
        targetFiles = sub.filter(function (f) {
          return f && !f.is_dir && /\.(mp4|mkv|avi|ts|m2ts|mov)$/i.test(fileDisplayName(f)) && episodeMatches(f, eNum);
        });
        if (!targetFiles.length) targetFiles = sub.filter(function (f) { return f && !f.is_dir && /\.(mp4|mkv|avi|ts)$/i.test(fileDisplayName(f)); });
      }
    } else {
      targetFiles = fileList.filter(function (f) { return f && !f.is_dir && /\.(mp4|mkv|avi|ts)$/i.test(fileDisplayName(f)); });
    }
  } else {
    targetFiles = fileList.filter(function (f) { return f && !f.is_dir && /\.(mp4|mkv|avi|ts|mov)$/i.test(fileDisplayName(f)); });
  }
  if (!targetFiles.length) {
    if (diag) diag.error = 'no video files in share';
    return { streams: streams, noVideoFiles: true };
  }

  // 4) For each target file, get quality list -> stream URLs
  var maxFiles = Math.min(targetFiles.length, 3);
  var qualDiag = {};
  var seenUrl = {};
  for (var fi2 = 0; fi2 < maxFiles; fi2++) {
    var file = targetFiles[fi2];
    var fileName = fileDisplayName(file);
    var rel = parseReleaseInfo(fileName);
    var fSize = fileSizeLabel(file);
    var quals = await febVideoQualities(shareKey, file.fid, cookie, qualDiag);
    if (!Array.isArray(quals) || !quals.length) continue;
    for (var qi = 0; qi < quals.length; qi++) {
      var q = quals[qi];
      if (!q || !q.url || seenUrl[q.url]) continue;
      seenUrl[q.url] = true;
      var qLabel = String((q.quality || '') + ' ' + (q.name || '')).trim();
      var isOrg = /\borg\b|original/i.test(qLabel);
      var quality = qualityFromLabel(q.quality || q.name);
      if (!quality && isOrg && rel.resolution) quality = rel.resolution;
      var isOriginalMatch = isOrg || !rel.resolution || (quality && quality === rel.resolution);
      var size = formatFileSize(q.size) || (isOriginalMatch ? fSize : '');
      var formatTag = /\.m3u8/i.test(q.url) ? 'HLS' : (rel.container || (/\.mkv/i.test(q.url) ? 'MKV' : 'MP4'));
      var tags = isOriginalMatch
        ? [size, rel.source, rel.videoCodec, rel.hdr, rel.audio, (!rel.source && !rel.videoCodec && !rel.audio ? formatTag : '')].filter(Boolean)
        : [size, formatTag].filter(Boolean);
      var fullTitle = [
        isSeries ? ('Tập ' + (episode || 1)) : 'Full',
        quality || 'HD'
      ].concat(tags).concat(fileName || cand.title ? [fileName || cand.title] : []).filter(Boolean).join(' • ');
      var streamObj = {
        name: tags.length ? ('ShowBox · ' + tags.join(' · ')) : 'ShowBox · FebBox',
        title: fullTitle,
        description: fullTitle,
        url: q.url,
        quality: quality || 'HD',
        type: /\.m3u8/i.test(q.url) ? 'hls' : 'mp4',
        language: 'en',
        provider: 'ShowBox',
        headers: { 'User-Agent': FEB_UA, 'Referer': 'https://www.febcloud.com/', 'Cookie': febCookieHeader(cookie) }
      };
      if (size) streamObj.size = size;
      streams.push(streamObj);
    }
  }
  if (!streams.length && diag) {
    diag.error = qualDiag.error || '0 playable qualities returned';
  }
  streams.sort(function (a, b) {
    var qa = qualityRank(a.quality);
    var qb = qualityRank(b.quality);
    if (qb !== qa) return qb - qa;
    return parseSizeToBytes(b.size) - parseSizeToBytes(a.size);
  });
  return { streams: streams, noVideoFiles: false };
}

async function showboxStreams(info, type, season, episode) {
  var isSeries = type === 'tv' || type === 'series';
  var resolved = await resolveAvailableCookies();
  var cookies = resolved.cookies;
  var cookieFlag = ' | cookie=' + (cookies.length ? ('yes' + (cookies.length > 1 ? '(' + cookies.length + ')' : '')) : (resolved.expiredCount ? 'expired' : 'no'));

  // 1) Search ShowBox by title
  var titles = (info && info.titles) || [];
  if (!titles.length) return debugStream('no search titles' + cookieFlag);
  var searchType = isSeries ? 'tv' : 'movie';
  var hits = [];
  var seenId = {};
  for (var ti = 0; ti < titles.length; ti++) {
    var found = await showboxSearch(titles[ti], searchType, 1, 20);
    var arr = Array.isArray(found) ? found : (found && (found.list || found.items || found.data)) || [];
    if (!Array.isArray(arr)) continue;
    for (var fi = 0; fi < arr.length; fi++) {
      var it = arr[fi];
      if (it && it.id && !seenId[it.id]) { seenId[it.id] = true; hits.push(it); }
    }
    if (hits.length) break; // first title with results wins (titles are ordered by preference)
  }
  if (!hits.length) return debugStream('search 0 hits for ' + titles.join('/') + cookieFlag);

  // pick best candidate (simple: prefer exact title match; ShowBox results are already ranked)
  var cand = hits[0];

  // 2) Bridge to FebBox share key
  var bridgeDiag = {};
  var shareKey = await showboxShareKey(cand.id, cand.box_type, bridgeDiag);
  if (!shareKey) return debugStream((bridgeDiag.error || 'bridge returned null shareKey') + ' | id=' + cand.id + cookieFlag);

  // 3-4) FebCloud lookup with cookie rotation + automatic failover
  if (!cookies.length && resolved.expiredCount > 0) {
    return debugStream('all configured cookies expired' + cookieFlag);
  }
  var attempts = orderedFebCookies(cookies);
  var lastErr = '';
  for (var ai = 0; ai < attempts.length; ai++) {
    var attempt = attempts[ai];
    var attemptDiag = {};
    var res = await resolveFebStreamsForCookie(shareKey, isSeries, season, episode, cand, attempt.cookie, attemptDiag);
    if (res.streams.length) return res.streams;
    if (res.noVideoFiles) {
      lastErr = attemptDiag.error || 'no video files in share';
      break;
    }
    lastErr = attemptDiag.error || '0 playable qualities returned';
    if (ai + 1 < attempts.length) {
      console.warn('ShowBox: cookie #' + attempt.slot + '/' + attempt.total + ' failed (' + lastErr + '), rotating to next cookie');
    }
  }
  return debugStream((lastErr || '0 playable qualities returned') + cookieFlag);
}

// FebCloud's file_share_list returns the display name as `file_name` (the live API
// field); older/other variants used `name`. Accept either so video filtering works
// against the real endpoint instead of matching on undefined.
function fileDisplayName(file) {
  if (!file) return '';
  if (file.file_name != null) return String(file.file_name);
  if (file.name != null) return String(file.name);
  return '';
}

function fileSizeLabel(file) {
  if (!file) return '';
  if (file.file_size != null) return formatFileSize(file.file_size);
  if (file.size != null) return formatFileSize(file.size);
  return '';
}

function formatFileSize(val) {
  if (val == null) return '';
  var s = String(val).trim();
  if (!s) return '';
  var unitM = s.match(/^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb|b)$/i);
  if (unitM) {
    var num = parseFloat(unitM[1]);
    var unit = unitM[2].toUpperCase();
    if (!isFinite(num) || num <= 0) return '';
    return unitM[1] + ' ' + unit;
  }
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    var bytes = Number(s);
    if (!isFinite(bytes) || bytes <= 0) return '';
    var KB = 1024;
    var MB = KB * 1024;
    var GB = MB * 1024;
    var TB = GB * 1024;
    if (bytes >= TB) {
      var tb = bytes / TB;
      return tb.toFixed(tb >= 10 ? 1 : 2) + ' TB';
    }
    if (bytes >= GB) {
      var gb = bytes / GB;
      return gb.toFixed(gb >= 10 ? 1 : 2) + ' GB';
    }
    if (bytes >= MB) {
      return (bytes / MB).toFixed(1) + ' MB';
    }
    if (bytes >= KB) {
      return Math.round(bytes / KB) + ' KB';
    }
    return Math.round(bytes) + ' B';
  }
  return '';
}

function parseSizeToBytes(val) {
  if (val == null) return 0;
  var s = String(val).trim();
  if (!s) return 0;
  var m = s.match(/^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb|b)?$/i);
  if (!m) return 0;
  var num = parseFloat(m[1]);
  if (!isFinite(num) || num <= 0) return 0;
  var unit = (m[2] || 'B').toUpperCase();
  var mult = 1;
  if (unit === 'KB') mult = 1024;
  else if (unit === 'MB') mult = 1024 * 1024;
  else if (unit === 'GB') mult = 1024 * 1024 * 1024;
  else if (unit === 'TB') mult = 1024 * 1024 * 1024 * 1024;
  return num * mult;
}

function parseReleaseInfo(filename) {
  var name = String(filename || '');
  var resolution = qualityFromLabel(name);

  var source = '';
  if (/\bremux\b/i.test(name)) source = 'REMUX';
  else if (/\b(?:uhd[\s._-]*)?(?:blu-?ray|bdrip|brrip)\b/i.test(name)) source = 'BluRay';
  else if (/\bweb[\s._-]*dl\b/i.test(name)) source = 'WEB-DL';
  else if (/\bweb[\s._-]*rip\b/i.test(name)) source = 'WEBRip';
  else if (/\bhdtv\b/i.test(name)) source = 'HDTV';
  else if (/\bdvdrip\b/i.test(name)) source = 'DVDRip';

  var videoCodec = '';
  if (/\bav1\b/i.test(name)) videoCodec = 'AV1';
  else if (/\b(?:hevc|h\.?265|x265)\b/i.test(name)) videoCodec = 'HEVC';
  else if (/\b(?:avc|h\.?264|x264)\b/i.test(name)) videoCodec = 'H.264';
  else if (/\bvp9\b/i.test(name)) videoCodec = 'VP9';
  else if (/\bmpeg-?2\b/i.test(name)) videoCodec = 'MPEG-2';
  else if (/\b(?:xvid|divx)\b/i.test(name)) videoCodec = 'XviD';

  var hdrParts = [];
  if (/\b(?:dovi|dolby[\s._-]*vision|dv)\b/i.test(name)) hdrParts.push('DV');
  if (/\bhdr10(?:\+|[\s._-]*plus\b)/i.test(name)) hdrParts.push('HDR10+');
  else if (/\bhdr10\b/i.test(name)) hdrParts.push('HDR10');
  else if (/\bhdr\b/i.test(name)) hdrParts.push('HDR');
  else if (/\bhlg\b/i.test(name)) hdrParts.push('HLG');
  var hdr = hdrParts.join(' · ');

  var audioCodec = '';
  if (/\btruehd\b/i.test(name)) audioCodec = 'TrueHD';
  else if (/\bdts[\s._-]*hd[\s._-]*ma\b/i.test(name)) audioCodec = 'DTS-HD MA';
  else if (/\bdts[\s._-]*hd\b/i.test(name)) audioCodec = 'DTS-HD';
  else if (/\bdts[\s._:-]*x\b/i.test(name)) audioCodec = 'DTS:X';
  else if (/\bdts\b/i.test(name)) audioCodec = 'DTS';
  else if (/\b(?:ddp|dd\+|e-?ac-?3)(?=[\s._-]*(?:[257]\.[01])|\b)/i.test(name)) audioCodec = 'EAC3';
  else if (/\b(?:ac-?3|dd)(?=[\s._-]*(?:[257]\.[01])\b|\b)/i.test(name)) audioCodec = 'AC3';
  else if (/\bflac\b/i.test(name)) audioCodec = 'FLAC';
  else if (/\bopus\b/i.test(name)) audioCodec = 'Opus';
  else if (/\baac\b/i.test(name)) audioCodec = 'AAC';
  else if (/\bmp3\b/i.test(name)) audioCodec = 'MP3';
  else if (/\b(?:l?pcm)\b/i.test(name)) audioCodec = 'PCM';

  var chM = name.match(/(?:^|[\s._a-z+])(7\.1|5\.1|2\.1|2\.0)(?:[\s._-]|$)/i);
  var channels = chM ? chM[1] : '';
  var atmos = /\batmos\b/i.test(name) ? 'Atmos' : '';
  var audioParts = [];
  if (audioCodec) audioParts.push(audioCodec);
  if (channels) audioParts.push(channels);
  if (atmos) audioParts.push(atmos);
  var audio = audioParts.join(' ');

  var extM = name.match(/\.(mkv|mp4|avi|ts|m2ts|mov)$/i);
  var container = extM ? (extM[1].toUpperCase() === 'M2TS' ? 'TS' : extM[1].toUpperCase()) : '';

  return {
    resolution: resolution,
    source: source,
    videoCodec: videoCodec,
    hdr: hdr,
    audio: audio,
    container: container
  };
}

function qualityRank(q) {
  var s = String(q || '').toUpperCase();
  if (s === '4K' || s.indexOf('2160') >= 0) return 4;
  if (s.indexOf('1080') >= 0) return 3;
  if (s.indexOf('720') >= 0) return 2;
  if (s.indexOf('480') >= 0) return 1;
  return 0;
}

function episodeMatches(file, epNum) {
  var name = fileDisplayName(file);
  var m = name.match(/(?:EP?|Episode|Tập|E)[\s._-]*(\d{1,3})/i);
  if (m) return parseInt(m[1], 10) === epNum;
  var num = name.match(/(\d{1,3})(?:\D|$)/);
  if (num) return parseInt(num[1], 10) === epNum;
  return false;
}

function qualityFromLabel(label) {
  var s = String(label || '').toLowerCase();
  if (/2160|4k|uhd/.test(s)) return '4K';
  if (/1080/.test(s)) return '1080p';
  if (/720/.test(s)) return '720p';
  if (/480/.test(s)) return '480p';
  return '';
}

/* ============================== Settings UI (Nuvio contract) ============================== */

async function onSettings() {
  return [
    { type: 'header', label: 'ShowBox / FebBox Settings' },
    {
      type: 'text',
      key: 'febboxCookie',
      label: 'FebBox / FebCloud Cookie #1 (or comma/newline list)',
      description: 'Paste your FebCloud/FebBox ui cookie (raw eyJ... token or ui=...). You can also paste multiple cookies separated by commas or newlines here, or use slots #2-#4 below.',
      placeholder: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9...',
      isPassword: true
    },
    {
      type: 'text',
      key: 'febboxCookie2',
      label: 'FebBox / FebCloud Cookie #2 (optional)',
      description: 'Additional ui cookie for rotation and automatic failover.',
      placeholder: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9...',
      isPassword: true
    },
    {
      type: 'text',
      key: 'febboxCookie3',
      label: 'FebBox / FebCloud Cookie #3 (optional)',
      description: 'Additional ui cookie for rotation and automatic failover.',
      placeholder: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9...',
      isPassword: true
    },
    {
      type: 'text',
      key: 'febboxCookie4',
      label: 'FebBox / FebCloud Cookie #4 (optional)',
      description: 'Additional ui cookie for rotation and automatic failover.',
      placeholder: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9...',
      isPassword: true
    },
    {
      type: 'select',
      key: 'cookieRotation',
      label: 'Cookie Rotation Mode',
      description: 'How multiple cookies are chosen on each request (failed cookies always fall over to the next one).',
      defaultValue: 'round-robin',
      options: [
        { label: 'Round-robin (cycle each request + failover)', value: 'round-robin' },
        { label: 'Random (pick randomly + failover)', value: 'random' },
        { label: 'Failover only (prefer Cookie #1)', value: 'failover' }
      ]
    },
    {
      type: 'text',
      key: 'shareBridgeUrl',
      label: 'Share Bridge Relay URL (optional)',
      description: 'The default bridge (showbox.media/index/share_link) is behind a Cloudflare challenge that blocks some networks. The plugin already falls back to a direct-to-origin endpoint automatically; if that is still blocked on your network, point this at a relay you control that can reach showbox.media (it is tried BEFORE the default bridge).',
      placeholder: 'https://your-relay.example.com/index/share_link'
    },
    {
      type: 'text',
      key: 'relayToken',
      label: 'Relay Auth Token (optional, for central cookies)',
      description: 'Matches RELAY_TOKEN on your Render relay. When set alongside Share Bridge Relay URL, fetches healthy cookies centrally from <relay>/cookies.',
      placeholder: 'your-relay-secret-token',
      isPassword: true
    },
    {
      type: 'text',
      key: 'tmdbApiKey',
      label: 'TMDB API Key (optional)',
      description: 'Only needed if Nuvio does not provide TMDB_API_KEY automatically (use a free TMDB v3 API key).',
      placeholder: 'TMDB v3 API key',
      isPassword: true
    },
    {
      type: 'toggle',
      key: 'debugMode',
      label: 'Debug Mode (show failure reason)',
      description: 'When enabled and 0 streams are found, shows a diagnostic item in the stream list explaining which step failed.',
      defaultValue: false
    },
    {
      type: 'info',
      label: 'Sign in to febcloud.com (or febbox.com), open DevTools -> Application -> Cookies -> copy the "ui" cookie value, and do not log out.'
    }
  ];
}

/* ============================== Exports ============================== */

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getStreams: getStreams,          // entry point (runtime contract: tmdbId, mediaType, season, episode)
    onSettings: onSettings,          // Nuvio in-app settings schema (requires hasSettings: true in manifest.json)
    showboxStreams: showboxStreams,  // core flow (resolved info object) — exported for tests
    tmdbInfo: tmdbInfo,
    normTitle: normTitle,
    fetchJson: fetchJson,
    md5Hex: md5Hex,
    showboxTripleDesEncryptBase64: showboxTripleDesEncryptBase64,
    b64EncodeBytes: b64EncodeBytes,
    b64DecodeBytes: b64DecodeBytes,
    utf8Encode: utf8Encode,
    parseFileQualities: parseFileQualities,
    qualityFromLabel: qualityFromLabel,
    episodeMatches: episodeMatches,
    fileDisplayName: fileDisplayName,
    formatFileSize: formatFileSize,
    parseSizeToBytes: parseSizeToBytes,
    parseReleaseInfo: parseReleaseInfo,
    showboxRequest: showboxRequest,
    showboxSearch: showboxSearch,
    showboxMovieDetail: showboxMovieDetail,
    showboxShowDetail: showboxShowDetail,
    shareBridgeUrl: shareBridgeUrl,
    shareBridgeEndpoints: shareBridgeEndpoints,
    fetchBridgeEndpoint: fetchBridgeEndpoint,
    showboxShareKey: showboxShareKey,
    febFileList: febFileList,
    febVideoQualities: febVideoQualities,
    febCookies: febCookies,
    orderedFebCookies: orderedFebCookies,
    cookieRotationMode: cookieRotationMode,
    resetCookieRotation: resetCookieRotation,
    isCookieExpired: isCookieExpired,
    fetchRelayCookies: fetchRelayCookies,
    clearRemoteCookieCache: clearRemoteCookieCache
  };
}
if (typeof globalThis !== 'undefined') { globalThis.getStreams = getStreams; globalThis.onSettings = onSettings; }
if (typeof global !== 'undefined') { global.getStreams = getStreams; global.onSettings = onSettings; }
if (typeof self !== 'undefined') { self.getStreams = getStreams; self.onSettings = onSettings; }