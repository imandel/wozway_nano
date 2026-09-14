package com.wozway.rawprobe

// Shared helpers extracted unchanged from the tested private camera adapter.
typealias ProbeLog = (String, Map<String, Any?>) -> Unit

fun annex(nal: ByteArray): ByteArray = byteArrayOf(0,0,0,1)+nal
fun splitNals(data: ByteArray): List<ByteArray> {
    val starts=ArrayList<Pair<Int,Int>>()
    var i=0
    while(i+3<=data.size) {
        if(data[i]==0.toByte() && data[i+1]==0.toByte() && data[i+2]==1.toByte()) { starts.add(i to 3); i+=3 }
        else if(i+4<=data.size && data[i]==0.toByte() && data[i+1]==0.toByte() && data[i+2]==0.toByte() && data[i+3]==1.toByte()) { starts.add(i to 4); i+=4 }
        else i++
    }
    return starts.mapIndexedNotNull { n,(start,len) ->
        val end=if(n+1<starts.size) starts[n+1].first else data.size
        if(end>start+len) data.copyOfRange(start+len,end) else null
    }
}
