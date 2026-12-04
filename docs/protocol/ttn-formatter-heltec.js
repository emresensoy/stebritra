// TTN payload formatter for device `heltec-ab02s` (application `wl55-buton`), set at device level so
// the application's default formatter (used by the other devices) stays unchanged.
// FPort 3: the earlier GPS tracker format (copied unchanged from the application formatter).
// FPort 10/11: SteBriTra demo protocol, docs/protocol/lora-payload.md. Big-endian.

var RESULTS = ['PAID', 'REJECTED: OVER TX LIMIT', 'REJECTED: OVER DAILY LIMIT', 'REJECTED: PAYEE NOT ALLOWED',
  'REJECTED: KEY REVOKED', 'NO FUNDS', 'ERROR'];

function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
function i32(b, o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; }
function u32(b, o) { return i32(b, o) >>> 0; }
function hex(b, o, n) {
  var s = '';
  for (var i = o; i < o + n; i++) s += ('0' + b[i].toString(16)).slice(-2);
  return s;
}

function decodePort11(b) {
  if (b.length !== 11) return { errors: ['port 11: expected 11 bytes, got ' + b.length] };
  return {
    data: {
      result: b[0],
      result_text: RESULTS[b[0]] || 'UNKNOWN',
      counter: u16(b, 1),
      amount_usdc: u32(b, 3) / 1000,
      tx_prefix: hex(b, 7, 4),
    },
  };
}

function decodeUplink(input) {
  var b = input.bytes;
  if (input.fPort === 3 && b.length >= 12) {
    var alt = (b[9] << 8) | b[10]; if (alt > 32767) alt -= 65536;
    var d = { gps_fix: (b[0] & 1) === 1, uydu: b[11], hdop: b.length > 12 ? b[12] / 10 : null, sayac: b.length >= 15 ? ((b[13] << 8) | b[14]) : null };
    if (b.length >= 17) { d.gorulen_uydu = b[15]; d.snr_max = b[16]; }
    if (d.gps_fix) { d.latitude = i32(b, 1) / 1e6; d.longitude = i32(b, 5) / 1e6; d.altitude = alt; }
    return { data: d };
  }
  if (input.fPort === 10 && b.length > 0) {
    if (b[0] === 1 && b.length === 12) {
      var fix = (b[11] & 1) === 1;
      var t = { event: 'telemetry', counter: u16(b, 1), gps_fix: fix };
      if (fix) { t.latitude = i32(b, 3) / 1e6; t.longitude = i32(b, 7) / 1e6; }
      return { data: t };
    }
    if (b[0] === 2 && b.length === 7) {
      return { data: { event: 'hacked_request', counter: u16(b, 1), amount_usdc: u32(b, 3) / 1000 } };
    }
    if (b[0] === 3 && b.length === 3) {
      return { data: { event: 'poll', counter: u16(b, 1) } };
    }
    return { errors: ['port 10: unknown type ' + b[0] + ' or length ' + b.length] };
  }
  return { errors: ['unknown port ' + input.fPort] };
}

function encodeDownlink(input) {
  var d = input.data;
  var milli = Math.round(d.amount_usdc * 1000);
  var tx = d.tx_prefix || '00000000';
  var bytes = [d.result & 255, (d.counter >> 8) & 255, d.counter & 255,
    (milli >>> 24) & 255, (milli >>> 16) & 255, (milli >>> 8) & 255, milli & 255];
  for (var i = 0; i < 8; i += 2) bytes.push(parseInt(tx.substr(i, 2), 16));
  return { fPort: 11, bytes: bytes };
}

function decodeDownlink(input) {
  if (input.fPort !== 11) return { errors: ['unknown port ' + input.fPort] };
  return decodePort11(input.bytes);
}
