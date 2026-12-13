/**
 * 専用ブラウザの通信の中身を見て、見た目をごまかしたマニフェスト（HLS・DASH）を見つける。
 * 例：拡張子が .txt・.png・.js、Content-Type が text/plain・image/png・application/json の m3u8。
 * URL と Content-Type だけでは分からないので、Chromium の開発者向けの仕組み（DevTools Protocol）で
 * プレーヤーが受け取った本文の先頭を読む（取り直しはしない。ページにスクリプトも入れない）。
 * iframe（別のプロセスの枠）・Worker の通信も見る。
 */

/** 本文の先頭からマニフェストの種類を判定する（純粋な処理。テストあり） */
function sniffManifest(text) {
  const s = String(text || "").replace(/^﻿/, "").trimStart().slice(0, 4096)
  if (s.startsWith("#EXTM3U")) return "hls"
  const xml = s.replace(/^<\?xml[^>]*>\s*/, "").replace(/^(<!--[\s\S]*?-->\s*)+/, "")
  if (/^<MPD[\s>]/.test(xml)) return "dash"
  if (/^<SmoothStreamingMedia[\s>]/.test(xml)) return "mss"
  return null
}

/** マニフェストが DRM（Widevine・PlayReady・FairPlay）で保護されているか（純粋な処理。テストあり） */
function drmInManifest(text) {
  const s = String(text || "")
  // HLS：SAMPLE-AES の鍵を DRM の仕組みで渡すもの（AES-128 はふつうの暗号化なので対象外）
  if (/#EXT-X-(SESSION-)?KEY:[^\n]*KEYFORMAT="(com\.widevine|com\.microsoft\.playready|com\.apple\.streamingkeydelivery|urn:uuid:)/i.test(s)) return true
  if (/#EXT-X-(SESSION-)?KEY:[^\n]*URI="skd:/i.test(s)) return true
  // DASH・Smooth Streaming
  if (/<ContentProtection\b/i.test(s) || /<ProtectionHeader\b/i.test(s)) return true
  return false
}

/** 本文を読んで確かめる応答か（メディアそのもの・画像の表示・スクリプトの読み込みは読まない） */
const SNIFF_TYPES = new Set(["XHR", "Fetch", "Other"])
const SNIFF_MIME = /^(|text\/(plain|html|css|javascript|xml)|application\/(json|octet-stream|xml|javascript|x-javascript|binary)|binary\/octet-stream|image\/[\w.+-]+)$/i
const MAX_BODY = 3 * 1024 * 1024

/**
 * @param {any} wc 専用ブラウザの webContents
 * @param {{ onManifest: (hit: { url: string, kind: string, text: string, headers: Record<string, string> }) => void, skip?: (url: string) => boolean }} o
 */
function createWatch(wc, o) {
  const dbg = wc.debugger
  const sessions = new Set([undefined])
  const candidates = new Map() // session|requestId → { url, headers }
  const requests = new Map() // session|requestId → リクエストヘッダー（XHR・fetch だけ）
  let ownAttach = false

  const send = (method, params = {}, sessionId) => (sessionId ? dbg.sendCommand(method, params, sessionId) : dbg.sendCommand(method, params))

  async function setup(sessionId) {
    await send("Network.enable", { maxResourceBufferSize: MAX_BODY + 1024 * 1024, maxTotalBufferSize: 64 * 1024 * 1024 }, sessionId).catch(() => undefined)
    // 別のプロセスの iframe・Worker も見る（止めずに動かす）
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => undefined)
  }

  const cap = (map) => {
    if (map.size > 400) map.delete(map.keys().next().value)
  }

  const onMessage = async (_e, method, params, sessionId) => {
    try {
      if (method === "Target.attachedToTarget") {
        sessions.add(params.sessionId)
        await setup(params.sessionId)
      } else if (method === "Target.detachedFromTarget") {
        sessions.delete(params.sessionId)
      } else if (method === "Network.requestWillBeSent") {
        if (!SNIFF_TYPES.has(params.type) || !/^https?:/i.test(params.request?.url ?? "")) return
        requests.set(`${sessionId}|${params.requestId}`, params.request.headers ?? {})
        cap(requests)
      } else if (method === "Network.responseReceived") {
        const k = `${sessionId}|${params.requestId}`
        const r = params.response
        const headers = requests.get(k)
        requests.delete(k)
        if (!r || !SNIFF_TYPES.has(params.type) || r.status >= 400 || !/^https?:/i.test(r.url)) return
        if (!SNIFF_MIME.test(String(r.mimeType || "").toLowerCase()) || o.skip?.(r.url)) return
        candidates.set(k, { url: r.url, headers: headers ?? {} })
        cap(candidates)
      } else if (method === "Network.loadingFinished") {
        const k = `${sessionId}|${params.requestId}`
        const c = candidates.get(k)
        if (!c) return
        candidates.delete(k)
        if (params.encodedDataLength > MAX_BODY) return
        const body = await send("Network.getResponseBody", { requestId: params.requestId }, sessionId).catch(() => null)
        if (!body) return
        const text = body.base64Encoded ? Buffer.from(body.body.slice(0, 16384), "base64").toString("utf8") : body.body
        const kind = sniffManifest(text)
        if (!kind) return
        const full = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body
        o.onManifest({ url: c.url, kind, text: full, headers: c.headers })
      } else if (method === "Network.loadingFailed") {
        candidates.delete(`${sessionId}|${params.requestId}`)
        requests.delete(`${sessionId}|${params.requestId}`)
      }
    } catch (e) {
      if (process.env.DOWNLEE_DEBUG) console.error("watch", method, e instanceof Error ? e.message : e)
    }
  }

  const onDetach = () => {
    sessions.clear()
    sessions.add(undefined)
    ownAttach = false
  }

  /** 見始める。ほかで（開発者ツールなど）使っていて付けられないときは何もしない */
  async function start() {
    try {
      if (!dbg.isAttached()) {
        dbg.attach("1.3")
        ownAttach = true
      }
    } catch {
      return false
    }
    dbg.removeListener("message", onMessage)
    dbg.removeListener("detach", onDetach)
    dbg.on("message", onMessage)
    dbg.on("detach", onDetach)
    for (const sid of sessions) await setup(sid)
    return true
  }

  function stop() {
    dbg.removeListener("message", onMessage)
    dbg.removeListener("detach", onDetach)
    candidates.clear()
    requests.clear()
    if (ownAttach && dbg.isAttached()) {
      try {
        dbg.detach()
      } catch {
        /* すでに外れている */
      }
    }
    ownAttach = false
  }

  return { start, stop, resume: start }
}

module.exports = { createWatch, sniffManifest, drmInManifest }
