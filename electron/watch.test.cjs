const test = require("node:test")
const assert = require("node:assert/strict")
const { sniffManifest, drmInManifest } = require("./watch.cjs")
const { cleanUserAgent } = require("./sniffer.cjs")

test("sniffManifest: 見た目をごまかしたマニフェストを中身で見分ける", () => {
  assert.equal(sniffManifest("﻿#EXTM3U\n#EXT-X-VERSION:3\n"), "hls")
  assert.equal(sniffManifest("  \n#EXTM3U\n"), "hls")
  assert.equal(sniffManifest('<?xml version="1.0"?>\n<!-- c -->\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">'), "dash")
  assert.equal(sniffManifest("<SmoothStreamingMedia MajorVersion=\"2\">"), "mss")
  assert.equal(sniffManifest('{"m3u8":"#EXTM3U"}'), null)
  assert.equal(sniffManifest("<html><body>#EXTM3U</body></html>"), null)
  assert.equal(sniffManifest(""), null)
})

test("drmInManifest: DRM の鍵だけを DRM とみなす（AES-128 は対象外）", () => {
  assert.equal(drmInManifest('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'), false)
  assert.equal(drmInManifest('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery"\n'), true)
  assert.equal(drmInManifest('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES-CTR,URI="data:...",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"\n'), true)
  assert.equal(drmInManifest('<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:edef8ba9"/></AdaptationSet></Period></MPD>'), true)
  assert.equal(drmInManifest("<MPD><Period><AdaptationSet></AdaptationSet></Period></MPD>"), false)
})

test("cleanUserAgent: Electron とアプリ名を外す", () => {
  const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) downlee/0.1.0 Chrome/140.0.7339.41 Electron/44.0.0 Safari/537.36"
  assert.equal(cleanUserAgent(ua), "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36")
})
