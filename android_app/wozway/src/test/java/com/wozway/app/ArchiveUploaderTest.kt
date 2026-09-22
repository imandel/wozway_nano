package com.wozway.app

import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

/** Kotlin model of the gateway's import protocol (server/r2-worker/browser-uploads.js). */
class FakeGateway(private val rigKey: String = "rig") : ArchiveHttp {
    class Import(val manifest: JSONObject, var token: String) { val parts = mutableMapOf<Int, ByteArray>(); var complete = false }
    val imports = mutableMapOf<String, Import>()
    val calls = mutableListOf<String>()
    var expireTokens = false
    var failPutNumber: Int? = null
    var tamperReceipt = false
    private var tokens = 0

    override suspend fun call(method: String, path: String, auth: String, body: ByteArray?): ArchiveReply {
        calls += "$method $path"
        val part = Regex("^/browser/uploads/([a-f0-9]{64})/parts/(\\d+)$").matchEntire(path)
        val one = Regex("^/browser/uploads/([a-f0-9]{64})(/complete)?$").matchEntire(path)
        return when {
            method == "POST" && path == "/browser/uploads" -> {
                if (auth != rigKey) return ArchiveReply(401, "{}")
                val v = JSONObject(String(body!!))
                val id = sha256Hex("{\"name\":\"${v.getString("name")}\",\"size\":${v.getLong("size")},\"sha256\":\"${v.getString("sha256")}\"}".toByteArray())
                val old = imports[id]
                if (old != null && !v.isNull("recordingId") && old.manifest.opt("recordingId") != v.get("recordingId")) return ArchiveReply(409, "{\"error\":\"association\"}")
                if (old == null) imports[id] = Import(v, newToken())
                ArchiveReply(if (old == null) 201 else 200, status(id).toString())
            }
            method == "GET" && one != null && one.groupValues[2].isEmpty() ->
                if (auth != rigKey) ArchiveReply(401, "{}") else imports[one.groupValues[1]]?.let { it.token = newToken(); expireTokens = false; ArchiveReply(200, status(one.groupValues[1]).toString()) } ?: ArchiveReply(404, "{}")
            method == "PUT" && part != null -> {
                val i = imports.getValue(part.groupValues[1]); val n = part.groupValues[2].toInt()
                if (auth != i.token || expireTokens) return ArchiveReply(401, "{}")
                if (n == failPutNumber) { failPutNumber = null; throw IOException("link dropped") }
                if (i.complete) return ArchiveReply(409, "{}")
                if (sha256Hex(body!!) != i.manifest.getJSONArray("hashes").getString(n - 1)) return ArchiveReply(422, "{}")
                i.parts[n] = body; ArchiveReply(200, "{\"partNumber\":$n}")
            }
            method == "POST" && one != null && one.groupValues[2] == "/complete" -> {
                val i = imports.getValue(one.groupValues[1])
                if (auth != i.token || expireTokens) return ArchiveReply(401, "{}")
                if (i.parts.size != i.manifest.getJSONArray("hashes").length()) return ArchiveReply(409, "{}")
                i.complete = true; ArchiveReply(200, status(one.groupValues[1]).toString())
            }
            else -> ArchiveReply(404, "{}")
        }
    }
    fun bytes(id: String) = imports.getValue(id).let { i -> (1..i.parts.size).fold(ByteArray(0)) { a, n -> a + i.parts.getValue(n) } }
    private fun newToken() = "token-${++tokens}"
    private fun status(id: String): JSONObject {
        val i = imports.getValue(id); val m = i.manifest
        return if (i.complete) JSONObject().put("complete", true).put("receipt", JSONObject().put("id", id).put("name", m.getString("name"))
            .put("size", m.getLong("size")).put("sha256", if (tamperReceipt) "0".repeat(64) else m.getString("sha256")).put("uploader", m.optString("uploader")))
        else JSONObject().put("id", id).put("complete", false).put("uploaded", JSONArray(i.parts.keys.sorted())).put("token", i.token)
    }
}

class BytesSource(var bytes: ByteArray) : ArchiveSource {
    var reads = 0
    override val size get() = bytes.size.toLong()
    override suspend fun read(offset: Long, length: Int): ByteArray { reads++; return bytes.copyOfRange(offset.toInt(), minOf(bytes.size, offset.toInt() + length)) }
}

class ArchiveUploaderTest {
    private val recording = "11111111-2222-4333-8444-555555555555"
    private fun media(size: Int) = ByteArray(size) { (it * 31 + it / 7).toByte() }

    @Test fun importIdMatchesTheGatewayFormula() {
        // Same value the gateway computes in browser-uploads.js for this name, size and checksum.
        assertEquals("4c16be9ed03a11921b249fc19a6608878081d3c76ec082b553ea7c407fbaf84e",
            ArchiveManifest("a.jsonl", 3, sha256Hex("abc".toByteArray()), listOf(sha256Hex("abc".toByteArray())), null).importId)
    }

