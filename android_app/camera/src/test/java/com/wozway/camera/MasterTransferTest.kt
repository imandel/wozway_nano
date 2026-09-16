package com.wozway.camera

import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class MasterTransferTest {
    private val data = ByteArray(MASTER_CHUNK_BYTES + 13) { (it % 251).toByte() }
    private val record = MasterRecording("00000000-0000-0000-0000-000000000001", "test-camera", null, "live/rig", "8k30", "finalized",
        emptyList(), listOf("/DCIM/master.insv"), ClockAnchor(1000, 1001, 10), ClockAnchor(2000, 2001, 20))
    private inner class Source : MasterSource {
        val reads = mutableListOf<Pair<Long, Int>>()
        var short = false; var changed = false; var sizeCalls = 0
        override suspend fun size(path: String): Long = data.size.toLong() + if (changed && sizeCalls++ > 0) 1 else 0
        override suspend fun read(path: String, offset: Long, length: Int): ByteArray {
            assertTrue(length <= MASTER_CHUNK_BYTES); reads += offset to length
            return data.copyOfRange(offset.toInt(), offset.toInt() + length - if (short) 1 else 0)
        }
    }
    private inner class Archive(var offset: Long = 0, var alreadyComplete: Boolean = false) : MasterArchiveClient {
        val uploads = mutableListOf<Long>(); var checksum: String? = null; var manifest = ""
        override suspend fun begin(manifest: String): Map<String, ArchiveProgress> {
            this.manifest = manifest
            return mapOf(MasterTransfer.sha256(record.files.single().toByteArray()) to ArchiveProgress(offset, alreadyComplete))
        }
        override suspend fun chunk(file: MasterFile, offset: Long, bytes: ByteArray, sha256: String) {
            assertEquals(MasterTransfer.sha256(bytes), sha256); uploads += offset
        }
        override suspend fun complete(file: MasterFile, sha256: String) { checksum = sha256 }
    }
    @Test fun boundedChunksAndFullChecksum() = runTest {
        val source = Source(); val archive = Archive(); var done = 0L
        MasterTransfer(source, archive) {}.run(record) { bytes, total -> done = bytes; assertEquals(data.size.toLong(), total) }
        assertEquals(listOf(0L, MASTER_CHUNK_BYTES.toLong()), archive.uploads)
        assertEquals(MasterTransfer.sha256(data), archive.checksum); assertEquals(data.size.toLong(), done)
        assertFalse(archive.manifest.contains("beforeFiles"))
    }
    @Test fun resumeRereadsPrefixButDoesNotReuploadIt() = runTest {
        val source = Source(); val archive = Archive(MASTER_CHUNK_BYTES.toLong())
        MasterTransfer(source, archive) {}.run(record) { _, _ -> }
        assertEquals(2, source.reads.size); assertEquals(listOf(MASTER_CHUNK_BYTES.toLong()), archive.uploads)
        assertEquals(MasterTransfer.sha256(data), archive.checksum)
    }
    @Test fun completedArchiveDoesNotReadWholeSourceAgain() = runTest {
        val source = Source(); val archive = Archive(data.size.toLong(), true)
        MasterTransfer(source, archive) {}.run(record) { _, _ -> }
        assertTrue(source.reads.isEmpty()); assertTrue(archive.uploads.isEmpty())
    }
    @Test fun unsafeNetworkOrCameraStopsBeforeFurtherBytes() = runTest {
        val source = Source(); val archive = Archive(); var checks = 0
        assertTrue(runCatching { MasterTransfer(source, archive) { check(++checks < 4) { "Wi-Fi lost or capture started" } }.run(record) { _, _ -> } }.isFailure)
        assertEquals(listOf(0L), archive.uploads); assertNull(archive.checksum)
    }
    @Test fun invalidOffsetShortReadAndChangedSourceNeverFinalize() = runTest {
        for (mode in 0..2) {
            val source = Source().apply { short = mode == 1; changed = mode == 2 }
            val archive = Archive(if (mode == 0) 1 else 0)
            assertTrue(runCatching { MasterTransfer(source, archive) {}.run(record) { _, _ -> } }.isFailure)
            assertNull(archive.checksum)
        }
    }
}
