package com.wozway.app

import java.net.ServerSocket
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Test

class UsbFileHttpTest {
    @Test(timeout = 10_000) fun excessMediaAfterRangeBodyCannotBecomeNextHttpStatusLine() {
        val server = ServerSocket(0).apply { soTimeout = 5000 }
        val done = CompletableFuture<Unit>()
        val client = usbFileClient()
        thread(isDaemon = true) {
            try {
                repeat(2) { offset ->
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val reader = socket.getInputStream().bufferedReader()
                        val headers = generateSequence { reader.readLine()?.takeIf { it.isNotEmpty() } }.toList()
                        check(headers.any { it.equals("Connection: close", true) })
                        check(headers.any { it == "Range: bytes=$offset-$offset" })
                        // Deliberately broken source: declares one byte but writes beyond range end.
                        socket.getOutputStream().write(("HTTP/1.1 206 Partial Content\r\nContent-Length: 1\r\n" +
                            "Content-Range: bytes $offset-$offset/3\r\nConnection: keep-alive\r\n\r\n" + "ABC\n".drop(offset)).toByteArray())
                        socket.getOutputStream().flush()
                        check(reader.read() == -1) // Client closes it instead of reusing the surplus bytes.
                    }
                }
                done.complete(Unit)
            } catch (e: Throwable) { done.completeExceptionally(e) }
        }
        try {
            repeat(2) { offset ->
                client.newCall(cameraRangeRequest("http://127.0.0.1:${server.localPort}/master.insv", offset.toLong(), 1)).execute().use {
                    assertEquals(206, it.code); assertEquals("ABC"[offset].toString(), it.body!!.string())
                }
            }
            done.get(6, TimeUnit.SECONDS)
        } finally { server.close(); client.connectionPool.evictAll(); client.dispatcher.executorService.shutdownNow() }
    }
}