    @Test fun multiPartFileArrivesVerifiedAndDeclaresThePhone() = runTest {
        val gateway = FakeGateway(); val data = media(2 * ARCHIVE_PART_BYTES + 12345); val source = BytesSource(data)
        val uploader = ArchiveUploader(gateway, "rig")
        val manifest = uploader.manifest("VID_20261014_143611_00_008.insv", source, recording)
        assertEquals(3, manifest.hashes.size); assertEquals(sha256Hex(data), manifest.sha256)
        val receipt = uploader.upload(manifest, source)
        assertEquals(manifest.importId, receipt.id); assertEquals(sha256Hex(data), receipt.sha256)
        assertArrayEquals(data, gateway.bytes(manifest.importId))
        assertEquals("phone", gateway.imports.getValue(manifest.importId).manifest.getString("uploader"))
        // Uploading again sends nothing: the archive already has it.
        gateway.calls.clear(); uploader.upload(manifest, source)
        assertTrue(gateway.calls.none { it.startsWith("PUT") })
    }

    @Test fun interruptedUploadResumesWithOnlyTheMissingParts() = runTest {
        val gateway = FakeGateway(); val source = BytesSource(media(3 * ARCHIVE_PART_BYTES)); val uploader = ArchiveUploader(gateway, "rig")
        val manifest = uploader.manifest("VID_x.insv", source, recording)
        gateway.failPutNumber = 2
        assertTrue(runCatching { uploader.upload(manifest, source) }.exceptionOrNull() is IOException)
        gateway.calls.clear()
        uploader.upload(manifest, source)
        assertEquals(listOf("PUT /browser/uploads/${manifest.importId}/parts/2", "PUT /browser/uploads/${manifest.importId}/parts/3"),
            gateway.calls.filter { it.startsWith("PUT") })
        assertArrayEquals(source.bytes, gateway.bytes(manifest.importId))
    }

    @Test fun anExpiredUploadCapabilityIsRenewedWithTheRigKey() = runTest {
        val gateway = FakeGateway(); val source = BytesSource(media(ARCHIVE_PART_BYTES + 5)); val uploader = ArchiveUploader(gateway, "rig")
        val manifest = uploader.manifest("VID_x.insv", source, recording)
        gateway.expireTokens = true
        uploader.upload(manifest, source)
        assertTrue(gateway.imports.getValue(manifest.importId).complete)
    }

    @Test fun aFileAlreadyUploadedFromALaptopIsConfirmedNotResent() = runTest {
        val gateway = FakeGateway(); val source = BytesSource(media(1000))
        val laptop = ArchiveUploader(gateway, "rig")
        laptop.upload(laptop.manifest("VID_x.insv", source, null), source) // no association
        gateway.calls.clear()
        val phone = ArchiveUploader(gateway, "rig")
        val receipt = phone.upload(phone.manifest("VID_x.insv", source, recording), source)
        assertEquals(sha256Hex(source.bytes), receipt.sha256)
        assertTrue(gateway.calls.none { it.startsWith("PUT") })
    }

    @Test fun changedSourceBytesAreNeverSentAndRequireNewChecksums() = runTest {
        val gateway = FakeGateway(); val source = BytesSource(media(2 * ARCHIVE_PART_BYTES)); val uploader = ArchiveUploader(gateway, "rig")
        val manifest = uploader.manifest("VID_x.insv", source, recording)
        source.bytes = source.bytes.copyOf().also { it[ARCHIVE_PART_BYTES + 1] = (it[ARCHIVE_PART_BYTES + 1] + 1).toByte() }
        assertTrue(runCatching { uploader.upload(manifest, source) }.exceptionOrNull() is ArchiveSourceChanged)
        assertEquals(1, gateway.imports.getValue(manifest.importId).parts.size) // part 1 unchanged; part 2 never sent
    }

    @Test fun aReceiptThatDoesNotMatchIsAnError() = runTest {
        val gateway = FakeGateway().apply { tamperReceipt = true }; val source = BytesSource(media(10)); val uploader = ArchiveUploader(gateway, "rig")
        assertTrue(runCatching { uploader.upload(uploader.manifest("VID_x.insv", source, recording), source) }.isFailure)
    }

    @Test fun safetyChecksRunBeforeEveryPartAndStopTheUpload() = runTest {
        var allowed = 2
        val gateway = FakeGateway(); val source = BytesSource(media(4 * ARCHIVE_PART_BYTES))
        val uploader = ArchiveUploader(gateway, "rig") { check(allowed-- > 0) { "camera busy" } }
        assertEquals("camera busy", runCatching { uploader.manifest("VID_x.insv", source, recording) }.exceptionOrNull()?.message)
        assertEquals(2, source.reads)
    }

    @Test fun namesAndOriginsAreRestricted() = runTest {
        val uploader = ArchiveUploader(FakeGateway(), "rig")
        for (bad in listOf("../x.insv", "x.html", ".hidden.insv")) assertTrue(runCatching { uploader.manifest(bad, BytesSource(media(4)), null) }.isFailure)
        assertEquals("https://wozway-recordings.example.workers.dev", Prefs.archiveOrigin("https://Wozway-Recordings.example.workers.dev/"))
        for (bad in listOf("http://x.example", "https://u:p@x.example", "https://x.example/path", "https://x.example?q=1", "", null)) assertNull(Prefs.archiveOrigin(bad))
    }
}
