// A throwaway RTSP server on loopback for tests: one G.711 u-law 8 kHz mono audio stream, RTP interleaved over
// the RTSP TCP connection, 20 ms per packet in real time. (ffmpeg itself cannot be the server: its rtsp muxer
// only publishes to a server, and "-rtsp_flags listen" exists for the demuxer, which receives.)
// Options: auth { user, pass } for Basic auth; signal(i) -> sample in [-1, 1] for sample index i (default 600 Hz tone).
import net from 'node:net'

function ulaw(s) {
  const BIAS = 0x84, CLIP = 32635
  let v = Math.max(-1, Math.min(1, s)) * 32767 | 0
  const sign = v < 0 ? 0x80 : 0
  if (v < 0) v = -v
  if (v > CLIP) v = CLIP
  v += BIAS
  let exp = 7
  for (let m = 0x4000; (v & m) === 0 && exp > 0; m >>= 1) exp--
  const mant = (v >> (exp + 3)) & 0x0f
  return ~(sign | (exp << 4) | mant) & 0xff
}

export async function startRtspServer({ port = 0, auth = null, signal = (i) => 0.5 * Math.sin(2 * Math.PI * 600 * i / 8000) } = {}) {
  const conns = new Set()
  const seen = { authorization: [], requests: [] }
  const ctl = { paused: false, sent: 0 }
  const server = net.createServer((sock) => {
    conns.add(sock)
    sock.on('close', () => conns.delete(sock)); sock.on('error', () => {})
    let buf = '', playing = false, timer = null, seq = 0, ts = 0, idx = 0, t0 = 0, packets = 0
    const reply = (cseq, status, headers = {}, body = '') => {
      const h = { CSeq: cseq, ...headers }
      if (body) h['Content-Length'] = Buffer.byteLength(body)
      sock.write(`RTSP/1.0 ${status}\r\n` + Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n' + body)
    }
    const send = () => {
      if (ctl.paused) { t0 = 0; return }
      if (!t0) { t0 = Date.now(); packets = 0 }
      const due = Math.floor((Date.now() - t0) / 20) + 1
      while (packets < due) {
        const pkt = Buffer.alloc(4 + 12 + 160)
        pkt[0] = 0x24; pkt[1] = 0; pkt.writeUInt16BE(172, 2)
        pkt[4] = 0x80; pkt[5] = 0; pkt.writeUInt16BE(seq & 0xffff, 6); pkt.writeUInt32BE(ts >>> 0, 8); pkt.writeUInt32BE(0x1234abcd, 12)
        for (let k = 0; k < 160; k++) pkt[16 + k] = ulaw(signal(idx++))
        sock.write(pkt); seq++; ts += 160; packets++; ctl.sent++
      }
    }
    sock.on('data', (d) => {
      buf += d.toString('latin1')
      for (;;) {
        const end = buf.indexOf('\r\n\r\n'); if (end < 0) return
        const head = buf.slice(0, end); buf = buf.slice(end + 4)
        const [line, ...hs] = head.split('\r\n')
        const method = line.split(' ')[0]
        const headers = Object.fromEntries(hs.map((x) => { const i = x.indexOf(':'); return [x.slice(0, i).toLowerCase(), x.slice(i + 1).trim()] }))
        const cseq = headers.cseq ?? '0'
        seen.requests.push(method)
        if (auth) {
          const a = headers.authorization
          if (a) seen.authorization.push(a)
          const want = 'Basic ' + Buffer.from(`${auth.user}:${auth.pass}`).toString('base64')
          if (a !== want) { reply(cseq, '401 Unauthorized', { 'WWW-Authenticate': 'Basic realm="test"' }); continue }
        }
        if (method === 'OPTIONS') reply(cseq, '200 OK', { Public: 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER' })
        else if (method === 'DESCRIBE') {
          const sdp = 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=test\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\nm=audio 0 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\na=control:streamid=0\r\n'
          reply(cseq, '200 OK', { 'Content-Type': 'application/sdp', 'Content-Base': `rtsp://127.0.0.1:${server.address().port}/test/` }, sdp)
        } else if (method === 'SETUP') reply(cseq, '200 OK', { Transport: 'RTP/AVP/TCP;unicast;interleaved=0-1', Session: '12345678;timeout=60' })
        else if (method === 'PLAY') { reply(cseq, '200 OK', { Session: '12345678', Range: 'npt=0.000-' }); playing = true; timer = setInterval(send, 10) }
        else if (method === 'TEARDOWN') { reply(cseq, '200 OK', { Session: '12345678' }); clearInterval(timer); sock.end() }
        else reply(cseq, '200 OK', { Session: '12345678' })
      }
    })
    sock.on('close', () => clearInterval(timer))
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return {
    port: server.address().port, url: (p = '/test') => `rtsp://127.0.0.1:${server.address().port}${p}`, seen, ctl,
    pause() { ctl.paused = true }, resume() { ctl.paused = false },
    async close() { for (const c of conns) c.destroy(); await new Promise((r) => server.close(r)) },
  }
}
