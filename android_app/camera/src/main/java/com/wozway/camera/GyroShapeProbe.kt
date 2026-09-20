package com.wozway.camera

/** Observation only. Unknown bytes never influence camera orientation or recording authority. */
class GyroShapeProbe {
    private val sizes = ArrayList<Int>(8)
    @Synchronized fun accept(payload: ByteArray): FrameShape? {
        if (sizes.size == 8) return null
        sizes.add(payload.size)
        if (sizes.size != 8) return null
        val prefix = payload.take(48).joinToString("") { "%02x".format(it.toInt() and 255) }
        return FrameShape(PreviewFrameType.GYRO, sizes.size, sizes.toList(), prefix)
    }
}
