package com.wozway.media

/** Camera USB audio is not an option while the mandatory SD master is running. */
object AudioRoutePolicy {
    fun accepts(preference: String, selected: String?): Boolean = when (preference) {
        "auto" -> selected == null || selected in listOf("phone", "bluetooth")
        "phone" -> selected == null || selected == "phone"
        "bluetooth" -> selected == null || selected == "bluetooth"
        else -> false
    }
}
